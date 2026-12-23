import './helpers/ptc-stub.mjs'
// Verification for #284: recorded worktree dependency links (#218/F100).
//
// The shipped design is opt-in: spawn.nodeModules defaults to "none" and
// "link" creates <worktree>/node_modules as a junction to the baseline
// checkout's node_modules, recorded as worktree.nodeModulesLink. These tests
// pin the issue's acceptance criteria end to end (real spawn, real junction,
// real teardown/doctor), plus the retry path that reuses a recorded link.
//
// Run with: node --test tests/worktree-links.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry, registerComponent } from '../host/capability-registry.js'
import { Tower } from '../host/tower.js'
import { worktreeLinkIssue, worktreeLinksCheck } from '../host/doctor-links.js'
import { prepareLinkSafeRemoval, settleResidualWorktree } from '../app/reviewCheckout.js'
import { onlyRecordedDependencyLinkUntracked, recordedDependencyLinkIsIntact } from '../app/dependency-links.js'
import { createDefaultDeps } from '../adapters/default.js'

const ORIGINAL_DSH_HOME = process.env.DSH_HOME

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo(prefix = 'dsh-tower-links-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  const home = path.join(root, 'home')
  fs.mkdirSync(repo)
  fs.mkdirSync(home)
  process.env.DSH_HOME = home
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo, home }
}

