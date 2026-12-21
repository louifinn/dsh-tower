import './helpers/ptc-stub.mjs'
// #282: the 56 review rounds already in a live store carry prose findings from
// before the structured shape. They must stay readable and must never be
// backfilled with Tower-assigned ids: a legacy row is projected as
// `findingsLegacy` prose, contributes no open id, and never emits the
// id-naming `findings-open` blocker. Its review *status* still gates exactly as
// it did before (a p1 verdict keeps the not-clean path).
//
// Run with: node --test tests/review-findings-legacy.test.mjs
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
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

async function reviewableMission(prefix) {
  const { root, repo } = seed(prefix)
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }))
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'Legacy findings', scope: ['src/**'], tasks: ['write file', 'commit'] }] })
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

/** Write one review row exactly as the pre-#282 store holds it: findings prose. */
async function seedLegacyReview(tower, wt, branch, { status, mergeVerdict, findings }) {
  const tip = await tower.revParse(wt, 'HEAD')
  await tower.deps.store.withLock(tower.paths, async (_paths, held) => {
    const state = await tower.load()
    state.reviews = [
      ...(state.reviews ?? []),
      {
        id: 'R0',
        missionId: 'M1',
        branch,
        reviewedCommit: tip,
        status,
        mergeVerdict,
        findings,
        checks: [],
        decision: 'legacy decision',
        reviewer: 'reviewer-legacy',
        reviewerRole: 'reviewer',
        round: 1,
        at: 0,
      },
    ]
    state.reviewSeq = 1
    state.revision += 1
    await tower.writeState(state, held)
  })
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

afterEach(() => {
  __testResetComponentRegistry()
})

test('a legacy clean round renders as findingsLegacy prose and blocks nothing by id', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-legacy-clean-')
  const { tools } = makeCtx()
  try {
    const prose = '#314 legacy prose: the icon column is 2 chars wide'
    await seedLegacyReview(tower, wt, branch, { status: 'clean', mergeVerdict: 'merge', findings: prose })

    const state = await tower.load()
    assert.equal(typeof state.reviews[0].findings, 'string', 'the stored row is never rewritten')
    assert.doesNotThrow(() => validateState(state, ''), 'schema v5 keeps the legacy row readable')

    const view = await call(tools, 'tower_inspect', { view: 'findings', repoRoot: repo, missionId: 'M1' })
    assert.deepEqual(view.findings, [], 'legacy prose is never backfilled with ids')
    assert.equal(view.total, 0)
    assert.equal(view.legacyRounds, 1)
    assert.deepEqual(view.findingsLegacy, [
      { reviewId: 'R0', round: 1, reviewer: 'reviewer-legacy', at: 0, text: prose },
    ])

    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId: 'M1' })
    assert.equal(preflight.blockers.some((blocker) => blocker.code === 'findings-open'), false)
    assert.equal(preflight.blockers.some((blocker) => blocker.code === 'not-clean'), false)

    // A clean legacy verdict is still the clean verdict the gate reads.
    const merged = await tower.merge({ missionId: 'M1' })
    assert.equal(merged.ok, true, JSON.stringify(merged.blockers ?? []))
  } finally {
    removeTemp(root)
  }
})

test('a legacy p1 round keeps the not-clean path and never emits findings-open', async () => {
  const { root, repo, tower, wt, branch } = await reviewableMission('dsh-tower-findings-legacy-p1-')
  const { tools } = makeCtx()
  try {
    const prose = 'F1: the old prose finding that has no Tower id'
    await seedLegacyReview(tower, wt, branch, { status: 'p1-1items', mergeVerdict: 'hold', findings: prose })

    const view = await call(tools, 'tower_inspect', { view: 'findings', repoRoot: repo, missionId: 'M1' })
    assert.deepEqual(view.findings, [])
    assert.deepEqual(view.open, { p1: [], p2: [], p3: [] })
    assert.equal(view.findingsLegacy[0].text, prose)

    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId: 'M1' })
    assert.ok(preflight.blockers.some((blocker) => blocker.code === 'not-clean'))
    assert.equal(
      preflight.blockers.some((blocker) => blocker.code === 'findings-open'),
      false,
      'the new p1 blocker needs a structured id; legacy prose cannot satisfy it',
    )

    const blocked = await tower.merge({ missionId: 'M1' })
    assert.equal(blocked.ok, false)
    assert.ok(blocked.blockers.some((blocker) => blocker.code === 'not-clean'))
    assert.equal(blocked.blockers.some((blocker) => blocker.code === 'findings-open'), false)
  } finally {
    removeTemp(root)
  }
})
