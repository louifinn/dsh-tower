import './helpers/ptc-stub.mjs'
// #411 category F automatic cleanup of direct-root empty and Tower-link-only
// leftover shells. Run with: node --test tests/cleanup-leftovers.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createCleanupRuntime } from '../host/cleanup-runtime.js'
import { Tower } from '../host/tower.js'
import { repoConfigPath } from '../host/config.js'
import { validateState } from '../domain/state.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import {
  CLEANUP_ACTIVITY_CATEGORIES,
  buildCleanupActivity,
  cleanupActivityReport,
} from '../domain/integration/cleanup-activity.js'
import {
  CLEANUP_PLAN_CATEGORIES,
  CLEANUP_PLAN_LEFTOVER_CATEGORY,
  CLEANUP_PLAN_REASONS,
  buildCleanupPlan,
} from '../domain/integration/cleanup-plan.js'
import { registeredLeftoverLinks } from '../domain/integration/cleanup-leftovers.js'
import { runCleanupView } from '../tools/views/cleanup.js'

const T0 = 1_800_000_000_000
const READ = 'a'.repeat(40)
const CODE_DEFAULTS = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})
const PURE_TMP = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-leftovers-pure')
const ROOT = path.join(PURE_TMP, 'checkouts')
const ALIAS_ROOT = path.join(PURE_TMP, 'checkouts-alias')
const REPO = path.join(PURE_TMP, 'repo')
const BASELINE = path.join(REPO, 'node_modules')
const FOREIGN = path.join(PURE_TMP, 'foreign-node_modules')
const FILE_TARGET = path.join(PURE_TMP, 'dependencies.txt')

