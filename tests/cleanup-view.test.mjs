import './helpers/ptc-stub.mjs'
// #406: read-only cleanup baseline — effective settings, state-only residual
// inventory, category-E unrecorded-worktree advisory, explicit unavailable
// evidence, and the no-mutation contract. Run with:
//   node --test tests/cleanup-view.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
// The production surface is registered through the real host/tool-registry
// entry (tower_script only); no legacy bridge is used here. The internal
// tower_inspect projection handler is read from runtimeState only to exercise
// its endpoint-level filters directly, while every production reachability
// assertion below goes through the real tower_script -> repo.cleanup path.
import { registerTowerTools } from '../host/tool-registry.js'
import { Tower } from '../host/tower.js'
import { configureRuntime, repoConfigPath } from '../host/config.js'
import { runtimeState, towerDeps } from '../host/tool-runtime.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import { sandboxPath, worktreePath } from '../domain/integration/provision.js'
import { ToolInputs } from '../domain/contracts/tool-inputs/index.js'
import {
  CLEANUP_PLAN_ACTIONS,
  CLEANUP_PLAN_ADVISORY_VALUES,
  CLEANUP_PLAN_CATEGORY,
  CLEANUP_PLAN_CATEGORIES,
  CLEANUP_PLAN_REASON_VALUES,
  CLEANUP_PLAN_REASONS,
} from '../domain/integration/cleanup-plan.js'
import { SCHEMAS } from '../domain/contracts/outputs.js'
import { INSPECT_VIEWS } from '../domain/vocabulary.js'
import {
  CLEANUP_ADVISORY_CATEGORY,
  CLEANUP_ADVISORY_UNAVAILABLE_REASON,
  UNLINKED_REVIEW_CHECKOUT,
  UNRECORDED_WORKTREE_REASON,
  cleanupAdvisoryFailureReason,
  cleanupInventory,
  cleanupSettings,
  runCleanupView,
  unrecordedWorktreeItems,
} from '../tools/views/cleanup.js'
import { validateJsonSchema } from './schema-validator.mjs'

const CODE_DEFAULTS = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})
const STATUSES = Object.freeze(['planned', 'active', 'completed', 'blocked', 'paused', 'merged', 'abandoned'])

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
  const subagents = { list: () => ['spawn'], listDescendants: async () => [], sendMessage: async () => {} }
  const agentPresets = { list: async () => [] }
  const services = { subagents, agentPresets }
  /** @type {any} */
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
  // Real production registration: the map contains tower_script (and optional
  // tower_reload), never the internal tower_inspect handler as a direct tool.
  // R450/F340-1: default production wiring with no never-firing timer masking.
  // Pure cleanup/status/facade reads must not arm the cleanup runtime at all,
  // which is what keeps these zero-mutation snapshots stable over real timers.
  registerTowerTools(ctx)
  return { ctx, tools, disposers }
}

function execFor(repo, extra = {}) {
  return {
    agent: { id: 'tower-agent', session: { header: { cwd: repo } } },
    ...extra,
  }
}

function callInspect(tools, repo, extra = {}) {
  // Endpoint-level tests call the collected internal projection directly (the
  // same handler the facade dispatcher invokes for repo.cleanup -> view cleanup).
  // It is intentionally not a registered direct production tool.
  const definition = runtimeState.facadeHandlers.get('tower_inspect')
  assert.ok(definition && typeof definition.execute === 'function', 'internal tower_inspect projection handler is collected for facade repo.cleanup')
  // The facade dispatcher passes the resolved repository root under this private
  // symbol after validating the session cwd; mirror that internal call shape.
  const args = { view: 'cleanup' }
  args[RESOLVED_REPO_ROOT] = repo
  return definition.execute(args, execFor(repo, extra))
}

/** @param {Map<string, any>} tools @param {string} repo @param {string} code @param {string} agentId @param {string} [agentPreset] */
async function runFacade(tools, repo, code, agentId = 'tower-agent', agentPreset = undefined) {
  const tool = tools.get('tower_script')
  assert.ok(tool, 'the real production tower_script tool is registered')
  const header = agentPreset === undefined ? { cwd: repo } : { cwd: repo, agentPreset }
  return tool.execute({ code }, { agent: { id: agentId, session: { header } }, signal: new AbortController().signal })
}

/** @param {string} file */
function fileFacts(file) {
  if (!fs.existsSync(file)) return { exists: false }
  const stat = fs.statSync(file)
  return {
    exists: true,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256: crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  }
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
        rows.push(`f:${rel}:${fs.statSync(full).size}`)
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
    dshTower: treeFacts(path.join(repo, '.git', 'dsh-tower')),
    worktreeList: git(repo, ['worktree', 'list', '--porcelain']),
    mainStatus: git(repo, ['status', '--porcelain']),
    checkoutRoot: treeFacts(checkoutRoot),
    tempRootEntries: fs.readdirSync(tempRoot).sort(),
  }
}

function assertCounts(group, expectedCount, expectedGroups) {
  assert.equal(group.count, expectedCount)
  const expected = {}
  for (const status of STATUSES) expected[status] = 0
  if (Object.hasOwn(expectedGroups, UNLINKED_REVIEW_CHECKOUT)) expected[UNLINKED_REVIEW_CHECKOUT] = 0
  Object.assign(expected, expectedGroups)
  assert.deepEqual(group.byStatus, expected)
  assert.equal(
    group.byStatus && Object.values(group.byStatus).reduce((sum, value) => sum + value, 0),
    group.count,
    'count always equals the sum of status groups',
  )
}

/**
 * Build one real temporary Git repository with recorded worktrees, sandboxes,
 * review checkouts, reserved paths, outside-root registrations, unrecorded
 * category-E registrations and non-registered directories under the root.
 */