function writeRepoConfig(repo, value) {
  const file = path.join(repo, '.git', 'dsh-tower', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function makeCtx() {
  __testResetComponentRegistry()
  registerComponent('tower-board')
  const tools = new Map()
  const activations = []
  let childSeq = 0
  let failNextActivation = false
  const subagents = {
    list: () => ['spawn'],
    startActivation: async (input) => {
      if (failNextActivation) {
        failNextActivation = false
        throw new Error('activation channel closed')
      }
      childSeq += 1
      const childId = 'child-' + childSeq
      activations.push({ ...input, childId })
      return {
        childId,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    sendMessage: async () => {},
    listDescendants: async () => [],
    interrupt: () => {},
  }
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      return undefined
    },
    emit() {},
    tools: {
      register: (definition) => (tools.set(definition.name, definition), () => {}),
      guard: () => () => {},
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  return { ctx, tools, activations, failNextActivation: () => { failNextActivation = true } }
}

async function call(tools, name, args) {
  const tool = tools.get(name)
  assert.ok(tool, name + ' is registered')
  return tool.execute(args, { agent: { id: 'tower-agent' } })
}

function seedDependencies(dir) {
  const target = path.join(dir, 'node_modules')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'sentinel.txt'), 'keep\n')
  return target
}

function makeJunction(target, linkPath) {
  if (process.platform === 'win32') fs.symlinkSync(target, linkPath, 'junction')
  else fs.symlinkSync(target, linkPath, 'dir')
}

// Never recurse through a junction in cleanup: remove only the link itself.
function unlinkJunction(linkPath) {
  if (!linkPath) return
  let info = null
  try {
    info = fs.lstatSync(linkPath)
  } catch {
    return
  }
  if (!info.isSymbolicLink()) return
  if (process.platform === 'win32') {
    const result = spawnSync('cmd.exe', ['/d', '/c', 'rmdir', linkPath], { encoding: 'utf8', windowsHide: true })
    if (result.status !== 0) {
      throw new Error('could not remove junction ' + linkPath + ': ' + String(result.stderr || result.stdout || ''))
    }
    return
  }
  fs.unlinkSync(linkPath)
}

/** ADR 0025: spawn returns before the detached activation outcome settles; poll until the fake child's roster row is terminal. */
async function settleSpawnOutcome(repo) {
  const deadline = Date.now() + 10000
  for (;;) {
    const tower = await Tower.open(repo)
    const rows = (await tower.load()).roster ?? []
    if (rows.length === 0 || rows.every((row) => row.state !== 'active' && row.state !== 'reserved')) return
    if (Date.now() > deadline) throw new Error('spawn background outcome never settled')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function editState(tower, mutate) {
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2) + '\n')
}

/** Mark a really spawned mission merged and clear its finished roster rows, as a merge leaves it. */
function markMerged(tower, missionId) {
  editState(tower, (state) => {
    const record = state.missions.find((entry) => entry.id === missionId)
    record.status = 'merged'
    record.mergedCommit = 'a'.repeat(40)
    record.mergedAt = Date.now()
    record.updatedAt = record.mergedAt
    state.roster = []
  })
}

afterEach(() => {
  __testResetComponentRegistry()
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
})

test('#284 AC1/AC3: an opted-in spawn link resolves dependencies, and one teardown removes the link and worktree while the target sentinel survives', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const harness = makeCtx()
  const { tools, activations } = harness
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Linked worktree', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)

    assert.equal(activations.length, 1, 'the linked worktree is handed to the worker')
    linkPath = path.join(report.worktree.path, 'node_modules')
    assert.deepEqual(report.nodeModulesLink, { target, path: linkPath, createdAt: report.nodeModulesLink.createdAt })
    assert.equal(typeof report.nodeModulesLink.createdAt, 'number')

    const tower = await Tower.open(repo)
    const spawned = await tower.load()
    const mission = spawned.missions.find((entry) => entry.id === 'M1')
    assert.deepEqual(mission.worktree.nodeModulesLink, { target, path: linkPath, createdAt: report.nodeModulesLink.createdAt })
    const row = spawned.roster.find((entry) => entry.name === 'worker-m1')
    assert.deepEqual(row.nodeModulesLink, mission.worktree.nodeModulesLink, 'the roster row records the same link')

    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'node_modules is a link, not a copied directory')
    assert.equal(fs.realpathSync.native(linkPath), fs.realpathSync.native(target))
    assert.equal(fs.readFileSync(path.join(linkPath, 'sentinel.txt'), 'utf8'), 'keep\n', 'the baseline dependency target resolves inside the worktree')

    markMerged(tower, 'M1')
    const torn = await call(tools, 'tower_teardown', { repoRoot: repo, force: true, full: true })

    assert.deepEqual(torn.removed, ['M1'], 'one teardown call removes the linked worktree')
    const decision = torn.decisions.find((entry) => entry.missionId === 'M1')
    assert.equal(decision.action, 'removed')
    assert.deepEqual(decision.nodeModulesLink, { action: 'removed', path: linkPath, target })
    assert.equal(fs.existsSync(linkPath), false, 'the recorded link was removed')
    assert.equal(fs.existsSync(report.worktree.path), false, 'the worktree directory was removed')
    assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'keep\n', 'the link target and its sentinel survive removal')

    const after = await tower.load()
    assert.equal(typeof after.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, 'number')
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.checks.find((entry) => entry.id === 'worktree-links').status, 'pass')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#284 AC2: a hand-made node_modules junction is refused by an opted-in spawn and kept by teardown, never followed', async () => {
  const { root, repo } = makeRepo()
  const baseline = seedDependencies(repo)
  const foreign = seedDependencies(root)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools, activations } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Hand-made link', scope: ['README.md'] }] })
    const tower = await Tower.open(repo)
    const provisioned = await tower.provision({ missionId: 'M1', worktreeRoot })
    linkPath = path.join(provisioned.worktree.path, 'node_modules')
    makeJunction(foreign, linkPath)

    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /already exists and is not the link this repository recorded/)
        assert.match(error.message, /delete the link, not its target/)
        return true
      },
    )
    assert.equal(activations.length, 0, 'the occupied path blocks spawn before any child starts')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the hand-made junction is kept')
    assert.equal(fs.realpathSync.native(linkPath), fs.realpathSync.native(foreign), 'it still points where its maker pointed it')
    assert.equal(fs.readFileSync(path.join(linkPath, 'sentinel.txt'), 'utf8'), 'keep\n')
    assert.equal(fs.readFileSync(path.join(foreign, 'sentinel.txt'), 'utf8'), 'keep\n', 'the hand-made link target survives the refused spawn')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n')

    const refused = await tower.load()
    assert.deepEqual(refused.roster ?? [], [], 'the refused spawn records no reservation')
    const mission = refused.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.worktree.nodeModulesLink, undefined, 'the hand-made link is never adopted as a recorded link')

    markMerged(tower, 'M1')
    const torn = await call(tools, 'tower_teardown', { repoRoot: repo, force: true, full: true })

    assert.deepEqual(torn.removed, [], 'the checkout holding an unrecorded link is not removed')
    const decision = torn.decisions.find((entry) => entry.missionId === 'M1')
    assert.equal(decision.action, 'keep')
    assert.match(decision.reason, /unrecorded link or junction kept in place; teardown never follows or deletes a link it did not create/)
    assert.equal(fs.existsSync(provisioned.worktree.path), true, 'the checkout is kept')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the hand-made junction is still there')
    assert.equal(fs.readFileSync(path.join(foreign, 'sentinel.txt'), 'utf8'), 'keep\n', 'its target sentinel survives teardown')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n')
    const kept = await tower.load()
    assert.equal(kept.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#284 AC2: a dangling hand-made junction is refused as an occupied path, not overwritten or followed', async () => {
  const { root, repo } = makeRepo()
  seedDependencies(repo)
  const foreign = seedDependencies(root)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools, activations } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Dangling hand-made link', scope: ['README.md'] }] })
    const tower = await Tower.open(repo)
    const provisioned = await tower.provision({ missionId: 'M1', worktreeRoot })
    linkPath = path.join(provisioned.worktree.path, 'node_modules')
    makeJunction(foreign, linkPath)
    fs.rmSync(foreign, { recursive: true, force: true })
    assert.equal(fs.existsSync(linkPath), false, 'a path-following existence check cannot see a dangling junction')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'lstat still sees the dangling junction')

    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /already exists and is not the link this repository recorded/)
        return true
      },
    )
    assert.equal(activations.length, 0)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the dangling hand-made junction is kept, not overwritten')
    const state = await tower.load()
    assert.equal(state.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink, undefined)
    assert.deepEqual(state.roster ?? [], [])
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#284 AC4: doctor warns naming the mission and stale path when a recorded link target vanished', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Dangling recorded link', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)
    linkPath = path.join(report.worktree.path, 'node_modules')

    const healthy = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(healthy.checks.find((entry) => entry.id === 'worktree-links').status, 'pass', 'a recorded link with its target present is clean')

    // The baseline install is removed out of band; the recorded junction dangles.
    fs.rmSync(target, { recursive: true, force: true })
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the dangling junction remains on disk')

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const dangling = doctor.checks.find((entry) => entry.id === 'worktree-links')
    assert.equal(dangling.status, 'warn')
    assert.match(dangling.detail, /\bmission M1\b/, 'the warning names the mission, not only its checkout path')
    assert.ok(dangling.detail.includes(linkPath), 'the warning names the stale link path')
    assert.ok(dangling.detail.includes(target), 'the warning names the vanished target')
    assert.match(dangling.detail, /dangling/)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'doctor reports the dangling link without removing or following it')
    const state = await (await Tower.open(repo)).load()
    assert.equal(state.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink.target, target)
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#284 retry: a recorded link that vanished is recreated instead of reported as still linked', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const harness = makeCtx()
  const { tools } = harness
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Retry missing link', scope: ['README.md'] }] })
    harness.failNextActivation()
    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot }),
      /activation channel closed/,
    )
    const tower = await Tower.open(repo)
    const recorded = (await tower.load()).missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink
    linkPath = recorded.path
    assert.equal(recorded.target, target)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true)

    unlinkJunction(linkPath)
    assert.equal(fs.existsSync(linkPath), false, 'the recorded link was removed outside Tower')

    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)
    assert.equal(report.nodeModulesLink.target, target)
    assert.equal(report.nodeModulesLink.path, linkPath)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the retry recreates the vanished link')
    assert.equal(fs.readFileSync(path.join(linkPath, 'sentinel.txt'), 'utf8'), 'keep\n', 'dependencies resolve again through the recreated link')
    const after = await tower.load()
    assert.equal(after.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink.path, linkPath)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.checks.find((entry) => entry.id === 'worktree-links').status, 'pass')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#284 retry: a recorded path now holding a hand-made link to another target is refused and kept', async () => {
  const { root, repo } = makeRepo()
  const baseline = seedDependencies(repo)
  const foreign = seedDependencies(root)
  fs.writeFileSync(path.join(foreign, 'sentinel.txt'), 'foreign\n')
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const harness = makeCtx()
  const { tools } = harness
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Retry replaced link', scope: ['README.md'] }] })
    harness.failNextActivation()
    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot }),
      /activation channel closed/,
    )
    const tower = await Tower.open(repo)
    const recorded = (await tower.load()).missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink
    linkPath = recorded.path
    unlinkJunction(linkPath)
    makeJunction(foreign, linkPath)

    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /already exists and is not the link this repository recorded/)
        return true
      },
    )
    assert.equal(harness.activations.length, 0, 'a hand-made replacement is not handed to a child as Tower\'s recorded link')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the hand-made replacement is kept')
    assert.equal(fs.realpathSync.native(linkPath), fs.realpathSync.native(foreign))
    assert.equal(fs.readFileSync(path.join(linkPath, 'sentinel.txt'), 'utf8'), 'foreign\n')
    assert.equal(fs.readFileSync(path.join(foreign, 'sentinel.txt'), 'utf8'), 'foreign\n', 'the hand-made target survives')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n')
    const state = await tower.load()
    assert.equal(state.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink.target, baseline, 'the old record is not rewritten to adopt the replacement')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#345: a recorded link retargeted to a hand-made junction warns in doctor and is kept by teardown', async () => {
  const { root, repo } = makeRepo()
  const baseline = seedDependencies(repo)
  const foreign = seedDependencies(root)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Retargeted recorded link', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)
    linkPath = path.join(report.worktree.path, 'node_modules')
    const tower = await Tower.open(repo)
    const recorded = (await tower.load()).missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink
    assert.deepEqual({ target: recorded.target, path: recorded.path }, { target: baseline, path: linkPath })

    // Replace Tower's recorded junction with a hand-made junction to another
    // existing directory while the record still names the baseline target.
    unlinkJunction(linkPath)
    makeJunction(foreign, linkPath)
    assert.equal(fs.realpathSync.native(linkPath), fs.realpathSync.native(foreign))

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const linkCheck = doctor.checks.find((entry) => entry.id === 'worktree-links')

    markMerged(tower, 'M1')
    const torn = await call(tools, 'tower_teardown', { repoRoot: repo, force: true, full: true })
    const decision = torn.decisions.find((entry) => entry.missionId === 'M1')
    const linkStillPresent = fs.existsSync(linkPath) && fs.lstatSync(linkPath).isSymbolicLink()
    const actual = fs.realpathSync.native(foreign)

    assert.deepEqual(
      { status: linkCheck.status, kept: linkStillPresent },
      { status: 'warn', kept: true },
      'doctor warns about the retargeted link and teardown keeps it instead of unlinking it as recorded',
    )
    assert.match(linkCheck.detail, /\bmission M1\b/, 'the warning names the mission')
    assert.ok(linkCheck.detail.includes(linkPath), 'the warning names the recorded link path')
    assert.match(linkCheck.detail, /retargeted/)
    assert.ok(linkCheck.detail.includes(actual), 'the warning names the actual target')
    assert.deepEqual(torn.removed, [], 'teardown refuses a worktree whose recorded link was retargeted')
    assert.equal(decision?.action, 'keep')
    assert.match(String(decision?.reason), /retargeted|unrecorded/)
    assert.equal(fs.realpathSync.native(linkPath), actual, 'the kept junction still points at its maker target')
    assert.equal(fs.readFileSync(path.join(foreign, 'sentinel.txt'), 'utf8'), 'keep\n', 'the foreign target survives teardown')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n', 'the baseline target is untouched')
    assert.equal(fs.existsSync(report.worktree.path), true, 'the checkout is kept')
    const after = await tower.load()
    assert.equal(after.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
    assert.deepEqual(after.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink, recorded, 'the record is not rewritten')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#345: a dangling recorded link is kept by teardown because its identity cannot be proven', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Dangling recorded link teardown', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)
    linkPath = path.join(report.worktree.path, 'node_modules')
    const tower = await Tower.open(repo)
    fs.rmSync(target, { recursive: true, force: true })
    markMerged(tower, 'M1')
    const torn = await call(tools, 'tower_teardown', { repoRoot: repo, force: true, full: true })
    const decision = torn.decisions.find((entry) => entry.missionId === 'M1')
    assert.deepEqual(torn.removed, [], 'an unprovable dangling link keeps the checkout so git never recurses through it')
    assert.equal(decision.action, 'keep')
    assert.match(String(decision.reason), /could not be verified/)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the dangling recorded junction is not unlinked')
    assert.equal(fs.existsSync(report.worktree.path), true, 'the checkout is kept')
    const after = await tower.load()
    assert.equal(after.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined)
    assert.equal(after.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink.target, target, 'the record survives')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#345: a recorded link path replaced by a real directory still reports replaced and is not unlinked as a link', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Replaced recorded link', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)
    linkPath = path.join(report.worktree.path, 'node_modules')
    const tower = await Tower.open(repo)
    unlinkJunction(linkPath)
    fs.mkdirSync(linkPath)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), false)

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const check = doctor.checks.find((entry) => entry.id === 'worktree-links')
    assert.equal(check.status, 'warn')
    assert.match(check.detail, /replaced/)
    assert.match(check.detail, /\bmission M1\b/)
    assert.ok(check.detail.includes(linkPath))

    markMerged(tower, 'M1')
    const torn = await call(tools, 'tower_teardown', { repoRoot: repo, force: true, full: true })
    const decision = torn.decisions.find((entry) => entry.missionId === 'M1')
    assert.deepEqual(torn.removed, ['M1'])
    assert.equal(decision.action, 'removed')
    assert.equal(decision.nodeModulesLink, undefined, 'a real directory is not unlinked as the recorded dependency link')
    assert.equal(fs.existsSync(linkPath), false, 'git removes the checkout with the ordinary directory')
    assert.equal(fs.existsSync(report.worktree.path), false)
    assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'keep\n', 'the recorded target is untouched')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#345: residual settlement keeps a retargeted recorded junction and still unlinks an intact one', async () => {
  const { root, repo } = makeRepo()
  const baseline = seedDependencies(repo)
  const foreign = seedDependencies(root)
  const tower = await Tower.open(repo)
  const retargetDir = path.join(root, 'residual-retarget')
  const intactDir = path.join(root, 'residual-intact')
  fs.mkdirSync(retargetDir)
  fs.mkdirSync(intactDir)
  const retargetLink = path.join(retargetDir, 'node_modules')
  const intactLink = path.join(intactDir, 'node_modules')
  const record = (linkPath) => ({ target: baseline, path: linkPath, createdAt: 1 })
  try {
    makeJunction(foreign, retargetLink)
    makeJunction(baseline, intactLink)
    const blocked = await settleResidualWorktree(tower, retargetDir, { path: retargetDir, nodeModulesLink: record(retargetLink) })
    const keptRow = blocked.decisions.find((entry) => entry.name === 'node_modules')
    assert.equal(keptRow.action, 'kept')
    assert.match(keptRow.reason, /retargeted/)
    assert.equal(fs.lstatSync(retargetLink).isSymbolicLink(), true)
    assert.equal(fs.realpathSync.native(retargetLink), fs.realpathSync.native(foreign))
    assert.equal(fs.readFileSync(path.join(foreign, 'sentinel.txt'), 'utf8'), 'keep\n')

    const settled = await settleResidualWorktree(tower, intactDir, { path: intactDir, nodeModulesLink: record(intactLink) })
    assert.equal(settled.decisions.find((entry) => entry.name === 'node_modules').action, 'removed')
    assert.equal(fs.existsSync(intactLink), false, 'the intact recorded link is unlinked')
    assert.equal(fs.existsSync(intactDir), false, 'the emptied residual shell is removed')
    assert.equal(fs.readFileSync(path.join(baseline, 'sentinel.txt'), 'utf8'), 'keep\n', 'the target contents survive')
  } finally {
    unlinkJunction(retargetLink)
    unlinkJunction(intactLink)
    removeTemp(root)
  }
})

