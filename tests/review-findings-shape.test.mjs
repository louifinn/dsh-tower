import './helpers/ptc-stub.mjs'
// #282: a verdict's findings are structured objects with Tower-assigned ids.
// Before this guard, `findings` was one markdown string (and #314 had already
// refused arrays that were stringified into comma-joined run-ons), so a finding
// could not be named, closed, or carried into a later round. The declared shape
// is now an array: prose is refused with the shape example, a new finding omits
// `id`, a later round must carry every id still open, and closure is explicit
// (`fixed`, or `wontfix` with a note). Legacy string rows stay readable as
// `findingsLegacy` prose (schema v5; nothing is backfilled).
//
// Drives the real `Tower` domain class against a temporary git repository, plus
// the registered `tower_review` / `tower_inspect` tools for the tool-facing
// path a reviewer and the tower actually use.
// Run with: node --test tests/review-findings-shape.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry, registerComponent } from '../host/capability-registry.js'
import { validateState } from '../domain/state.js'
import { validateJsonSchema } from './schema-validator.mjs'

const EXEC = { agent: { id: 'tower-agent' } }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seed(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  // Deterministic fixture bytes on every platform (Windows defaults to CRLF).
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/** A repository whose merge gate is on and whose M1 is completed and reviewable. */
async function reviewableMission(prefix) {
  const { root, repo } = seed(prefix)
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({
    missions: [{ title: 'Open finding ids', scope: ['src/**'], tasks: ['write file', 'commit'] }],
  })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])
  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId: 'agent-worker',
    parentSessionId: 'parent-1',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'done' })
  return { root, repo, tower, wt, branch: provisioned.worktree.branch }
}

async function recordReviewer(tower, wt, branch, name, agentId) {
  return tower.recordSpawn({
    missionId: 'M1',
    name,
    role: 'reviewer',
    agentId,
    parentSessionId: 'parent-review',
    cwd: wt,
    branch,
    reviewCommit: git(wt, ['rev-parse', 'HEAD']),
  })
}

/** The domain shape a reviewer submits; the tool path drops `agentId` (not declared). */
function routeInput(agentId, overrides = {}) {
  return {
    missionId: 'M1',
    agentId,
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'reviewed the diff',
    ...overrides,
  }
}

/** The state facts a refusal must leave untouched (round/reviews/status/activity). */
function snapshot(state) {
  return {
    revision: state.revision,
    reviewSeq: state.reviewSeq ?? 0,
    reviews: JSON.parse(JSON.stringify(state.reviews ?? [])),
    status: state.missions[0]?.status,
    notes: [...(state.missions[0]?.notes ?? [])],
  }
}

function activityLines(tower) {
  try {
    return fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').filter(Boolean).length
  } catch {
    return 0
  }
}

/** Assert one submission is refused with `pattern` and writes nothing at all. */
async function assertRefusedWithoutWrite(tower, submit, pattern) {
  const before = snapshot(await tower.load())
  const activityBefore = activityLines(tower)
  await assert.rejects(submit, (error) => {
    assert.equal(error.code, 'invalid-argument', `expected invalid-argument, got ${error.code}: ${error.message}`)
    assert.match(error.message, pattern)
    assert.match(error.message, /#282/)
    return true
  })
  assert.deepEqual(snapshot(await tower.load()), before, 'a refused verdict leaves the state untouched')
  assert.equal(activityLines(tower), activityBefore, 'a refused verdict records no activity')
}

function makeCtx() {
  __testResetComponentRegistry()
  registerComponent('tower-board')
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get() {
      return undefined
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  return { ctx, tools }
}

async function call(tools, name, args, execOverride = EXEC) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  const value = await tool.execute(args, execOverride)
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
  return value
}

/** Complete the mission again after a non-clean verdict, then record a fresh reviewer. */
async function reworkRound(tower, wt, branch) {
  await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'addressed the findings' })
  await recordReviewer(tower, wt, branch, 'reviewer-b', 'agent-review-b')
}

afterEach(() => {
  __testResetComponentRegistry()
})

test('prose findings is refused with the shape example and writes nothing', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-findings-prose-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')

    // The old clean-verdict sentinel is prose now: the refusal must name the
    // structured shape (an object example and `[]` for clean), not the old
    // "write none" rule.
    const refused = (findings) =>
      assertRefusedWithoutWrite(
        tower,
        () => tower.submitReview(routeInput('agent-review-a', { findings })),
        /findings must be an array of structured findings/,
      )
    await refused('none')
    await refused('one markdown finding')
    await refused({ severity: 'p1', requirement: 'nested' })
    await refused(42)
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview((() => {
        const input = routeInput('agent-review-a')
        delete input.findings
        return input
      })()),
      /findings is required/,
    )
    assert.equal(((await tower.load()).reviews ?? []).length, 0, 'no refusal wrote a review row')
  } finally {
    removeTemp(root)
  }
})