async function buildRichFixture() {
  const { tempRoot, repo, head } = seedRepo('dsh-tower-cleanup-view-')
  const checkoutRoot = path.join(tempRoot, 'checkouts')
  fs.mkdirSync(checkoutRoot)
  writeRepoConfig(repo, { worktrees: { root: checkoutRoot } })
  const tower = await Tower.open(repo)
  await tower.init({})
  const planned = await tower.plan({
    missions: [
      { title: 'Merged build', kind: 'build', scope: ['src/**'] },
      { title: 'Completed build', kind: 'build', scope: ['src/**'] },
      { title: 'Abandoned build', kind: 'build', scope: ['src/**'] },
      { title: 'Removed build', kind: 'build', scope: ['src/**'] },
      { title: 'Completed survey', kind: 'survey' },
      { title: 'Abandoned survey', kind: 'survey' },
      { title: 'Removed survey', kind: 'survey' },
      { title: 'Reserved build', kind: 'build', scope: ['src/**'] },
    ],
  })
  const byTitle = Object.fromEntries(planned.missions.map((mission) => [mission.title, mission]))
  const m1 = byTitle['Merged build']
  const m2 = byTitle['Completed build']
  const m3 = byTitle['Abandoned build']
  const m4 = byTitle['Removed build']
  const m5 = byTitle['Completed survey']
  const m6 = byTitle['Abandoned survey']
  const m7 = byTitle['Removed survey']
  const m8 = byTitle['Reserved build']

  const addWorktree = (target, branch) => {
    if (branch) git(repo, ['worktree', 'add', '-b', branch, target, head])
    else git(repo, ['worktree', 'add', '--detach', target, head])
    return target
  }
  const p1 = addWorktree(worktreePath(checkoutRoot, m1.id), 'tower/m1-merged')
  const p2 = addWorktree(worktreePath(checkoutRoot, m2.id), 'tower/m2-completed')
  const p3 = addWorktree(worktreePath(checkoutRoot, m3.id), 'tower/m3-abandoned')
  // m4 is stamped removed and has no real Git registration; inventory must
  // exclude it by the state stamp, and it cannot be category E.
  const p4 = path.join(checkoutRoot, 'removed-unregistered', m4.id)
  const p5 = addWorktree(sandboxPath(checkoutRoot, m5.id), null)
  const p6 = addWorktree(sandboxPath(checkoutRoot, m6.id), null)
  const p7 = path.join(checkoutRoot, 'removed-sandbox-unregistered', m7.id)
  // Planned build without a worktree record reserves its expected path while
  // it can still provision; this real registration must not be reported as E.
  const p8 = addWorktree(worktreePath(checkoutRoot, m8.id), 'reserved-probe')
  const reviewM1 = addWorktree(path.join(checkoutRoot, 'review-m1'), null)
  const reviewM5 = addWorktree(path.join(checkoutRoot, 'review-m5'), null)
  const reviewM3 = path.join(checkoutRoot, 'review-m3-unregistered')
  const reviewUnlinked = addWorktree(path.join(checkoutRoot, 'review-unlinked'), null)
  // Real category-E registrations: an attached branch and a detached checkout.
  const orphanAttached = addWorktree(path.join(checkoutRoot, 'orphan-attached'), 'tower/orphan-e')
  const orphanDetached = addWorktree(path.join(checkoutRoot, 'orphan-detached'), null)
  // Outside the effective root: never category E.
  const outside = addWorktree(path.join(tempRoot, 'outside-tree'), 'tower/outside-e')
  // Not Git-registered: ordinary content under the root is never category E.
  const emptyLeftover = path.join(checkoutRoot, 'empty-leftover')
  fs.mkdirSync(emptyLeftover)
  fs.writeFileSync(path.join(checkoutRoot, 'loose.txt'), 'not a worktree\n')

  const now = Date.now()
  const worktreeRecord = (target, branch) => ({ path: target, branch, baseCommit: head, createdAt: now })
  editState(tower, (state) => {
    // Owned repository: the production facade resolves tower-agent as tower and
    // the roster rows below as worker/reviewer actors for repo.cleanup role checks.
    state.towerAgentId = 'tower-agent'
    Object.assign(state.missions.find((mission) => mission.id === m1.id), {
      status: 'merged',
      mergedCommit: head,
      mergedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(p1, 'tower/m1-merged'),
    })
    Object.assign(state.missions.find((mission) => mission.id === m2.id), {
      status: 'completed',
      updatedAt: now,
      worktree: worktreeRecord(p2, 'tower/m2-completed'),
    })
    Object.assign(state.missions.find((mission) => mission.id === m3.id), {
      status: 'abandoned',
      abandonedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(p3, 'tower/m3-abandoned'),
    })
    Object.assign(state.missions.find((mission) => mission.id === m4.id), {
      status: 'merged',
      mergedCommit: head,
      mergedAt: now,
      worktreeRemovedAt: now,
      updatedAt: now,
      worktree: worktreeRecord(p4, 'tower/m4-removed'),
    })
    Object.assign(state.missions.find((mission) => mission.id === m5.id), {
      status: 'completed',
      updatedAt: now,
      sandbox: p5,
    })
    Object.assign(state.missions.find((mission) => mission.id === m6.id), {
      status: 'abandoned',
      abandonedAt: now,
      updatedAt: now,
      sandbox: p6,
    })
    Object.assign(state.missions.find((mission) => mission.id === m7.id), {
      status: 'completed',
      sandboxRemovedAt: now,
      updatedAt: now,
      sandbox: p7,
    })
    state.roster = [
      {
        name: 'reviewer-m1',
        role: 'reviewer',
        agentId: 'agent-reviewer-m1',
        missionId: m1.id,
        parentSessionId: 'tower-agent',
        state: 'inactive',
        reviewCommit: head,
        reviewCheckout: reviewM1,
      },
      {
        name: 'reviewer-m5',
        role: 'reviewer',
        agentId: 'agent-reviewer-m5',
        missionId: m5.id,
        parentSessionId: 'tower-agent',
        state: 'inactive',
        reviewCommit: head,
        reviewCheckout: reviewM5,
      },
      {
        name: 'reviewer-m3',
        role: 'reviewer',
        agentId: 'agent-reviewer-m3',
        missionId: m3.id,
        parentSessionId: 'tower-agent',
        state: 'inactive',
        reviewCommit: head,
        reviewCheckout: reviewM3,
      },
      {
        name: 'reviewer-unlinked',
        role: 'reviewer',
        agentId: 'agent-reviewer-unlinked',
        missionId: 'M999',
        parentSessionId: 'tower-agent',
        state: 'inactive',
        reviewCommit: head,
        reviewCheckout: reviewUnlinked,
      },
      {
        name: 'worker-m1',
        role: 'worker',
        agentId: 'agent-worker-m1',
        missionId: m1.id,
        parentSessionId: 'tower-agent',
        state: 'inactive',
      },
    ]
  })
  // The loaded state must remain valid Tower v5 state after the fixture edits.
  await tower.load()
  const registered = await tower.deps.vcs.listWorktrees(tower.root)
  for (const target of [p1, p2, p3, p5, p6, p8, reviewM1, reviewM5, reviewUnlinked, orphanAttached, orphanDetached, outside]) {
    assert.ok(
      registered.some((entry) => path.resolve(entry.path) === path.resolve(target)),
      `fixture registered ${target}`,
    )
  }
  assert.equal(teardownWorktreeRoot(tower), path.resolve(checkoutRoot))
  return {
    tempRoot,
    repo,
    head,
    tower,
    checkoutRoot: path.resolve(checkoutRoot),
    missionIds: { m1: m1.id, m2: m2.id, m3: m3.id, m4: m4.id, m5: m5.id, m6: m6.id, m7: m7.id, m8: m8.id },
    paths: {
      p1,
      p2,
      p3,
      p4,
      p5,
      p6,
      p7,
      p8,
      reviewM1,
      reviewM5,
      reviewM3,
      reviewUnlinked,
      orphanAttached,
      orphanDetached,
      outside,
      emptyLeftover,
    },
  }
}