test('#345: worktreeLinkIssue fails closed without a usable resolver and reports retargeted identity', async () => {
  const { root, repo } = makeRepo()
  const baseline = seedDependencies(repo)
  const tree = path.join(root, 'tree')
  const foreign = path.join(root, 'foreign')
  fs.mkdirSync(tree)
  fs.mkdirSync(foreign)
  fs.writeFileSync(path.join(foreign, 'sentinel.txt'), 'foreign\n')
  const linkPath = path.join(tree, 'node_modules')
  const worktree = { path: tree, nodeModulesLink: { target: baseline, path: linkPath, createdAt: 1 } }
  const canonicalPath = async (value) => fs.realpathSync.native(value)
  try {
    makeJunction(baseline, linkPath)
    const unavailable = await worktreeLinkIssue('M1', worktree)
    assert.equal(unavailable.reason, 'unverifiable', 'a missing resolver never passes a recorded link')
    assert.equal(unavailable.path, linkPath)
    assert.equal(unavailable.target, baseline)
    const failed = await worktreeLinkIssue('M1', worktree, async () => { throw new Error('probe unavailable') })
    assert.equal(failed.reason, 'unverifiable', 'a failed resolution never passes a recorded link')
    assert.equal(await worktreeLinkIssue('M1', worktree, { canonicalPath }), null, 'an intact recorded link resolves cleanly')

    unlinkJunction(linkPath)
    makeJunction(foreign, linkPath)
    const retargeted = await worktreeLinkIssue('M1', worktree, canonicalPath)
    assert.equal(retargeted.reason, 'retargeted')
    assert.equal(retargeted.target, baseline)
    assert.equal(retargeted.actual, fs.realpathSync.native(foreign))
    const check = worktreeLinksCheck([retargeted])
    assert.equal(check.status, 'warn')
    assert.match(check.detail, /\bmission M1\b/)
    assert.ok(check.detail.includes(linkPath))
    assert.ok(check.detail.includes(baseline))
    assert.ok(check.detail.includes(retargeted.actual))
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})


test('#345/F287-1: prepareLinkSafeRemoval fails closed when top-level inspection is unavailable or unreadable', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  const worktreeDir = path.join(root, 'worktree-uninspectable')
  fs.mkdirSync(worktreeDir)
  const linkPath = path.join(worktreeDir, 'node_modules')
  const worktree = { path: worktreeDir, nodeModulesLink: { target, path: linkPath, createdAt: 1 } }
  const base = createDefaultDeps()
  const canonicalPath = async (value) => fs.realpathSync.native(value)
  const towerFor = (store) => ({ deps: { store, ownership: { canonicalPath } } })
  const denied = () => Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' })
  const { lstat: _lstat, ...storeWithoutLstat } = base.store
  const { readdir: _readdir, ...storeWithoutReaddir } = base.store
  let unlinkCalls = 0
  const spyUnlink = (store) => ({
    ...store,
    unlink: async (value) => {
      unlinkCalls += 1
      return base.store.unlink(value)
    },
  })
  try {
    makeJunction(target, linkPath)
    const scenarios = [
      { label: 'lstat throws EACCES', store: spyUnlink({ ...base.store, lstat: async () => { throw denied() } }), namesEntry: true },
      { label: 'store lacks lstat', store: spyUnlink(storeWithoutLstat), namesEntry: true },
      { label: 'readdir throws EACCES', store: spyUnlink({ ...base.store, readdir: async () => { throw denied() } }), namesEntry: false },
      { label: 'store lacks readdir', store: spyUnlink(storeWithoutReaddir), namesEntry: false },
    ]
    for (const scenario of scenarios) {
      const plan = await prepareLinkSafeRemoval(towerFor(scenario.store), worktree)
      assert.equal(plan.blocked, true, scenario.label + ': prepareLinkSafeRemoval fails closed instead of returning blocked:false')
      assert.equal(plan.link, null, scenario.label + ': no link is treated as removed')
      assert.ok(plan.kept.length > 0, scenario.label + ': a kept reason is reported')
      const detail = plan.kept.map((row) => row.name + ': ' + row.reason).join(' | ')
      assert.ok(plan.kept.every((row) => typeof row.reason === 'string' && row.reason.length > 0), scenario.label + ': every kept row has a reason')
      if (scenario.namesEntry) {
        assert.match(detail, /node_modules/, scenario.label + ': the kept reason names the entry')
        assert.ok(detail.includes(linkPath), scenario.label + ': the kept reason names the entry path')
      } else {
        assert.ok(detail.includes(worktreeDir), scenario.label + ': the kept reason names the uninspectable directory path')
      }
      assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, scenario.label + ': the recorded junction is still on disk')
      assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'keep\n', scenario.label + ': the target contents survive')
    }
    assert.equal(unlinkCalls, 0, 'no failing inspection reaches store.unlink')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#345/F287-1: real teardown starts no git worktree removal when top-level inspection fails or loses lstat/readdir', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Uninspectable recorded link', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    await settleSpawnOutcome(repo)
    linkPath = path.join(report.worktree.path, 'node_modules')
    const tower = await Tower.open(repo)
    markMerged(tower, 'M1')
    const denied = () => Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' })
    const { lstat: _lstat, ...storeWithoutLstat } = createDefaultDeps().store
    const { readdir: _readdir, ...storeWithoutReaddir } = createDefaultDeps().store
    const scenarios = [
      { label: 'lstat throws EACCES', namesEntry: true, patch: (store) => ({ ...store, lstat: async () => { throw denied() } }) },
      { label: 'store lacks lstat', namesEntry: true, patch: () => storeWithoutLstat },
      { label: 'readdir throws EACCES', namesEntry: false, patch: (store) => ({ ...store, readdir: async () => { throw denied() } }) },
      { label: 'store lacks readdir', namesEntry: false, patch: () => storeWithoutReaddir },
    ]
    for (const scenario of scenarios) {
      const deps = createDefaultDeps()
      const store = scenario.patch(deps.store)
      const customTower = await Tower.open(repo, { ...deps, store })
      const gitCalls = []
      const realGit = customTower.git.bind(customTower)
      customTower.git = async (cwd, args, options) => {
        gitCalls.push([...args])
        return realGit(cwd, args, options)
      }
      const torn = await customTower.teardown({ force: true })
      const removalsStarted = gitCalls.filter((args) => args[0] === 'worktree' && args[1] === 'remove')
      assert.deepEqual(removalsStarted, [], scenario.label + ': no git worktree remove is started')
      assert.deepEqual(torn.removed, [], scenario.label + ': nothing is reported removed')
      const decision = torn.decisions.find((entry) => entry.missionId === 'M1')
      assert.equal(decision?.action, 'keep', scenario.label + ': the mission is kept')
      assert.match(String(decision?.reason), /no worktree was removed/, scenario.label + ': the keep reason explains no removal happened')
      if (scenario.namesEntry) {
        assert.match(String(decision?.reason), /node_modules/, scenario.label + ': the keep reason names the recorded entry')
      } else {
        assert.ok(String(decision?.reason).includes(report.worktree.path), scenario.label + ': the keep reason names the uninspectable checkout path')
      }
      assert.match(String(decision?.reason), /could not inspect|does not expose/, scenario.label + ': the keep reason explains the failed inspection')
      assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, scenario.label + ': the recorded junction is still on disk')
      assert.equal(fs.existsSync(report.worktree.path), true, scenario.label + ': the checkout is kept')
      assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'keep\n', scenario.label + ': the target contents survive')
      const state = await tower.load()
      assert.equal(state.missions.find((entry) => entry.id === 'M1').worktreeRemovedAt, undefined, scenario.label + ': state is not stamped removed')
    }
    // Sanity: with the real store intact the same recorded link is still removable.
    const healthy = await (await Tower.open(repo)).teardown({ force: true })
    assert.deepEqual(healthy.removed, ['M1'], 'an intact recorded link is still removable after the fail-closed attempts')
    assert.equal(fs.existsSync(linkPath), false, 'the intact recorded link was unlinked')
    assert.equal(fs.existsSync(report.worktree.path), false, 'the checkout was removed')
    assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'keep\n', 'the target contents survive the successful teardown')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#345/F287-1: settleResidualWorktree keeps unknown/uninspectable entries and reports unavailable inspection', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  const residualDir = path.join(root, 'residual-uninspectable')
  fs.mkdirSync(residualDir)
  const linkPath = path.join(residualDir, 'node_modules')
  const worktree = { path: residualDir, nodeModulesLink: { target, path: linkPath, createdAt: 1 } }
  const base = createDefaultDeps()
  const canonicalPath = async (value) => fs.realpathSync.native(value)
  const towerFor = (store) => ({ deps: { store, ownership: { canonicalPath } } })
  const denied = () => Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' })
  const { lstat: _lstat, ...storeWithoutLstat } = base.store
  const { readdir: _readdir, ...storeWithoutReaddir } = base.store
  try {
    makeJunction(target, linkPath)
    // Per-entry lstat failure: the unknown entry is kept, never treated as an ordinary file or unlinked.
    const deniedEntry = await settleResidualWorktree(towerFor({ ...base.store, lstat: async () => { throw denied() } }), residualDir, worktree)
    const deniedRow = deniedEntry.decisions.find((row) => row.name === 'node_modules')
    assert.equal(deniedRow?.action, 'kept')
    assert.match(String(deniedRow?.reason), /could not inspect/)
    assert.ok(String(deniedRow?.reason).includes(linkPath), 'the reason names the uninspectable entry path')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the junction is kept')
    // Missing lstat capability: with entries present, settle reports kept rows instead of claiming clean.
    const noLstat = await settleResidualWorktree(towerFor(storeWithoutLstat), residualDir, worktree)
    assert.equal(noLstat.available, false)
    const noLstatRow = noLstat.decisions.find((row) => row.name === 'node_modules')
    assert.equal(noLstatRow?.action, 'kept')
    assert.ok(String(noLstatRow?.reason).includes(linkPath), 'missing lstat keeps the named entry with its path')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the junction is kept without lstat')
    // readdir failure / missing: unavailable inspection never returns an empty clean decision list.
    for (const scenario of [
      { label: 'readdir throws EACCES', store: { ...base.store, readdir: async () => { throw denied() } } },
      { label: 'store lacks readdir', store: storeWithoutReaddir },
    ]) {
      const result = await settleResidualWorktree(towerFor(scenario.store), residualDir, worktree)
      assert.equal(result.available, false, scenario.label + ': reports unavailable')
      assert.ok(result.decisions.length > 0, scenario.label + ': does not claim success by omission')
      assert.ok(result.decisions.every((row) => row.action === 'kept'), scenario.label + ': rows are kept')
      assert.ok(result.decisions.some((row) => String(row.reason).includes(residualDir)), scenario.label + ': kept reason names the uninspectable directory')
      assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, scenario.label + ': the junction survives')
    }
    // A residual shell already gone after git removal is genuinely empty, not unknown.
    const gone = await settleResidualWorktree(towerFor(base.store), path.join(root, 'residual-already-gone'), null)
    assert.deepEqual(gone, { available: true, decisions: [] })
    // An intact recorded link still unlinks through settle while the target's contents survive.
    const settled = await settleResidualWorktree(towerFor(base.store), residualDir, worktree)
    assert.equal(settled.decisions.find((row) => row.name === 'node_modules')?.action, 'removed')
    assert.equal(fs.existsSync(linkPath), false)
    assert.equal(fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8'), 'keep\n')
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})

