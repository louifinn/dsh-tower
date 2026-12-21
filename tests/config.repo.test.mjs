import './helpers/ptc-stub.mjs'
// Repository-level configuration: <git-common-dir>/dsh-tower/config.json.
// Precedence: code defaults < profile config < repository config < tool args.
// Run with: node --test "tests/*.test.mjs"
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { removeTemp } from './helpers/cleanup.mjs'

import { resolveTowerConfig } from '../domain/config/schema.js'
import { Tower } from '../host/tower.js'
import { configureRuntime, repoConfigPath, runtimeConfig } from '../host/config.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-config-'))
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

function writeRepoConfig(repo, value) {
  const file = repoConfigPath(path.join(repo, '.git'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2))
  return file
}

test('repo config: path is exposed, missing file is not an error', async () => {
  const { root, repo } = makeRepo()
  try {
    const tower = await Tower.open(repo)
    const expected = path.join(repo, '.git', 'dsh-tower', 'config.json')
    assert.equal(tower.config.configPath, expected)
    assert.equal(tower.config.repoConfigPresent, false)
    assert.equal(tower.config.merge.timeoutMs, 900000)
    assert.equal(tower.config.spawn.workerPreset, 'tower-worker')

    await tower.init({})
    const status = await tower.status()
    assert.equal(status.config.path, expected)
    assert.equal(status.config.repoConfigPresent, false)
    assert.equal(status.config.spawn.reviewerPreset, 'tower-reviewer')
    assert.deepEqual(status.findingsByStatus, { open: 0, triaged: 0, fixed: 0, wontfix: 0 })
  } finally {
    removeTemp(root)
  }
})