test('a clean verdict with findings [] lands and the findings view projects no ids', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-clean-')
  const { tools } = makeCtx()
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const submitted = await tower.submitReview(routeInput('agent-review-a', { checks: ['tsc', 'node --test'] }))
    assert.equal(submitted.review.status, 'clean')
    assert.deepEqual(submitted.review.findings, [])
    assert.equal(submitted.review.round, 1)

    const state = await tower.load()
    assert.deepEqual(state.reviews[0].findings, [], 'structured findings are stored as an array')
    assert.doesNotThrow(() => validateState(state, ''))

    const view = await call(tools, 'tower_inspect', { view: 'findings', repoRoot: repo, missionId: 'M1' })
    assert.equal(view.missionId, 'M1')
    assert.deepEqual(view.findings, [])
    assert.deepEqual(view.findingsLegacy, [])
    assert.deepEqual(view.open, { p1: [], p2: [], p3: [] })
    assert.equal(view.total, 0)
  } finally {
    removeTemp(root)
  }
})

test('a new finding is stored with a Tower-assigned id and projected with its opening round', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-assign-')
  const { tools } = makeCtx()
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const submitted = await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p1-1items',
        merge: 'fix-then-merge',
        findings: [{ severity: 'p1', file: 'src/a.txt', line: 1, requirement: 'the file must not end in a blank line' }],
      }),
    )
    assert.deepEqual(submitted.review.findings, [
      {
        id: 'F1-1',
        severity: 'p1',
        file: 'src/a.txt',
        line: 1,
        requirement: 'the file must not end in a blank line',
        status: 'open',
      },
    ])
    assert.equal(submitted.missionStatus, 'active', 'a non-clean verdict returns the mission to active')

    const view = await call(tools, 'tower_inspect', { view: 'findings', repoRoot: repo, missionId: 'M1' })
    assert.equal(view.total, 1)
    assert.deepEqual(view.open.p1, ['F1-1'])
    assert.deepEqual(view.findings, [
      {
        id: 'F1-1',
        severity: 'p1',
        file: 'src/a.txt',
        line: 1,
        requirement: 'the file must not end in a blank line',
        status: 'open',
        openedRound: 1,
        closedRound: null,
      },
    ])
  } finally {
    removeTemp(root)
  }
})

test('a later review that omits an open id is refused by name; fixed closes it', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-omission-')
  const { tools } = makeCtx()
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p1-1items',
        merge: 'fix-then-merge',
        findings: [{ severity: 'p1', requirement: 'the refusal names the id' }],
      }),
    )
    await reworkRound(tower, wt, branch)

    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-b')),
      /missing F1-1/,
    )
    await assertRefusedWithoutWrite(
      tower,
      () =>
        tower.submitReview(
          routeInput('agent-review-b', { findings: [{ severity: 'p2', requirement: 'another, unrelated defect' }] }),
        ),
      /missing F1-1/,
    )

    const closed = await tower.submitReview(
      routeInput('agent-review-b', {
        findings: [{ id: 'F1-1', status: 'fixed', note: 'the refusal now names the id' }],
      }),
    )
    assert.equal(closed.review.round, 2)
    assert.deepEqual(closed.review.findings, [
      {
        id: 'F1-1',
        severity: 'p1',
        requirement: 'the refusal names the id',
        status: 'fixed',
        note: 'the refusal now names the id',
      },
    ])
    const view = await call(tools, 'tower_inspect', { view: 'findings', repoRoot: repo, missionId: 'M1' })
    assert.equal(view.findings[0].status, 'fixed')
    assert.equal(view.findings[0].openedRound, 1)
    assert.equal(view.findings[0].closedRound, 2, 'the projection names the round that closed the finding')
    assert.deepEqual(view.open, { p1: [], p2: [], p3: [] })
  } finally {
    removeTemp(root)
  }
})

test('wontfix needs a note; with the note it closes the finding', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-findings-wontfix-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p2-1items',
        merge: 'fix-then-merge',
        findings: [{ severity: 'p2', requirement: 'the note explains a wontfix' }],
      }),
    )
    await reworkRound(tower, wt, branch)

    await assertRefusedWithoutWrite(
      tower,
      () =>
        tower.submitReview(
          routeInput('agent-review-b', { findings: [{ id: 'F1-1', status: 'wontfix' }] }),
        ),
      /wontfix; a note is required/,
    )
    const closed = await tower.submitReview(
      routeInput('agent-review-b', {
        findings: [{ id: 'F1-1', status: 'wontfix', note: 'documented behaviour; not a defect' }],
      }),
    )
    assert.equal(closed.review.findings[0].status, 'wontfix')
    assert.equal(closed.review.findings[0].note, 'documented behaviour; not a defect')
    assert.equal(closed.review.status, 'clean')
  } finally {
    removeTemp(root)
  }
})