/** @param {string} value */
function keyOf(value) {
  const resolved = path.resolve(value)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** @param {Record<string, any>} [overrides] */
function stampedCarrier(overrides = {}) {
  const id = overrides.id ?? 'M1'
  const shell = overrides.shell ?? path.join(ROOT, id)
  const target = overrides.target ?? BASELINE
  return {
    id,
    kind: 'build',
    title: `Mission ${id}`,
    status: 'merged',
    scope: ['src/**'],
    deps: [],
    tasks: [],
    mergedCommit: READ,
    mergedAt: 1,
    updatedAt: 1,
    worktreeRemovedAt: 1,
    worktree: {
      path: shell,
      branch: `tower/${id.toLowerCase()}`,
      baseCommit: READ,
      createdAt: 1,
      nodeModulesLink: {
        target,
        path: typeof overrides.linkPath === 'string' ? overrides.linkPath : path.join(shell, 'node_modules'),
        createdAt: 1,
      },
    },
    ...overrides,
  }
}

/** @param {string} dirPath @param {Record<string, any>} [opts] */
function childLink(dirPath, opts = {}) {
  return {
    name: opts.name ?? 'node_modules',
    path: opts.path ?? path.join(dirPath, opts.name ?? 'node_modules'),
    state: 'link',
    targetCanonical: opts.targetCanonical === undefined ? BASELINE : opts.targetCanonical,
    targetIsDirectory: opts.targetIsDirectory === undefined ? true : opts.targetIsDirectory,
  }
}

/** @param {string} dirPath @param {string} [name] */
function childFile(dirPath, name = 'notes.txt') {
  return { name, path: path.join(dirPath, name), state: 'file', targetCanonical: null, targetIsDirectory: false }
}

/** @param {string} dirPath @param {string} [name] */
function childDirectory(dirPath, name = 'nested') {
  return { name, path: path.join(dirPath, name), state: 'directory', targetCanonical: null, targetIsDirectory: false }
}

/** @param {string} name @param {Record<string, any>} [overrides] */
function directoryEntry(name, overrides = {}) {
  const dirPath = overrides.path ?? path.join(ROOT, name)
  return {
    name,
    path: dirPath,
    state: 'directory',
    canonicalPath: dirPath,
    childrenAvailable: true,
    children: [],
    ...overrides,
  }
}

const DEFAULT_TARGETS = [{ target: BASELINE, canonicalPath: BASELINE, isDirectory: true }]

/**
 * Pure F plan helper. Only F observations are supplied; state records still
 * flow through the combined plan so claims/reservations/link registrations are
 * exercised by the real combined builder.
 * @param {Record<string, any>} [input]
 */
function fPlan(input = {}) {
  const root = input.root ?? ROOT
  const canonicalRoot = input.canonicalRoot === undefined ? root : input.canonicalRoot
  const registered = input.registered === undefined
    ? { available: true, reason: null, entries: [] }
    : input.registered
  return buildCleanupPlan({
    state: input.state ?? { missions: [], roster: [] },
    settings: input.settings ?? CODE_DEFAULTS,
    root,
    canonicalRoot,
    reservedKeys: input.reservedKeys ?? [],
    observations: {
      ...(input.cancelled ? { cancelled: true } : {}),
      registered,
      leftovers: {
        available: true,
        reason: null,
        entries: input.entries ?? [],
        registeredTargets: input.targets ?? DEFAULT_TARGETS,
      },
    },
  })
}

/** @param {any} plan */
function fRows(plan) {
  return plan.decisions.filter((/** @type {any} */ decision) => decision.category === CLEANUP_PLAN_LEFTOVER_CATEGORY)
}

/** @param {Record<string, any>} [input] */
function fRow(input = {}) {
  return fRows(fPlan(input))[0]
}

test('category F pure decision table: empty/link-only eligibility, every blocking shape, references/reservations/registration and switch precedence', () => {
  assert.equal(CLEANUP_PLAN_CATEGORIES.includes('leftover'), true)
  assert.equal(CLEANUP_ACTIVITY_CATEGORIES.includes('leftover'), true)
  for (const key of [
    'stateReferenced', 'registeredWorktree', 'leftoverFile', 'leftoverDirectory', 'leftoverUnregisteredLink',
    'leftoverLinkUnresolvable', 'leftoverLinkNotDirectory', 'leftoverLinkMismatch', 'leftoverLinkUnverifiable', 'leftoverUnknownEntry',
  ]) {
    assert.equal(typeof CLEANUP_PLAN_REASONS[key], 'string', `${key} reason is exported`)
    assert.equal(Object.values(CLEANUP_PLAN_REASONS).includes(CLEANUP_PLAN_REASONS[key]), true, `${key} reason is in stable vocabulary`)
  }
  const carrier = stampedCarrier()
  const carrierPath = carrier.worktree.path
  const linkOnlyEntry = directoryEntry('M1', { children: [childLink(carrierPath)] })

  // Two authorized shapes: truly empty and only registered identity-matching node_modules links.
  let row = fRow({ entries: [directoryEntry('empty-shell')] })
  assert.deepEqual(row, { category: 'leftover', missionId: null, path: path.join(ROOT, 'empty-shell'), action: 'remove', reason: 'eligible', advisories: [] })
  row = fRow({ state: { missions: [carrier] }, entries: [linkOnlyEntry] })
  assert.equal(row.action, 'remove')
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.eligible)
  assert.equal(row.missionId, null)
  assert.equal(Object.hasOwn(row, 'executable'), false)
  assert.equal(Object.hasOwn(row, 'removable'), false)

  // F does not require a mission for empty shells, and a link record from a
  // stamped merged mission is sufficient; tombstone/non-merged parent status is
  // never consulted once the shell itself is unreferenced.
  row = fRow({ state: { missions: [{ id: 'S1', kind: 'survey', status: 'abandoned', sandbox: '/elsewhere' }] }, entries: [directoryEntry('empty-shell')] })
  assert.equal(row.reason, 'eligible')

  // A regular file, nested real directory, unregistered link, non-directory
  // link, dangling link, retargeted link, unverifiable baseline and unknown
  // child each keep the whole shell with a stable reason.
  row = fRow({ state: { missions: [carrier] }, entries: [directoryEntry('mixed', { path: carrierPath, children: [childLink(carrierPath), childFile(carrierPath)] })] })
  assert.equal(row.action, 'keep')
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverFile)
  row = fRow({ state: { missions: [carrier] }, entries: [directoryEntry('M1', { children: [childDirectory(carrierPath, 'nested')] })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverDirectory, 'nested real directory is never recursed or treated as a link')
  row = fRow({ entries: [directoryEntry('unregistered-shell', { children: [childLink(path.join(ROOT, 'unregistered-shell'))] })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverUnregisteredLink, 'identity match alone never authorizes a link Tower did not register')
  row = fRow({
    state: { missions: [carrier] },
    entries: [directoryEntry('M1', { children: [childLink(carrierPath, { targetCanonical: FILE_TARGET, targetIsDirectory: false })] })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverLinkNotDirectory)
  row = fRow({
    state: { missions: [carrier] },
    entries: [directoryEntry('M1', { children: [childLink(carrierPath, { targetCanonical: null, targetIsDirectory: false })] })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverLinkUnresolvable, 'dangling/unresolved target identity keeps the link')
  row = fRow({
    state: { missions: [carrier] },
    entries: [directoryEntry('M1', { children: [childLink(carrierPath, { targetCanonical: FOREIGN })] })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverLinkMismatch, 'retargeted/changed link keeps the shell')
  row = fRow({
    state: { missions: [carrier] },
    targets: [{ target: BASELINE, canonicalPath: null, isDirectory: false }],
    entries: [directoryEntry('M1', { children: [childLink(carrierPath)] })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverLinkUnverifiable, 'unavailable baseline target identity keeps the shell')
  row = fRow({
    state: { missions: [carrier] },
    entries: [directoryEntry('M1', { children: [childLink(carrierPath), { name: 'mystery', path: path.join(carrierPath, 'mystery'), state: 'unknown' }] })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverUnknownEntry)
  row = fRow({ state: { missions: [carrier] }, entries: [directoryEntry('M1', { children: [childLink(carrierPath), childLink(carrierPath, { name: 'other-link' })] })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverUnregisteredLink, 'every nonempty entry must be a registered node_modules link')
  // A link record for another worktree path or non-node_modules path never authorizes this link.
  row = fRow({
    state: { missions: [stampedCarrier({ id: 'M2', shell: path.join(ROOT, 'somewhere-else') })] },
    entries: [linkOnlyEntry],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverUnregisteredLink, 'registration must belong to this exact worktree shell')
  row = fRow({
    state: { missions: [stampedCarrier({ linkPath: path.join(ROOT, 'M1', 'vendor-link') })] },
    entries: [linkOnlyEntry],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverUnregisteredLink, 'only recorded <shell>/node_modules links are eligible')

  // Root/candidate safety facts: unavailable canonical root, non-direct or
  // outside canonical location, missing canonical path, unreadable children.
  row = fRow({ canonicalRoot: null, entries: [directoryEntry('empty-shell')] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.rootUnavailable)
  row = fRow({ entries: [directoryEntry('empty-shell', { canonicalPath: path.join(ROOT, 'nested', 'deep') })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.pathOutsideRoot, 'only a direct child of the canonical root is a candidate')
  row = fRow({ canonicalRoot: path.join(PURE_TMP, 'other-root'), entries: [directoryEntry('empty-shell')] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.pathOutsideRoot)
  row = fRow({ entries: [directoryEntry('empty-shell', { canonicalPath: ROOT })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.pathOutsideRoot, 'the root itself is never removable')
  row = fRow({ entries: [directoryEntry('empty-shell', { canonicalPath: null })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.directoryUnavailable)
  row = fRow({ entries: [directoryEntry('empty-shell', { childrenAvailable: false })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.directoryUnavailable)
  row = fRow({ entries: [{ name: 'unreadable', path: path.join(ROOT, 'unreadable'), state: 'unknown' }] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.leftoverUnknownEntry)
  assert.deepEqual(fRows(fPlan({ entries: [directoryEntry('not-a-dir', { state: 'file' })] })), [], 'non-directory root entries are not F candidates')
  assert.deepEqual(fRows(fPlan({ entries: [directoryEntry('link-at-root', { state: 'link' })] })), [], 'root symlinks are not F candidates')
  row = fRow({ cancelled: true, entries: [directoryEntry('empty-shell')] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.cancelled)

  // State references, reservations and Git registration (including advisory E).
  const livePath = path.join(ROOT, 'live-worktree')
  const liveMission = {
    id: 'Mlive', kind: 'build', title: 'live', status: 'active', scope: ['src/**'], deps: [], tasks: [], updatedAt: 1,
    worktree: { path: livePath, branch: 'tower/mlive', baseCommit: READ, createdAt: 1 },
  }
  row = fRow({ state: { missions: [liveMission] }, entries: [directoryEntry('live-worktree', { path: livePath })] })
  assert.equal(row.action, 'keep')
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.stateReferenced)
  const sandboxPath = path.join(ROOT, 'M1-sandbox')
  row = fRow({
    state: { missions: [{ id: 'S1', kind: 'survey', title: 'survey', status: 'completed', tasks: [], deps: [], updatedAt: 1, sandbox: sandboxPath }] },
    entries: [directoryEntry('M1-sandbox', { path: sandboxPath })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.stateReferenced)
  const reviewPath = path.join(ROOT, 'M1-review-r')
  row = fRow({
    state: { missions: [carrier], roster: [{ name: 'r', role: 'reviewer', missionId: 'M2', state: 'inactive', reviewCheckout: reviewPath }] },
    entries: [directoryEntry('M1-review-r', { path: reviewPath })],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.stateReferenced)
  row = fRow({ reservedKeys: [keyOf(path.join(ROOT, 'reserved-shell'))], entries: [directoryEntry('reserved-shell')] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.activeReservation)
  row = fRow({
    registered: { available: true, reason: null, entries: [{ path: path.join(ROOT, 'orphan'), canonicalPath: path.join(ROOT, 'orphan'), branch: null, head: null }] },
    entries: [directoryEntry('orphan')],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.registeredWorktree, 'Git-registered E orphan is a kept F row, never authorization')
  for (const [registration, expected] of [
    [{ available: false, reason: CLEANUP_PLAN_REASONS.gitUnavailable, entries: [] }, CLEANUP_PLAN_REASONS.gitUnavailable],
    [{ available: false, reason: CLEANUP_PLAN_REASONS.gitTimeout, entries: [] }, CLEANUP_PLAN_REASONS.gitTimeout],
    [{ available: false, reason: CLEANUP_PLAN_REASONS.worktreeListFailed, entries: [] }, CLEANUP_PLAN_REASONS.worktreeListFailed],
    [{ available: false, reason: CLEANUP_PLAN_REASONS.cancelled, entries: [] }, CLEANUP_PLAN_REASONS.cancelled],
    [null, CLEANUP_PLAN_REASONS.worktreeListFailed],
  ]) {
    row = fRow({ registered: registration, entries: [directoryEntry('empty-shell')] })
    assert.equal(row.action, 'keep')
    assert.equal(row.reason, expected)
  }
  // Duplicate/ambiguous registrations for one link path keep ownership-unclear.
  row = fRow({
    state: { missions: [carrier, stampedCarrier({ id: 'M1' })] },
    entries: [linkOnlyEntry],
  })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.ownershipUnclear)

  // Aliased configured root <-> canonical root spellings never bypass claims or link registration.
  const aliasLinkEntry = directoryEntry('M1', { path: path.join(ROOT, 'M1'), canonicalPath: path.join(ROOT, 'M1'), children: [childLink(path.join(ROOT, 'M1'))] })
  const aliasCarrier = stampedCarrier({ shell: path.join(ALIAS_ROOT, 'M1'), linkPath: path.join(ALIAS_ROOT, 'M1', 'node_modules') })
  row = fRow({ state: { missions: [aliasCarrier] }, root: ALIAS_ROOT, canonicalRoot: ROOT, entries: [aliasLinkEntry] })
  assert.equal(row.action, 'remove')
  assert.equal(row.reason, 'eligible', 'canonical observation and alias-spelled record match through the root alias pair')
  const aliasLive = { ...liveMission, worktree: { ...liveMission.worktree, path: path.join(ALIAS_ROOT, 'M1') } }
  row = fRow({ state: { missions: [aliasLive] }, root: ALIAS_ROOT, canonicalRoot: ROOT, entries: [directoryEntry('M1', { path: path.join(ROOT, 'M1'), canonicalPath: path.join(ROOT, 'M1') })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.stateReferenced, 'alias-spelled live claim still protects canonical direct child')
  row = fRow({ reservedKeys: [keyOf(path.join(ALIAS_ROOT, 'M1'))], root: ALIAS_ROOT, canonicalRoot: ROOT, entries: [directoryEntry('M1', { path: path.join(ROOT, 'M1'), canonicalPath: path.join(ROOT, 'M1') })] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.activeReservation)

  // Switches: danger reasons are never masked; eligible shapes become disabled.
  const dangerInputs = [
    { state: { missions: [carrier] }, entries: [directoryEntry('M1', { children: [childLink(carrierPath, { targetCanonical: FOREIGN })] })] },
    { entries: [directoryEntry('mixed-shell', { children: [childFile(path.join(ROOT, 'mixed-shell'))] })] },
    { state: { missions: [liveMission] }, entries: [directoryEntry('live-worktree', { path: livePath })] },
  ]
  for (const settings of [{ ...CODE_DEFAULTS, enabled: false }, { ...CODE_DEFAULTS, includeLeftovers: false }, { ...CODE_DEFAULTS, enabled: false, includeLeftovers: false }]) {
    for (const danger of dangerInputs) {
      const dangerRow = fRow({ ...danger, settings })
      assert.equal(dangerRow.action, 'keep')
      assert.notEqual(dangerRow.reason, CLEANUP_PLAN_REASONS.autoCleanupDisabled, 'master disabled never masks a danger reason')
      assert.notEqual(dangerRow.reason, CLEANUP_PLAN_REASONS.categoryDisabled, 'category disabled never masks a danger reason')
    }
  }
  for (const input of [
    { entries: [directoryEntry('empty-shell')] },
    { state: { missions: [carrier] }, entries: [linkOnlyEntry] },
  ]) {
    row = fRow({ ...input, settings: { ...CODE_DEFAULTS, enabled: false, includeLeftovers: true } })
    assert.equal(row.action, 'keep')
    assert.equal(row.reason, CLEANUP_PLAN_REASONS.autoCleanupDisabled, 'master off wins over includeLeftovers')
    row = fRow({ ...input, settings: { ...CODE_DEFAULTS, enabled: true, includeLeftovers: false } })
    assert.equal(row.action, 'keep')
    assert.equal(row.reason, CLEANUP_PLAN_REASONS.categoryDisabled)
    row = fRow({ ...input, settings: { ...CODE_DEFAULTS, enabled: false, includeLeftovers: false } })
    assert.equal(row.reason, CLEANUP_PLAN_REASONS.autoCleanupDisabled)
  }
  // includeLeftovers never affects the other category switches/reasons.
  row = fRow({ settings: { ...CODE_DEFAULTS, includeLeftovers: false }, entries: [directoryEntry('empty-shell')] })
  assert.equal(row.reason, CLEANUP_PLAN_REASONS.categoryDisabled)
  assert.equal(registeredLeftoverLinks({ missions: [carrier] }).length, 1)
  assert.deepEqual(registeredLeftoverLinks({ missions: [stampedCarrier({ linkPath: 'relative/node_modules' })] }), [])
})

test('category F pure aggregates: F rows mix after A-E without altering their decisions; counts/actions/reasons are consistent and inputs immutable', () => {
  const carrier = stampedCarrier()
  const carrierPath = carrier.worktree.path
  const entries = [
    directoryEntry('empty-shell'),
    directoryEntry('M1', { children: [childLink(carrierPath)] }),
    directoryEntry('mixed-shell', { children: [childFile(path.join(ROOT, 'mixed-shell'))] }),
    directoryEntry('reserved-shell'),
    directoryEntry('empty-disabled'),
  ]
  const input = {
    state: { missions: [carrier], roster: [] },
    settings: { ...CODE_DEFAULTS, includeLeftovers: false },
    reservedKeys: [keyOf(path.join(ROOT, 'reserved-shell'))],
    entries,
  }
  const frozen = structuredClone(input)
  const plan = fPlan(input)
  assert.deepEqual(input, frozen, 'pure plan never mutates its inputs')
  assert.equal(plan.category, 'cleanup')
  assert.equal(plan.readOnly, true)
  const rows = fRows(plan)
  assert.deepEqual(rows.map((row) => [row.path, row.action, row.reason]), [
    [path.join(ROOT, 'empty-shell'), 'keep', CLEANUP_PLAN_REASONS.categoryDisabled],
    [path.join(ROOT, 'M1'), 'keep', CLEANUP_PLAN_REASONS.categoryDisabled],
    [path.join(ROOT, 'mixed-shell'), 'keep', CLEANUP_PLAN_REASONS.leftoverFile],
    [path.join(ROOT, 'reserved-shell'), 'keep', CLEANUP_PLAN_REASONS.activeReservation],
    [path.join(ROOT, 'empty-disabled'), 'keep', CLEANUP_PLAN_REASONS.categoryDisabled],
  ])
  assert.equal(rows.every((row) => row.missionId === null && row.category === 'leftover' && row.advisories.length === 0), true)
  assert.equal(plan.aggregates.total, plan.decisions.length)
  assert.equal(plan.aggregates.byCategory.leftover, 5)
  assert.equal(Object.values(plan.aggregates.byCategory).reduce((sum, value) => sum + value, 0), plan.aggregates.total)
  assert.equal(plan.aggregates.byAction.keep, plan.decisions.length)
  assert.equal(plan.aggregates.byAction.remove, 0)
  assert.equal(plan.aggregates.byAction.reconcile, 0)
  assert.equal(plan.aggregates.byReason['category-disabled'], 3)
  assert.equal(plan.aggregates.byReason['leftover-file'], 1)
  assert.equal(plan.aggregates.byReason['active-reservation'], 1)
  assert.equal(plan.aggregates.byReason.eligible, 0)
  assert.equal(Object.values(plan.aggregates.byReason).reduce((sum, value) => sum + value, 0), plan.decisions.length)
  // Enabled counterpart turns the three otherwise safe rows executable.
  const enabled = fPlan({ ...input, settings: CODE_DEFAULTS })
  assert.equal(fRows(enabled).filter((row) => row.action === 'remove' && row.reason === 'eligible').length, 3)
  assert.equal(fRows(enabled).find((row) => row.reason === CLEANUP_PLAN_REASONS.leftoverFile)?.action, 'keep')
  assert.equal(fRows(enabled).find((row) => row.reason === CLEANUP_PLAN_REASONS.activeReservation)?.action, 'keep')
})

test('cleanup activity report supports leftover removed/failed rows over the bounded window and never invents reconciled', () => {
  const removed = buildCleanupActivity({ at: T0, text: 'removed leftover', category: 'leftover', path: path.join(ROOT, 'shell'), outcome: 'removed' })
  assert.equal(removed.category, 'leftover')
  assert.equal(removed.outcome, 'removed')
  assert.equal(Object.hasOwn(removed, 'branch'), false)
  assert.equal(Object.hasOwn(removed, 'missionId'), false)
  assert.equal(Object.hasOwn(removed, 'reason'), false)
  const failed = buildCleanupActivity({ at: T0 + 1, text: 'failed leftover', category: 'leftover', path: path.join(ROOT, 'shell'), outcome: 'failed', reason: 'removal-failed', error: 'synthetic busy directory' })
  assert.equal(failed.category, 'leftover')
  assert.equal(failed.outcome, 'failed')
  assert.equal(failed.reason, 'removal-failed')
  assert.equal(failed.error, 'synthetic busy directory')
  const report = cleanupActivityReport([
    buildCleanupActivity({ at: T0 - 1, text: 'worktree removed', category: 'worktree', missionId: 'M0', outcome: 'removed' }),
    removed,
    failed,
  ], { limit: 2 })
  assert.equal(report.truncated, true)
  assert.equal(report.inspected, 3)
  assert.deepEqual(report.events.map((event) => [event.category, event.outcome, event.missionId]), [
    ['leftover', 'removed', undefined],
    ['leftover', 'failed', undefined],
  ])
  assert.deepEqual(report.totals, { removed: 1, reconciled: 0, failed: 1 })
  assert.deepEqual(report.byCategory.leftover, { removed: 1, reconciled: 0, failed: 1 })
  assert.deepEqual(report.byCategory.worktree, { removed: 0, reconciled: 0, failed: 0 })
  assert.deepEqual(Object.keys(report.byCategory).sort(), [...CLEANUP_ACTIVITY_CATEGORIES].sort())
})

/**
 * Load a mutated copy of the pure F rules wired into a data-URL copy of the
 * combined plan, without touching the worktree.
 */
async function loadMutatedPlan(mutate) {
  const fUrl = new URL('../domain/integration/cleanup-leftovers.js', import.meta.url)
  const fSource = fs.readFileSync(fUrl, 'utf8')
  const fMutated = mutate(fSource).replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, fUrl).href}'`)
  assert.notEqual(fMutated, fSource, 'mutation must change the pure F rules source')
  const fModuleUrl = `data:text/javascript;base64,${Buffer.from(fMutated, 'utf8').toString('base64')}`
  const planUrl = new URL('../domain/integration/cleanup-plan.js', import.meta.url)
  const planSource = fs.readFileSync(planUrl, 'utf8')
  const fSpecifier = "from './cleanup-leftovers.js'"
  assert.equal(planSource.split(fSpecifier).length - 1, 1, 'the combined plan imports the F rules exactly once')
  const planMutated = planSource
    .replace(fSpecifier, `from '${fModuleUrl}'`)
    .replace(/from '(\.\.?\/[^']+)'/g, (_match, spec) => `from '${new URL(spec, planUrl).href}'`)
  return import(`data:text/javascript;base64,${Buffer.from(planMutated, 'utf8').toString('base64')}`)
}

test('mutation proof: removing the F link identity guard or the state-reference guard turns a protected shell executable and fails the named expectations', async () => {
  const carrier = stampedCarrier()
  const carrierPath = carrier.worktree.path
  const retargetInput = {
    state: { missions: [carrier], roster: [] },
    entries: [directoryEntry('M1', { children: [childLink(carrierPath, { targetCanonical: FOREIGN })] })],
  }
  const baselineMismatch = fRow(retargetInput)
  assert.equal(baselineMismatch.action, 'keep')
  assert.equal(baselineMismatch.reason, CLEANUP_PLAN_REASONS.leftoverLinkMismatch)
  const mutantIdentity = await loadMutatedPlan((source) => {
    const guard = '  if (pathKey(expected.canonicalPath) !== pathKey(child.targetCanonical)) return reasons.leftoverLinkMismatch'
    assert.equal(source.split(guard).length - 1, 1, 'the link target identity guard is a single load-bearing line')
    return source.replace(guard, '  if (false) return reasons.leftoverLinkMismatch')
  })
  const mutatedIdentity = mutantIdentity.buildCleanupPlan({
    state: retargetInput.state,
    settings: CODE_DEFAULTS,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: {
      registered: { available: true, reason: null, entries: [] },
      leftovers: { available: true, reason: null, entries: retargetInput.entries, registeredTargets: DEFAULT_TARGETS },
    },
  })
  let mismatchCaught = false
  try {
    assert.equal(fRows(mutatedIdentity)[0].reason, CLEANUP_PLAN_REASONS.leftoverLinkMismatch, 'leftover-link-mismatch guard expectation')
  } catch {
    mismatchCaught = true
  }
  assert.equal(mismatchCaught, true, 'removing the link identity guard fails the named mismatch expectation')
  assert.equal(fRows(mutatedIdentity)[0].action, 'remove', 'mutant authorizes unlinking a retargeted link')
  assert.equal(fRows(mutatedIdentity)[0].reason, 'eligible')

  const livePath = path.join(ROOT, 'live-worktree')
  const liveMission = {
    id: 'Mlive', kind: 'build', title: 'live', status: 'active', scope: ['src/**'], deps: [], tasks: [], updatedAt: 1,
    worktree: { path: livePath, branch: 'tower/mlive', baseCommit: READ, createdAt: 1 },
  }
  const refInput = { state: { missions: [liveMission], roster: [] }, entries: [directoryEntry('live-worktree', { path: livePath })] }
  const baselineReference = fRow(refInput)
  assert.equal(baselineReference.action, 'keep')
  assert.equal(baselineReference.reason, CLEANUP_PLAN_REASONS.stateReferenced)
  const mutantReference = await loadMutatedPlan((source) => {
    const guard = '    if (claimsList.some((claim) => isObject(claim) && typeof claim.key === \'string\' && aliasKeyMatches(claim.key, candidateKeys, rootPath, canonical))) {'
    assert.equal(source.split(guard).length - 1, 1, 'the state-reference guard is a single load-bearing condition')
    return source.replace(guard, '    if (false) {')
  })
  const mutatedReference = mutantReference.buildCleanupPlan({
    state: refInput.state,
    settings: CODE_DEFAULTS,
    root: ROOT,
    canonicalRoot: ROOT,
    reservedKeys: [],
    observations: {
      registered: { available: true, reason: null, entries: [] },
      leftovers: { available: true, reason: null, entries: refInput.entries, registeredTargets: DEFAULT_TARGETS },
    },
  })
  let referenceCaught = false
  try {
    assert.equal(fRows(mutatedReference)[0].reason, CLEANUP_PLAN_REASONS.stateReferenced, 'state-referenced guard expectation')
  } catch {
    referenceCaught = true
  }
  assert.equal(referenceCaught, true, 'removing the state-reference guard fails the named state-referenced expectation')
  assert.equal(fRows(mutatedReference)[0].action, 'remove', 'mutant authorizes deleting a live state-referenced directory')
  assert.equal(fRows(mutatedReference)[0].reason, 'eligible')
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
      const info = entry.isSymbolicLink() ? null : fs.lstatSync(full)
      if (entry.isSymbolicLink()) rows.push(`l:${rel}`)
      else if (info != null && info.isDirectory()) {
        rows.push(`d:${rel}`)
        walk(full)
      } else rows.push(`f:${rel}:${info?.size ?? 0}`)
    }
  }
  walk(root)
  return rows
}

function snapshot(tower, repo, root) {
  const statePath = tower.paths.state
  const activityPath = tower.paths.activity
  return {
    state: fs.existsSync(statePath) ? fs.readFileSync(statePath, 'utf8') : null,
    activity: fs.existsSync(activityPath) ? fs.readFileSync(activityPath, 'utf8') : null,
    worktrees: registeredWorktreePaths(repo),
    mainStatus: git(repo, ['status', '--porcelain']),
    tree: treeFacts(root),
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

function makeDirLink(target, linkPath) {
  if (process.platform === 'win32') fs.symlinkSync(target, linkPath, 'junction')
  else fs.symlinkSync(target, linkPath, 'dir')
}

function unlinkLink(linkPath) {
  if (!linkPath) return
  let info = null
  try { info = fs.lstatSync(linkPath) } catch { return }
  if (!info.isSymbolicLink()) return
  if (process.platform === 'win32') {
    spawnSync('cmd.exe', ['/d', '/c', 'rmdir', linkPath], { encoding: 'utf8', windowsHide: true })
    if (fs.existsSync(linkPath)) {
      try { fs.unlinkSync(linkPath) } catch { fs.rmdirSync(linkPath) }
    }
  } else fs.unlinkSync(linkPath)
}

/**
 * Build a real repository/Tower fixture with one stamped carrier mission whose
 * recorded link target is the baseline checkout's node_modules. Additional
 * planned build missions remain available for reservation/live-claim scenarios.
 * @param {string} prefix
 * @param {{ autoCleanup?: any, aliasedRoot?: boolean, titles?: string[], mutateState?: (state: any, context: any) => void }} [options]
 */
async function buildLeftoverFixture(prefix, options = {}) {
  const { tempRoot, repo, head } = seedRepo(prefix)
  const realRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(realRoot)
  const root = options.aliasedRoot ? path.join(tempRoot, 'checkouts-alias') : realRoot
  if (options.aliasedRoot) fs.symlinkSync(realRoot, root, process.platform === 'win32' ? 'junction' : 'dir')
  const baseline = path.join(repo, 'node_modules')
  fs.mkdirSync(baseline, { recursive: true })
  fs.writeFileSync(path.join(baseline, 'sentinel.txt'), 'keep\n')
  writeRepoConfig(repo, {
    worktrees: {
      root,
      ...(options.autoCleanup ? { autoCleanup: options.autoCleanup } : {}),
    },
  })
  const tower = await Tower.open(repo)
  await tower.init({})
  const titles = options.titles ?? ['carrier', 'held']
  const planned = await tower.plan({
    missions: titles.map((title) => ({ title: `Mission ${title}`, kind: 'build', scope: ['src/**'] })),
  })
  /** @type {Record<string, any>} */
  const missionByTitle = {}
  for (const title of titles) {
    const mission = planned.missions.find((entry) => entry.title === `Mission ${title}`)
    assert.ok(mission, `planned mission for ${title}`)
    missionByTitle[title] = mission
  }
  const carrier = missionByTitle.carrier
  assert.ok(carrier, 'carrier mission is planned')
  const carrierPath = path.join(root, carrier.id)
  editState(tower, (state) => {
    state.towerAgentId = 'tower-agent'
    const mission = state.missions.find((entry) => entry.id === carrier.id)
    mission.status = 'merged'
    mission.updatedAt = T0
    mission.mergedCommit = head
    mission.mergedAt = T0
    mission.worktree = {
      path: carrierPath,
      branch: `tower/${carrier.id.toLowerCase()}`,
      baseCommit: head,
      createdAt: T0,
      nodeModulesLink: { target: baseline, path: path.join(carrierPath, 'node_modules'), createdAt: T0 },
    }
    mission.worktreeRemovedAt = T0
    if (options.mutateState) options.mutateState(state, { carrier, carrierPath, missionByTitle, head, baseline, tempRoot, root, realRoot })
  })
  await tower.load()
  assert.equal(teardownWorktreeRoot(tower), path.resolve(root))
  return { tempRoot, repo, tower, head, root: path.resolve(root), realRoot, baseline, carrier, carrierPath, missionByTitle, planned }
}

/** @param {any} state @param {any} ctx @param {string} title @param {string} shell @param {string} target @param {string} [linkPath] */
function registerStampedShell(state, ctx, title, shell, target, linkPath = path.join(shell, 'node_modules')) {
  const mission = state.missions.find((entry) => entry.id === ctx.missionByTitle[title].id)
  assert.ok(mission, `mission ${title}`)
  mission.status = 'merged'
  mission.updatedAt = T0
  mission.mergedCommit = ctx.head
  mission.mergedAt = T0
  mission.worktree = {
    path: shell,
    branch: `tower/${mission.id.toLowerCase()}`,
    baseCommit: ctx.head,
    createdAt: T0,
    nodeModulesLink: { target, path: linkPath, createdAt: T0 },
  }
  mission.worktreeRemovedAt = T0
}

test('real repo category F success: empty and registered link-only shells removed with one leftover removed activity each and zero state change; mixed/unregistered/changed/dangling/state-referenced/reserved/Git-registered shells and the baseline target survive; report is read-only', async () => {
  const fixture = await buildLeftoverFixture('dsh-tower-leftover-success-', {
    titles: ['carrier', 'retargeted', 'dangling', 'live', 'held'],
    mutateState: (state, ctx) => {
      registerStampedShell(state, ctx, 'retargeted', path.join(ctx.root, 'retargeted-shell'), ctx.baseline)
      registerStampedShell(state, ctx, 'dangling', path.join(ctx.root, 'dangling-shell'), ctx.baseline)
      const live = state.missions.find((entry) => entry.id === ctx.missionByTitle.live.id)
      live.status = 'active'
      live.updatedAt = T0
      live.worktree = { path: path.join(ctx.root, live.id), branch: `tower/${live.id.toLowerCase()}`, baseCommit: ctx.head, createdAt: T0 }
    },
  })
  const { tower, repo, root, tempRoot, baseline, carrierPath, missionByTitle, head } = fixture
  const carrierShell = carrierPath
  const carrierLink = path.join(carrierShell, 'node_modules')
  const emptyShell = path.join(root, 'empty-shell')
  const mixedShell = path.join(root, 'mixed-shell')
  const unregisteredShell = path.join(root, 'unregistered-shell')
  const unregisteredLink = path.join(unregisteredShell, 'node_modules')
  const retargetedShell = path.join(root, 'retargeted-shell')
  const retargetedLink = path.join(retargetedShell, 'node_modules')
  const danglingShell = path.join(root, 'dangling-shell')
  const danglingLink = path.join(danglingShell, 'node_modules')
  const livePath = path.join(root, missionByTitle.live.id)
  const heldPath = path.join(root, missionByTitle.held.id)
  const orphanPath = path.join(root, 'orphan-unrecorded')
  const rootFile = path.join(root, 'root-note.txt')
  const foreignTarget = path.join(tempRoot, 'foreign-node_modules')
  const vanishedTarget = path.join(tempRoot, 'vanished-node_modules')
  const createdLinks = [carrierLink, unregisteredLink, retargetedLink, danglingLink]
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
  try {
    fs.mkdirSync(carrierShell)
    makeDirLink(baseline, carrierLink)
    fs.mkdirSync(emptyShell)
    fs.mkdirSync(mixedShell)
    fs.writeFileSync(path.join(mixedShell, 'notes.txt'), 'not Tower content\n')
    fs.mkdirSync(unregisteredShell)
    makeDirLink(baseline, unregisteredLink)
    fs.mkdirSync(foreignTarget)
    fs.writeFileSync(path.join(foreignTarget, 'foreign-sentinel.txt'), 'foreign keep\n')
    fs.mkdirSync(retargetedShell)
    makeDirLink(foreignTarget, retargetedLink)
    fs.mkdirSync(danglingShell)
    fs.mkdirSync(vanishedTarget)
    makeDirLink(vanishedTarget, danglingLink)
    fs.rmdirSync(vanishedTarget)
    fs.mkdirSync(livePath)
    fs.mkdirSync(heldPath)
    git(repo, ['worktree', 'add', '--detach', orphanPath, head])
    fs.writeFileSync(rootFile, 'ordinary root file\n')

    const stateBefore = readState(tower)
    const stateBytesBefore = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBefore = readActivity(tower)
    const beforeViewSnapshot = snapshot(tower, repo, root)
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(snapshot(tower, repo, root), beforeViewSnapshot, 'read-only F preview mutates no state/activity/Git/root bytes')
    const again = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(again, view, 'repeated F report is identical')
    assert.deepEqual(view.settings, CODE_DEFAULTS)
    assert.equal(view.advisory.available, true)
    assert.equal(view.advisory.count, 1)
    assert.equal(path.resolve(view.advisory.items[0].path), path.resolve(orphanPath), 'E advisory sees registered orphan only')
    const beforeF = fRows(view.plan)
    const rowFor = (/** @type {string} */ targetPath) => beforeF.find((row) => row.path !== null && pathKeyOf(row.path) === keyOf(targetPath))
    assert.deepEqual([rowFor(carrierShell)?.action, rowFor(carrierShell)?.reason], ['remove', 'eligible'], 'registered identity-matching link-only shell is removable')
    assert.deepEqual([rowFor(emptyShell)?.action, rowFor(emptyShell)?.reason], ['remove', 'eligible'])
    assert.deepEqual([rowFor(mixedShell)?.action, rowFor(mixedShell)?.reason], ['keep', 'leftover-file'])
    assert.deepEqual([rowFor(unregisteredShell)?.action, rowFor(unregisteredShell)?.reason], ['keep', 'leftover-unregistered-link'])
    assert.deepEqual([rowFor(retargetedShell)?.action, rowFor(retargetedShell)?.reason], ['keep', 'leftover-link-mismatch'])
    assert.deepEqual([rowFor(danglingShell)?.action, rowFor(danglingShell)?.reason], ['keep', 'leftover-link-unresolvable'])
    assert.deepEqual([rowFor(livePath)?.action, rowFor(livePath)?.reason], ['keep', 'state-referenced'])
    assert.deepEqual([rowFor(heldPath)?.action, rowFor(heldPath)?.reason], ['keep', 'active-reservation'])
    assert.deepEqual([rowFor(orphanPath)?.action, rowFor(orphanPath)?.reason], ['keep', 'registered-worktree'])
    assert.equal(rowFor(rootFile), undefined, 'regular files directly under root are out of scope and get no F row')
    assert.equal(beforeF.every((row) => row.missionId === null), true)
    assert.equal(view.plan.aggregates.byCategory.leftover, beforeF.length)
    assert.equal(view.plan.aggregates.byReason.eligible, 2)
    assert.equal(view.plan.aggregates.byReason['leftover-file'], 1)
    assert.equal(view.plan.aggregates.byReason['leftover-unregistered-link'], 1)
    assert.equal(view.plan.aggregates.byReason['leftover-link-mismatch'], 1)
    assert.equal(view.plan.aggregates.byReason['leftover-link-unresolvable'], 1)
    assert.equal(view.plan.aggregates.byReason['state-referenced'], 1)
    assert.equal(view.plan.aggregates.byReason['active-reservation'], 1)
    assert.equal(view.plan.aggregates.byReason['registered-worktree'], 1)
    assert.equal(view.plan.decisions.some((/** @type {any} */ decision) => decision.category === 'E'), false)
    assert.equal(view.plan.readOnly, true)
    assert.equal(view.activity.available, true)
    assert.deepEqual(view.activity.events.filter((/** @type {any} */ event) => event.type === 'cleanup'), [])

    runtime.attach(tower)
    assert.equal(runtime.status(tower).pending, true)
    await clock.advance(249)
    assert.equal(fs.existsSync(carrierShell), true, 'nothing is removed before the 250 ms debounce window elapses')
    assert.equal(fs.existsSync(emptyShell), true)
    await clock.advance(1)
    await runtime.drain(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 1, 'F success writes no state, so no queued rerun or timer is armed')
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))

    assert.equal(fs.existsSync(carrierShell), false, 'link-only shell directory is removed')
    assert.equal(fs.existsSync(carrierLink), false, 'registered link entry is removed with the shell')
    assert.equal(fs.existsSync(emptyShell), false, 'truly empty shell is removed')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n', 'baseline target and its contents survive')
    assert.equal(fs.existsSync(path.join(mixedShell, 'notes.txt')), true, 'mixed real file keeps shell intact')
    assert.equal(fs.lstatSync(unregisteredLink).isSymbolicLink(), true, 'unregistered link is not followed or unlinked')
    assert.equal(fs.lstatSync(retargetedLink).isSymbolicLink(), true, 'retargeted link is kept')
    assert.equal(fs.readFileSync(path.join(foreignTarget, 'foreign-sentinel.txt'), 'utf8'), 'foreign keep\n', 'foreign link target untouched')
    assert.equal(fs.lstatSync(danglingLink).isSymbolicLink(), true, 'dangling link is kept')
    assert.equal(fs.existsSync(livePath), true, 'state-referenced live directory is kept')
    assert.equal(fs.existsSync(heldPath), true, 'provision-reserved path is kept')
    assert.equal(fs.existsSync(orphanPath), true, 'unrecorded registered-worktree E orphan is never removed by F')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(orphanPath)), true, 'E registration survives')
    assert.equal(fs.readFileSync(rootFile, 'utf8'), 'ordinary root file\n')

    const stateAfter = readState(tower)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytesBefore, 'F success, keeps and no-op rerun write zero state bytes or revision')
    assert.deepEqual(stateAfter, stateBefore)
    const newActivity = readActivity(tower).slice(activityBefore.length)
    const cleanupRows = newActivity.filter((row) => row.type === 'cleanup')
    assert.equal(cleanupRows.length, 2, 'exactly one removed activity per real leftover deletion; no activity for keeps')
    assert.deepEqual(new Set(cleanupRows.map((row) => row.category)), new Set(['leftover']))
    assert.deepEqual(new Set(cleanupRows.map((row) => row.outcome)), new Set(['removed']))
    assert.deepEqual(new Set(cleanupRows.map((row) => path.resolve(row.path))), new Set([path.resolve(carrierShell), path.resolve(emptyShell)]))
    for (const row of cleanupRows) {
      assert.equal(row.at, T0 + 250, 'injected fake clock timestamp')
      assert.equal(row.missionId, undefined, 'F activity carries no mission identity')
      assert.equal(row.reason, undefined, 'removed rows omit failure reason')
      assert.equal(row.error, undefined)
      assert.equal(row.branch, undefined)
      assert.equal(typeof row.text, 'string')
    }
    assert.equal(cleanupRows.find((row) => path.resolve(row.path) === path.resolve(carrierShell)).text.includes('dependency link'), true, 'link-only row states links were unlinked')

    const afterSnapshot = snapshot(tower, repo, root)
    const afterView = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.deepEqual(snapshot(tower, repo, root), afterSnapshot, 'post-run report remains read-only')
    const afterF = fRows(afterView.plan)
    assert.equal(afterF.some((row) => row.action === 'remove' || row.reason === 'eligible'), false, 'remaining F rows are all kept')
    assert.equal(afterF.length, beforeF.length - 2, 'remaining directory shells are still reported')
    assert.equal(afterView.plan.aggregates.byReason['leftover-file'], 1)
    assert.equal(afterView.plan.aggregates.byReason['leftover-link-mismatch'], 1)
    assert.equal(afterView.plan.aggregates.byReason['registered-worktree'], 1)
    assert.equal(afterView.activity.available, true)
    assert.equal(afterView.activity.truncated, false)
    assert.equal(afterView.activity.events.length, 2)
    assert.equal(afterView.activity.events.every((event) => event.category === 'leftover' && event.outcome === 'removed'), true)
    assert.deepEqual(afterView.activity.totals, { removed: 2, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory.leftover, { removed: 2, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory.worktree, { removed: 0, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory.sandbox, { removed: 0, reconciled: 0, failed: 0 })
    assert.deepEqual(afterView.activity.byCategory['review-checkout'], { removed: 0, reconciled: 0, failed: 0 })
    for (const row of afterView.activity.events) assert.equal(row.missionId, undefined)
    assert.equal(JSON.stringify(view).includes('"executable"'), false)
    assert.equal(JSON.stringify(view).includes('"removable"'), false)
    // Re-running an ordinary tick with no pending window removes/reports nothing more.
    const afterBytes = fs.readFileSync(tower.paths.state, 'utf8')
    const activityCount = readActivity(tower).length
    await runtime.tick(tower)
    await clock.advance(5000)
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), afterBytes)
    assert.equal(readActivity(tower).length, activityCount)
  } finally {
    runtime.dispose()
    for (const link of createdLinks) unlinkLink(link)
    try { git(repo, ['worktree', 'remove', '--force', orphanPath]) } catch { /* fixture cleanup */ }
    removeTemp(tempRoot)
  }
})

test('real repo category F disabled precedence: includeLeftovers:false reports category-disabled only for otherwise safe F rows and never touches the shell; master off reports auto-cleanup-disabled while real safety reasons remain; neither runs deletions, state writes or activity', async () => {
  for (const scenario of [
    { label: 'category', autoCleanup: { includeLeftovers: false }, eligibleReason: CLEANUP_PLAN_REASONS.categoryDisabled },
    { label: 'master', autoCleanup: { enabled: false }, eligibleReason: CLEANUP_PLAN_REASONS.autoCleanupDisabled },
  ]) {
    const fixture = await buildLeftoverFixture(`dsh-tower-leftover-disabled-${scenario.label}-`, {
      autoCleanup: scenario.autoCleanup,
      titles: ['carrier', 'held', 'live'],
      mutateState: (state, ctx) => {
        const live = state.missions.find((entry) => entry.id === ctx.missionByTitle.live.id)
        live.status = 'active'
        live.updatedAt = T0
        live.worktree = { path: path.join(ctx.root, live.id), branch: `tower/${live.id.toLowerCase()}`, baseCommit: ctx.head, createdAt: T0 }
      },
    })
    const { tower, repo, root, tempRoot, baseline, carrierPath, missionByTitle } = fixture
    const carrierShell = carrierPath
    const carrierLink = path.join(carrierShell, 'node_modules')
    const emptyShell = path.join(root, 'empty-shell')
    const mixedShell = path.join(root, 'mixed-shell')
    const heldPath = path.join(root, missionByTitle.held.id)
    const clock = fakeTimers()
    const { warnings, log } = logCapture()
    const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
    try {
      fs.mkdirSync(carrierShell)
      makeDirLink(baseline, carrierLink)
      fs.mkdirSync(emptyShell)
      fs.mkdirSync(mixedShell)
      fs.writeFileSync(path.join(mixedShell, 'notes.txt'), 'keep\n')
      fs.mkdirSync(heldPath)
      const stateBefore = fs.readFileSync(tower.paths.state, 'utf8')
      const activityBefore = readActivity(tower).length
      const beforeSnapshot = snapshot(tower, repo, root)
      const view = await runCleanupView({}, {}, { openTower: async () => tower })
      assert.deepEqual(snapshot(tower, repo, root), beforeSnapshot, `${scenario.label}: report is read-only`)
      assert.deepEqual(view.settings, { ...CODE_DEFAULTS, ...scenario.autoCleanup })
      const rows = fRows(view.plan)
      const byPath = (/** @type {string} */ target) => rows.find((row) => row.path !== null && keyOf(row.path) === keyOf(target))
      assert.deepEqual([byPath(carrierShell)?.action, byPath(carrierShell)?.reason], ['keep', scenario.eligibleReason], `${scenario.label}: link-only shape would be safe but is disabled`)
      assert.deepEqual([byPath(emptyShell)?.action, byPath(emptyShell)?.reason], ['keep', scenario.eligibleReason], `${scenario.label}: empty shape would be safe but is disabled`)
      assert.deepEqual([byPath(mixedShell)?.action, byPath(mixedShell)?.reason], ['keep', 'leftover-file'], `${scenario.label}: real danger reason remains visible`)
      assert.deepEqual([byPath(heldPath)?.action, byPath(heldPath)?.reason], ['keep', 'active-reservation'], `${scenario.label}: reservation reason is never masked as disabled`)
      assert.equal(view.inventory.worktrees.count, 1, 'inventory stays independent of master/category switches')
      assert.equal(view.activity.available, true)
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      assert.equal(runtime.status(tower).rounds, 1)
      assert.equal(runtime.running, false)
      assert.equal(runtime.again, false)
      assert.equal(clock.pendingCount(), 0)
      assert.equal(warnings.length, 0, warnings.join('\n'))
      assert.equal(fs.existsSync(carrierShell), true, `${scenario.label}: disabled link-only shell survives`)
      assert.equal(fs.lstatSync(carrierLink).isSymbolicLink(), true, `${scenario.label}: link survives disabled cleanup`)
      assert.equal(fs.existsSync(emptyShell), true, `${scenario.label}: disabled empty shell survives`)
      assert.equal(fs.readFileSync(path.join(mixedShell, 'notes.txt'), 'utf8'), 'keep\n')
      assert.equal(fs.existsSync(heldPath), true)
      assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBefore, `${scenario.label}: disabled cleanup writes no state`)
      assert.equal(readActivity(tower).length, activityBefore, `${scenario.label}: disabled cleanup appends no activity`)
      const afterView = await runCleanupView({}, {}, { openTower: async () => tower })
      assert.deepEqual(afterView.plan, view.plan, `${scenario.label}: plan stays disabled and unchanged`)
      assert.deepEqual(afterView.activity.events, [], `${scenario.label}: no actual cleanup events`)
    } finally {
      runtime.dispose()
      unlinkLink(carrierLink)
      removeTemp(tempRoot)
    }
  }
})

test('real repo category F failure and later recovery: a registered link is unlinked then rmdir fails, only one truthful failed leftover row is logged with no state write/no self-trigger, a sibling empty shell still succeeds, and a later ordinary commit reclassifies the now-empty shell and removes it once', async () => {
  const fixture = await buildLeftoverFixture('dsh-tower-leftover-failure-', { titles: ['carrier'] })
  const { tower, repo, root, tempRoot, baseline, carrierPath } = fixture
  const carrierShell = carrierPath
  const carrierLink = path.join(carrierShell, 'node_modules')
  const siblingEmpty = path.join(root, 'empty-shell')
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
  try {
    fs.mkdirSync(carrierShell)
    makeDirLink(baseline, carrierLink)
    fs.mkdirSync(siblingEmpty)
    const realStore = tower.deps.store
    const realRmdir = realStore.rmdir.bind(realStore)
    let failRemaining = 1
    tower.deps.store = Object.assign({}, realStore, {
      rmdir: async (dir) => {
        if (failRemaining > 0 && path.resolve(dir) === path.resolve(carrierShell)) {
          failRemaining -= 1
          const error = new Error('synthetic EBUSY removing emptied leftover shell')
          error.code = 'EBUSY'
          throw error
        }
        return realRmdir(dir)
      },
    })
    const stateBytesBefore = fs.readFileSync(tower.paths.state, 'utf8')
    const activityBefore = readActivity(tower).length
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(runtime.status(tower).rounds, 1, 'failed F attempt writes no state, so its state hook cannot self-trigger a rerun')
    assert.equal(clock.pendingCount(), 0, 'failure arms no retry timer')
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), stateBytesBefore, 'failed/partial F attempt writes no mission or roster state')
    assert.equal(fs.existsSync(carrierShell), true, 'shell remains after partial unlink + rmdir failure')
    assert.equal(fs.existsSync(carrierLink), false, 'the validated registered link was truthfully unlinked before rmdir failed')
    assert.deepEqual(fs.readdirSync(carrierShell), [], 'the partial shell is now genuinely empty')
    assert.equal(fs.existsSync(siblingEmpty), false, 'other eligible F candidates continue and succeed in the same round')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n', 'baseline target survives partial failure')
    let newRows = readActivity(tower).slice(activityBefore).filter((row) => row.type === 'cleanup')
    assert.equal(newRows.length, 2, 'one failed row for the partial attempt and one removed row for the sibling success')
    const failedRow = newRows.find((row) => row.outcome === 'failed')
    const siblingRow = newRows.find((row) => row.outcome === 'removed')
    assert.equal(failedRow.category, 'leftover')
    assert.equal(failedRow.reason, 'removal-failed')
    assert.equal(typeof failedRow.error, 'string')
    assert.equal(failedRow.error.includes('synthetic EBUSY'), true)
    assert.equal(failedRow.missionId, undefined)
    assert.equal(path.resolve(failedRow.path), path.resolve(carrierShell))
    assert.equal(failedRow.at, T0 + 250)
    assert.equal(siblingRow.category, 'leftover')
    assert.equal(siblingRow.missionId, undefined)
    assert.equal(path.resolve(siblingRow.path), path.resolve(siblingEmpty))

    // Later normal trigger: an ordinary state commit (not F) arms the runtime;
    // the now-empty shell is reclassified as truly empty and removed once.
    await commitOrdinaryState(tower, T0 + 1)
    assert.equal(clock.pendingCount(), 1, 'ordinary state commit arms the normal debounce window')
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(runtime.status(tower).rounds, 2)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(fs.existsSync(carrierShell), false, 'partially unlinked shell is recovered by a later normal trigger')
    const stateAfter = readState(tower)
    assert.equal(stateAfter.revision, JSON.parse(stateBytesBefore).revision + 1, 'only the ordinary trigger commit bumped revision; F itself wrote no state')
    const carrierRecord = stateAfter.missions.find((entry) => entry.id === fixture.carrier.id)
    assert.equal(carrierRecord.worktreeRemovedAt, JSON.parse(stateBytesBefore).missions.find((entry) => entry.id === fixture.carrier.id).worktreeRemovedAt)
    assert.deepEqual(carrierRecord.worktree.nodeModulesLink, JSON.parse(stateBytesBefore).missions.find((entry) => entry.id === fixture.carrier.id).worktree.nodeModulesLink, 'F success/failure/retry never mutates recorded link or mission state')
    newRows = readActivity(tower).slice(activityBefore).filter((row) => row.type === 'cleanup')
    assert.equal(newRows.length, 3)
    const recoveredRow = newRows[2]
    assert.equal(recoveredRow.category, 'leftover')
    assert.equal(recoveredRow.outcome, 'removed')
    assert.equal(recoveredRow.missionId, undefined)
    assert.equal(path.resolve(recoveredRow.path), path.resolve(carrierShell))
    assert.equal(recoveredRow.at, T0 + 500, 'injected fake clock timestamp for the later ordinary trigger')
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    assert.equal(fRows(view.plan).some((row) => row.path !== null && keyOf(row.path) === keyOf(carrierShell)), false, 'recovered shell no longer appears in F plan')
    assert.deepEqual(view.activity.byCategory.leftover, { removed: 2, reconciled: 0, failed: 1 })
    assert.deepEqual(view.activity.totals, { removed: 2, reconciled: 0, failed: 1 })
  } finally {
    runtime.dispose()
    unlinkLink(carrierLink)
    removeTemp(tempRoot)
  }
})

test('real repo category F concurrent registration/reservation: paths that become Git-registered or gain a new in-flight reservation after the initial shortlist are kept by fresh under-lock revalidation with zero deletion, activity or state write by F', async () => {
  const fixture = await buildLeftoverFixture('dsh-tower-leftover-race-', {
    titles: ['carrier', 'reserved-late', 'registered-late'],
    mutateState: (state, ctx) => {
      for (const title of ['reserved-late', 'registered-late']) {
        const mission = state.missions.find((entry) => entry.id === ctx.missionByTitle[title].id)
        mission.status = 'completed'
        mission.updatedAt = T0
      }
    },
  })
  const { tower, repo, root, tempRoot, baseline, missionByTitle, head } = fixture
  const reservedId = missionByTitle['reserved-late'].id
  const registeredId = missionByTitle['registered-late'].id
  const reservedPath = path.join(root, reservedId)
  const registeredPath = path.join(root, registeredId)
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
  try {
    fs.mkdirSync(reservedPath)
    fs.mkdirSync(registeredPath)
    const realStore = tower.deps.store
    const realWithGitLock = realStore.withGitLock.bind(realStore)
    let injected = 0
    tower.deps.store = Object.assign({}, realStore, {
      withGitLock: async (paths, fn, options) => {
        if (injected === 0 && options?.tool === 'auto-cleanup' && options?.phase === 'auto-cleanup') {
          injected += 1
          // Competing state writer records a new in-flight provision after the
          // shortlist but before the Git-authority revalidation.
          const disk = readState(tower)
          const late = disk.missions.find((entry) => entry.id === reservedId)
          late.status = 'active'
          late.updatedAt = T0 + 1
          disk.revision += 1
          disk.updatedAt = T0 + 1
          validateState(disk, tower.paths.state)
          fs.writeFileSync(tower.paths.state, `${JSON.stringify(disk, null, 2)}\n`)
          // A competing Git operation registers the other candidate as a real worktree.
          fs.rmdirSync(registeredPath)
          git(repo, ['worktree', 'add', '--detach', registeredPath, head])
        }
        return realWithGitLock(paths, fn, options)
      },
    })
    const injectedStateBytes = await (async () => {
      // The wrapper writes the competing state on first lock entry only.
      runtime.attach(tower)
      await clock.advance(250)
      await runtime.drain(tower)
      return fs.readFileSync(tower.paths.state, 'utf8')
    })()
    assert.equal(injected, 1, 'the new reservation/registration landed after the shortlist before under-lock revalidation')
    assert.equal(runtime.status(tower).rounds, 1)
    assert.equal(runtime.running, false)
    assert.equal(runtime.again, false)
    assert.equal(clock.pendingCount(), 0, 'kept F candidates write nothing and never self-trigger')
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(fs.existsSync(reservedPath), true, 'newly reserved directory is not deleted')
    assert.deepEqual(fs.readdirSync(reservedPath), [], 'newly reserved directory contents untouched')
    assert.equal(fs.existsSync(registeredPath), true, 'newly registered worktree directory is not deleted')
    assert.equal(registeredWorktreePaths(repo).includes(path.resolve(registeredPath)), true, 'new registration survives')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n')
    const after = JSON.parse(injectedStateBytes)
    assert.equal(after.missions.find((entry) => entry.id === reservedId).status, 'active', 'competing reservation is preserved')
    assert.equal(after.missions.find((entry) => entry.id === registeredId).status, 'completed', 'F writes no mission status')
    assert.equal(readState(tower).revision, after.revision, 'F performed no state write after the injected competing state')
    assert.equal(readActivity(tower).filter((row) => row.type === 'cleanup').length, 0, 'kept F rows append no activity')
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    const rows = fRows(view.plan)
    assert.equal(rows.find((row) => row.path !== null && keyOf(row.path) === keyOf(reservedPath))?.reason, CLEANUP_PLAN_REASONS.activeReservation)
    assert.equal(rows.find((row) => row.path !== null && keyOf(row.path) === keyOf(registeredPath))?.reason, CLEANUP_PLAN_REASONS.registeredWorktree)
    assert.equal(view.plan.aggregates.byReason.eligible, 0)
    assert.deepEqual(view.activity.events, [])
  } finally {
    runtime.dispose()
    try { git(repo, ['worktree', 'remove', '--force', registeredPath]) } catch { /* fixture cleanup */ }
    removeTemp(tempRoot)
  }
})

test('real repo category F aliased root: a registered link-only shell recorded under the configured alias is removed through its validated canonical target, logged once with the configured path spelling and leaves the baseline target untouched', async () => {
  const fixture = await buildLeftoverFixture('dsh-tower-leftover-alias-', { aliasedRoot: true, titles: ['carrier'] })
  const { tower, root, tempRoot, baseline, carrierPath, carrier } = fixture
  const carrierShell = carrierPath
  const carrierLink = path.join(carrierShell, 'node_modules')
  const clock = fakeTimers()
  const { warnings, log } = logCapture()
  const runtime = createCleanupRuntime(null, { now: clock.now, timers: clock.bag, log })
  try {
    assert.notEqual(path.resolve(root), path.resolve(fixture.realRoot), 'configured root is an alias of the canonical real root')
    fs.mkdirSync(carrierShell)
    makeDirLink(baseline, carrierLink)
    const carrierMission = readState(tower).missions.find((entry) => entry.id === carrier.id)
    assert.equal(path.resolve(carrierMission.worktree.nodeModulesLink.path), path.resolve(carrierLink), 'recorded link path uses the configured alias spelling')
    const view = await runCleanupView({}, {}, { openTower: async () => tower })
    const row = fRows(view.plan).find((entry) => entry.path !== null && keyOf(entry.path) === keyOf(carrierShell))
    assert.equal(row?.action, 'remove', 'aliased root candidate is recognized as the direct child of the canonical root')
    assert.equal(row?.reason, 'eligible')
    const activityBefore = readActivity(tower).length
    runtime.attach(tower)
    await clock.advance(250)
    await runtime.drain(tower)
    assert.equal(runtime.status(tower).rounds, 1)
    assert.equal(clock.pendingCount(), 0)
    assert.equal(warnings.length, 0, warnings.join('\n'))
    assert.equal(fs.existsSync(path.join(fixture.realRoot, carrier.id)), false, 'canonical real shell removed even though root/link were recorded with the alias')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n')
    const newRows = readActivity(tower).slice(activityBefore).filter((entry) => entry.type === 'cleanup')
    assert.equal(newRows.length, 1)
    assert.equal(newRows[0].category, 'leftover')
    assert.equal(newRows[0].outcome, 'removed')
    assert.equal(path.resolve(newRows[0].path), path.resolve(carrierShell), 'activity path keeps the configured direct-child spelling')
  } finally {
    runtime.dispose()
    unlinkLink(carrierLink)
    removeTemp(tempRoot)
  }
})

/** @param {string} value */
function pathKeyOf(value) {
  return keyOf(value)
}
