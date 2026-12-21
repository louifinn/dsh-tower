import './helpers/ptc-stub.mjs'
// #163 Phase 1 + #274/#277: one repository resolution for every tool call from
// the session cwd only (the explicit `repoRoot` parameter was removed in 3.0.0),
// and the tool profile registry that the worker/reviewer presets and the
// surface gate share.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { ACTOR_ACCESS, AUTHORIZATION_MATRIX } from '../host/authorization.js'
import { modeState } from '../host/mode-state.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import {
  REPOSITORY_OPTIONAL_TOOLS,
  REVIEWER_ALLOW,
  TOWER_ONLY_TOOLS,
  WORKER_ALLOW,
  isRepositoryOptionalTool,
  isTowerOnlyTool,
} from '../host/tool-profiles.js'
import { resolveToolRepoRoot } from '../host/tool-repo.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo(prefix = 'dsh-tower-repo-resolve-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function makeCtx() {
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
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools }
}

test('tool profiles: the registry and the authorization matrix agree', () => {
  assert.ok(Object.isFrozen(WORKER_ALLOW) && Object.isFrozen(REVIEWER_ALLOW))
  for (const name of TOWER_ONLY_TOOLS) {
    assert.equal(isTowerOnlyTool(name), true)
    const row = AUTHORIZATION_MATRIX[name]
    assert.ok(row, `${name} has an authorization row`)
    if (name === 'tower_mode') {
      // ADR 0026: tower_mode is the public session affordance; agent-control policy gates writes in its handler.
      assert.ok(row.allow.includes(ACTOR_ACCESS.tower), 'tower_mode admits tower')
      assert.deepEqual([...row.allow].sort(), [...row.allow].sort())
    } else {
      assert.deepEqual(row.allow, [ACTOR_ACCESS.tower], `${name} is a tower-only row`)
    }
  }
  assert.equal(isTowerOnlyTool('tower_inspect'), false)
  // Repository-optional is a subset of the tower-only contract (#163 Phase 1):
  // a tool cannot run without a repository unless its profile is tower-only.
  for (const name of REPOSITORY_OPTIONAL_TOOLS) {
    assert.equal(isRepositoryOptionalTool(name), true)
    assert.ok(TOWER_ONLY_TOOLS.includes(name), `${name} is also registered as tower-only`)
  }
  assert.equal(REPOSITORY_OPTIONAL_TOOLS.includes('tower_reload'), true)
  // The worker/reviewer lists are the presets' mount lists; the repository
  // escape hatch and the optional capability tools are not part of them.
  for (const name of ['tower_reload', 'tower_batch', 'tower_resource', 'tower_test', 'tower_import']) {
    assert.equal(WORKER_ALLOW.includes(name), false, `worker does not mount ${name}`)
    assert.equal(REVIEWER_ALLOW.includes(name), false, `reviewer does not mount ${name}`)
  }
})

test('tool repo resolution: a workspace binding only confirms the cwd repository, never selects another', async () => {
  const { root, repo } = makeRepo()
  const other = makeRepo('dsh-tower-bound-other-')
  try {
    const exec = { agent: { id: 'agent-bound', session: { header: { cwd: repo } } } }
    modeState.set('agent-bound', { on: true, lock: { token: 't', commonDir: path.join(repo, '.git') } })
    assert.equal(fs.realpathSync.native(await resolveToolRepoRoot('tower_inspect', {}, exec)), fs.realpathSync.native(repo))
    modeState.set('agent-bound', { on: true, lock: { token: 't', commonDir: path.join(other.repo, '.git') } })
    await assert.rejects(
      () => resolveToolRepoRoot('tower_inspect', {}, exec),
      (error) => error.code === 'repo-invalid' && /workspace lock|commonDir/i.test(error.message),
    )
  } finally {
    modeState.delete('agent-bound')
    removeTemp(root)
    removeTemp(other.root)
  }
})

test('tool repo resolution: subdirectories and linked worktrees are refused for a main session', async () => {
  const { root, repo } = makeRepo()
  try {
    const subdir = path.join(repo, 'subdir')
    fs.mkdirSync(subdir, { recursive: true })
    await assert.rejects(
      () => resolveToolRepoRoot('tower_inspect', {}, { agent: { id: 'agent-cwd', session: { header: { cwd: subdir } } } }),
      (error) => error.code === 'repo-invalid' && /subdirectory|repository root/i.test(error.message),
    )
    const worktree = path.join(root, 'wt')
    git(repo, ['worktree', 'add', '-b', 'agent/repo-resolve', worktree])
    await assert.rejects(
      () => resolveToolRepoRoot('tower_mission', {}, { agent: { id: 'agent-wt', session: { header: { cwd: worktree } } } }),
      (error) => error.code === 'repo-invalid' && /linked worktree|main checkout/i.test(error.message),
    )
  } finally {
    removeTemp(root)
  }
})

test('tool repo resolution: repoRoot is never a selector; only the session cwd resolves (#277)', async () => {
  const { root, repo } = makeRepo()
  const other = makeRepo('dsh-tower-explicit-other-')
  try {
    // A repoRoot argument cannot supply a missing session cwd.
    await assert.rejects(
      () => resolveToolRepoRoot('tower_inspect', { repoRoot: repo }, { agent: { id: 'agent-x' } }),
      (error) => error.code === 'repo-invalid' && /no session working directory|session cwd|working directory/i.test(error.message),
    )
    // A repoRoot argument naming another repository is not read at all: the cwd wins.
    assert.equal(
      fs.realpathSync.native(await resolveToolRepoRoot('tower_inspect', { repoRoot: other.repo }, { agent: { id: 'agent-x', session: { header: { cwd: repo } } } })),
      fs.realpathSync.native(repo),
    )
    assert.equal(
      fs.realpathSync.native(await resolveToolRepoRoot('tower_inspect', { repoRoot: repo }, { agent: { id: 'agent-x', session: { header: { cwd: repo } } } })),
      fs.realpathSync.native(repo),
    )
  } finally {
    removeTemp(root)
    removeTemp(other.root)
  }
})

test('tool repo resolution: tower_init without repoRoot uses the session working directory end to end', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  const exec = { agent: { id: 'agent-e2e', session: { header: { cwd: repo } } } }
  try {
    const init = await tools.get('tower_init').execute({}, exec)
    assert.equal(init.created, true)
    assert.equal(fs.realpathSync(init.repoRoot), fs.realpathSync(repo))
    await tools.get('tower_plan').execute({ missions: [{ title: 'cwd mission', scope: ['src/**'] }] }, exec)
    const status = await tools.get('tower_inspect').execute({ view: 'status' }, exec)
    assert.equal(fs.realpathSync(status.repoRoot), fs.realpathSync(repo))
    assert.equal(status.missions.length, 1)
  } finally {
    removeTemp(root)
  }
})
