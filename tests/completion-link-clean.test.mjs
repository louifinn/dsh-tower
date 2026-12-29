import './helpers/ptc-stub.mjs'
// #395: an intact recorded worktree `node_modules` link is Tower-owned, not a
// user change. On POSIX, git reports the symlink as untracked even when the
// repository ignores `node_modules/` (that pattern matches directories only),
// so completion used to refuse with `worktree-dirty` until the worker deleted
// the recorded link. Completion now excuses exactly that one untracked entry
// while it remains intact; every other change or link state stays dirty.
//
// Run with: node --test tests/completion-link-clean.test.mjs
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
import { createDefaultDeps } from '../adapters/default.js'

const ORIGINAL_DSH_HOME = process.env.DSH_HOME

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo(prefix = 'dsh-tower-completion-links-') {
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
  const subagents = {
    list: () => ['spawn'],
    startActivation: async (input) => {
      childSeq += 1
      const childId = 'child-' + childSeq
      activations.push({ ...input, childId })
      return {
        childId,
        // #448: the manual-owned plan attempt stays active until its worker
        // reports through tower_complete; the fake Host turn stays open.
        result: new Promise(() => {}),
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
  return { ctx, tools, activations }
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

async function expectDirty(tower, agentId, detail) {
  await assert.rejects(
    () => tower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' }),
    (error) => {
      assert.equal(error.code, 'worktree-dirty', `expected worktree-dirty, got ${error.code}: ${error.message}`)
      assert.match(error.message, detail)
      return true
    },
  )
}

afterEach(() => {
  __testResetComponentRegistry()
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
})

test('#395: completion is clean for an intact recorded node_modules link alone, while real changes and non-intact links stay dirty', async () => {
  const { root, repo } = makeRepo()
  const target = seedDependencies(repo)
  writeRepoConfig(repo, { spawn: { nodeModules: 'link' } })
  const { tools, activations } = makeCtx()
  const worktreeRoot = path.join(root, 'worktrees')
  let linkPath = null
  let foreign = null
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Recorded dependency link', scope: ['README.md'] }] })
    const report = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker', worktreeRoot })
    // #448: the fake Host turn stays open (result never resolves) so the
    // manual-owned plan attempt remains the live, mutably-owned attempt while
    // this test exercises completion admission and then the real completion.
    void settleSpawnOutcome

    assert.equal(activations.length, 1, 'the spawned worker owns mission M1')
    const worktree = report.worktree.path
    linkPath = path.join(worktree, 'node_modules')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'spawn created the recorded link')
    foreign = path.join(root, 'foreign-node-modules')
    fs.mkdirSync(foreign, { recursive: true })
    fs.writeFileSync(path.join(foreign, 'sentinel.txt'), 'foreign\n')

    let tower = await Tower.open(repo)
    const spawned = await tower.load()
    const mission = spawned.missions.find((entry) => entry.id === 'M1')
    const recorded = mission.worktree.nodeModulesLink
    assert.deepEqual(recorded, { target, path: linkPath, createdAt: report.nodeModulesLink.createdAt })
    const worker = spawned.roster.find((entry) => entry.missionId === 'M1' && entry.agentId === report.agentId)
    assert.ok(worker, 'the mission worker is on the roster')
    const agentId = worker.agentId

    // The worker commits a real change; the link stays untracked beside it.
    fs.writeFileSync(path.join(worktree, 'README.md'), 'changed in the mission\n')
    git(worktree, ['add', 'README.md'])
    git(worktree, ['commit', '-m', 'M1 change'])
    assert.equal(fs.readFileSync(path.join(linkPath, 'sentinel.txt'), 'utf8'), 'keep\n', 'linked dependencies remain readable')

    const status = git(worktree, ['status', '--porcelain'])
    assert.equal(status.split('\n').filter(Boolean).length, 1, `only the recorded link is untracked, saw: ${status}`)
    assert.match(status, /^\?\? node_modules\/?$/, 'git reports the recorded link as the one untracked entry')
    assert.equal(await tower.deps.vcs.isClean(worktree), false, 'generic isClean is unchanged and still sees the untracked link')
    assert.equal(await tower.isClean(worktree), false, 'Tower isClean is unchanged')
    assert.equal(typeof tower.deps.vcs.worktreeChanges, 'function', 'the default VCS port exposes structured worktreeChanges')
    const structured = await tower.deps.vcs.worktreeChanges(worktree)
    assert.deepEqual(
      structured,
      [{ status: '??', path: process.platform === 'win32' ? 'node_modules/' : 'node_modules', origPath: null }],
      'the structured status has exactly the one untracked link entry',
    )

    // The new behavior: the intact recorded link alone does not block admission.
    const prepared = await tower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' })
    assert.equal(prepared.mission.id, 'M1')

    // A VCS port without structured worktreeChanges (or one whose probe is
    // unavailable) falls back to raw porcelain output and reaches the same result.
    const deps = createDefaultDeps()
    const { worktreeChanges: _worktreeChanges, ...rawOnlyVcs } = deps.vcs
    const rawOnlyTower = await Tower.open(repo, { ...deps, vcs: rawOnlyVcs })
    assert.equal((await rawOnlyTower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' })).mission.id, 'M1')
    const failingStructuredTower = await Tower.open(repo, {
      ...deps,
      vcs: { ...rawOnlyVcs, worktreeChanges: async () => { throw new Error('structured probe unavailable') } },
    })
    assert.equal((await failingStructuredTower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' })).mission.id, 'M1')

    // A real untracked file beside the intact link is still dirty and named.
    const stray = path.join(worktree, 'notes.txt')
    fs.writeFileSync(stray, 'real user change\n')
    await expectDirty(tower, agentId, /notes\.txt/)
    fs.rmSync(stray)

    // An unrecorded link is just an untracked file: without the record it blocks.
    editState(tower, (state) => {
      delete state.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink
    })
    tower = await Tower.open(repo)
    assert.equal(await tower.deps.vcs.isClean(worktree), false)
    await expectDirty(tower, agentId, /node_modules/)
    editState(tower, (state) => {
      state.missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink = recorded
    })
    tower = await Tower.open(repo)
    assert.equal((await tower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' })).mission.id, 'M1')

    // Retargeted: the recorded path is still a link, but it no longer resolves
    // to the recorded target, so it is unrecorded for completion purposes.
    unlinkJunction(linkPath)
    makeJunction(foreign, linkPath)
    assert.equal(fs.realpathSync.native(linkPath), fs.realpathSync.native(foreign))
    await expectDirty(tower, agentId, /node_modules/)
    unlinkJunction(linkPath)
    makeJunction(target, linkPath)
    assert.equal((await tower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' })).mission.id, 'M1')

    // Replaced: a real untracked directory at the recorded path is not a link,
    // even though its name matches the record exactly.
    unlinkJunction(linkPath)
    fs.mkdirSync(linkPath)
    fs.writeFileSync(path.join(linkPath, 'index.js'), 'module.exports = {}\n')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), false)
    await expectDirty(tower, agentId, /node_modules/)
    fs.rmSync(linkPath, { recursive: true, force: true })
    makeJunction(target, linkPath)
    assert.equal((await tower.checkCompletion({ missionId: 'M1', agentId, report: 'ready to complete' })).mission.id, 'M1')

    // Finally the recorded, intact link alone lets the real completion land and
    // the recorded link is left in place for the worker's dependency access.
    const completed = await tower.complete({ missionId: 'M1', agentId, report: 'done with the recorded link intact' })
    assert.equal(completed.mission.status, 'completed')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'completion did not remove the recorded link')
    assert.equal(fs.readFileSync(path.join(linkPath, 'sentinel.txt'), 'utf8'), 'keep\n')
    tower = await Tower.open(repo)
    assert.equal((await tower.load()).missions.find((entry) => entry.id === 'M1').worktree.nodeModulesLink.target, target)
  } finally {
    unlinkJunction(linkPath)
    removeTemp(root)
  }
})