/** Pure aggregate shape assertion helper for plan decisions in this fixture. */
function planAggregates(decisions) {
  const byAction = Object.fromEntries(CLEANUP_PLAN_ACTIONS.map((action) => [action, 0]))
  const byReason = Object.fromEntries(CLEANUP_PLAN_REASON_VALUES.map((reason) => [reason, 0]))
  const byAdvisory = Object.fromEntries(CLEANUP_PLAN_ADVISORY_VALUES.map((advisory) => [advisory, 0]))
  const byCategory = Object.fromEntries(CLEANUP_PLAN_CATEGORIES.map((category) => [category, 0]))
  for (const decision of decisions) {
    byAction[decision.action] += 1
    byReason[decision.reason] += 1
    byCategory[decision.category] += 1
    for (const advisory of decision.advisories) byAdvisory[advisory] += 1
  }
  return { total: decisions.length, byCategory, byAction, byReason, byAdvisory }
}

/**
 * #407 plan for the #406 rich fixture: m1 is a legacy merged record whose
 * `mergedCommit` is the seed commit with no merge-parent proof, so it keeps
 * `merge-evidence-missing`; m2 is a completed live worktree sitting on the
 * base tip (nothing to land), so it keeps `status-not-merged`; m3 is abandoned
 * but the default includeAbandoned:false still keeps it status-not-merged
 * (#412). m4 is stamped removed and is not a row.
 */
function expectedRichPlan(fixture) {
  const decisions = [
    {
      category: 'worktree',
      missionId: fixture.missionIds.m1,
      path: path.resolve(fixture.paths.p1),
      action: 'keep',
      reason: CLEANUP_PLAN_REASONS.mergeEvidenceMissing,
      advisories: [],
    },
    {
      category: 'worktree',
      missionId: fixture.missionIds.m2,
      path: path.resolve(fixture.paths.p2),
      action: 'keep',
      reason: CLEANUP_PLAN_REASONS.statusNotMerged,
      advisories: [],
    },
    {
      category: 'worktree',
      missionId: fixture.missionIds.m3,
      path: path.resolve(fixture.paths.p3),
      action: 'keep',
      reason: CLEANUP_PLAN_REASONS.statusNotMerged,
      advisories: [],
    },
    {
      category: 'sandbox',
      missionId: fixture.missionIds.m5,
      path: path.resolve(fixture.paths.p5),
      action: 'remove',
      reason: CLEANUP_PLAN_REASONS.eligible,
      advisories: [],
    },
    {
      category: 'sandbox',
      missionId: fixture.missionIds.m6,
      path: path.resolve(fixture.paths.p6),
      action: 'remove',
      reason: CLEANUP_PLAN_REASONS.eligible,
      advisories: [],
    },
    // #410/#412 category D: roster rows still recording a reviewCheckout. reviewer-m1
    // belongs to the merged m1 and is inactive with a live registered detached
    // checkout, so the read-only preview is remove/eligible (nothing is deleted
    // by the view). m5 is completed and m3 is abandoned with the default
    // includeAbandoned:false, so both keep status-not-merged; the unlinked M999
    // row is ownership-unclear because no current mission owns it.
    {
      category: 'review-checkout',
      missionId: fixture.missionIds.m1,
      path: path.resolve(fixture.paths.reviewM1),
      action: 'remove',
      reason: CLEANUP_PLAN_REASONS.eligible,
      advisories: [],
    },
    {
      category: 'review-checkout',
      missionId: fixture.missionIds.m5,
      path: path.resolve(fixture.paths.reviewM5),
      action: 'keep',
      reason: CLEANUP_PLAN_REASONS.statusNotMerged,
      advisories: [],
    },
    {
      category: 'review-checkout',
      missionId: fixture.missionIds.m3,
      path: path.resolve(fixture.paths.reviewM3),
      action: 'keep',
      reason: CLEANUP_PLAN_REASONS.statusNotMerged,
      advisories: [],
    },
    {
      category: 'review-checkout',
      missionId: 'M999',
      path: path.resolve(fixture.paths.reviewUnlinked),
      action: 'keep',
      reason: CLEANUP_PLAN_REASONS.ownershipUnclear,
      advisories: [],
    },
    // #411 category F: every observed direct child directory of the effective
    // root is a kept row with its honest reason, except the truly empty shell
    // which previews remove/eligible. Root regular files/links stay out of F and
    // the E orphan registrations stay advisory-only keeps.
    ...[
      ['M1', fixture.paths.p1, CLEANUP_PLAN_REASONS.stateReferenced],
      ['M2', fixture.paths.p2, CLEANUP_PLAN_REASONS.stateReferenced],
      ['M3', fixture.paths.p3, CLEANUP_PLAN_REASONS.stateReferenced],
      ['M5-sandbox', fixture.paths.p5, CLEANUP_PLAN_REASONS.stateReferenced],
      ['M6-sandbox', fixture.paths.p6, CLEANUP_PLAN_REASONS.stateReferenced],
      ['M8', fixture.paths.p8, CLEANUP_PLAN_REASONS.activeReservation],
      ['empty-leftover', fixture.paths.emptyLeftover, CLEANUP_PLAN_REASONS.eligible],
      ['orphan-attached', fixture.paths.orphanAttached, CLEANUP_PLAN_REASONS.registeredWorktree],
      ['orphan-detached', fixture.paths.orphanDetached, CLEANUP_PLAN_REASONS.registeredWorktree],
      ['review-m1', fixture.paths.reviewM1, CLEANUP_PLAN_REASONS.stateReferenced],
      ['review-m5', fixture.paths.reviewM5, CLEANUP_PLAN_REASONS.stateReferenced],
      ['review-unlinked', fixture.paths.reviewUnlinked, CLEANUP_PLAN_REASONS.stateReferenced],
    ].map(([, target, reason]) => ({
      category: 'leftover',
      missionId: null,
      path: path.resolve(target),
      action: reason === CLEANUP_PLAN_REASONS.eligible ? 'remove' : 'keep',
      reason,
      advisories: [],
    })),
  ]
  return { category: 'cleanup', readOnly: true, decisions, aggregates: planAggregates(decisions) }
}

function expectedInventory() {
  return {
    worktrees: { count: 3, byStatus: { ...Object.fromEntries(STATUSES.map((s) => [s, 0])), merged: 1, completed: 1, abandoned: 1 } },
    sandboxes: { count: 2, byStatus: { ...Object.fromEntries(STATUSES.map((s) => [s, 0])), completed: 1, abandoned: 1 } },
    reviewCheckouts: {
      count: 4,
      byStatus: {
        ...Object.fromEntries(STATUSES.map((s) => [s, 0])),
        merged: 1,
        completed: 1,
        abandoned: 1,
        [UNLINKED_REVIEW_CHECKOUT]: 1,
      },
    },
  }
}