test('tower_merge refuses while a p1 finding is open at the reviewed tip, naming the id', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-findings-merge-p1-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p1-1items',
        merge: 'fix-then-merge',
        findings: [{ severity: 'p1', requirement: 'the gate names F1-1' }],
      }),
    )
    // A p1 verdict returns the mission to active; completing again leaves the
    // reviewed tip unchanged, so the finding is still open at the reviewed tip.
    await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'still broken' })
    const blocked = await tower.merge({ missionId: 'M1' })
    assert.equal(blocked.ok, false)
    const finding = blocked.blockers.find((blocker) => blocker.code === 'findings-open')
    assert.ok(finding, `expected findings-open, got ${blocked.blockers.map((blocker) => blocker.code).join(', ')}`)
    assert.match(finding.detail, /F1-1/)
    assert.equal(blocked.blockers.some((blocker) => blocker.code === 'not-clean'), false, 'p1 is the findings-open path')

    await recordReviewer(tower, wt, branch, 'reviewer-b', 'agent-review-b')
    await tower.submitReview(
      routeInput('agent-review-b', {
        findings: [{ id: 'F1-1', status: 'fixed', note: 'the gate now names it' }],
      }),
    )
    const merged = await tower.merge({ missionId: 'M1' })
    assert.equal(merged.ok, true, JSON.stringify(merged.blockers ?? []))
  } finally {
    removeTemp(root)
  }
})

test('a p2 finding keeps the not-clean path: merge is blocked by status before closure', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-merge-p2-')
  const { tools } = makeCtx()
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await tower.submitReview(
      routeInput('agent-review-a', {
        status: 'p2-1items',
        merge: 'fix-then-merge',
        findings: [{ severity: 'p2', requirement: 'a p2 defect' }],
      }),
    )
    await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'not fixed yet' })
    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId: 'M1' })
    assert.ok(preflight.blockers.some((blocker) => blocker.code === 'not-clean'))
    assert.equal(
      preflight.blockers.some((blocker) => blocker.code === 'findings-open'),
      false,
      'only p1 findings get the id-naming blocker',
    )
  } finally {
    removeTemp(root)
  }
})

test('foreign, malformed, and never-assigned ids are refused by name', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-findings-ids-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const submit = (findings) => tower.submitReview(routeInput('agent-review-a', { findings }))
    await assertRefusedWithoutWrite(
      tower,
      () => submit([{ id: 'F2-1', status: 'fixed', note: 'other mission' }]),
      /belongs to another mission/,
    )
    await assertRefusedWithoutWrite(tower, () => submit([{ id: 'F1-9', status: 'fixed', note: 'ghost' }]), /never assigned to mission M1/)
    await assertRefusedWithoutWrite(tower, () => submit([{ id: 'M1-1', status: 'fixed', note: 'shape' }]), /must be shaped F1-<n>/)
    await assertRefusedWithoutWrite(
      tower,
      () => submit([{ severity: 'p1', requirement: 'first', prio: 'high' }]),
      /unknown field/,
    )
  } finally {
    removeTemp(root)
  }
})

test('the registered tower_review path refuses prose and stores the structured shape', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-tool-')
  const { tools } = makeCtx()
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const exec = { agent: { id: 'agent-review-a' } }
    const args = (overrides = {}) => ({
      repoRoot: repo,
      missionId: 'M1',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'reviewed the diff',
      ...overrides,
    })

    const before = snapshot(await tower.load())
    const activityBefore = activityLines(tower)
    await assert.rejects(
      () => call(tools, 'tower_review', args({ findings: 'none' }), exec),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /findings must be an array of structured findings/)
        assert.match(error.message, /severity/)
        assert.match(error.message, /#282/)
        return true
      },
    )
    assert.deepEqual(snapshot(await tower.load()), before, 'the tool refusal wrote nothing')
    assert.equal(activityLines(tower), activityBefore)

    const staged = await call(
      tools,
      'tower_review',
      args({ status: 'p1-1items', merge: 'fix-then-merge', findings: [{ severity: 'p1', requirement: 'tool path stores ids' }] }),
      exec,
    )
    assert.deepEqual(staged.review.findings.map((finding) => finding.id), ['F1-1'])

    const view = await call(tools, 'tower_inspect', { view: 'findings', repoRoot: repo, missionId: 'M1' })
    assert.deepEqual(view.open.p1, ['F1-1'])
  } finally {
    removeTemp(root)
  }
})
