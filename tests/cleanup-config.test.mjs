import './helpers/ptc-stub.mjs'
// #406: worktrees.autoCleanup configuration — defaults, partial inheritance,
// code < profile < repository layering, and strict per-layer validation.
// Run with: node --test tests/cleanup-config.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { removeTemp } from './helpers/cleanup.mjs'
import {
  Config,
  DEFAULT_AUTO_CLEANUP,
  assertAutoCleanupValues,
  configSurface,
  resolveTowerConfig,
} from '../domain/config/schema.js'
import { Tower } from '../host/tower.js'
import { configureRuntime, readRepoConfig, repoConfigPath, runtimeConfig } from '../host/config.js'

const AUTO_KEYS = Object.freeze(['enabled', 'includeAbandoned', 'includeSandboxes', 'includeReviewCheckouts', 'includeLeftovers'])
const CODE_DEFAULTS = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-cleanup-config-'))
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

/** @param {any} error @param {string} code */
function hasCode(error, code) {
  return error?.code === code
}

test('cleanup default: missing worktrees/autoCleanup or {} resolves the five code defaults', () => {
  assert.deepEqual(DEFAULT_AUTO_CLEANUP, CODE_DEFAULTS)
  for (const raw of [
    {},
    { worktrees: {} },
    { worktrees: { autoCleanup: {} } },
    { worktrees: { autoCleanup: undefined } },
    { worktrees: { root: '' } },
  ]) {
    assert.deepEqual(resolveTowerConfig(raw).worktrees.autoCleanup, CODE_DEFAULTS, JSON.stringify(raw))
  }
  // Resolution is a fixed point for the nested section too.
  const once = resolveTowerConfig({ worktrees: { autoCleanup: { includeSandboxes: false } } })
  assert.deepEqual(resolveTowerConfig(once).worktrees.autoCleanup, {
    ...CODE_DEFAULTS,
    includeSandboxes: false,
  })
})

test('cleanup config surface: the five boolean leaves are counted individually under existing worktrees', () => {
  const surface = configSurface()
  const expected = AUTO_KEYS.map((key) => `worktrees.autoCleanup.${key}`)
  assert.deepEqual(
    surface.keys.filter((key) => key.startsWith('worktrees.autoCleanup.')),
    expected,
  )
  assert.equal(surface.count, 83, 'config keys 78 -> 83; no other key count changes')
  assert.equal(surface.sections.length, 24, 'the nested object is not a new section')
  assert.ok(surface.sections.includes('worktrees'))
  assert.ok(!surface.sections.includes('autoCleanup'))
  // A mixed policy object is deliberately still one counted key/row.
  assert.ok(surface.keys.includes('plan.autoReview'))
  assert.ok(!surface.keys.some((key) => key.startsWith('plan.autoReview.')))
  for (const key of expected) {
    const schema = Config.dict.worktrees.dict.autoCleanup.dict[key.slice('worktrees.autoCleanup.'.length)]
    assert.equal(schema.type, 'boolean', `${key} is a boolean leaf`)
    assert.equal(schema.meta.default, CODE_DEFAULTS[key.slice('worktrees.autoCleanup.'.length)])
    assert.ok(String(schema.meta.description ?? '').length > 10, `${key} carries a description`)
  }
})

test('cleanup config: partial objects inherit only omitted keys and every explicit false is preserved independently', () => {
  for (const key of AUTO_KEYS) {
    const flipped = !CODE_DEFAULTS[key]
    const actual = resolveTowerConfig({ worktrees: { autoCleanup: { [key]: flipped } } }).worktrees.autoCleanup
    assert.deepEqual(actual, { ...CODE_DEFAULTS, [key]: flipped }, `only ${key} changes`)
  }
  // Explicit false on every key is meaningful, never read as omission.
  const allFalse = Object.fromEntries(AUTO_KEYS.map((key) => [key, false]))
  assert.deepEqual(resolveTowerConfig({ worktrees: { autoCleanup: allFalse } }).worktrees.autoCleanup, allFalse)
  // Multi-key partial: one opt-in true, the rest inherited (or explicitly false).
  assert.deepEqual(resolveTowerConfig({ worktrees: { autoCleanup: { includeAbandoned: true, includeLeftovers: false } } }).worktrees.autoCleanup, {
    enabled: true,
    includeAbandoned: true,
    includeSandboxes: true,
    includeReviewCheckouts: true,
    includeLeftovers: false,
  })
})