test('cleanup view end-to-end: effective settings, state inventory, E advisory, readOnly metadata and no mutation on real Git', async () => {
  const { tools } = makeCtx()
  const fixture = await buildRichFixture()
  const { tower, repo, checkoutRoot, tempRoot, head, paths } = fixture
  try {
    configureRuntime({})
    const scriptTool = tools.get('tower_script')
    assert.ok(scriptTool, 'production registration exposes tower_script')
    assert.equal(tools.has('tower_inspect'), false, 'tower_inspect is an internal handler, not a direct production tool')
    // define() consumes the readOnly flag as the runtime's read-only execution
    // metadata instead of re-exporting it on the wrapped definition; pin that
    // the single internal tower_inspect registration still declares it (the
    // no-mutation assertions below prove the read path actually stays read-only).
    const inspectSource = fs.readFileSync(new URL('../tools/inspect.js', import.meta.url), 'utf8')
    assert.match(inspectSource, /name:\s*'tower_inspect'[\s\S]*?readOnly:\s*true/)
    assert.ok(ToolInputs.tower_inspect.properties.view.enum.includes('cleanup'), 'InspectInput advertises cleanup')
    assert.ok(INSPECT_VIEWS.includes('cleanup'))
    assert.deepEqual(SCHEMAS.inspect.required, ['view'])
    assert.equal(scriptTool.output.schema.type, 'object')
    assert.equal(typeof scriptTool.output.render, 'function')

    const before = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    const first = await callInspect(tools, repo)
    const afterFirst = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    assert.deepEqual(afterFirst, before, 'one cleanup read changes no state/activity/Git/files')

    assert.equal(first.view, 'cleanup')
    // #408 adds the bounded actual-cleanup activity window to the read-only reply.
    assert.deepEqual(Object.keys(first).sort(), ['activity', 'advisory', 'inventory', 'plan', 'settings', 'view'], '#408 adds the bounded actual cleanup activity window')
    assert.equal(first.activity.available, true)
    assert.equal(first.activity.truncated, false)
    assert.deepEqual(first.activity.events, [])
    assert.deepEqual(first.activity.totals, { removed: 0, reconciled: 0, failed: 0 })
    assert.deepEqual(first.activity.branches, { deleted: 0, retained: 0 })
    assert.equal(first.activity.tailLimit, 200)
    assert.deepEqual(first.settings, CODE_DEFAULTS)
    assert.deepEqual(first.inventory, expectedInventory())
    assert.deepEqual(first.plan, expectedRichPlan(fixture), 'legacy merged records without merge-parent proof keep merge-evidence-missing; non-merged stay status-not-merged')

    // Inventory invariants: count equals the sum of status groups for all three groups.
    const expected = expectedInventory()
    assertCounts(first.inventory.worktrees, expected.worktrees.count, { merged: 1, completed: 1, abandoned: 1 })
    assertCounts(first.inventory.sandboxes, expected.sandboxes.count, { completed: 1, abandoned: 1 })
    assertCounts(first.inventory.reviewCheckouts, expected.reviewCheckouts.count, {
      merged: 1,
      completed: 1,
      abandoned: 1,
      [UNLINKED_REVIEW_CHECKOUT]: 1,
    })

    // Category-E advisory: only the two real unrecorded/unreserved in-root registrations.
    const advisory = first.advisory
    assert.equal(advisory.category, CLEANUP_ADVISORY_CATEGORY)
    assert.equal(advisory.category, 'E')
    assert.equal(advisory.available, true)
    assert.equal(advisory.reason, null)
    assert.equal(advisory.root, checkoutRoot)
    assert.equal(advisory.count, 2)
    assert.equal(advisory.count, advisory.items.length)
    assert.deepEqual(advisory.items, [
      {
        name: 'tower/orphan-e',
        path: path.resolve(paths.orphanAttached),
        branch: 'tower/orphan-e',
        head,
        reason: UNRECORDED_WORKTREE_REASON,
      },
      {
        name: 'orphan-detached',
        path: path.resolve(paths.orphanDetached),
        branch: null,
        head,
        reason: UNRECORDED_WORKTREE_REASON,
      },
    ])
    for (const item of advisory.items) {
      assert.deepEqual(Object.keys(item).sort(), ['branch', 'head', 'name', 'path', 'reason'])
      assert.equal(Object.hasOwn(item, 'action'), false)
      assert.equal(Object.hasOwn(item, 'executable'), false)
      assert.equal(Object.hasOwn(item, 'removable'), false)
    }
    const pathsReported = new Set(advisory.items.map((item) => item.path))
    for (const excluded of [repo, paths.p1, paths.p2, paths.p3, paths.p5, paths.p6, paths.p8, paths.reviewM1, paths.reviewM5, paths.reviewUnlinked, paths.outside]) {
      assert.equal(pathsReported.has(path.resolve(excluded)), false, `not E: ${excluded}`)
    }
    assert.equal(pathsReported.has(path.resolve(paths.emptyLeftover)), false, 'unregistered directory is not E')
    assert.equal(JSON.stringify(first.advisory).includes('empty-leftover'), false, 'unregistered directory is never E advisory')
    assert.equal(first.plan.decisions.some((decision) => decision.category === 'leftover' && decision.action === 'remove' && path.resolve(decision.path) === path.resolve(paths.emptyLeftover)), true, '#411 reports the empty leftover as a read-only F remove preview')
    assert.equal(JSON.stringify(first).includes('loose.txt'), false)

    // Call twice: identical and still no mutation.
    const second = await callInspect(tools, repo)
    assert.deepEqual(second, first)
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, 'repeated cleanup reads change nothing')

    // Effective profile values (not code defaults), with the repo still silent.
    configureRuntime({ worktrees: { autoCleanup: { enabled: true, includeReviewCheckouts: false, includeLeftovers: false } } })
    const beforeProfileCall = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    const profileCall = await callInspect(tools, repo)
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), beforeProfileCall)
    assert.deepEqual(profileCall.settings, {
      enabled: true,
      includeAbandoned: false,
      includeSandboxes: true,
      includeReviewCheckouts: false,
      includeLeftovers: false,
    })
    assert.deepEqual(profileCall.inventory, first.inventory, 'inventory ignores profile switches')
    assert.deepEqual(profileCall.advisory, first.advisory, 'advisory ignores profile switches')
    // #410/#411: includeReviewCheckouts:false turns the otherwise eligible D row
    // into category-disabled, and includeLeftovers:false does the same for the
    // otherwise eligible F empty shell; A/B/C and all honest safety keeps remain.
    const expectedProfileDecisions = first.plan.decisions.map((decision) =>
      ((decision.category === 'review-checkout' && decision.action === 'remove') ||
        (decision.category === 'leftover' && decision.action === 'remove'))
        ? { ...decision, action: 'keep', reason: CLEANUP_PLAN_REASONS.categoryDisabled }
        : decision,
    )
    assert.deepEqual(profileCall.plan, {
      category: 'cleanup',
      readOnly: true,
      decisions: expectedProfileDecisions,
      aggregates: planAggregates(expectedProfileDecisions),
    })
    assert.equal(profileCall.plan.aggregates.byReason['category-disabled'], 2, 'D and F category switches disable only their otherwise eligible row')
    assert.equal(profileCall.plan.aggregates.byReason.eligible, 2, 'A/B/C eligibility is independent of includeReviewCheckouts/includeLeftovers')
    assert.equal(profileCall.plan.readOnly, true)
    assert.equal(profileCall.plan.category, 'cleanup')

    // Repository overrides profile; omitted keys inherit profile values, explicit false survives.
    writeRepoConfig(repo, {
      worktrees: {
        root: checkoutRoot,
        autoCleanup: { enabled: false, includeAbandoned: true, includeSandboxes: false },
      },
    })
    // The repository config file itself is test setup, not view output, so take
    // a fresh before-snapshot after intentionally rewriting it.
    const beforeRepoCall = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    const repoCall = await callInspect(tools, repo)
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), beforeRepoCall)
    assert.deepEqual(repoCall.settings, {
      enabled: false,
      includeAbandoned: true,
      includeSandboxes: false,
      includeReviewCheckouts: false,
      includeLeftovers: false,
    })
    assert.deepEqual(Object.keys(repoCall).sort(), ['activity', 'advisory', 'inventory', 'plan', 'settings', 'view'])
    assert.deepEqual(repoCall.inventory, first.inventory, 'state inventory remains visible when enabled is false')
    assert.deepEqual(repoCall.advisory, first.advisory, 'E advisory remains visible when enabled and categories are false')
    // A disabled switch never masks a real safety reason: merged A/B legacy rows
    // stay merge-evidence-missing, completed rows stay status-not-merged, while
    // otherwise eligible C sandbox decisions become auto-cleanup-disabled
    // (master takes precedence over includeSandboxes). #412: with the explicit
    // includeAbandoned:true the otherwise eligible abandoned m3 worktree and
    // abandoned m3 roster review checkout are downgraded by the master switch
    // to auto-cleanup-disabled too, never reported as eligible.
    const expectedRepoDisabledDecisions = first.plan.decisions.map((decision) => {
      if ((decision.category === 'sandbox' || decision.category === 'review-checkout' || decision.category === 'leftover') && decision.action === 'remove') {
        return { ...decision, action: 'keep', reason: CLEANUP_PLAN_REASONS.autoCleanupDisabled }
      }
      if (
        decision.reason === CLEANUP_PLAN_REASONS.statusNotMerged &&
        decision.missionId === fixture.missionIds.m3 &&
        (decision.category === 'worktree' || decision.category === 'review-checkout')
      ) {
        return { ...decision, action: 'keep', reason: CLEANUP_PLAN_REASONS.autoCleanupDisabled }
      }
      return decision
    })
    assert.deepEqual(repoCall.plan, {
      category: 'cleanup',
      readOnly: true,
      decisions: expectedRepoDisabledDecisions,
      aggregates: planAggregates(expectedRepoDisabledDecisions),
    })
    assert.equal(repoCall.plan.aggregates.byReason['auto-cleanup-disabled'], 6)
    assert.equal(repoCall.plan.aggregates.byReason['status-not-merged'], 2)
    assert.equal(repoCall.plan.aggregates.byReason['merge-evidence-missing'], 1)
    assert.equal(repoCall.plan.aggregates.byReason['eligible'], 0)
    assert.equal(repoCall.plan.decisions.some((decision) => decision.reason === 'category-disabled'), false, 'master disabled precedence outranks the category switch')
    // State, activity bytes/mtime, worktrees, checkout tree and main status are
    // byte-identical to the pre-call snapshot; only the test-authored config
    // differs from the very first snapshot taken before we rewrote it.
    assert.equal(repoCall.inventory.worktrees.count, first.inventory.worktrees.count)
    assert.deepEqual(repoCall.inventory, first.inventory)
  } finally {
    configureRuntime({})
    removeTemp(tempRoot)
  }
})

