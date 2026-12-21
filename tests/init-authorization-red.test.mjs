import './helpers/ptc-stub.mjs'
// #275 red-proof: at the mission base commit `ensureRepository(plain, true)`
// ran `git init` plus an empty commit in a non-Git directory with no human
// approval at all (and a call-level auto_git_init:true overrode a disabled
// config). At the fixed tip the same autoGitInit path refuses with
// `repo-invalid` and creates nothing; repository creation is reachable only
// through the Host `userQuestions` approval flow in
// `host/git-init-authorization.js`. This focused test imports only modules and
// packages available at the base commit so it fails on a behavioural assertion
// there and passes at the tip.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { ensureRepository } from '../host/repo-init.js'

test('#275 red proof: autoGitInit at a non-Git cwd never runs git init without a human userQuestions approval', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-red-authorization-'))
  const plain = path.join(root, 'plain')
  fs.mkdirSync(plain)
  fs.writeFileSync(path.join(plain, 'notes.txt'), 'keep\n')
  try {
    await assert.rejects(
      () => ensureRepository(plain, true),
      (error) => {
        assert.equal(error.code, 'repo-invalid')
        assert.match(error.message, /not a git repository/i)
        return true
      },
    )
    assert.equal(fs.existsSync(path.join(plain, '.git')), false, 'no .git may exist without a human Initialize anyway answer')
    assert.equal(fs.existsSync(path.join(plain, '.git', 'dsh-tower', 'state.json')), false)
    assert.equal(fs.readFileSync(path.join(plain, 'notes.txt'), 'utf8'), 'keep\n')
  } finally {
    removeTemp(root)
  }
})