test('cleanup config layering: code defaults < profile < repository, with explicit false preserved at each layer', async () => {
  const { root, repo } = makeRepo()
  try {
    // Profile layer over code defaults.
    configureRuntime({
      worktrees: {
        autoCleanup: { enabled: false, includeAbandoned: true, includeSandboxes: false },
      },
    })
    assert.deepEqual(runtimeConfig().worktrees.autoCleanup, {
      enabled: false,
      includeAbandoned: true,
      includeSandboxes: false,
      includeReviewCheckouts: true,
      includeLeftovers: true,
    })
    const profileOnly = await Tower.open(repo)
    assert.deepEqual(profileOnly.config.worktrees.autoCleanup, {
      enabled: false,
      includeAbandoned: true,
      includeSandboxes: false,
      includeReviewCheckouts: true,
      includeLeftovers: true,
    })

    // Repository layer overrides only the keys it names; the rest survive from
    // the resolved profile, including explicit false values.
    writeRepoConfig(repo, {
      worktrees: {
        autoCleanup: { enabled: true, includeReviewCheckouts: false, includeLeftovers: false },
      },
    })
    const repoLayer = await Tower.open(repo)
    assert.deepEqual(repoLayer.config.worktrees.autoCleanup, {
      enabled: true,
      includeAbandoned: true,
      includeSandboxes: false,
      includeReviewCheckouts: false,
      includeLeftovers: false,
    })

    // A repository {} inherits every key from profile; it does not reset to code defaults.
    writeRepoConfig(repo, { worktrees: { autoCleanup: {} } })
    const emptyRepo = await Tower.open(repo)
    assert.deepEqual(emptyRepo.config.worktrees.autoCleanup, {
      enabled: false,
      includeAbandoned: true,
      includeSandboxes: false,
      includeReviewCheckouts: true,
      includeLeftovers: true,
    })

    // Profile true overridden by repository false, and profile false overridden by repository true.
    configureRuntime({ worktrees: { autoCleanup: { enabled: true, includeAbandoned: false, includeLeftovers: true } } })
    writeRepoConfig(repo, {
      worktrees: { autoCleanup: { enabled: false, includeAbandoned: true, includeLeftovers: false } },
    })
    const explicitOverrides = await Tower.open(repo)
    assert.deepEqual(explicitOverrides.config.worktrees.autoCleanup, {
      enabled: false,
      includeAbandoned: true,
      includeSandboxes: true,
      includeReviewCheckouts: true,
      includeLeftovers: false,
    })

    // A repository section without autoCleanup leaves the profile values alone.
    writeRepoConfig(repo, { worktrees: { root: path.join(root, 'elsewhere') } })
    const unrelatedRepo = await Tower.open(repo)
    assert.deepEqual(unrelatedRepo.config.worktrees.autoCleanup, {
      enabled: true,
      includeAbandoned: false,
      includeSandboxes: true,
      includeReviewCheckouts: true,
      includeLeftovers: true,
    })
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('cleanup profile validation: non-plain section and non-boolean keys fail config-invalid; unknown keys fail config-unknown-key', () => {
  for (const section of [null, [], 'enabled', '', 0, 1, true, false]) {
    assert.throws(
      () => resolveTowerConfig({ worktrees: { autoCleanup: section } }),
      (error) =>
        hasCode(error, 'config-invalid') &&
        /worktrees\.autoCleanup must be an object/.test(error.message) &&
        !error.message.includes('must be a boolean'),
      `section ${JSON.stringify(section)}`,
    )
  }
  for (const key of AUTO_KEYS) {
    for (const value of [null, 'true', 'false', '', 'yes', 0, 1, -1, 0.5, NaN, Infinity, [], ['true'], {}]) {
      assert.throws(
        () => resolveTowerConfig({ worktrees: { autoCleanup: { [key]: value } } }),
        (error) =>
          hasCode(error, 'config-invalid') &&
          error.message.includes(`worktrees.autoCleanup.${key} must be a boolean`),
        `${key} = ${String(value)}`,
      )
    }
    // Both real booleans are accepted for every key.
    for (const value of [true, false]) {
      assert.equal(resolveTowerConfig({ worktrees: { autoCleanup: { [key]: value } } }).worktrees.autoCleanup[key], value)
    }
  }
  for (const badKey of ['enabledd', 'Enabled', 'includeEverything', 'cleanup', 'root']) {
    assert.throws(
      () => resolveTowerConfig({ worktrees: { autoCleanup: { [badKey]: true } } }),
      (error) =>
        hasCode(error, 'config-unknown-key') &&
        error.message.includes(`worktrees.autoCleanup.${badKey}`),
      badKey,
    )
  }
  // Unknown wins over the would-be default; valid siblings do not hide it.
  assert.throws(
    () => resolveTowerConfig({ worktrees: { autoCleanup: { enabled: false, extra: false } } }),
    (error) => hasCode(error, 'config-unknown-key') && error.message.includes('worktrees.autoCleanup.extra'),
  )
  // Direct strict validation is available to every layer and names the value class.
  assert.throws(
    () => assertAutoCleanupValues({ worktrees: { autoCleanup: { includeAbandoned: 'true' } } }, 'layer'),
    (error) => hasCode(error, 'config-invalid') && /^\[tower:config-invalid\] layer worktrees\.autoCleanup\.includeAbandoned must be a boolean/.test(error.message),
  )
  assert.doesNotThrow(() => assertAutoCleanupValues({ worktrees: { autoCleanup: { includeAbandoned: false } } }, 'layer'))
  assert.doesNotThrow(() => assertAutoCleanupValues({}, 'layer'))
})

test('cleanup profile runtime: configureRuntime refuses invalid values instead of coercing or falling back', () => {
  configureRuntime({})
  try {
    assert.throws(
      () => configureRuntime({ worktrees: { autoCleanup: { enabled: null } } }),
      (error) => hasCode(error, 'config-invalid') && /enabled must be a boolean \(got null\)/.test(error.message),
    )
    assert.throws(
      () => configureRuntime({ worktrees: { autoCleanup: { includeSandboxes: 0 } } }),
      (error) => hasCode(error, 'config-invalid') && /includeSandboxes must be a boolean \(got 0\)/.test(error.message),
    )
  } finally {
    configureRuntime({})
  }
  assert.deepEqual(runtimeConfig().worktrees.autoCleanup, CODE_DEFAULTS)
})

test('cleanup repository validation: strict types and unknown nested keys fail at the repository layer with stable codes', async () => {
  const { root, repo } = makeRepo()
  const commonDir = path.join(repo, '.git')
  try {
    configureRuntime({ worktrees: { autoCleanup: { enabled: false, includeAbandoned: true } } })
    for (const section of [null, [], 'on', 1, false]) {
      writeRepoConfig(repo, { worktrees: { autoCleanup: section } })
      await assert.rejects(
        () => readRepoConfig(commonDir),
        (error) => hasCode(error, 'config-invalid') && /worktrees\.autoCleanup must be an object/.test(error.message),
        `repo section ${JSON.stringify(section)}`,
      )
    }
    for (const key of AUTO_KEYS) {
      for (const value of [null, 'true', 'false', 0, 1, [], {}]) {
        writeRepoConfig(repo, { worktrees: { autoCleanup: { [key]: value } } })
        await assert.rejects(
          () => readRepoConfig(commonDir),
          (error) =>
            hasCode(error, 'config-invalid') &&
            error.message.includes(`worktrees.autoCleanup.${key} must be a boolean`),
          `repo ${key} = ${String(value)}`,
        )
      }
    }
    for (const badKey of ['enabledd', 'includeEverything']) {
      writeRepoConfig(repo, { worktrees: { autoCleanup: { [badKey]: true } } })
      await assert.rejects(
        () => readRepoConfig(commonDir),
        (error) => hasCode(error, 'config-unknown-key') && error.message.includes(`worktrees.autoCleanup.${badKey}`),
        `repo unknown ${badKey}`,
      )
    }
    // A full Tower.open refuses the invalid repository layer too; the valid
    // profile never silently wins over a bad repo value.
    writeRepoConfig(repo, { worktrees: { autoCleanup: { enabled: null } } })
    await assert.rejects(() => Tower.open(repo), (error) => hasCode(error, 'config-invalid'))
    writeRepoConfig(repo, { worktrees: { autoCleanup: { extra: false } } })
    await assert.rejects(() => Tower.open(repo), (error) => hasCode(error, 'config-unknown-key') && /worktrees\.autoCleanup\.extra/.test(error.message))
    // Wrong JSON type for the whole section is also invalid, never a default.
    writeRepoConfig(repo, { worktrees: { autoCleanup: 'enabled' } })
    await assert.rejects(() => Tower.open(repo), (error) => hasCode(error, 'config-invalid'))
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('cleanup config mutation proof: the includeAbandoned default is load-bearing in the live schema leaf', () => {
  const leaf = Config.dict.worktrees.dict.autoCleanup.dict.includeAbandoned
  try {
    Config.dict.worktrees.dict.autoCleanup.dict.includeAbandoned = Schema.boolean().default(true)
    assert.equal(
      resolveTowerConfig({}).worktrees.autoCleanup.includeAbandoned,
      true,
      'a changed schema default must change the resolved default; tests pinning false would fail',
    )
  } finally {
    Config.dict.worktrees.dict.autoCleanup.dict.includeAbandoned = leaf
  }
  assert.equal(resolveTowerConfig({}).worktrees.autoCleanup.includeAbandoned, false)
  assert.equal(DEFAULT_AUTO_CLEANUP.includeAbandoned, false)
})