test('#395: completion link ownership accepts only the intact recorded worktree node_modules link', async () => {
  const { root, repo } = makeRepo()
  const baseline = seedDependencies(repo)
  const foreign = path.join(root, 'foreign-dependencies')
  fs.mkdirSync(foreign)
  fs.writeFileSync(path.join(foreign, 'sentinel.txt'), 'foreign\n')
  const tree = path.join(root, 'tree')
  fs.mkdirSync(tree)
  const linkPath = path.join(tree, 'node_modules')
  const canonicalPath = async (value) => fs.realpathSync.native(value)
  const store = createDefaultDeps().store
  const tower = { deps: { store, ownership: { canonicalPath } } }
  const record = { target: baseline, path: linkPath, createdAt: 1 }
  const worktree = (registration = record) => ({ path: tree, ...(registration === null ? {} : { nodeModulesLink: registration }) })
  const mission = (registration = record) => ({ worktree: worktree(registration) })
  const posixStatus = '?? node_modules\n'
  const windowsStatus = '?? node_modules/\n'
  const intact = (registration = record, probe = tower) => recordedDependencyLinkIsIntact(probe, worktree(registration))
  const onlyUntracked = (status, registration = record, cwd = tree) =>
    onlyRecordedDependencyLinkUntracked(tower, mission(registration), cwd, status)
  const { lstat: _lstat, ...storeWithoutLstat } = store
  try {
    assert.equal(await intact(), false, 'no link on disk is not intact')
    makeJunction(baseline, linkPath)

    // The single intact, recorded link is the only ownership completion may excuse.
    assert.equal(await intact(), true, 'the recorded link resolves to the recorded target directory')
    assert.equal(await onlyUntracked(posixStatus), true, 'POSIX reports the recorded symlink as `?? node_modules`')
    assert.equal(await onlyUntracked(windowsStatus), true, 'a Windows junction can be reported as `?? node_modules/`')
    assert.equal(await onlyUntracked('?? node_modules\r\n'), true, 'CRLF output names the same entry')
    const structured = (status, listed, origPath = null) => [{ status, path: listed, origPath }]
    assert.equal(await onlyUntracked(structured('??', 'node_modules')), true, 'structured worktreeChanges entry without the POSIX slash')
    assert.equal(await onlyUntracked(structured('??', 'node_modules/')), true, 'structured worktreeChanges entry with the Windows slash')
    assert.equal(await onlyUntracked(structured('??', 'node_modules/', null)), true, 'structured origPath null is the ordinary untracked entry')

    // Real changes beside or instead of the link always stay dirty.
    assert.equal(await intact(), true, 'the link itself is still intact while another file exists')
    assert.equal(await onlyUntracked(`${posixStatus}?? notes.txt\n`), false, 'a real untracked file is never excused')
    assert.equal(await onlyUntracked(`${windowsStatus}?? src/new.js\n`), false, 'another untracked path is never excused')
    assert.equal(await onlyUntracked([...structured('??', 'node_modules'), ...structured('??', 'notes.txt')]), false, 'structured output with a real untracked file is never excused')
    assert.equal(await onlyUntracked(' M README.md\n'), false, 'a tracked modification is never excused')
    assert.equal(await onlyUntracked(` M README.md\n${posixStatus}`), false, 'an intact link does not hide a tracked modification')
    assert.equal(await onlyUntracked(structured(' M', 'node_modules')), false, 'a tracked modification at the link name is never excused')
    assert.equal(await onlyUntracked(structured('??', 'node_modules', 'old-name')), false, 'a rename entry is never an untracked link')
    assert.equal(await onlyUntracked(structured('??', 'notes.txt')), false, 'a structured unrelated untracked file is never excused')
    assert.equal(await onlyUntracked('?? docs/\n'), false, 'an unrelated untracked directory is never excused')
    assert.equal(await onlyUntracked(''), false, 'an empty status is not the recorded-link exemption')
    assert.equal(await onlyUntracked([]), false, 'an empty structured change list is not the recorded-link exemption')
    assert.equal(await onlyUntracked([{ status: '??' }]), false, 'a malformed structured entry fails closed')
    assert.equal(await onlyUntracked(posixStatus, record, path.join(root, 'sandbox')), false, 'only the mission worktree itself is considered')

    // An unrecorded link (no record) is just an untracked symlink and stays dirty.
    assert.equal(await intact(null), false, 'a link without its record is not Tower-owned')
    assert.equal(await onlyUntracked(posixStatus, null), false, 'an unrecorded link is never excused')

    // A record for anything other than <worktree>/node_modules is not this link.
    assert.equal(await intact({ ...record, path: path.join(tree, 'other') }), false, 'a record naming another path does not match')
    assert.equal(await intact({ ...record, target: foreign }), false, 'a record naming another target is a retargeted link')
    assert.equal(await onlyUntracked(posixStatus, { ...record, target: foreign }), false, 'a retargeted link stays dirty')

    // Unverifiable ownership fails closed: no lstat, no canonical resolver, or a failed resolution.
    assert.equal(await intact(record, { deps: { store: storeWithoutLstat, ownership: { canonicalPath } } }), false, 'a store without lstat cannot prove the link')
    assert.equal(await intact(record, { deps: { store } }), false, 'a missing canonical resolver cannot prove the link')
    assert.equal(
      await intact(record, { deps: { store, ownership: { canonicalPath: async () => { throw new Error('probe unavailable') } } } }),
      false,
      'a failed resolution cannot prove the link',
    )

    // Replaced by a real directory (with a file so git reports it untracked).
    unlinkJunction(linkPath)
    fs.mkdirSync(linkPath)
    fs.writeFileSync(path.join(linkPath, 'index.js'), 'module.exports = {}\n')
    assert.equal(await intact(), false, 'a real directory is not the recorded link')
    assert.equal(await onlyUntracked(windowsStatus), false, 'a real untracked directory at the recorded name stays dirty')
    assert.equal(await onlyUntracked(posixStatus), false, 'a real directory is not excused without the trailing slash')
    fs.rmSync(linkPath, { recursive: true, force: true })

    // Replaced by a regular file.
    fs.writeFileSync(linkPath, 'not a link\n')
    assert.equal(await intact(), false, 'a regular file is not the recorded link')
    assert.equal(await onlyUntracked(posixStatus), false, 'a regular untracked file at the recorded name stays dirty')
    fs.rmSync(linkPath)

    // Missing link: even a stale status naming it cannot be exempted.
    assert.equal(await intact(), false, 'a missing recorded link is not intact')
    assert.equal(await onlyUntracked(posixStatus), false, 'a missing recorded link is never excused')
    assert.equal(await onlyUntracked(windowsStatus), false, 'a missing recorded link is never excused with a trailing slash')

    // Retargeted link: still a symlink at the recorded path, wrong target.
    makeJunction(foreign, linkPath)
    assert.equal(await intact(), false, 'a retargeted link is not intact')
    assert.equal(await onlyUntracked(posixStatus), false, 'a retargeted link stays dirty')
    assert.equal(fs.realpathSync.native(linkPath), fs.realpathSync.native(foreign))
    unlinkJunction(linkPath)

    // Dangling link: the recorded target directory vanished while the link remains.
    const danglingTarget = path.join(root, 'vanished-dependencies')
    fs.mkdirSync(danglingTarget)
    makeJunction(danglingTarget, linkPath)
    fs.rmSync(danglingTarget, { recursive: true, force: true })
    assert.equal(await intact(), false, 'a dangling recorded link is not intact')
    assert.equal(await onlyUntracked(posixStatus), false, 'a dangling recorded link stays dirty')
    unlinkJunction(linkPath)

    // Nothing here changed teardown or doctor ownership behavior: the intact
    // record is still recognized as intact once restored.
    makeJunction(baseline, linkPath)
    assert.equal(await intact(), true)
    assert.equal(await onlyUntracked(posixStatus), true)
  } finally {
    unlinkJunction(linkPath)
    if (fs.existsSync(linkPath)) fs.rmSync(linkPath, { recursive: true, force: true })
    removeTemp(root)
  }
})