test('cleanup view traps: a write-ish cleanup runtime, state/activity writer, mutation Git command or timer is never invoked', async () => {
  const fixture = await buildRichFixture()
  const { tower, repo, checkoutRoot, tempRoot } = fixture
  const proto = Tower.prototype
  const blocked = ['appendActivity', 'writeState', 'withStateLock', 'withGitLock', 'git', 'teardown', 'provision', 'writeBoard', 'emitEvents']
  const saved = new Map()
  const originalSetTimeout = globalThis.setTimeout
  const originalSetInterval = globalThis.setInterval
  let timerCalls = 0
  try {
    for (const name of blocked) {
      saved.set(name, proto[name])
      proto[name] = function trappedWritePath() {
        throw new Error(`cleanup view must not call Tower.${name}`)
      }
    }
    globalThis.setTimeout = (...args) => {
      timerCalls += 1
      return originalSetTimeout(...args)
    }
    globalThis.setInterval = (...args) => {
      timerCalls += 1
      return originalSetInterval(...args)
    }
    const before = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    // Direct handler execution is the same projection tower_inspect routes to;
    // it opens the real Tower read view and issues only the read-only Git list.
    const result = await runCleanupView({}, {}, { openTower: () => Tower.open(repo) })
    assert.deepEqual(result.settings, CODE_DEFAULTS)
    assert.deepEqual(result.inventory, expectedInventory())
    assert.equal(result.advisory.available, true)
    assert.equal(result.advisory.count, 2)
    assert.equal(timerCalls, 0, 'no timeout/interval was armed by the cleanup view')
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before)
  } finally {
    globalThis.setTimeout = originalSetTimeout
    globalThis.setInterval = originalSetInterval
    for (const [name, value] of saved) proto[name] = value
    removeTemp(tempRoot)
  }
})

