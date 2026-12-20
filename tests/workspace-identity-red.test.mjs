import './helpers/ptc-stub.mjs'
// #274 red-proof: the base build resolved a subdirectory cwd to its repository
// root and accepted it; the strict contract refuses it with repo-invalid naming
// the cwd and the required root. Kept as a focused file so tower_verify(kind:"red")
// can prove the base failure against the green tip.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { resolveToolRepoRoot } from '../host/tool-repo.js'

test('#274 red proof: a subdirectory cwd is refused repo-invalid with the required root', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-red-identity-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  git(['init'])
  git(['config', 'user.email', 'tower@test'])
  git(['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(['add', '-A'])
  git(['commit', '-m', 'seed'])
  const subdir = path.join(repo, 'src')
  fs.mkdirSync(subdir)
  try {
    await assert.rejects(
      () => resolveToolRepoRoot('tower_inspect', {}, { agent: { id: 'red-proof', session: { header: { cwd: subdir } } } }),
      (error) => {
        assert.equal(error.code, 'repo-invalid')
        assert.match(error.message, /subdirectory|repository root/i)
        assert.ok(error.message.toLowerCase().includes(repo.toLowerCase()))
        return true
      },
    )
  } finally {
    removeTemp(root)
  }
})
