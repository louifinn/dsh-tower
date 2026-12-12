// #314: a verdict's findings are one markdown string. Before this guard,
// `normalizeReviewVerdict` ran `String(input.findings ?? '')` over whatever it
// was given, so `findings: ['a', 'b']` was stored as the 2,162-character
// comma-joined run-on a pair of real reviews produced. The declared shape is
// now refused at the boundary, before any coercion: findings must be a string,
// checks an array of non-empty strings, and decision a string. Legacy rows keep
// their stored string findings as prose (the schema stays v5; nothing is
// repaired).
//
// Drives the real `Tower` domain class against a temporary git repository, plus
// the registered `tower_review` / `tower_inspect` tools for the tool-facing
// path a reviewer and the tower actually use.
// Run with: node --test tests/review-findings-shape.test.mjs
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { registerTowerTools } from '../host/tool-registry.js'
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
    missions: [{ title: 'Verdict shape', scope: ['src/**'], tasks: ['write file', 'commit'] }],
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
    findings: 'none',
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
    assert.match(error.message, /#314/)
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

afterEach(() => {
  __testResetComponentRegistry()
})

test('findings as an array is refused with the #314 message and writes nothing', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-findings-array-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')

    // The clean-status case proves the shape guard runs before the "a clean
    // verdict requires findings text none" rule: the old coercion would have
    // reached that message (or stored a,b with a non-clean status).
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { findings: ['a', 'b'] })),
      /one markdown string/,
    )
    const state = await tower.load()
    assert.equal((state.reviews ?? []).length, 0, 'no review row was appended')
    assert.equal(state.missions[0].status, 'completed', 'the mission status is unchanged')
  } finally {
    removeTemp(root)
  }
})

test('findings that is not a string is refused, never stringified', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-findings-scalar-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { findings: 42 })),
      /one markdown string/,
    )
    // An object is the same refusal: only a string is the declared shape.
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { findings: { text: 'nested' } })),
      /one markdown string/,
    )
  } finally {
    removeTemp(root)
  }
})

test('checks must be an array of non-empty strings', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-checks-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { checks: 'tsc' })),
      /checks must be an array of non-empty strings/,
    )
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { checks: ['tsc', ''] })),
      /a check must not be empty/,
    )
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { checks: ['tsc', 42] })),
      /each check must be a non-empty string/,
    )
  } finally {
    removeTemp(root)
  }
})

test('decision must be one string, not an array or a number', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-decision-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { decision: 42 })),
      /decision must be one string/,
    )
    await assertRefusedWithoutWrite(
      tower,
      () => tower.submitReview(routeInput('agent-review-a', { decision: ['first', 'second'] })),
      /decision must be one string/,
    )
  } finally {
    removeTemp(root)
  }
})

test('a clean verdict with findings "none" and a checks array still lands', async () => {
  const { root, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-clean-')
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const submitted = await tower.submitReview(routeInput('agent-review-a', { checks: ['tsc', 'node --test'] }))
    assert.equal(submitted.review.status, 'clean')
    assert.equal(submitted.review.mergeVerdict, 'merge')
    assert.equal(submitted.review.findings, 'none')
    assert.deepEqual(submitted.review.checks, ['tsc', 'node --test'])
    assert.equal(submitted.review.decision, 'reviewed the diff')
    const state = await tower.load()
    assert.equal(state.reviews.length, 1)
    assert.doesNotThrow(() => validateState(state, ''))
  } finally {
    removeTemp(root)
  }
})

test('the registered tower_review path refuses an array findings and writes nothing', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-tool-')
  const { tools } = makeCtx()
  try {
    await recordReviewer(tower, wt, branch, 'reviewer-a', 'agent-review-a')
    const exec = { agent: { id: 'agent-review-a' } }
    const args = (overrides = {}) => ({
      repoRoot: repo,
      missionId: 'M1',
      status: 'clean',
      merge: 'merge',
      findings: 'none',
      decision: 'reviewed the diff',
      ...overrides,
    })

    const before = snapshot(await tower.load())
    const activityBefore = activityLines(tower)
    await assert.rejects(
      () => call(tools, 'tower_review', args({ findings: ['a', 'b'] }), exec),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /one markdown string/)
        assert.match(error.message, /comma-joined run-on verdict/)
        assert.match(error.message, /#314/)
        return true
      },
    )
    assert.deepEqual(snapshot(await tower.load()), before, 'the tool refusal wrote nothing')
    assert.equal(activityLines(tower), activityBefore)

    // The same call shape lands once findings is the declared string, so the
    // refusal above is the verdict shape and not an authorization or repo path
    // problem.
    const ok = await call(tools, 'tower_review', args(), exec)
    assert.equal(ok.review.findings, 'none')
    assert.equal(ok.review.status, 'clean')
    assert.equal((await tower.load()).reviews.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('a legacy row whose findings is a plain string still renders as prose (#314)', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-review-shape-legacy-')
  const { tools } = makeCtx()
  try {
    const tip = await tower.revParse(wt, 'HEAD')
    const legacy = {
      id: 'R0',
      missionId: 'M1',
      branch,
      reviewedCommit: tip,
      status: 'p1-1items',
      mergeVerdict: 'hold',
      findings: 'legacy finding: the shape guard does not rewrite stored rows',
      checks: [],
      decision: 'legacy decision',
      reviewer: 'reviewer-legacy',
      reviewerRole: 'reviewer',
      at: 0,
    }
    await tower.deps.store.withLock(tower.paths, async (_paths, held) => {
      const state = await tower.load()
      state.reviews = [...(state.reviews ?? []), legacy]
      state.reviewSeq = 1
      state.revision += 1
      await tower.writeState(state, held)
    })

    const seeded = await tower.load()
    assert.doesNotThrow(() => validateState(seeded, ''), 'schema v5 keeps the legacy row readable')
    assert.equal(typeof seeded.reviews[0].findings, 'string')

    // The domain projection renders the stored string as one value, not a list.
    const detail = await tower.missionDetail('M1')
    assert.equal(detail.reviews[0].findings, legacy.findings)

    // The tower-facing read renders the same row, and it passes the advertised
    // output schema (the legacy string is the declared type).
    const viaTool = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.equal(viaTool.detail.reviews[0].findings, legacy.findings)
    assert.equal(Array.isArray(viaTool.detail.reviews[0].findings), false)
  } finally {
    removeTemp(root)
  }
})
