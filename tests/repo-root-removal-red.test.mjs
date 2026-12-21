import './helpers/ptc-stub.mjs'
// #277 red proof: at the mission base commit (6c1c8c4) tower_init still accepts
// an explicit `repoRoot` when it equals the session cwd; at the fixed tip the
// same call is refused through the undeclared-key seam with the 3.0.0 migration
// message and creates no state. This focused test imports only modules that
// exist at the base commit, so it fails on the behavioural assertion there and
// passes at the tip.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { registerTowerTools } from './helpers/legacy-registry.mjs'

test('#277 red proof: an explicit repoRoot equal to cwd is refused, not accepted', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-red-reporoot-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  git(['init'])
  git(['config', 'user.email', 'tower@test'])
  git(['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(['add', '-A'])
  git(['commit', '-m', 'seed'])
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
  registerTowerTools(ctx)
  const exec = { agent: { id: 'tower-red', session: { header: { cwd: repo } } } }
  try {
    await assert.rejects(
      () => tools.get('tower_init').execute({ repoRoot: repo }, exec),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /dsh-tower 3\.0\.0 removed the explicit repoRoot parameter \(#277\)/)
        return true
      },
    )
    assert.equal(fs.existsSync(path.join(repo, '.git', 'dsh-tower', 'state.json')), false, 'the refused call created no state')
  } finally {
    removeTemp(root)
  }
})