test('production facade: tower_script exposes read-only repo.cleanup to every role on a real Git repository with no mutation', async () => {
  const { tools, disposers } = makeCtx()
  const fixture = await buildRichFixture()
  const { tower, repo, checkoutRoot, tempRoot } = fixture
  try {
    configureRuntime({})
    const scriptTool = tools.get('tower_script')
    assert.ok(scriptTool, 'real production registration installs tower_script')
    assert.equal(tools.has('tower_inspect'), false, 'tower_inspect is collected as an internal handler, never a direct production tool')
    // Generated bindings expose the new read method to all five roles in ACL order.
    const readOnlyRepoNames = ['status', 'gate', 'doctor', 'cleanup']
    const roles = [
      { role: 'tower', agentId: 'tower-agent', repoKeys: ['init', 'adopt', ...readOnlyRepoNames, 'teardown'] },
      { role: 'worker', agentId: 'agent-worker-m1', repoKeys: readOnlyRepoNames },
      { role: 'reviewer', agentId: 'agent-reviewer-m1', repoKeys: readOnlyRepoNames },
      { role: 'survey', agentId: 'unknown-survey-child', preset: 'tower-survey', repoKeys: readOnlyRepoNames },
      { role: 'survey-sandbox', agentId: 'unknown-survey-sandbox-child', preset: 'tower-survey-sandbox', repoKeys: readOnlyRepoNames },
    ]
    const before = snapshotNoMutation(tower, repo, checkoutRoot, tempRoot)
    for (const { role, agentId, preset, repoKeys } of roles) {
      const result = await runFacade(tools, repo, 'return JSON.stringify(await tower.repo.cleanup({}))', agentId, preset)
      assert.equal(result.ok, true, `${role}: ${JSON.stringify(result.error ?? result.output)}`)
      assert.equal(result.error, undefined, `${role}: repo.cleanup is a successful read`)
      assert.deepEqual(validateJsonSchema(scriptTool.output.schema, result), [], `${role}: tower_script output satisfies its declared schema`)
      const value = JSON.parse(result.output)
      assert.equal(value.view, 'cleanup', role)
      assert.deepEqual(value.settings, CODE_DEFAULTS, role)
      assert.deepEqual(value.inventory, expectedInventory(), role)
      assert.equal(value.advisory.category, 'E', role)
      assert.equal(value.advisory.available, true, role)
      assert.equal(value.advisory.count, 2, role)
      assert.equal(value.advisory.items.length, 2, role)
      assert.deepEqual(value.advisory.items.map((item) => item.name), ['tower/orphan-e', 'orphan-detached'], role)
      assert.deepEqual(Object.keys(value).sort(), ['activity', 'advisory', 'inventory', 'plan', 'settings', 'view'], `${role}: production reply carries the read-only plan and bounded activity window only`)
      assert.deepEqual(value.plan, expectedRichPlan(fixture), `${role}: every role sees the same read-only plan`)
      assert.equal(/"executable"\s*:\s*true|"removable"\s*:\s*true/.test(result.output), false, `${role}: advisory and plan are never executable`)
      assert.equal(value.plan.decisions.some((decision) => decision.reason === 'category-disabled'), false, `${role}: default includeSandboxes reports no disabled reason`)
      assert.equal(value.plan.decisions.every((decision) => decision.reason !== 'auto-cleanup-disabled'), true, `${role}: default enabled never reports disabled`)
      assert.equal(value.plan.decisions.some((decision) => Object.hasOwn(decision, 'executable') || Object.hasOwn(decision, 'removable')), false, role)
      const keys = await runFacade(tools, repo, 'return JSON.stringify(Object.keys(tower.repo))', agentId, preset)
      assert.equal(keys.ok, true, `${role}: generated repo bindings readable`)
      assert.deepEqual(JSON.parse(keys.output), repoKeys, `${role}: generated repo bindings include cleanup`)
      assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, `${role}: repo.cleanup changes no state/activity/Git/files`)
    }
    // Strict input: repo.cleanup takes no override/argument; the read-only view is not configurable per call.
    await assert.rejects(
      () => runFacade(tools, repo, `return await tower.repo.cleanup({ enabled: false })`),
      (error) => error.code === 'invalid-argument' && /repo\.cleanup does not declare input key "enabled"/.test(error.message),
    )
    await assert.rejects(
      () => runFacade(tools, repo, `return await tower.repo.cleanup({ view: 'status' })`),
      (error) => error.code === 'invalid-argument' && /repo\.cleanup does not declare input key "view"/.test(error.message),
    )
    assert.deepEqual(snapshotNoMutation(tower, repo, checkoutRoot, tempRoot), before, 'rejected facade inputs change nothing')
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // test cleanup is best effort
      }
    }
    removeTemp(tempRoot)
  }
})

test('cleanup inventory and settings are pure: stamps excluded, unlinked bucket explicit, totals equal sums, empty zeros', () => {
  assert.deepEqual(cleanupSettings({}), CODE_DEFAULTS)
  assert.deepEqual(cleanupSettings({ worktrees: { autoCleanup: { enabled: false, includeAbandoned: true, includeLeftovers: true } } }), {
    enabled: false,
    includeAbandoned: true,
    includeSandboxes: true,
    includeReviewCheckouts: true,
    includeLeftovers: true,
  })
  assert.deepEqual(cleanupSettings({ worktrees: { root: '/elsewhere', autoCleanup: { enabled: false } } }), { ...CODE_DEFAULTS, enabled: false })

  const state = {
    missions: [
      { id: 'M1', status: 'merged', worktree: { path: '/x/M1' }, sandbox: '/x/M1-sandbox' },
      { id: 'M2', status: 'merged', worktree: { path: '/x/M2' }, worktreeRemovedAt: 10 },
      { id: 'M3', status: 'completed', worktree: { path: '/x/M3' }, sandbox: '/x/M3-sandbox', sandboxRemovedAt: 20 },
      { id: 'M4', status: 'abandoned', worktree: { path: '/x/M4' } },
      { id: 'M5', status: 'completed', sandbox: '/x/M5-sandbox' },
      { id: 'M6', status: 'abandoned', sandbox: '/x/M6-sandbox' },
      { id: 'M7', status: 'active', sandbox: '/x/M7-sandbox', sandboxRemovedAt: 30 },
      { id: 'M8', status: 'planned', worktree: null, sandbox: '' },
      { id: 'M9', status: 'blocked', worktree: {}, sandboxRemovedAt: 1 },
      { id: 'M10', status: 'paused', worktree: { path: '/x/M10' } },
    ],
    roster: [
      { name: 'r1', missionId: 'M1', reviewCheckout: '/x/review-1' },
      { name: 'r2', missionId: 'M3', reviewCheckout: '/x/review-2' },
      { name: 'r3', missionId: 'M6', reviewCheckout: '/x/review-3' },
      { name: 'r4', missionId: 'M999', reviewCheckout: '/x/review-4' },
      { name: 'r5', missionId: 'M5' },
      { name: 'r6', missionId: 'M1', reviewCheckout: '' },
      { name: 'r7', missionId: 'M1', reviewCheckout: null },
      { name: 'r8', reviewCheckout: '/x/review-8' },
    ],
  }
  const inventory = cleanupInventory(state)
  assert.equal(inventory.worktrees.count, 5) // M1, M3, M4, M9 ({} is a record), M10; M2/M8 excluded
  assert.deepEqual(inventory.worktrees.byStatus, {
    planned: 0,
    active: 0,
    completed: 1, // M3
    blocked: 1, // M9
    paused: 1, // M10
    merged: 1, // M1
    abandoned: 1, // M4
  })
  assert.equal(inventory.sandboxes.count, 3) // M1, M5, M6; M3/M7/M8/M9 excluded/unset
  assert.deepEqual(inventory.sandboxes.byStatus, {
    planned: 0,
    active: 0,
    completed: 1, // M5
    blocked: 0,
    paused: 0,
    merged: 1, // M1
    abandoned: 1, // M6
  })
  assert.equal(inventory.reviewCheckouts.count, 5) // r1, r2, r3, r4, r8; r5-r7 are not recorded checkouts
  assert.deepEqual(inventory.reviewCheckouts.byStatus, {
    planned: 0,
    active: 0,
    completed: 1, // r2 -> M3
    blocked: 0,
    paused: 0,
    merged: 1, // r1 -> M1
    abandoned: 1, // r3 -> M6
    unlinked: 2, // r4 -> M999, r8 -> no missionId
  })
  for (const group of Object.values(inventory)) {
    assert.equal(Object.values(group.byStatus).reduce((sum, value) => sum + value, 0), group.count)
  }

  // Empty state: zero counts and zero-initialized groups, including unlinked.
  const empty = cleanupInventory({})
  assert.equal(empty.worktrees.count, 0)
  assert.equal(empty.sandboxes.count, 0)
  assert.equal(empty.reviewCheckouts.count, 0)
  assert.deepEqual(empty.worktrees.byStatus, Object.fromEntries(STATUSES.map((s) => [s, 0])))
  assert.deepEqual(empty.sandboxes.byStatus, Object.fromEntries(STATUSES.map((s) => [s, 0])))
  assert.deepEqual(empty.reviewCheckouts.byStatus, { ...Object.fromEntries(STATUSES.map((s) => [s, 0])), unlinked: 0 })
  assert.deepEqual(cleanupInventory({ missions: [], roster: [] }), empty)
})