test('repo config: overrides profile values and keeps unset profile values', async () => {
  const { root, repo } = makeRepo()
  try {
    configureRuntime({
      merge: { timeoutMs: 300000 },
      spawn: { maxDepth: 2 },
      review: { maxRoundsPerReviewer: 3 },
    })
    writeRepoConfig(repo, {
      merge: { timeoutMs: 60000 },
      spawn: { workerPreset: 'custom-worker' },
      review: { maxRoundsPerReviewer: 1 },
    })
    const tower = await Tower.open(repo)
    assert.equal(tower.config.merge.timeoutMs, 60000, 'repo value wins over profile')
    assert.equal(tower.config.spawn.workerPreset, 'custom-worker', 'repo value wins over profile')
    assert.equal(tower.config.spawn.maxDepth, 2, 'profile value survives when the repo does not set it')
    assert.equal(tower.config.review.maxRoundsPerReviewer, 1)
    assert.equal(tower.config.repoConfigPresent, true)
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('repo config: review.mode resolves without the removed requireReview mirror (#F47)', async () => {
  const { root, repo } = makeRepo()
  try {
    configureRuntime({})
    for (const mode of ['required', 'optional']) {
      writeRepoConfig(repo, { review: { mode } })
      const tower = await Tower.open(repo)
      // The mode itself still drives the policy ...
      assert.equal(tower.config.review.mode, mode, `review.mode:${mode} survives the repository layer`)
      // ... and the retired alias is not injected into the resolved object.
      // Before #F47 the required layer carried requireReview:true and the
      // optional layer carried requireReview:false, so this assertion fails for
      // both values rather than only for the true mirror.
      assert.equal(
        'requireReview' in tower.config.review,
        false,
        `resolved review for mode:${mode} must not carry the removed requireReview key`,
      )
    }
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('repo config: mode.* keys cannot weaken the session mode guard', async () => {
  const { root, repo } = makeRepo()
  try {
    configureRuntime({})
    writeRepoConfig(repo, { section: 'repo-specific tower text', allowAgentControl: false, mode: { denyTools: ['noop'], workspaceLock: false } })
    const tower = await Tower.open(repo)
    assert.equal(tower.config.section, '')
    // #130 F17: the resolved default is materialized as '' (not `undefined`);
    // the built-in reminder still applies because '' is falsy at the call site.
    assert.equal(tower.config.mode.promptSection, '')
    assert.equal(tower.config.mode.allowAgentControl, false)
    assert.ok(tower.config.mode.denyTools.includes('create_goal'))
    assert.notDeepEqual(tower.config.mode.denyTools, ['noop'])

    writeRepoConfig(repo, { mode: { promptSection: 'repo text', allowAgentControl: false } })
    const both = await Tower.open(repo)
    assert.equal(both.config.section, '')
    assert.equal(both.config.mode.allowAgentControl, false)

    // A repo can tighten but cannot enable a profile-disabled control.
    configureRuntime({ mode: { allowAgentControl: false } })
    writeRepoConfig(repo, { mode: { allowAgentControl: true } })
    const cannotEnable = await Tower.open(repo)
    assert.equal(cannotEnable.config.mode.allowAgentControl, false)
    configureRuntime({})
  } finally {
    removeTemp(root)
  }
})

test('repo config: resolveTowerConfig is a one-pass fixed point (#130 F17)', () => {
  // `{}` used to resolve to `section:''` with no `mode.promptSection`; resolving
  // that output again then back-filled `mode.promptSection:''` from the legacy
  // alias, so one pass was not a fixed point.
  const once = resolveTowerConfig({})
  assert.equal(once.section, '')
  assert.equal(once.mode.promptSection, '')
  assert.ok(isDeepStrictEqual(once, resolveTowerConfig(once)), 'resolve(resolve({})) must deep-equal resolve({})')
  assert.equal(resolveTowerConfig({}).mode.allowAgentControl, true)

  // A legacy top-level `section` alias is folded into `mode` once, then stable.
  const legacy = resolveTowerConfig({ section: 'legacy text', allowAgentControl: false })
  assert.equal(legacy.section, 'legacy text')
  assert.equal(legacy.mode.promptSection, 'legacy text')
  assert.equal(legacy.mode.allowAgentControl, false)
  assert.ok(isDeepStrictEqual(legacy, resolveTowerConfig(legacy)))

  // The canonical key keeps winning over the alias, also on a re-resolve.
  const both = resolveTowerConfig({ section: 'legacy text', mode: { promptSection: 'canonical text' } })
  assert.equal(both.section, 'canonical text')
  assert.equal(both.mode.promptSection, 'canonical text')
  assert.ok(isDeepStrictEqual(both, resolveTowerConfig(both)))
})

test('repo config: ui.enabled is a profile-only switch and repository ui is rejected (#276)', async () => {
  const { root, repo } = makeRepo()
  try {
    configureRuntime({ ui: { enabled: false } })
    assert.equal(runtimeConfig().ui.enabled, false)
    writeRepoConfig(repo, { ui: { enabled: true } })
    await assert.rejects(
      () => Tower.open(repo),
      (error) =>
        error.code === 'config-invalid' &&
        /ui/.test(error.message) &&
        /profile-only/.test(error.message) &&
        /move ui\.enabled to the profile config/.test(error.message),
    )

    configureRuntime({})
    writeRepoConfig(repo, { ui: { enabled: false } })
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*ui.*profile-only/)

    // Shape/type validation still runs first: malformed ui values fail as
    // invalid booleans/objects, never silently ignored by the profile-only rule.
    writeRepoConfig(repo, { ui: { enabled: 'false' } })
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*ui\.enabled must be a boolean/)
    writeRepoConfig(repo, { ui: null })
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*ui must be an object/)
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('repo config: worktrees.root places new mission worktrees there', async () => {
  const { root, repo } = makeRepo()
  try {
    configureRuntime({})
    const worktreeRoot = path.join(root, 'custom-worktrees')
    writeRepoConfig(repo, { worktrees: { root: worktreeRoot } })
    const tower = await Tower.open(repo)
    await tower.init({})
    const planned = await tower.plan({ missions: [{ title: 'Repo config worktree', scope: ['src/**'] }] })
    const provisioned = await tower.provision({ missionId: planned.missions[0].id })
    assert.ok(provisioned.worktree.path.startsWith(worktreeRoot + path.sep), provisioned.worktree.path)
    assert.equal(provisioned.worktree.path, path.join(worktreeRoot, planned.missions[0].id))
  } finally {
    removeTemp(root)
  }
})

test('repo config: invalid JSON, unknown keys and bad values are rejected with stable codes', async () => {
  const { root, repo } = makeRepo()
  try {
    configureRuntime({})
    writeRepoConfig(repo, '{ this is not json')
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*not valid JSON/)

    writeRepoConfig(repo, { allowAgentToggle: true })
    await assert.rejects(() => Tower.open(repo), /\[tower:config-unknown-key\].*unknown key/)

    writeRepoConfig(repo, { review: { requireReview: true } })
    await assert.rejects(() => Tower.open(repo), /\[tower:config-unknown-key\].*review\.requireReview/)

    writeRepoConfig(repo, { spawn: { workerModel: { model: 'x', typo: 1 } } })
    // ADR 0027: removed 2.x model keys fail with an explicit migration error
    // naming spawn.models + spawn.defaults; no silent fallback, even in a repo.
    await assert.rejects(() => Tower.open(repo), (error) =>
      error.code === 'config-unknown-key' &&
      /spawn\.workerModel.*removed.*spawn\.models.*spawn\.defaults\.worker/.test(error.message))

    writeRepoConfig(repo, { merge: { timeoutMs: 5 } })
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\]/)

    writeRepoConfig(repo, '[]')
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*JSON object/)

    // Prototype-pollution style keys are rejected anywhere in the file.
    writeRepoConfig(repo, '{"mode":{"__proto__":{"polluted":true}}}')
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*forbidden key/)

    // A repository config is bounded so a huge file cannot stall every tool.
    writeRepoConfig(repo, ' '.repeat(1024 * 1024 + 1))
    await assert.rejects(() => Tower.open(repo), /\[tower:config-invalid\].*too large/)
  } finally {
    removeTemp(root)
  }
})

test('repo config: removed tests.autoChecks fails with a migration note naming the evidence reader (#149)', () => {
  // W4 removed the key because it existed only to copy a discovery projection
  // into the completion report; the receipt in mission.testRuns read by
  // domain/evidence.js is the replacement, and the unknown-key note says so.
  assert.throws(
    () => resolveTowerConfig({ tests: { autoChecks: true } }),
    (error) =>
      error.code === 'config-unknown-key' &&
      error.message.includes('tests.autoChecks') &&
      error.message.includes('testRuns') &&
      error.message.includes('domain/evidence.js') &&
      error.message.includes('docs/adr/0006-mission-shapes.md'),
  )
})

test('repo config: removed review.requireReview fails with a dated note naming review.mode (#M66)', () => {
  // 2.8.0 physically retired the one-release boolean alias. The unknown-key note
  // must name the surviving key, the value mapping and the removal date so an
  // operator can upgrade without guessing; rejection is the point, because a
  // silently ignored alias would change the review posture.
  assert.throws(
    () => resolveTowerConfig({ review: { requireReview: true } }),
    (error) =>
      error.code === 'config-unknown-key' &&
      error.message.includes('review.requireReview') &&
      error.message.includes('removed on 2026-11-11') &&
      error.message.includes('review.mode') &&
      error.message.includes('true -> required'),
  )
})

test('runtimeConfig does not cache the first resolved config across configureRuntime calls', async () => {
  const { configureRuntime, runtimeConfig } = await import('../host/config.js')
  try {
    configureRuntime({ git: { timeoutMs: 1111 } })
    assert.equal(runtimeConfig().git.timeoutMs, 1111)
    configureRuntime({ git: { timeoutMs: 2222 } })
    assert.equal(runtimeConfig().git.timeoutMs, 2222)
  } finally {
    configureRuntime({})
  }
})

test('two Tower instances in one process keep independent repository config', async () => {
  const first = makeRepo()
  const second = makeRepo()
  try {
    writeRepoConfig(first.repo, { spawn: { workerPreset: 'first-worker' } })
    writeRepoConfig(second.repo, { spawn: { workerPreset: 'second-worker' } })
    const a = await Tower.open(first.repo)
    const b = await Tower.open(second.repo)
    assert.equal(a.config.spawn.workerPreset, 'first-worker')
    assert.equal(b.config.spawn.workerPreset, 'second-worker')
    assert.notEqual(a.config.configPath, b.config.configPath)
  } finally {
    removeTemp(first.root)
    removeTemp(second.root)
  }
})
