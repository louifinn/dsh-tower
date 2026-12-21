import './helpers/ptc-stub.mjs'
// Plan-mode / Tower-mode mutual exclusion (2.1).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { plan as planDocument } from '../app/plan.js'
import { resolveLegacySurveyRead } from '../app/sharedCheckout.js'

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-plan-mode-'))
process.env.DSH_HOME = TEST_HOME
test.after(() => removeTemp(TEST_HOME))

const { applyFacadeOnly: apply } = await import('./helpers/legacy-registry.mjs')

function makeCtx(modePolicy = 'clear') {
  const tools = new Map()
  const commands = new Map()
  const listeners = new Map()
  const plan = { active: true, pending: false, calls: [] }
  const planMode = {
    get: () => ({ active: plan.active, pending: plan.pending }),
    set: (agent, active) => {
      plan.calls.push({ agent: agent.id, active })
      plan.active = active
      return 'committed'
    },
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'planMode') return planMode
      if (name === 'commands') return { register: (definition) => commands.set(definition.name, definition) }
      return undefined
    },
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    tools: {
      register: (definition) => (tools.set(definition.name, definition), () => {}),
      guard: () => () => {},
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback({ commands: { register: (definition) => commands.set(definition.name, definition) } })
    },
    emit() {},
  }
  return { ctx, tools, commands, listeners, plan }
}

const agent = { id: 'session-plan-test', steer() {}, inject() {}, session: { header: { cwd: TEST_HOME } } }

test('plan/tower: entering Tower clears an active plan by default', async () => {
  const { ctx, commands, plan } = makeCtx()
  apply(ctx, { mode: { planModePolicy: 'clear' } })
  const reply = await commands.get('tower').handler({ agent, rawInput: 'on', attachments: [] })
  assert.equal(reply.kind, 'success')
  assert.equal(plan.active, false)
  assert.deepEqual(plan.calls.map((call) => call.active), [false])
})

test('plan/tower: planModePolicy refuse rejects Tower entry while plan is active', async () => {
  const { ctx, commands } = makeCtx()
  apply(ctx, { mode: { planModePolicy: 'refuse' } })
  await assert.rejects(
    () => commands.get('tower').handler({ agent, rawInput: 'on', attachments: [] }),
    /plan mode is active/,
  )
})

test('plan/tower: a pre-step clears a plan re-activated while Tower mode is on', async () => {
  const { ctx, commands, listeners, plan } = makeCtx()
  apply(ctx, { mode: { planModePolicy: 'clear' } })
  await commands.get('tower').handler({ agent, rawInput: 'on', attachments: [] })
  plan.active = true
  const listener = listeners.get('agent/pre-step')
  assert.equal(typeof listener, 'function')
  const decision = await listener({ agent }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(plan.active, false)
  assert.equal(decision.kind, 'enter')
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A temp repository parked on a release branch, ready for a tower_init. */
function seedReleaseRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  git(repo, ['checkout', '-b', 'release/2.9.10'])
  return { root, repo }
}

/** The release cleanup #249 is about: detach HEAD, then delete the branch ref. */
function deleteReleaseBranch(repo, branch = 'release/2.9.10') {
  git(repo, ['branch', 'next'])
  git(repo, ['symbolic-ref', 'HEAD', 'refs/heads/next'])
  git(repo, ['update-ref', '-d', `refs/heads/${branch}`])
}

// #249 — a survey plan read the base with `git rev-parse <state.base>`; after
// release cleanup the plan died with the ambiguous-argument text. The planned
// read commit must come from the durable anchor, and the plan must say which
// fallback step answered.
//
// `Tower.plan` refuses before it reads anything when the live HEAD is not
// `state.base`; a deleted branch can never be the checked-out label, and a
// detached HEAD reads as a sha, so the public entry point cannot reach the base
// read at all. Drive the planning half directly, parked at the recorded tip
// with the branch ref gone, to pin the converted read.
test('#249: planning a survey after the base branch is deleted reads the recorded anchor', async () => {
  const { root, repo } = seedReleaseRepo('dsh-tower-plan-mode-deleted-base-')
  try {
    const tower = await Tower.open(repo)
    await tower.init({ base: 'release/2.9.10' })
    const anchor = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).baseCommit
    assert.match(anchor, /^[0-9a-f]{40}$/)

    git(repo, ['checkout', '--detach', anchor])
    git(repo, ['update-ref', '-d', 'refs/heads/release/2.9.10'])

    const planned = await planDocument(tower, {
      missions: [{ title: 'Survey after cleanup', kind: 'survey' }],
    })
    assert.deepEqual(planned.baseSource, {
      commit: anchor,
      source: 'baseCommit',
      ref: anchor,
      base: 'release/2.9.10',
    })
    const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
    const survey = state.missions.find((mission) => mission.id === 'M1')
    assert.equal(survey.readCommit, anchor)
    assert.deepEqual(survey.readDirty ?? [], [])
    assert.equal(state.baseCommit, anchor, 'planning reads the anchor and never rewrites it')
  } finally {
    removeTemp(root)
  }
})

// #249 — the v3 -> v4 migration anchors a planned-but-never-provisioned legacy
// survey from the state base ref. That resolution also has to survive cleanup.
test('#249: a legacy survey read anchors through baseCommit when the base branch is gone', async () => {
  const { root, repo } = seedReleaseRepo('dsh-tower-plan-mode-legacy-read-')
  try {
    const tower = await Tower.open(repo)
    await tower.init({ base: 'release/2.9.10' })
    const anchor = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).baseCommit

    deleteReleaseBranch(repo)

    const read = await resolveLegacySurveyRead(tower, {
      base: 'release/2.9.10',
      baseCommit: anchor,
      baseTag: null,
    })
    assert.equal(read.readCommit, anchor)
    assert.deepEqual(read.readDirty, [])
    assert.deepEqual(read.baseSource, {
      commit: anchor,
      source: 'baseCommit',
      ref: anchor,
      base: 'release/2.9.10',
    })
  } finally {
    removeTemp(root)
  }
})