test('cleanup category-E classification is pure, normalized and bounded to unrecorded/unreserved in-root registrations', () => {
  const root = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-pure-root')
  const repoRoot = path.resolve(os.tmpdir(), 'dsh-tower-cleanup-pure-repo')
  const state = {
    missions: [
      { id: 'M1', kind: 'build', status: 'merged', worktree: { path: path.join(root, 'M1') } },
      { id: 'M2', kind: 'survey', status: 'completed', sandbox: path.join(root, 'M2-sandbox') },
      { id: 'M8', kind: 'build', status: 'planned' },
      { id: 'M9', kind: 'build', status: 'completed' },
      { id: 'M10', kind: 'survey', status: 'planned' },
    ],
    roster: [{ name: 'reviewer-m1', missionId: 'M1', reviewCheckout: path.join(root, 'review-M1') }, { name: 'unlinked', missionId: 'M999', reviewCheckout: path.join(root, 'review-unlinked') }],
  }
  const orphanAttached = path.join(root, 'orphan-a')
  const orphanDetached = path.join(root, 'orphan-detached')
  const completedUnrecorded = path.join(root, 'M9')
  const surveyUnreserved = path.join(root, 'M10')
  const entries = [
    { path: path.join(repoRoot, '.'), branch: 'main' }, // main checkout, normalized
    { path: path.join(root, '.', 'M1', '..', 'M1'), branch: 'tower/m1' }, // referenced worktree via normalized path
    { path: path.join(root, 'M2-sandbox') + path.sep }, // referenced sandbox via trailing separator
    { path: path.join(root, 'review-M1'), branch: 'detached-review' }, // referenced roster checkout
    { path: path.join(root, 'review-unlinked') }, // referenced by an unlinked roster row too
    { path: path.join(root, 'M8'), branch: 'reserved-branch' }, // reserved expected path for planned build
    { path: path.join(root, 'M10'), branch: 'survey-never-reserves' }, // survey shape never reserves a branch worktree
    { path: orphanAttached, branch: 'tower/orphan-e', head: 'a'.repeat(40) },
    { path: orphanDetached, branch: undefined, head: 'b'.repeat(40) },
    { path: orphanAttached + path.sep, branch: 'tower/orphan-e', head: 'a'.repeat(40) }, // duplicate normalized path with the same advertised identity
    { path: path.join(root, '..', 'outside-tree'), branch: 'tower/outside' }, // outside root
    { path: root, branch: 'root-itself' }, // root itself is not strictly inside
    { path: completedUnrecorded, branch: 'tower/completed-unrecorded' }, // closed mission does not reserve
    { path: orphanDetached, branch: undefined, head: 'b'.repeat(40) }, // duplicate exact
  ]
  if (process.platform === 'win32') {
    // Windows path identity is case-insensitive: state-referenced, reserved and
    // main paths with different case must still be excluded.
    entries.push(
      { path: path.join(root, 'M1').toUpperCase(), branch: 'case-variant-referenced' },
      { path: path.join(root, 'M8').toUpperCase(), branch: 'case-variant-reserved' },
      { path: repoRoot.toUpperCase(), branch: 'case-variant-main' },
    )
  }
  const first = unrecordedWorktreeItems({ entries, state, root, mainPath: repoRoot })
  const expectedNames = ['tower/orphan-e', 'orphan-detached', 'tower/completed-unrecorded', 'survey-never-reserves']
  const expectedPaths = [orphanAttached, orphanDetached, completedUnrecorded, surveyUnreserved]
  assert.equal(first.length, expectedNames.length)
  assert.deepEqual(first.map((item) => item.name).sort(), [...expectedNames].sort())
  for (const item of first) {
    assert.equal(item.reason, UNRECORDED_WORKTREE_REASON)
    assert.equal(item.reason, 'unrecorded-worktree')
    assert.ok(expectedPaths.includes(item.path), item.path)
    assert.deepEqual(Object.keys(item).sort(), ['branch', 'head', 'name', 'path', 'reason'])
    assert.equal(Object.hasOwn(item, 'action'), false)
    assert.equal(Object.hasOwn(item, 'executable'), false)
    assert.equal(Object.hasOwn(item, 'candidate'), false)
  }
  const detached = first.find((item) => path.resolve(item.path) === path.resolve(orphanDetached))
  assert.equal(detached.branch, null)
  assert.equal(detached.head, 'b'.repeat(40))
  assert.equal(detached.name, 'orphan-detached')
  const byPath = first.find((item) => item.path === path.resolve(orphanAttached))
  assert.equal(byPath.branch, 'tower/orphan-e', 'duplicates keep the first registration entry')
  assert.equal(byPath.head, 'a'.repeat(40))
  // Deterministic order: reversed input yields the identical list.
  assert.deepEqual(unrecordedWorktreeItems({ entries: [...entries].reverse(), state, root, mainPath: repoRoot }), first)
  // Malformed catalogs are a failed read, never an empty confirmed list.
  assert.throws(() => unrecordedWorktreeItems({ entries: null, state, root, mainPath: repoRoot }), TypeError)
  assert.throws(() => unrecordedWorktreeItems({ entries: [{ branch: 'no-path' }], state, root, mainPath: repoRoot }), TypeError)
  assert.throws(() => unrecordedWorktreeItems({ entries: [{ path: 42 }], state, root, mainPath: repoRoot }), TypeError)
})

test('cleanup unavailable evidence: missing Git, timeout, cancellation, generic failure and malformed catalog stay truthful and read-only', async () => {
  const { tools } = makeCtx()
  const { tempRoot, repo, head } = seedRepo('dsh-tower-cleanup-unavailable-')
  try {
    configureRuntime({})
    const tower = await Tower.open(repo)
    await tower.init({})
    const root = teardownWorktreeRoot(tower)
    const emptyInventory = cleanupInventory({})
    assert.deepEqual(emptyInventory, {
      worktrees: { count: 0, byStatus: Object.fromEntries(STATUSES.map((s) => [s, 0])) },
      sandboxes: { count: 0, byStatus: Object.fromEntries(STATUSES.map((s) => [s, 0])) },
      reviewCheckouts: { count: 0, byStatus: { ...Object.fromEntries(STATUSES.map((s) => [s, 0])), unlinked: 0 } },
    })

    // Real empty repository: confirmed empty inventory and empty confirmed E list.
    const empty = await callInspect(tools, repo)
    assert.equal(empty.view, 'cleanup')
    assert.deepEqual(empty.settings, CODE_DEFAULTS)
    assert.deepEqual(empty.inventory, emptyInventory)
    assert.deepEqual(empty.advisory, {
      category: 'E',
      available: true,
      reason: null,
      root,
      count: 0,
      items: [],
    })
    assert.equal(fs.existsSync(root), false, 'the read-only view creates no worktree-root directory')
    assert.equal(git(repo, ['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).length, 1, 'only the main checkout is registered')

    const deps = towerDeps()
    const originalVcs = deps.vcs
    const secretPath = path.join(tempRoot, 'secret-absolute-path', 'sentinel')
    /** @param {any} listWorktrees */
    const installVcs = (listWorktrees) => {
      deps.vcs = { ...originalVcs, listWorktrees }
    }
    /** @type {Array<{ label: string, reason: string, install: () => void }>} */
    const scenarios = [
      {
        label: 'Git binary missing (spawn ENOENT)',
        reason: CLEANUP_ADVISORY_UNAVAILABLE_REASON.gitUnavailable,
        install() {
          installVcs(async () => {
            throw Object.assign(new Error('git worktree list --porcelain failed: spawn git ENOENT'), { code: 'ENOENT' })
          })
        },
      },
      {
        label: 'Git timeout',
        reason: CLEANUP_ADVISORY_UNAVAILABLE_REASON.gitTimeout,
        install() {
          installVcs(async () => {
            throw Object.assign(new Error(`git timed out reading ${secretPath}`), { name: 'GitError', timedOut: true })
          })
        },
      },
      {
        label: 'cancelled read',
        reason: CLEANUP_ADVISORY_UNAVAILABLE_REASON.cancelled,
        install() {
          installVcs(async () => {
            throw Object.assign(new Error('git worktree list was cancelled'), { name: 'GitError', cancelled: true })
          })
        },
      },
      {
        label: 'other Git/catalog failure',
        reason: CLEANUP_ADVISORY_UNAVAILABLE_REASON.worktreeListFailed,
        install() {
          installVcs(async () => {
            throw new Error(`fatal: cannot read ${secretPath}`)
          })
        },
      },
      {
        label: 'malformed catalog null',
        reason: CLEANUP_ADVISORY_UNAVAILABLE_REASON.worktreeListFailed,
        install() {
          installVcs(async () => null)
        },
      },
      {
        label: 'malformed catalog entry',
        reason: CLEANUP_ADVISORY_UNAVAILABLE_REASON.worktreeListFailed,
        install() {
          installVcs(async () => [{ branch: 'tower/no-path' }])
        },
      },
    ]
    const toggled = []
    for (const scenario of scenarios) {
      scenario.install()
      toggled.push(scenario)
      const stateBefore = fileFacts(tower.paths.state)
      const activityBefore = fileFacts(tower.paths.activity)
      let result
      try {
        result = await callInspect(tools, repo)
      } finally {
        deps.vcs = originalVcs
      }
      assert.equal(result.view, 'cleanup', scenario.label)
      assert.deepEqual(result.settings, CODE_DEFAULTS, scenario.label)
      assert.deepEqual(result.inventory, emptyInventory, `${scenario.label}: state inventory remains exact`)
      assert.deepEqual(result.advisory, {
        category: 'E',
        available: false,
        reason: scenario.reason,
        root,
        count: null,
        items: [],
      }, scenario.label)
      assert.equal(result.advisory.count === null, true, `${scenario.label}: unknown is never zero`)
      const serialized = JSON.stringify(result)
      assert.equal(serialized.includes(secretPath), false, `${scenario.label}: raw error paths are not leaked`)
      assert.equal(serialized.includes('fatal:'), false, `${scenario.label}: raw error text is not copied`)
      assert.equal(result.plan.aggregates.byReason['category-disabled'], 0, `${scenario.label}: no category-disabled decision for an empty state`)
      assert.equal(result.plan.category, 'cleanup')
      assert.equal(result.plan.readOnly, true)
      assert.deepEqual(result.plan.decisions, [], `${scenario.label}: an empty realized state has no candidate rows, never a guessed removable item`)
      assert.equal(result.plan.aggregates.total, 0)
      assert.equal(serialized.includes('"executable":true'), false)
      assert.deepEqual(fileFacts(tower.paths.state), stateBefore, `${scenario.label}: state unchanged`)
      assert.deepEqual(fileFacts(tower.paths.activity), activityBefore, `${scenario.label}: activity unchanged`)
    }
    assert.equal(toggled.length, scenarios.length)
    deps.vcs = originalVcs

    // A Tower read view whose VCS port exposes no worktree-list reader (for
    // example a degraded/older embedder) still returns a truthful unavailable
    // advisory instead of throwing or claiming an empty confirmed list.
    const withoutListReader = Object.create(tower)
    withoutListReader.deps = { ...tower.deps, vcs: { ...originalVcs, listWorktrees: undefined } }
    const missingReader = await runCleanupView({}, {}, { openTower: async () => withoutListReader })
    assert.deepEqual(missingReader.settings, CODE_DEFAULTS)
    assert.deepEqual(missingReader.inventory, emptyInventory)
    assert.deepEqual(missingReader.advisory, {
      category: 'E',
      available: false,
      reason: 'git-unavailable',
      root,
      count: null,
      items: [],
    })

    // A read aborted mid-observation must not return an empty confirmed list.
    const controller = new AbortController()
    let abortCalls = 0
    installVcs(async () => {
      abortCalls += 1
      controller.abort()
      return []
    })
    try {
      const aborted = await callInspect(tools, repo, { signal: controller.signal })
      assert.equal(abortCalls, 1)
      assert.deepEqual(aborted.advisory, {
        category: 'E',
        available: false,
        reason: 'cancelled',
        root,
        count: null,
        items: [],
      })
      assert.deepEqual(aborted.inventory, emptyInventory)
    } finally {
      deps.vcs = originalVcs
    }

    // Stable reason classification is pure and never returns raw messages.
    assert.equal(cleanupAdvisoryFailureReason({ code: 'ENOENT' }), 'git-unavailable')
    assert.equal(cleanupAdvisoryFailureReason({ timedOut: true }), 'git-timeout')
    assert.equal(cleanupAdvisoryFailureReason({ cancelled: true }), 'cancelled')
    assert.equal(cleanupAdvisoryFailureReason({ name: 'AbortError' }), 'cancelled')
    assert.equal(cleanupAdvisoryFailureReason(new Error('boom')), 'worktree-list-failed')
    assert.equal(cleanupAdvisoryFailureReason(new Error('boom'), { aborted: true }), 'cancelled')
    assert.equal(cleanupAdvisoryFailureReason(null), 'worktree-list-failed')
  } finally {
    configureRuntime({})
    removeTemp(tempRoot)
  }
})
