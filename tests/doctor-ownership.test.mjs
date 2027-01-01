import './helpers/ptc-stub.mjs'
// tower_doctor and tower_status must describe the same ownership facts.
//
// Doctor's tower-owner and workspace-lock checks used to read the mode store,
// workspace lock and roster separately (and the state-lock check claimed a
// live-but-silent lock would be reclaimed by the next mutation). These tests
// pin the single-source behavior: `readOwnership` supplies both checks, the
// snapshot is part of the doctor report, corrupt stores fail closed, and the
// state-lock diagnostic names the explicit recovery command instead.
//
// Run with: node --test tests/doctor-ownership.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry, registerComponent } from '../host/capability-registry.js'
import { Tower } from '../host/tower.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import {
  assessHostVersion,
  compareVersions,
  detectHostVersion,
  diagnoseHostVersion,
  readCompatibility,
  resolveHostVersion,
} from '../host/compatibility.js'
import { writeJsonAtomic, lockHoldsPath, pathsFor, stateCommitLockPath, withCallContext, withLock } from '../adapters/store.js'
import { createStorePort } from '../adapters/store-fs.js'
import { FOREIGN_CAPABILITIES, foreignCapabilityStatus, orphanWorktreeCheck } from '../host/doctor-acceptance.js'
import { attributeLockHolds } from '../host/doctor-locks.js'
import { createDefaultDeps } from '../adapters/default.js'
import { validateState } from '../domain/state.js'
import { workspaceLockPath } from '../adapters/workspaceLock.js'
import { validateJsonSchema } from './schema-validator.mjs'

const ORIGINAL_DSH_HOME = process.env.DSH_HOME
const OWNER = 'owner-a'
const CALLER = 'owner-b'
const HOST_ENV_KEYS = ['DSH_VERSION', 'DSH_HOST_VERSION', 'npm_config_dsh_version', 'DSH_INSTALL_DIR']

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-doctor-owner-') {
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

function writeModeStore(home, modes) {
  const dir = path.join(home, 'tower-mode')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'modes.json'), JSON.stringify({ version: 1, modes }))
}

function makeCtx(options = {}) {
  __testResetComponentRegistry()
  registerComponent('tower-board')
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      // Doctor requires the subagent bundle to be mounted for a healthy report.
      if (name === 'subagents') {
        return { list: () => [], listDescendants: async () => [], sendMessage: async () => {}, interrupt: () => {} }
      }
      // Only tests that exercise the preset check mount a registry; the default
      // stays absent, which makes that check report it cannot make a claim.
      if (name === 'agentPresets') return options.agentPresets
      // #188/#189: the foreign capability inventory reads the loader inventory,
      // the tool registry and the permission preset catalog as named services.
      if (options.services && Object.prototype.hasOwnProperty.call(options.services, name)) {
        return options.services[name]
      }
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
      // A test may mount a readable registry view; the default registers Tower
      // tools only and exposes none, which the inventory reports as undetectable.
      ...(options.toolRuntime ?? {}),
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  registerTowerTools(ctx, options.deps ? { deps: options.deps } : undefined)
  withRepoRootCwd(tools)
  return { ctx, tools }
}

// #224: lock-holds.jsonl used to be read whole to take 200 samples. This deps
// bag wraps the real fs store port and fails that read for the target file, so
// the bound is proven rather than inferred from the row text alone; it also
// records every bounded-tail request so a test can pin the requested window.
function instrumentedLockHoldDeps(isTarget, reads = { tails: [], whole: [] }) {
  const port = createStorePort()
  const store = {
    ...port,
    readText(file) {
      if (isTarget(file)) {
        reads.whole.push(file)
        throw new Error(`the doctor must not read ${path.basename(file)} whole (#224)`)
      }
      return port.readText(file)
    },
    readTextTail(file, maxBytes) {
      if (isTarget(file)) reads.tails.push({ file, maxBytes })
      return port.readTextTail(file, maxBytes)
    },
  }
  return createDefaultDeps({ store })
}

// #188/#189: the host loader is a cordis `Loader extends EntryTree`. Its
// `entries()` is a generator over runtime Entry nodes (whose `options` is the
// configured row) and it recurses into nested subtrees; `store` is a
// null-prototype dict keyed by entry id. Fixtures use those shapes so the
// inventory is exercised against what production actually reads.
function loaderFixture(rows = []) {
  const store = Object.create(null)
  for (const row of rows) {
    store[row.id] = {
      options: row,
      get disabled() {
        return row.disabled === true
      },
    }
  }
  return {
    root: { data: rows },
    store,
    *entries() {
      for (const entry of Object.values(this.store)) {
        yield entry
        if (entry.subtree) yield* entry.subtree.entries()
      }
    },
  }
}

// The same tree without `entries()`: the fallback every other entry-tree
// consumer needs when only the store dict is readable.
function loaderStoreFixture(rows = []) {
  const store = Object.create(null)
  for (const row of rows) store[row.id] = { options: row }
  return { store, root: { data: rows } }
}

// F89: the shipped `cordis.patch.yml` does not mount the host plugin as a
// top-level row. The first top-level row is a mandatory `cordis:group` anchor
// (`id: tower`, `group: true`) whose nested `config` holds the real plugin row
// (`id: tower-host`, `name: dsh-tower`). The runtime entry tree spells the same
// nesting as a group entry with a `subtree`; `entries()` recurses into it and
// yields both rows, which is what `readLoaderRows` reads in production.
function shippedLoaderFixture(extraRows = []) {
  const hostRow = {
    id: 'tower-host',
    name: 'dsh-tower',
    config: { mode: { allowAgentControl: true, workspaceLock: true } },
  }
  const groupRow = { id: 'tower', name: 'cordis:group', group: true, config: [hostRow] }
  const child = loaderFixture([hostRow])
  const store = Object.create(null)
  store.tower = { options: groupRow, subtree: child }
  for (const row of extraRows) store[row.id] = { options: row }
  return {
    root: { data: [groupRow, ...extraRows] },
    store,
    *entries() {
      for (const entry of Object.values(this.store)) {
        yield entry
        if (entry.subtree) yield* entry.subtree.entries()
      }
    },
  }
}

afterEach(() => {
  __testResetComponentRegistry()
  if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = ORIGINAL_DSH_HOME
})

async function call(tools, name, args, agentId = CALLER) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  const value = await tool.execute(args, { agent: { id: agentId } })
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
  return value
}

function saveHostEnv() {
  return Object.fromEntries(HOST_ENV_KEYS.map((key) => [key, process.env[key]]))
}

function clearHostEnv() {
  for (const key of HOST_ENV_KEYS) delete process.env[key]
}

function restoreHostEnv(saved) {
  for (const key of HOST_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
}

function writeHostPackage(dir, version) {
  return writePackage(dir, '@deepseek-ai/dsh', version)
}

/** Write a package.json with an explicit name (a profile dependency fixture). */
function writePackage(dir, name, version) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, version }))
  return dir
}

/** Write a profile-installed @deepseek-ai package the way npm lays it out. */
function writeProfilePackage(home, profile, name, version) {
  return writePackage(path.join(home, 'profiles', profile, 'node_modules', '@deepseek-ai', name), `@deepseek-ai/${name}`, version)
}

/** A mission whose worktree record points at a directory the test never creates. */
function missionFixture(tower, { id, status = 'merged' }) {
  const now = Date.now()
  const mission = {
    id,
    title: `${status} ${id}`,
    kind: 'build',
    status,
    scope: [`${id.toLowerCase()}/**`],
    deps: [],
    tasks: [],
    blockers: [],
    notes: [],
    owner: 'worker-1',
    reviewPolicy: 'required-clean',
    updatedAt: now,
    worktree: {
      path: path.join(tower.root, '..', 'worktrees', id),
      branch: `tower/${id.toLowerCase()}-x`,
      baseCommit: 'b'.repeat(40),
    },
  }
  if (status === 'merged') {
    mission.mergedCommit = 'a'.repeat(40)
    mission.mergedAt = now
  }
  return mission
}

/** Append a fixture mission the same way a completed merge would. */
async function appendMission(tower, mission) {
  const state = await tower.load()
  state.missions.push(mission)
  state.revision += 1
  state.updatedAt = Date.now()
  validateState(state, tower.paths.state)
  await writeJsonAtomic(tower.paths.state, state)
}

test('doctor and status agree: the owner mode is off and takeover is available', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(status.ownership.owner, OWNER)
    assert.equal(status.ownership.ownerMode, 'off')
    assert.equal(status.ownership.modeStoreStatus, 'missing')
    assert.equal(status.ownership.takeoverAvailable, true)
    assert.equal(doctor.ownership.takeoverAvailable, status.ownership.takeoverAvailable)
    assert.equal(doctor.ownership.modeStoreStatus, status.ownership.modeStoreStatus)
    // #163 Phase 5: default-off subsystems are reported by name and enable step.
    assert.equal(doctor.subsystems.length, 5)
    for (const row of doctor.subsystems) {
      assert.ok(row.tool, `${row.id} names its tool`)
      assert.equal(typeof row.enabled, 'boolean')
      assert.match(row.enable, /disabled: true/)
      assert.match(row.enable, /cordis\.patch\.yml/)
    }
    assert.deepEqual(
      doctor.subsystems.map((row) => row.id),
      ['tower-batch', 'tower-import', 'tower-leases', 'tower-tests', 'tower-hmr'],
    )
    const owner = doctor.checks.find((entry) => entry.id === 'tower-owner')
    assert.equal(owner.status, 'warn')
    assert.match(owner.detail, /appears inactive/)
  } finally {
    removeTemp(root)
  }
})

test('doctor projections: checks-only keeps every row and compact #368 summarizes counts with non-pass rows only', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const full = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const checksOnly = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo, checks: true })
    const compact = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo, compact: true })
    const both = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo, checks: true, compact: true })

    // The observation row reports the live roster-watchdog counter, and the
    // catalog-observations row (#348 verification exposed the same race)
    // reports process-wide catalog tick outcomes, so two doctor calls in one
    // process can disagree - a tick can land, or a tick can time out and flip
    // a row from pass to warn - without either projection losing a row
    // (#F164/N253.2). Their verdicts are pinned by tests/observation.test.mjs
    // and tests/observe-bounded.test.mjs; the deterministic projection shapes
    // are pinned by tests/compact-reads.test.mjs on fixed fixtures. Here live
    // rows are excluded from cross-call equality so only the projection is
    // compared.
    const LIVE_CHECK_IDS = new Set(['observation', 'catalog-observations'])
    const comparable = (rows) =>
      rows.map((row) => (LIVE_CHECK_IDS.has(row.id) ? { id: row.id, status: '<live>', detail: '<live>' } : row))
    const stripLive = (rows) => rows.filter((row) => !LIVE_CHECK_IDS.has(row.id))
    const observable = (rows) => rows.filter((row) => row.id === 'observation')
    for (const report of [full, checksOnly]) {
      assert.equal(observable(report.checks).length, 1, 'the full and checks-only reports keep the live observation row')
    }

    // Default report is unchanged: the full diagnostic sections stay.
    assert.equal(full.subsystems.length, 5)
    assert.ok(full.environmentContract)
    assert.ok(full.checks.length > 0)

    // checks:true keeps every check row and drops the other sections.
    assert.deepEqual(Object.keys(checksOnly).sort(), ['checks', 'ok', 'view'])
    assert.deepEqual(comparable(checksOnly.checks), comparable(full.checks))
    assert.equal(checksOnly.ok, full.ok)

    // compact:true returns the summary shape, not a row list: counts for every
    // status plus non-passing rows as their complete original objects.
    assert.deepEqual(Object.keys(compact).sort(), ['checks', 'counts', 'ok', 'total', 'view'])
    assert.equal(compact.ok, full.ok)
    assert.equal(compact.total, full.checks.length, 'total counts every row of the full report')
    for (const status of ['pass', 'warn', 'fail', 'skip']) {
      assert.equal(typeof compact.counts[status], 'number', `compact counts declare ${status}`)
    }
    const counted = Object.values(compact.counts).reduce((sum, value) => sum + value, 0)
    assert.equal(counted, compact.total, 'the per-status counts sum to the total row count')
    assert.equal(compact.counts.pass, compact.total - compact.checks.length, 'the omitted rows are exactly counts.pass')
    for (const row of compact.checks) {
      assert.notEqual(row.status, 'pass', 'no passing row is enumerated in compact checks')
      if (LIVE_CHECK_IDS.has(row.id)) {
        assert.match(row.status, /^(warn|fail)$/, 'a live row survives only while it is non-passing')
        continue
      }
      const original = full.checks.find((entry) => entry.id === row.id)
      assert.ok(original, `compact row ${row.id} exists in the full report`)
      assert.notEqual(original.status, 'pass')
      assert.deepEqual(row, original, `non-pass row ${row.id} keeps its complete original detail/action copy`)
    }
    const nonPassIds = comparable(stripLive(full.checks)).filter((row) => row.status !== 'pass').map((row) => row.id)
    assert.deepEqual(
      comparable(stripLive(compact.checks)).map((row) => row.id),
      nonPassIds,
      'every deterministic non-pass check survives compaction with its id',
    )
    const fullBytes = Buffer.byteLength(JSON.stringify(full))
    const compactBytes = Buffer.byteLength(JSON.stringify(compact))
    assert.ok(compactBytes * 2 < fullBytes, `compact ${compactBytes} B is much smaller than ${fullBytes} B`)
    // compact wins when both projections are requested: same summary shape and
    // the same non-live rows as compact alone (never the checks-only full rows).
    assert.deepEqual(Object.keys(both).sort(), ['checks', 'counts', 'ok', 'total', 'view'])
    assert.equal(both.ok, compact.ok)
    assert.equal(both.total, compact.total)
    assert.equal(
      Object.values(both.counts).reduce((sum, value) => sum + value, 0),
      both.total,
      'compact-wins reply still sums its counts',
    )
    assert.deepEqual(stripLive(both.checks), stripLive(compact.checks), 'compact wins over checks:true')
    for (const row of both.checks) {
      assert.notEqual(row.status, 'pass', 'checks:true + compact:true never enumerates pass rows')
      if (!LIVE_CHECK_IDS.has(row.id)) {
        assert.deepEqual(row, comparable(full.checks).find((entry) => entry.id === row.id), 'both keeps full detail/action')
      }
    }
  } finally {
    removeTemp(root)
  }
})

test('doctor presets failure names the visible preset rows and offers both remedies (#F69)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({ agentPresets: { list: async () => [] } })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const presets = doctor.checks.find((entry) => entry.id === 'presets')
    assert.equal(presets.status, 'fail')
    // Default review mode is optional, so the worker preset is the only required
    // one. The detail names the visible row title; neither field may render the
    // internal preset id.
    assert.match(presets.detail, /Tower Worker preset/)
    assert.match(presets.action, /switch the missing preset row back on in the plugin page and restart DSH/)
    assert.match(presets.action, /choose a registered preset on the plugin configuration form/)
    assert.doesNotMatch(`${presets.detail} ${presets.action}`, /tower-worker|tower-reviewer/)
  } finally {
    removeTemp(root)
  }
})

test('doctor and status agree: an active owner blocks takeover with owner-live', async () => {
  const { root, repo, home } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    writeModeStore(home, { [OWNER]: { on: true, at: Date.now() } })
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(status.ownership.ownerMode, 'on')
    assert.equal(status.ownership.takeoverAvailable, false)
    assert.equal(status.ownership.blockers[0].code, 'owner-live')
    assert.equal(doctor.ownership.takeoverAvailable, false)
    assert.deepEqual(
      doctor.ownership.blockers.map((blocker) => blocker.code),
      status.ownership.blockers.map((blocker) => blocker.code),
    )
    const owner = doctor.checks.find((entry) => entry.id === 'tower-owner')
    assert.equal(owner.status, 'pass')
    assert.match(owner.detail, /Tower mode is active/)
  } finally {
    removeTemp(root)
  }
})

test('doctor and status agree: a corrupt mode store fails closed, not inactive', async () => {
  const { root, repo, home } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const modeFile = path.join(home, 'tower-mode', 'modes.json')
    fs.mkdirSync(path.dirname(modeFile), { recursive: true })
    fs.writeFileSync(modeFile, '{ "version": 1, ')
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(status.ownership.modeStoreStatus, 'corrupt')
    assert.equal(status.ownership.ownerMode, 'unknown')
    assert.equal(status.ownership.takeoverAvailable, false)
    assert.equal(status.ownership.blockers[0].code, 'mode-store-corrupt')
    assert.equal(doctor.ownership.modeStoreStatus, 'corrupt')
    assert.equal(doctor.ownership.takeoverAvailable, false)
    assert.equal(doctor.ownership.blockers[0].code, 'mode-store-corrupt')
    assert.equal(doctor.ok, false)
    const owner = doctor.checks.find((entry) => entry.id === 'tower-owner')
    assert.equal(owner.status, 'fail')
    assert.match(owner.detail, /mode store/)
    assert.match(owner.action, /move aside the mode store/)
  } finally {
    removeTemp(root)
  }
})

test('doctor and status agree: an unreadable mode store is corrupt, not missing', async () => {
  const { root, repo, home } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    fs.mkdirSync(path.join(home, 'tower-mode', 'modes.json'), { recursive: true })
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(status.ownership.modeStoreStatus, 'corrupt')
    assert.equal(doctor.ownership.modeStoreStatus, 'corrupt')
    assert.equal(doctor.checks.find((entry) => entry.id === 'tower-owner').status, 'fail')
  } finally {
    removeTemp(root)
  }
})

test('doctor reuses the same lock facts as status: foreign workspace lock blocks both', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const lockFile = workspaceLockPath(tower.commonDir)
    fs.mkdirSync(path.dirname(lockFile), { recursive: true })
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ token: 'tok-owner-c', sessionId: 'owner-c', agentId: 'owner-c', pid: process.pid, at: Date.now() }),
    )
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(status.ownership.foreignLock, true)
    assert.equal(status.ownership.takeoverAvailable, false)
    assert.equal(status.ownership.blockers[0].code, 'owner-busy')
    assert.match(status.ownership.blockers[0].detail, /owner-c/)
    assert.equal(doctor.ownership.takeoverAvailable, false)
    assert.equal(doctor.ownership.foreignLock, true)
    const owner = doctor.checks.find((entry) => entry.id === 'tower-owner')
    assert.equal(owner.status, 'warn')
    assert.match(owner.detail, /owner-c/)
    const lockCheck = doctor.checks.find((entry) => entry.id === 'workspace-lock')
    assert.equal(lockCheck.status, 'pass')
    assert.match(lockCheck.detail, /owner-c/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a live-but-silent state lock is never called reclaimable (F32)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const stateLockFile = tower.paths.lock
    const at = Date.now() - 10000
    fs.mkdirSync(path.dirname(stateLockFile), { recursive: true })
    fs.writeFileSync(stateLockFile, JSON.stringify({ token: 'silent-holder', pid: process.pid, since: at, at }))
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const lockCheck = doctor.checks.find((entry) => entry.id === 'state-lock')
    assert.equal(lockCheck.status, 'warn')
    assert.match(lockCheck.detail, /alive but silent/)
    assert.match(lockCheck.detail, /never reclaimed automatically/)
    assert.doesNotMatch(lockCheck.detail, /next mutation reclaims it/)
    assert.match(lockCheck.action, /clear-stale-lock recovery step/)
    assert.match(lockCheck.action, /force:true/)
    assert.match(lockCheck.action, /CLEAR_STALE_LOCK/)
    assert.doesNotMatch(lockCheck.action, /tower_recover/)
    assert.equal(fs.existsSync(stateLockFile), true, 'doctor must not reclaim or remove the lock record')
  } finally {
    removeTemp(root)
  }
})

test('doctor and recover handle a leftover commit mutex without manual deletion (F71)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const commitLockFile = stateCommitLockPath(tower.paths)
    const at = Date.now() - 10000
    fs.writeFileSync(
      commitLockFile,
      JSON.stringify({ token: 'leftover-commit', pid: process.pid, kind: 'state-commit', since: at, at }),
    )

    // Doctor reports the record and names the audited recovery command.
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.commitLock.held, true)
    assert.equal(doctor.commitLock.pid, process.pid)
    assert.equal(doctor.commitLock.stale, true)
    const commitCheck = doctor.checks.find((entry) => entry.id === 'commit-lock')
    assert.equal(commitCheck.status, 'warn')
    assert.match(commitCheck.detail, /alive but silent/)
    assert.match(commitCheck.detail, /never reclaimed automatically/)
    assert.match(commitCheck.action, /clear-stale-lock recovery step/)
    assert.match(commitCheck.action, /force:true/)
    assert.match(commitCheck.action, /CLEAR_STALE_LOCK/)
    assert.doesNotMatch(commitCheck.action, /tower_recover/)
    assert.equal(fs.existsSync(commitLockFile), true, 'doctor must never move the record')

    // status sees the same record; an unforced clear refuses the live PID.
    const status = await call(tools, 'tower_recover', { repoRoot: repo, action: 'status' }, OWNER)
    assert.equal(status.commitLock.pid, process.pid)
    assert.equal(status.commitLock.alive, true)
    assert.equal(status.stateLock, null)
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_recover',
          { repoRoot: repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK' },
          OWNER,
        ),
      /commit mutex/,
    )
    assert.equal(fs.existsSync(commitLockFile), true)

    // force moves the record to a backup and the writer is usable again.
    const cleared = await call(
      tools,
      'tower_recover',
      { repoRoot: repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK', force: true },
      OWNER,
    )
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.forced, true)
    assert.match(cleared.commitBackup, /state\.commit\.lock\.recovered-\d+$/)
    assert.equal(fs.existsSync(commitLockFile), false)
    assert.equal(fs.existsSync(cleared.commitBackup), true, 'the moved record must remain auditable')

    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      state.revision += 1
      state.updatedAt = Date.now()
      await tower.writeState(state, held)
    })
    assert.equal(JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision, 1)
  } finally {
    removeTemp(root)
  }
})

test('doctor warns on an unreadable commit mutex instead of passing it (F71)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const commitLockFile = stateCommitLockPath(tower.paths)
    // A torn write: the mutex is created with `wx`, not atomically, so a crash
    // can leave a prefix of the JSON record behind.
    const raw = '{"token":"torn",'
    fs.writeFileSync(commitLockFile, raw)

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.commitLock.unreadable, true)
    assert.equal(doctor.commitLock.held, false)
    assert.equal(typeof doctor.commitLock.error, 'string')
    assert.equal(doctor.commitLock.path, commitLockFile)
    const commitCheck = doctor.checks.find((entry) => entry.id === 'commit-lock')
    assert.equal(commitCheck.status, 'warn', 'an unreadable record is a wedge, not a pass')
    assert.match(commitCheck.detail, /unreadable/i)
    assert.match(commitCheck.detail, /state-commit-busy/)
    assert.match(commitCheck.action, /clear-stale-lock recovery step/)
    assert.match(commitCheck.action, /force:true/)
    assert.match(commitCheck.action, /CLEAR_STALE_LOCK/)
    assert.doesNotMatch(commitCheck.action, /tower_recover/)
    assert.equal(
      doctor.checks.find((entry) => entry.id === 'state-lock').status,
      'pass',
      'the state writer lock itself is fine',
    )
    assert.equal(fs.existsSync(commitLockFile), true, 'doctor must never move the record')

    // status used to answer "no commit lock" here; it must report the record.
    const status = await call(tools, 'tower_recover', { repoRoot: repo, action: 'status' }, OWNER)
    assert.equal(status.stateLock, null)
    assert.equal(status.commitLock.unreadable, true)
    assert.equal(typeof status.commitLock.error, 'string')

    // An unforced clear refuses (never a silent cleared:false) and keeps the file.
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_recover',
          { repoRoot: repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK' },
          OWNER,
        ),
      (error) => {
        assert.equal(error.code, 'state-locked')
        assert.equal(error.details.reason, 'state-commit-lock-unreadable')
        assert.match(error.nextAction, /force:true/)
        return true
      },
    )
    assert.equal(fs.readFileSync(commitLockFile, 'utf8'), raw)

    // force moves (never deletes) the bytes and the writer is usable again.
    const cleared = await call(
      tools,
      'tower_recover',
      { repoRoot: repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK', force: true },
      OWNER,
    )
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.forced, true)
    assert.match(cleared.commitBackup, /state\.commit\.lock\.recovered-\d+$/)
    assert.equal(fs.existsSync(commitLockFile), false)
    assert.equal(fs.readFileSync(cleared.commitBackup, 'utf8'), raw, 'the unreadable bytes stay auditable')

    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      state.revision += 1
      state.updatedAt = Date.now()
      await tower.writeState(state, held)
    })
    assert.equal(JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision, 1)
  } finally {
    removeTemp(root)
  }
})

test('#459: doctor reports bytes/mtime for a torn commit mutex without moving it; explicit refusal is actionable and force still recovers', async () => {
  const { root, repo } = seedRepo('dsh-tower-459-doctor-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const commitLockFile = stateCommitLockPath(tower.paths)
    const raw = '{"token":"torn",'
    fs.writeFileSync(commitLockFile, raw)
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(commitLockFile, old, old)
    const expectedMtime = new Date(fs.statSync(commitLockFile).mtimeMs).toISOString()
    const bytes = Buffer.byteLength(raw)

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.commitLock.unreadable, true)
    assert.equal(doctor.commitLock.held, false)
    assert.equal(doctor.commitLock.path, commitLockFile)
    assert.equal(doctor.commitLock.bytes, bytes)
    assert.equal(doctor.commitLock.mtime, expectedMtime)
    const commitCheck = doctor.checks.find((entry) => entry.id === 'commit-lock')
    assert.equal(commitCheck.status, 'warn')
    assert.match(commitCheck.detail, /unreadable/i)
    assert.match(commitCheck.detail, /state-commit-busy/)
    assert.ok(commitCheck.detail.includes(`${bytes} bytes`))
    assert.ok(commitCheck.detail.includes(`mtime ${expectedMtime}`))
    assert.ok(commitCheck.action.includes('tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })'))
    assert.match(commitCheck.action, /clear-stale-lock recovery step/)
    assert.match(commitCheck.action, /force:true/)
    assert.match(commitCheck.action, /CLEAR_STALE_LOCK/)
    assert.doesNotMatch(commitCheck.action, /tower_recover/)
    assert.equal(fs.existsSync(commitLockFile), true, 'doctor must never move the record')
    assert.equal(fs.readFileSync(commitLockFile, 'utf8'), raw)

    // Without force the explicit recovery refuses with the path, bytes, mtime
    // and the exact runnable recovery call, and keeps the bytes untouched.
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_recover',
          { repoRoot: repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK' },
          OWNER,
        ),
      (error) => {
        assert.equal(error.code, 'state-locked')
        assert.equal(error.details.reason, 'state-commit-lock-unreadable')
        assert.equal(error.details.lockPath, commitLockFile)
        assert.equal(error.details.bytes, bytes)
        assert.equal(error.details.mtime, expectedMtime)
        assert.equal(error.details.recovery, 'tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })')
        assert.ok(error.message.includes(commitLockFile))
        assert.ok(error.message.includes(`${bytes} bytes`))
        assert.ok(error.message.includes(`mtime ${expectedMtime}`))
        assert.match(error.message, /could not be read/)
        assert.ok(error.nextAction.includes('tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })'))
        assert.match(error.nextAction, /force:true/)
        assert.match(error.nextAction, /backup/)
        return true
      },
    )
    assert.equal(fs.readFileSync(commitLockFile, 'utf8'), raw)

    // Forced recovery still works, preserves the exact bytes in the backup and
    // unblocks the next normal mutation.
    const cleared = await call(
      tools,
      'tower_recover',
      { repoRoot: repo, action: 'clear-stale-lock', confirm: 'CLEAR_STALE_LOCK', force: true },
      OWNER,
    )
    assert.equal(cleared.cleared, true)
    assert.equal(cleared.forced, true)
    assert.match(cleared.commitBackup, /state\.commit\.lock\.recovered-\d+$/)
    assert.equal(fs.existsSync(commitLockFile), false)
    assert.equal(fs.readFileSync(cleared.commitBackup, 'utf8'), raw, 'the forced backup keeps the exact bytes')

    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      state.revision += 1
      state.updatedAt = Date.now()
      await tower.writeState(state, held)
    })
    assert.equal(JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision, 1)
  } finally {
    removeTemp(root)
  }
})

test('#459: a torn commit mutex older than the grace is auto-recovered by tower_init with backup and activity', async () => {
  const { root, repo } = seedRepo('dsh-tower-459-init-')
  const { tools } = makeCtx()
  try {
    const paths = pathsFor(path.join(repo, '.git'))
    fs.mkdirSync(paths.dir, { recursive: true })
    const commitLockFile = stateCommitLockPath(paths)
    const raw = '{"token":"torn-host-restart","pid":999999,"kind":"state-comm'
    fs.writeFileSync(commitLockFile, raw)
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(commitLockFile, old, old)

    // The first state write of the new session is tower_init itself: the proof
    // (fresh state lock held by this session, no live PID, age past grace)
    // holds, so init succeeds instead of blocking on the leftover mutex.
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    assert.equal(fs.existsSync(paths.state), true, 'tower_init must write the initial state')
    assert.equal(fs.existsSync(commitLockFile), false, 'the torn record must be moved aside')
    const backups = fs.readdirSync(paths.dir).filter((name) => name.startsWith('state.commit.lock.recovered-'))
    assert.equal(backups.length, 1)
    const backupPath = path.join(paths.dir, backups[0])
    assert.equal(fs.readFileSync(backupPath, 'utf8'), raw, 'the backup preserves the exact torn bytes')
    const rows = fs
      .readFileSync(paths.activity, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((row) => row.type === 'lock-recovered')
    assert.equal(rows.length, 1, 'one operator-visible recovery row is recorded')
    assert.equal(rows[0].lockPath, commitLockFile)
    assert.equal(rows[0].backup, backupPath)
    assert.equal(rows[0].bytes, Buffer.byteLength(raw))
    assert.equal(rows[0].automatic, true)
    assert.match(rows[0].text, /recovered torn state commit mutex/)

    // Normal mutations proceed afterwards.
    const tower = await Tower.open(repo)
    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      state.revision += 1
      state.updatedAt = Date.now()
      await tower.writeState(state, held)
    })
    assert.equal(JSON.parse(fs.readFileSync(paths.state, 'utf8')).revision, 1)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a merged mission whose worktree is gone is advisory, not a failure (F61)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await appendMission(tower, missionFixture(tower, { id: 'M45' }))
    await appendMission(tower, missionFixture(tower, { id: 'M50' }))

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const worktrees = doctor.checks.find((entry) => entry.id === 'worktrees')
    assert.equal(doctor.ok, true, JSON.stringify(doctor.checks.filter((entry) => entry.status === 'fail')))
    assert.equal(worktrees.status, 'warn')
    assert.match(worktrees.detail, /2 terminal mission worktree\(s\) are no longer on disk/)
    assert.match(worktrees.detail, /in tower_script, run tower\.repo\.teardown\(\{\}\) to repair the stale registration and record the removal/)
    assert.match(worktrees.action, /run tower\.repo\.teardown\(\{\}\) inside tower_script/)
    assert.match(worktrees.action, /nothing is lost/)
    assert.doesNotMatch(worktrees.detail, /\btower_teardown\b/, 'the remedy copy names only the callable 3.0 path')
    assert.doesNotMatch(worktrees.action, /\btower_teardown\b/, 'the remedy copy names only the callable 3.0 path')

    // The status exemption is terminal-only: an active mission still fails.
    await appendMission(tower, missionFixture(tower, { id: 'M51', status: 'active' }))
    const broken = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const brokenWorktrees = broken.checks.find((entry) => entry.id === 'worktrees')
    assert.equal(broken.ok, false)
    assert.equal(brokenWorktrees.status, 'fail')
    assert.match(brokenWorktrees.detail, /1 mission worktree\(s\) are missing or invalid/)
    assert.match(brokenWorktrees.action, /restore the worktree/)
    assert.match(brokenWorktrees.action, /environment health check/)
  } finally {
    removeTemp(root)
  }
})

test('teardown: a merged mission whose checkout is already gone is repaired and recorded (F61)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await appendMission(tower, missionFixture(tower, { id: 'M45' }))

    const torn = await call(tools, 'tower_teardown', { repoRoot: repo }, OWNER)
    assert.equal(torn.ok, true)
    assert.deepEqual(torn.removed, ['M45'])
    const decision = torn.decisions.find((entry) => entry.missionId === 'M45')
    assert.equal(decision.action, 'removed')
    assert.equal(decision.repaired, true)
    assert.match(decision.reason ?? '', /already gone/)

    const mission = (await tower.load()).missions.find((entry) => entry.id === 'M45')
    assert.equal(typeof mission.worktreeRemovedAt, 'number')
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.checks.find((entry) => entry.id === 'worktrees').status, 'pass')
  } finally {
    removeTemp(root)
  }
})

test('doctor: an active mission with a dirty worktree still warns (F61)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Dirty worktree', scope: ['src/**'], tasks: ['write'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    fs.writeFileSync(path.join(provisioned.worktree.path, 'scratch.txt'), 'scratch\n')
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const worktrees = doctor.checks.find((entry) => entry.id === 'worktrees')
    assert.equal(worktrees.status, 'warn')
    assert.match(worktrees.detail, /uncommitted changes/)
    assert.equal(doctor.ok, true, JSON.stringify(doctor.checks.filter((entry) => entry.status === 'fail')))
  } finally {
    removeTemp(root)
  }
})

test('doctor: an unrecorded and a dangling worktree node_modules link are reported (#218/F100)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Link audit', scope: ['src/**'], tasks: ['write'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const target = path.join(repo, 'node_modules')
    fs.mkdirSync(target)
    fs.writeFileSync(path.join(target, 'sentinel.txt'), 'keep\n')
    const linkPath = path.join(provisioned.worktree.path, 'node_modules')
    fs.symlinkSync(target, linkPath, 'junction')

    const first = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const unrecorded = first.checks.find((entry) => entry.id === 'worktree-links')
    assert.equal(unrecorded.status, 'warn')
    assert.match(unrecorded.detail, /unrecorded/)
    assert.match(unrecorded.detail, /node_modules/)
    assert.equal(first.ok, true, 'a kept link is a warning, never a failing environment')

    // Record the same link, then remove its target: the link dangles and teardown
    // would keep the checkout, so doctor must name it.
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === 'M1')
    mission.worktree.nodeModulesLink = { target, path: linkPath, createdAt: Date.now() }
    state.revision += 1
    state.updatedAt = Date.now()
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)
    fs.rmSync(target, { recursive: true, force: true })

    const second = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const dangling = second.checks.find((entry) => entry.id === 'worktree-links')
    assert.equal(dangling.status, 'warn')
    assert.match(dangling.detail, /dangling/)
    assert.match(dangling.detail, /node_modules/)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'doctor never removes the link')
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: DSH_INSTALL_DIR/package.json is a fallback source (F62)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-version-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  // DSH_HOME is pinned so the profile fallback (#F65) can never see a real ~/.dsh.
  const env = (extra) => ({ DSH_HOME: home, ...extra })
  try {
    const installDir = writeHostPackage(path.join(root, 'install', 'node_modules', '@deepseek-ai', 'dsh'), '0.2.2-rc.3')
    assert.equal(detectHostVersion(undefined, env({ DSH_INSTALL_DIR: installDir })), '0.2.2-rc.3')

    // DSH_INSTALL_DIR may name a directory inside the package; its parent is tried.
    const nested = path.join(installDir, 'dist')
    fs.mkdirSync(nested)
    assert.equal(detectHostVersion(undefined, env({ DSH_INSTALL_DIR: nested })), '0.2.2-rc.3')

    // A missing package.json and an unparsable version both stay unknown.
    assert.equal(detectHostVersion(undefined, env({ DSH_INSTALL_DIR: path.join(root, 'missing') })), null)
    const broken = writeHostPackage(path.join(root, 'broken'), 'not-a-version')
    assert.equal(detectHostVersion(undefined, env({ DSH_INSTALL_DIR: broken })), null)

    // An explicit version still wins over the installed package metadata.
    assert.equal(detectHostVersion(undefined, env({ DSH_VERSION: '0.2.2-rc.3', DSH_INSTALL_DIR: broken })), '0.2.2-rc.3')
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: the desktop asar shape stays unknown and says why (F65)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-asar-'))
  try {
    const resources = path.join(root, 'resources')
    fs.mkdirSync(resources)
    // The desktop DSH_INSTALL_DIR sits inside app.asar: a container file that
    // ordinary fs cannot read through, so no package.json is reachable there.
    fs.writeFileSync(path.join(resources, 'app.asar'), 'asar container placeholder\n')
    const installDir = path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    // The unused resources\app.asar.unpacked subtree holds only libreoffice-kit.
    writePackage(
      path.join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'libreoffice-kit'),
      '@deepseek-ai/libreoffice-kit',
      '0.2.3',
    )
    const home = path.join(root, 'home')
    fs.mkdirSync(home)
    const env = { DSH_HOME: home, DSH_VERSION: '', DSH_HOST_VERSION: '   ', DSH_INSTALL_DIR: installDir }
    const ctx = { get: (name) => (['app', 'runtime', 'host'].includes(name) ? {} : undefined) }

    assert.equal(detectHostVersion(ctx, env), null)
    const report = resolveHostVersion(ctx, env)
    assert.equal(report.version, null)
    assert.equal(report.source, null)
    assert.equal(report.authoritative, false)
    assert.equal(report.asar.container, path.join(resources, 'app.asar'))
    // The substitution mirrors the install path into the unpacked sibling.
    assert.equal(
      report.asar.unpackedDir,
      path.join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
    )
    assert.equal(report.asar.directReadable, false)
    assert.equal(report.asar.unpackedAnswered, false)
    assert.match(report.asar.note, /cannot read/)
    assert.match(report.detail, /no source answered/)
    assert.match(report.detail, /app\.asar/)
    assert.equal(report.probes.find((probe) => probe.source === 'env:DSH_VERSION').status, 'skipped')
    assert.match(
      report.probes.find((probe) => probe.source === 'env:DSH_VERSION').reason,
      /empty or whitespace-only; treated as absent/,
    )
    assert.equal(report.probes.find((probe) => probe.source === 'env:DSH_HOST_VERSION').status, 'skipped')
    const asarProbe = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR')
    assert.equal(asarProbe.status, 'miss')
    assert.match(asarProbe.reason, /inside an asar container, which ordinary fs cannot read/)
    const unpackedProbe = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR.asar.unpacked')
    assert.equal(unpackedProbe.status, 'miss')
    assert.match(unpackedProbe.reason, /app\.asar\.unpacked substitution/)
    assert.match(unpackedProbe.target, /app\.asar\.unpacked/)
    assert.deepEqual(
      report.probes.filter((probe) => probe.source.startsWith('service:')).map((probe) => probe.status),
      ['miss', 'miss', 'miss'],
    )
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: the app.asar.unpacked copy answers when the archive is unreadable (F65)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-unpacked-'))
  try {
    const resources = path.join(root, 'resources')
    fs.mkdirSync(resources)
    fs.writeFileSync(path.join(resources, 'app.asar'), 'asar container placeholder\n')
    const installDir = path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    const unpacked = writeHostPackage(
      path.join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
      '0.2.2-rc.3',
    )
    const home = path.join(root, 'home')
    fs.mkdirSync(home)
    const env = { DSH_HOME: home, DSH_HOST_VERSION: '', DSH_INSTALL_DIR: installDir }

    assert.equal(detectHostVersion(undefined, env), '0.2.2-rc.3')
    const report = resolveHostVersion(undefined, env)
    assert.equal(report.version, '0.2.2-rc.3')
    assert.equal(report.source, 'DSH_INSTALL_DIR.asar.unpacked')
    assert.equal(report.authoritative, true)
    assert.equal(report.asar.container, path.join(resources, 'app.asar'))
    assert.equal(report.asar.directReadable, false)
    assert.equal(report.asar.unpackedAnswered, true)
    assert.match(report.detail, /app\.asar\.unpacked copy/)
    const hit = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR.asar.unpacked')
    assert.equal(hit.status, 'hit')
    assert.equal(hit.authoritative, true)
    assert.equal(hit.target, unpacked)
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: empty and whitespace-only env values are absent, not versions (F65)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-empty-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  try {
    const env = {
      DSH_HOME: home,
      DSH_VERSION: '',
      DSH_HOST_VERSION: '  \t ',
      npm_config_dsh_version: '\n',
      DSH_INSTALL_DIR: '   ',
    }
    assert.equal(detectHostVersion(undefined, env), null)
    const report = resolveHostVersion(undefined, env)
    assert.equal(report.version, null)
    for (const key of ['DSH_VERSION', 'DSH_HOST_VERSION', 'npm_config_dsh_version']) {
      const probe = report.probes.find((entry) => entry.source === `env:${key}`)
      assert.ok(probe, `${key} is probed`)
      assert.equal(probe.status, 'skipped')
      assert.match(probe.reason, /treated as absent/)
    }
    const installProbe = report.probes.find((entry) => entry.source === 'env:DSH_INSTALL_DIR')
    assert.equal(installProbe.status, 'skipped')
    assert.match(installProbe.reason, /treated as absent/)

    // A padded real value is answered trimmed, never with its whitespace.
    assert.equal(detectHostVersion(undefined, { DSH_HOME: home, DSH_VERSION: ' 0.2.2-rc.3 ' }), '0.2.2-rc.3')
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: a profile dependency answers only as a labelled secondary source (F65)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-profile-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  try {
    const profilePackageDir = writeProfilePackage(home, 'desktop', 'dsh-tool-subagent', '0.2.2-rc.3')
    const env = { DSH_HOME: home }
    assert.equal(detectHostVersion(undefined, env), '0.2.2-rc.3')
    const report = resolveHostVersion(undefined, env)
    assert.equal(report.version, '0.2.2-rc.3')
    assert.equal(report.source, 'profile:@deepseek-ai/dsh-tool-subagent')
    assert.equal(report.authoritative, false)
    assert.match(report.detail, /profile-installed dependency/)
    assert.match(report.detail, /secondary source/)
    assert.match(report.detail, /may lag/)
    const hit = report.probes.find((entry) => entry.source === 'profile:@deepseek-ai/dsh-tool-subagent')
    assert.equal(hit.status, 'hit')
    assert.equal(hit.authoritative, false)
    assert.equal(hit.target, profilePackageDir)

    // An authoritative source still wins and the profile is never probed.
    const authoritative = resolveHostVersion(undefined, { DSH_HOME: home, DSH_VERSION: '0.2.2-rc.3' })
    assert.equal(authoritative.source, 'env:DSH_VERSION')
    assert.equal(authoritative.authoritative, true)
    assert.equal(authoritative.probes.some((entry) => entry.source.startsWith('profile:')), false)

    // A sibling @deepseek-ai/dsh* package is a candidate when the named one is absent.
    const otherHome = path.join(root, 'other-home')
    fs.mkdirSync(otherHome)
    writeProfilePackage(otherHome, 'desktop', 'dsh-tool-batch', '0.2.2-rc.3')
    const sibling = resolveHostVersion(undefined, { DSH_HOME: otherHome })
    assert.equal(sibling.version, '0.2.2-rc.3')
    assert.equal(sibling.source, 'profile:@deepseek-ai/dsh-tool-batch')
    assert.equal(sibling.authoritative, false)
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: a bogus version string is rejected, never returned (F65)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-bogus-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  try {
    const broken = writeHostPackage(path.join(root, 'broken'), 'not-a-version')
    const env = { DSH_HOME: home, DSH_VERSION: 'not-a-version', DSH_HOST_VERSION: 'unknown', DSH_INSTALL_DIR: broken }
    assert.equal(detectHostVersion(undefined, env), null)
    const report = resolveHostVersion(undefined, env)
    const versionProbe = report.probes.find((entry) => entry.source === 'env:DSH_VERSION')
    assert.equal(versionProbe.status, 'miss')
    assert.match(versionProbe.reason, /not a parsable version/)
    assert.equal(report.probes.find((entry) => entry.source === 'env:DSH_HOST_VERSION').status, 'miss')
    const installProbe = report.probes.find((entry) => entry.source === 'DSH_INSTALL_DIR')
    assert.equal(installProbe.status, 'miss')
    assert.match(installProbe.reason, /not a parsable version/)

    // A later authoritative source still answers when the earlier ones are bogus.
    assert.equal(detectHostVersion(undefined, { ...env, npm_config_dsh_version: '0.2.2-rc.3' }), '0.2.2-rc.3')
  } finally {
    removeTemp(root)
  }
})

test('doctor: DSH_INSTALL_DIR identifies the host and unknown names the sources (F62)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  const saved = saveHostEnv()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    clearHostEnv()
    const rows = readCompatibility()
    assert.ok(rows.length > 0, 'COMPATIBILITY.md ships version rows')
    const expected = rows.reduce(
      (best, row) => (compareVersions(row.hostVersion, best.hostVersion) >= 0 ? row : best),
      rows[0],
    ).hostVersion
    process.env.DSH_INSTALL_DIR = writeHostPackage(path.join(root, 'host-install'), expected)

    const verified = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const verifiedCheck = verified.checks.find((entry) => entry.id === 'host-version')
    assert.equal(verifiedCheck.status, 'pass')
    assert.match(verifiedCheck.detail, /verified/)
    assert.equal(verified.environmentContract.hostVersion, expected)
    assert.equal(verified.environmentContract.hostCompatibility, 'verified')

    delete process.env.DSH_INSTALL_DIR
    const unknown = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const unknownCheck = unknown.checks.find((entry) => entry.id === 'host-version')
    assert.equal(unknownCheck.status, 'warn')
    assert.match(unknownCheck.action, /DSH_VERSION/)
    assert.match(unknownCheck.action, /DSH_INSTALL_DIR/)
    assert.equal(unknown.environmentContract.hostVersion, null)
  } finally {
    restoreHostEnv(saved)
    removeTemp(root)
  }
})

test('doctor: the desktop asar shape is reported and a profile dependency never passes (F65)', async () => {
  const { root, repo, home } = seedRepo()
  const { tools } = makeCtx()
  const saved = saveHostEnv()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    clearHostEnv()
    const rows = readCompatibility()
    const expected = rows.reduce(
      (best, row) => (compareVersions(row.hostVersion, best.hostVersion) >= 0 ? row : best),
      rows[0],
    ).hostVersion

    // The real desktop shape: the install dir lives inside app.asar, the version
    // env vars exist but are empty, and no app/runtime/host service answers.
    const resources = path.join(root, 'resources')
    fs.mkdirSync(resources, { recursive: true })
    fs.writeFileSync(path.join(resources, 'app.asar'), 'asar container placeholder\n')
    process.env.DSH_VERSION = ''
    process.env.DSH_HOST_VERSION = ''
    process.env.DSH_INSTALL_DIR = path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    writePackage(
      path.join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'libreoffice-kit'),
      '@deepseek-ai/libreoffice-kit',
      '0.2.3',
    )

    const unknown = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const unknownCheck = unknown.checks.find((entry) => entry.id === 'host-version')
    assert.equal(unknownCheck.status, 'warn')
    assert.match(unknownCheck.detail, /unknown host version/)
    assert.match(unknownCheck.detail, /app\.asar/)
    assert.match(unknownCheck.detail, /cannot read/)
    assert.equal(unknown.environmentContract.hostVersion, null)
    assert.equal(unknown.environmentContract.hostAsar.container, path.join(resources, 'app.asar'))
    assert.equal(unknown.environmentContract.hostAsar.directReadable, false)
    assert.ok(
      unknown.environmentContract.hostVersionProbes.some(
        (probe) => probe.source === 'env:DSH_VERSION' && probe.status === 'skipped',
      ),
    )

    // The profile-installed tool package is versioned in lockstep with the host,
    // but it is only a dependency and may lag: advisory, never a pass.
    writeProfilePackage(home, 'desktop', 'dsh-tool-subagent', expected)
    const secondary = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const secondaryCheck = secondary.checks.find((entry) => entry.id === 'host-version')
    assert.equal(secondary.environmentContract.hostVersion, expected)
    assert.equal(secondary.environmentContract.hostVersionSource, 'profile:@deepseek-ai/dsh-tool-subagent')
    assert.equal(secondary.environmentContract.hostVersionAuthoritative, false)
    assert.equal(secondary.environmentContract.hostCompatibility, 'verified')
    assert.equal(secondaryCheck.status, 'warn', 'a secondary source never passes')
    assert.match(secondaryCheck.detail, /profile-installed dependency/)
    assert.match(secondaryCheck.detail, /may lag/)
    assert.match(secondaryCheck.action, /DSH_VERSION/)
    const hit = secondary.environmentContract.hostVersionProbes.find(
      (probe) => probe.source === 'profile:@deepseek-ai/dsh-tool-subagent',
    )
    assert.equal(hit.status, 'hit')
    assert.equal(hit.authoritative, false)
  } finally {
    restoreHostEnv(saved)
    removeTemp(root)
  }
})

test('detectHostVersion: the first readable install package answers, not its parent (F65, R122)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-precedence-'))
  const home = path.join(root, 'home')
  fs.mkdirSync(home)
  const saved = saveHostEnv()
  const seeded = seedRepo()
  const { tools } = makeCtx()
  try {
    // 9.9.9 is newer than every COMPATIBILITY row; the parent's 0.2.2-rc.3 is a
    // verified row, so the last-readable-candidate bug used to turn this into a
    // `verified` doctor pass.
    const rows = readCompatibility()
    assert.ok(rows.some((row) => row.hostVersion === '0.2.2-rc.3'), 'the parent fixture is a verified row')
    const installDir = writeHostPackage(path.join(root, 'install', 'node_modules', '@deepseek-ai', 'dsh'), '9.9.9')
    const parentDir = writePackage(path.dirname(installDir), '@deepseek-ai/dsh', '0.2.2-rc.3')
    const env = {
      DSH_HOME: home,
      DSH_VERSION: '',
      DSH_HOST_VERSION: '',
      npm_config_dsh_version: '',
      DSH_INSTALL_DIR: installDir,
    }

    const report = resolveHostVersion(undefined, env)
    assert.equal(report.version, '9.9.9', 'the install dir itself answers, not its older parent')
    assert.equal(report.source, 'DSH_INSTALL_DIR')
    assert.equal(report.authoritative, true)
    assert.match(report.detail, /named by DSH_INSTALL_DIR/)

    const assessment = assessHostVersion(report.version, readCompatibility())
    assert.equal(assessment.verdict, 'untested-newer')
    assert.notEqual(assessment.verdict, 'verified')
    const diagnosis = diagnoseHostVersion(report, assessment)
    assert.equal(diagnosis.status, 'warn', 'an untested-newer install must not be a doctor pass')
    assert.match(diagnosis.detail, /^9\.9\.9: /)
    assert.match(diagnosis.detail, /newer than every verified build/)

    // Provenance keeps both readable candidates; only the parent is displaced.
    const chosen = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR')
    assert.equal(chosen.status, 'hit')
    assert.equal(chosen.target, installDir)
    assert.match(chosen.reason, /declares 9\.9\.9/)
    const displaced = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR(parent)')
    assert.equal(displaced.status, 'hit')
    assert.equal(displaced.target, parentDir)
    assert.match(displaced.reason, /declares 0\.2\.2-rc\.3/)
    assert.match(displaced.reason, /higher-precedence source answered/)
    assert.match(displaced.reason, /recorded and not used/)

    // End to end: doctor's host-version check is a warn, never the false pass
    // the last-readable-candidate bug produced.
    await call(tools, 'tower_init', { repoRoot: seeded.repo }, OWNER)
    clearHostEnv()
    process.env.DSH_INSTALL_DIR = installDir
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: seeded.repo })
    const check = doctor.checks.find((entry) => entry.id === 'host-version')
    assert.equal(check.status, 'warn')
    assert.equal(doctor.environmentContract.hostVersion, '9.9.9')
    assert.equal(doctor.environmentContract.hostVersionSource, 'DSH_INSTALL_DIR')
    assert.equal(doctor.environmentContract.hostCompatibility, 'untested-newer')
    assert.equal(doctor.environmentContract.hostVersionAuthoritative, true)
  } finally {
    restoreHostEnv(saved)
    removeTemp(seeded.root)
    removeTemp(root)
  }
})

test('detectHostVersion: the unpacked install package outranks the unpacked parent (F65, R122)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-unpacked-precedence-'))
  try {
    const resources = path.join(root, 'resources')
    fs.mkdirSync(resources)
    fs.writeFileSync(path.join(resources, 'app.asar'), 'asar container placeholder\n')
    const installDir = path.join(resources, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
    const unpacked = writeHostPackage(
      path.join(resources, 'app.asar.unpacked', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'),
      '9.9.9',
    )
    const unpackedParent = writePackage(path.dirname(unpacked), '@deepseek-ai/dsh', '0.2.2-rc.3')
    const home = path.join(root, 'home')
    fs.mkdirSync(home)
    const env = { DSH_HOME: home, DSH_HOST_VERSION: '', DSH_INSTALL_DIR: installDir }

    const report = resolveHostVersion(undefined, env)
    assert.equal(report.version, '9.9.9')
    assert.equal(report.source, 'DSH_INSTALL_DIR.asar.unpacked')
    assert.equal(report.authoritative, true)
    assert.equal(report.asar.unpackedAnswered, true)
    assert.equal(report.asar.directReadable, false)
    assert.match(report.detail, /app\.asar\.unpacked copy/)

    const answered = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR.asar.unpacked')
    assert.equal(answered.status, 'hit')
    assert.equal(answered.target, unpacked)
    assert.match(answered.reason, /declares 9\.9\.9/)
    const displaced = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR.asar.unpacked(parent)')
    assert.equal(displaced.status, 'hit')
    assert.equal(displaced.target, unpackedParent)
    assert.match(displaced.reason, /declares 0\.2\.2-rc\.3/)
    assert.match(displaced.reason, /higher-precedence source answered/)
    assert.match(displaced.reason, /recorded and not used/)
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: provenance records every install candidate exactly once (F65, R122)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-host-provenance-'))
  try {
    const resources = path.join(root, 'resources')
    fs.mkdirSync(resources)
    fs.writeFileSync(path.join(resources, 'app.asar'), 'asar container placeholder\n')
    // DSH_INSTALL_DIR names the container itself: the unpacked parent collapses
    // onto `resources`, so the dedupe must keep one probe for that path.
    writePackage(resources, '@fixture/resources', '0.2.2-rc.3')
    const home = path.join(root, 'home')
    fs.mkdirSync(home)
    const env = { DSH_HOME: home, DSH_INSTALL_DIR: path.join(resources, 'app.asar') }

    const report = resolveHostVersion(undefined, env)
    assert.equal(report.version, '0.2.2-rc.3')
    assert.equal(report.source, 'DSH_INSTALL_DIR(parent)')
    assert.equal(report.authoritative, true)
    const sources = report.probes.filter((probe) => probe.source.startsWith('DSH_INSTALL_DIR')).map((probe) => probe.source)
    assert.deepEqual(sources, [
      'DSH_INSTALL_DIR',
      'DSH_INSTALL_DIR(parent)',
      'DSH_INSTALL_DIR.asar.unpacked',
    ])
    const containerProbe = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR')
    assert.equal(containerProbe.status, 'miss')
    assert.match(containerProbe.reason, /inside an asar container, which ordinary fs cannot read/)
    const unpackedProbe = report.probes.find((probe) => probe.source === 'DSH_INSTALL_DIR.asar.unpacked')
    assert.equal(unpackedProbe.status, 'miss')
    assert.match(unpackedProbe.reason, /app\.asar\.unpacked substitution/)
  } finally {
    removeTemp(root)
  }
})

test('detectHostVersion: a throwing os.homedir() is a failed probe, never a throw (F65, R122)', () => {
  const savedHomedir = os.homedir
  try {
    os.homedir = () => {
      throw new Error('homedir unavailable')
    }
    const env = { DSH_VERSION: '', DSH_HOST_VERSION: '', npm_config_dsh_version: '', DSH_INSTALL_DIR: '' }
    let report
    assert.doesNotThrow(() => {
      report = resolveHostVersion(undefined, env)
    })
    assert.equal(report.version, null)
    const probe = report.probes.find((entry) => entry.source === 'profile')
    assert.ok(probe, 'the failed homedir lookup is recorded')
    assert.equal(probe.status, 'miss')
    assert.match(probe.reason, /os\.homedir\(\) threw/)
    assert.match(probe.reason, /homedir unavailable/)
    assert.equal(probe.authoritative, false)
  } finally {
    os.homedir = savedHomedir
  }
})

test('doctor: a terminal mission with a live worktree and no live agent prompts for teardown (#182)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Awaiting teardown', scope: ['src/**'], tasks: ['write'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const now = Date.now()
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === 'M1')
    mission.status = 'merged'
    mission.mergedCommit = 'a'.repeat(40)
    mission.mergedAt = now
    mission.updatedAt = now
    state.roster = []
    state.revision += 1
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const worktrees = doctor.checks.find((entry) => entry.id === 'worktrees')
    assert.equal(worktrees.status, 'warn')
    assert.equal(worktrees.detail, '1 terminal mission worktree(s) awaiting teardown; in tower_script, run tower.repo.teardown({ dryRun: true }) to preview, then tower.repo.teardown({}) to remove them')
    assert.match(worktrees.action, /in tower_script, run tower\.repo\.teardown\(\{ dryRun: true \}\) to preview/)
    assert.match(worktrees.action, /then tower\.repo\.teardown\(\{\}\) to remove the finished checkout/)
    assert.match(worktrees.action, /nothing is removed automatically/)
    assert.doesNotMatch(worktrees.detail, /\btower_teardown\b/, 'the warning detail never names a retired tool id')
    assert.doesNotMatch(worktrees.action, /\btower_teardown\b/, 'the remedy copy never names a retired tool id')
    assert.equal(fs.existsSync(provisioned.worktree.path), true, 'doctor never removes a worktree')
    assert.equal(doctor.ok, true, 'the prompt is advisory, not a failure')

    // Dirtiness is orthogonal: a dirty terminal checkout is still a finished
    // mission waiting for teardown, so both advisory lines appear together.
    fs.writeFileSync(path.join(provisioned.worktree.path, 'scratch.txt'), 'scratch\n')
    const dirty = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const dirtyWorktrees = dirty.checks.find((entry) => entry.id === 'worktrees')
    assert.equal(dirtyWorktrees.status, 'warn')
    assert.match(dirtyWorktrees.detail, /1 terminal mission worktree\(s\) awaiting teardown; in tower_script, run tower\.repo\.teardown\(\{ dryRun: true \}\) to preview, then tower\.repo\.teardown\(\{\}\) to remove them/)
    assert.match(dirtyWorktrees.detail, /1 worktree\(s\) have uncommitted changes/)
    assert.equal(dirty.ok, true)
    fs.rmSync(path.join(provisioned.worktree.path, 'scratch.txt'))

    // A live roster row on the mission suppresses the prompt: the agent may
    // still be finishing work in that checkout.
    const withAgent = await tower.load()
    withAgent.roster = [{ name: 'worker-m1', agentId: 'agent-m1', missionId: 'M1', state: 'active', spawnedAt: now }]
    withAgent.revision += 1
    validateState(withAgent, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, withAgent)

    const rechecked = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const recheckedWorktrees = rechecked.checks.find((entry) => entry.id === 'worktrees')
    assert.equal(recheckedWorktrees.status, 'pass')
    assert.doesNotMatch(recheckedWorktrees.detail, /awaiting teardown/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: an unrecorded checkout inside the root is visible and orphan teardown clears the report (#185, #187)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const orphan = path.join(checkoutRoot, 'unrecorded-clean')
    git(repo, ['worktree', 'add', '-b', 'orphan-unrecorded-clean', orphan, 'HEAD'])

    const before = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const beforeCheck = before.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.ok(beforeCheck, 'the orphan report is a doctor check')
    assert.equal(beforeCheck.status, 'warn')
    assert.match(beforeCheck.detail, /1 unrecorded worktree\(s\) under the worktree root/)
    assert.match(beforeCheck.detail, /1 clean/)
    assert.match(beforeCheck.detail, /in tower_script, run tower\.repo\.teardown\(\{ orphans: true, dryRun: true \}\) to preview, then repeat without dryRun to sweep them/)
    assert.match(beforeCheck.action, /in the orchestration script, run tower\.repo\.teardown\(\{ orphans: true, dryRun: true \}\) to preview the orphan sweep, then repeat without dryRun/)
    assert.match(beforeCheck.action, /nothing is removed automatically/)
    assert.doesNotMatch(beforeCheck.detail, /\btower_teardown\b/, 'the warning detail never names a retired tool id')
    assert.doesNotMatch(beforeCheck.action, /\btower_teardown\b/, 'the remedy copy never names a retired tool id')
    assert.equal(before.ok, true, 'an unrecorded checkout is advisory, not a failure')
    assert.equal(fs.existsSync(orphan), true, 'doctor never removes a worktree')

    const swept = await tower.teardown({ orphans: true })
    assert.ok(
      swept.orphanWorktrees.removed.some((entry) => path.resolve(entry) === path.resolve(orphan)),
      'the opt-in sweep is the remedy the report asks for',
    )

    const after = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const afterCheck = after.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(afterCheck.status, 'pass')
    assert.equal(afterCheck.detail, 'no unrecorded worktrees')
    assert.equal(afterCheck.action, undefined, 'a clean report needs no remedy')
    assert.equal(fs.existsSync(orphan), false)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a foreign checkout outside the root is named but never counted as a Tower orphan (#214)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const outsideRoot = path.dirname(teardownWorktreeRoot(tower))
    fs.mkdirSync(outsideRoot, { recursive: true })
    const external = path.join(outsideRoot, 'external-checkout')
    git(repo, ['worktree', 'add', '-b', 'external-checkout', external, 'HEAD'])

    // #214: a checkout another tool registered outside the root is not Tower's
    // orphan. It is named so the operator can see it, but the row is a pass and
    // the count never enters the Tower defect total.
    const report = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const check = report.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(check.status, 'pass')
    assert.match(check.detail, /no unrecorded worktrees/)
    assert.match(check.detail, /outside the worktree root/)
    assert.match(check.detail, /not managed by Tower/)
    assert.match(check.detail, /never removed by Tower/)
    assert.equal(check.action, undefined, 'a foreign checkout has no Tower remedy')
    assert.equal(report.ok, true)

    const swept = await tower.teardown({ orphans: true })
    const decision = swept.orphanWorktrees.decisions.find((entry) => path.resolve(entry.path) === path.resolve(external))
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'outside the worktree root')
    assert.equal(fs.existsSync(external), true, 'Tower never removes a path outside its worktree root')

    const recheck = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const recheckCheck = recheck.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(recheckCheck.status, 'pass', 'a foreign checkout stays visible without staying an alarm')
    assert.match(recheckCheck.detail, /outside the worktree root/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: empty leftover review-checkout shells are visible and orphan teardown removes them (#214)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const shells = ['M52-review-reviewer-m52-r2', 'M54-review-reviewer-m54']
    for (const name of shells) fs.mkdirSync(path.join(checkoutRoot, name))
    const kept = path.join(checkoutRoot, 'operator-notes')
    fs.mkdirSync(kept)
    fs.writeFileSync(path.join(kept, 'notes.txt'), 'not Tower\'s to delete\n')

    const before = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const check = before.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(check.status, 'warn')
    assert.match(check.detail, /2 leftover directories under the worktree root/)
    assert.match(check.detail, /M52-review-reviewer-m52-r2/)
    assert.match(check.detail, /in tower_script, run tower\.repo\.teardown\(\{ orphans: true, dryRun: true \}\) to preview the orphan sweep, then repeat without dryRun to remove only empty or link-only unrecorded directories/)
    assert.match(check.action, /in the orchestration script, run tower\.repo\.teardown\(\{ orphans: true, dryRun: true \}\) to preview the orphan sweep, then repeat without dryRun/)
    assert.match(check.action, /never touches the main checkout or a path outside it/)
    assert.doesNotMatch(check.detail, /\btower_teardown\b/, 'the leftover warning never names a retired tool id')
    assert.doesNotMatch(check.action, /\btower_teardown\b/, 'the remedy copy never names a retired tool id')
    assert.equal(before.ok, true, 'an empty shell is advisory, not a failure')
    assert.equal(fs.existsSync(path.join(checkoutRoot, shells[0])), true, 'doctor never removes a shell')

    const swept = await tower.teardown({ orphans: true })
    const removed = swept.orphanWorktrees.leftoversRemoved.map((entry) => path.basename(entry)).sort()
    assert.deepEqual(removed, shells)
    assert.equal(fs.existsSync(path.join(checkoutRoot, shells[0])), false)
    assert.equal(fs.existsSync(kept), true, 'a non-empty unknown directory is preserved')
    const keptRow = swept.orphanWorktrees.leftovers.find((entry) => path.resolve(entry.path) === path.resolve(kept))
    assert.equal(keptRow.action, 'keep')

    const after = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const afterCheck = after.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(afterCheck.status, 'pass')
    assert.equal(afterCheck.detail, 'no unrecorded worktrees')
  } finally {
    removeTemp(root)
  }
})

// #234: after a stamped teardown the mission keeps its `worktree` record, so the
// path used to stay "referenced" and the shell behind it was invisible to both
// the doctor and the sweep. A stamped path is released, and the report counts it.
test('doctor: a stamped worktree path is released so its shell is visible and swept (#234)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Swept shell', scope: ['src/**'], tasks: ['write'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    git(repo, ['worktree', 'remove', '--force', provisioned.worktree.path])
    fs.mkdirSync(provisioned.worktree.path, { recursive: true })
    const now = Date.now()
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === 'M1')
    mission.status = 'merged'
    mission.mergedCommit = 'b'.repeat(40)
    mission.mergedAt = now
    mission.worktreeRemovedAt = now
    mission.updatedAt = now
    state.roster = []
    state.revision += 1
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)

    const before = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const check = before.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(check.status, 'warn', 'a released path must not hide the shell it left behind')
    assert.match(check.detail, /1 leftover directory under the worktree root/)
    assert.match(check.detail, /M1/)
    assert.doesNotMatch(check.detail, /no unrecorded worktrees/)
    assert.equal(before.ok, true, 'a leftover shell is advisory, not a failure')
    assert.equal(fs.existsSync(provisioned.worktree.path), true, 'doctor stays read-only')

    const swept = await tower.teardown({ orphans: true })
    assert.equal(swept.orphanWorktrees.leftoversReleased, 1, 'the report says the path was released')
    assert.deepEqual(
      swept.orphanWorktrees.leftoversRemoved.map((entry) => path.resolve(entry)),
      [path.resolve(provisioned.worktree.path)],
    )
    assert.equal(fs.existsSync(provisioned.worktree.path), false)

    const after = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const afterCheck = after.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(afterCheck.status, 'pass')
    assert.equal(afterCheck.detail, 'no unrecorded worktrees')
  } finally {
    removeTemp(root)
  }
})

test('doctor: a store without directory enumeration warns instead of passing the shell check (#214)', async () => {
  const { root, repo } = seedRepo()
  try {
    const base = createDefaultDeps()
    const { readdir: _readdir, rmdir: _rmdir, ...store } = base.store
    const tower = await Tower.open(repo, { ...base, store })
    await tower.init({})
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const shell = path.join(checkoutRoot, 'M61-review-reviewer-m61-r2')
    fs.mkdirSync(shell)

    const check = await orphanWorktreeCheck(tower, await tower.load())
    assert.equal(check.status, 'warn', 'a store that cannot enumerate directories is never a clean pass')
    assert.match(check.detail, /does not expose directory enumeration/)
    assert.match(check.detail, /tower\.repo\.teardown\(\{ orphans: true \}\) inside tower_script cannot clean empty review-checkout shells/)
    assert.match(check.action, /in the orchestration script, run tower\.repo\.teardown\(\{ orphans: true, dryRun: true \}\) to preview the orphan sweep, then repeat without dryRun/)
    assert.doesNotMatch(check.detail, /\btower_teardown\b/, 'the unsupported-store warning never names a retired tool id')
    assert.doesNotMatch(check.action, /\btower_teardown\b/, 'the remedy copy never names a retired tool id')
    assert.doesNotMatch(check.detail, /no unrecorded worktrees/)
    assert.equal(fs.existsSync(shell), true, 'doctor stays read-only')
  } finally {
    removeTemp(root)
  }
})

test('doctor: a survey mission cannot hide an unrecorded checkout at its worktree path (#185 R1, #187)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const planned = await tower.plan({ missions: [{ title: 'Read the seed', kind: 'survey' }] })
    const mission = planned.missions[0]
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const checkout = path.join(checkoutRoot, mission.id)
    git(repo, ['worktree', 'add', '-b', 'survey-unrecorded', checkout, 'HEAD'])

    // Before the fix the survey reserved `<root>/<id>`, the inventory dropped the
    // reserved row from `orphans`, and the doctor printed a bare pass.
    const before = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const beforeCheck = before.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(beforeCheck.status, 'warn', 'a survey does not make an unrecorded checkout invisible')
    assert.match(beforeCheck.detail, /1 unrecorded worktree\(s\) under the worktree root/)
    assert.equal(beforeCheck.detail.includes('in flight'), false, 'no in-flight claim is made for a survey path')

    const swept = await tower.teardown({ orphans: true })
    assert.ok(
      swept.orphanWorktrees.removed.some((entry) => path.resolve(entry) === path.resolve(checkout)),
      'the opt-in sweep is the remedy the report asks for',
    )
    assert.equal(fs.existsSync(checkout), false)

    const after = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const afterCheck = after.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(afterCheck.status, 'pass')
    assert.equal(afterCheck.detail, 'no unrecorded worktrees')
  } finally {
    removeTemp(root)
  }
})

test('doctor: a provisionable mission reports its unrecorded checkout as in flight, not as unrecorded (#187)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const planned = await tower.plan({ missions: [{ title: 'Live build', scope: ['src/**'] }] })
    const mission = planned.missions[0]
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const checkout = path.join(checkoutRoot, mission.id)
    git(repo, ['worktree', 'add', '-b', 'inflight-unrecorded', checkout, 'HEAD'])

    const report = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const check = report.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.equal(check.status, 'pass', 'an in-flight checkout is not an unrecorded defect')
    assert.equal(check.detail, 'no unrecorded worktrees; 1 checkout(s) in flight (kept)')
    assert.equal(check.action, undefined, 'no remedy is applied to an in-flight checkout')
    assert.equal(fs.existsSync(checkout), true, 'doctor never removes a worktree')

    // The same reservation keeps the sweep from reclaiming it: a genuine
    // in-flight build provision is still protected.
    const swept = await tower.teardown({ orphans: true })
    const decision = swept.orphanWorktrees.decisions.find((entry) => path.resolve(entry.path) === path.resolve(checkout))
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'a checkout is being provisioned and is not recorded by state yet')
    assert.equal(fs.existsSync(checkout), true)
  } finally {
    removeTemp(root)
  }
})

// #188/#189: the foreign capability inventory. Tower does not deny a capability
// it does not replace, so doctor reports every known type with its stance, how it
// is detected and the one-line cost of denying it; a type it cannot detect is a
// warning, never an assumed absence.
test('the foreign capability inventory covers every known type with a stance, detection and denial cost', () => {
  assert.deepEqual(
    FOREIGN_CAPABILITIES.map((row) => row.id),
    ['forge', 'liveshare', 'plugin-manager', 'auto-review'],
  )
  for (const row of FOREIGN_CAPABILITIES) {
    assert.equal(row.stance, 'warn+allow', `${row.id} is allowed, not denied`)
    assert.ok(row.name, `${row.id} names itself`)
    assert.ok(row.detection, `${row.id} names how doctor detects it`)
    assert.ok(row.denialCost, `${row.id} records the cost of denying it`)
    assert.ok(row.remedy, `${row.id} records the remedy where an action is possible`)
  }
  const auto = FOREIGN_CAPABILITIES.find((row) => row.id === 'auto-review')
  assert.match(auto.failureMode, /approval policy to never/)
  assert.match(auto.failureMode, /fails closed/)
  assert.match(auto.failureMode, /no escalation path/)
})

test('doctor: an unreadable foreign capability surface is a warning, not an assumed absence (#188, #189)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'foreign-capabilities')
    assert.equal(row.status, 'warn')
    assert.equal(doctor.ok, true, 'a warning is advisory')
    assert.match(row.action, /keep the capability available/)
    assert.deepEqual(doctor.foreignCapabilities.notDetectable, ['forge', 'liveshare', 'plugin-manager', 'auto-review'])
    for (const name of ['Forge change requests', 'Live sharing', 'Plugin manager', 'Auto review']) {
      assert.ok(row.detail.includes(name), `the detail names ${name}`)
    }
    assert.match(row.detail, /detection is unavailable/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a provably clean surface passes the foreign capability check (#188, #189)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderFixture(),
      permissionPresets: { names: [], current: () => null },
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'foreign-capabilities')
    assert.deepEqual(
      doctor.foreignCapabilities.notDetectable,
      [],
      'a readable loader tree must make every type detectable',
    )
    assert.equal(row.status, 'pass')
    assert.equal(row.action, undefined)
    assert.match(row.detail, /no non-Tower capability is available; 4 known types checked/)
    assert.deepEqual(doctor.foreignCapabilities.present, [])
    assert.deepEqual(doctor.foreignCapabilities.installed, [])
    assert.deepEqual(doctor.foreignCapabilities.stances, {
      forge: 'warn+allow',
      liveshare: 'warn+allow',
      'plugin-manager': 'warn+allow',
      'auto-review': 'warn+allow',
    })
    // The same entries() read feeds the pre-existing loader-conflicts check.
    assert.equal(doctor.checks.find((entry) => entry.id === 'loader-conflicts').status, 'pass')
  } finally {
    removeTemp(root)
  }
})

test('doctor: the loader store dict and a group subtree supply the inventory rows (#188, #189)', async () => {
  const { root, repo } = seedRepo()
  const child = loaderStoreFixture([
    { id: 'forge', name: '@deepseek-ai/dsh-experimental-forge' },
  ])
  const loader = loaderStoreFixture()
  loader.store['optional-group'] = {
    options: { id: 'optional-group', name: 'cordis:group', group: true },
    subtree: child,
  }
  const { tools } = makeCtx({
    services: {
      loader,
      permissionPresets: { names: [], current: () => null },
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.deepEqual(doctor.foreignCapabilities.notDetectable, [])
    assert.deepEqual(doctor.foreignCapabilities.present, ['forge'])
    const forge = doctor.foreignCapabilities.capabilities.find((entry) => entry.id === 'forge')
    assert.equal(forge.installed, true)
    assert.ok(forge.evidence.some((entry) => entry.includes('loader row "forge"')), 'the nested row is found')
  } finally {
    removeTemp(root)
  }
})

test('doctor: the shipped group anchor and its tower-host child are Tower itself, not a conflict (F89)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: shippedLoaderFixture([{ id: 'forge', name: '@deepseek-ai/dsh-experimental-forge' }]),
      permissionPresets: { names: [], current: () => null },
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'pass', JSON.stringify(row))
    assert.equal(row.detail, 'no conflicting dsh-tower loader rows')
    // The same shipped-shaped inventory still feeds the foreign-capability probe.
    assert.ok(doctor.foreignCapabilities.present.includes('forge'))
    assert.equal(doctor.foreignCapabilities.capabilities.find((entry) => entry.id === 'forge').detectable, true)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a lone legacy dsh-tower row is Tower itself, not a conflict (F89)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderFixture([{ id: 'tower', name: 'dsh-tower' }]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'pass', JSON.stringify(row))
    assert.equal(row.detail, 'no conflicting dsh-tower loader rows')
  } finally {
    removeTemp(root)
  }
})

test('doctor: a legacy dsh-tower row beside the shipped anchor still fails (F89)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: shippedLoaderFixture([{ id: 'tower-legacy', name: 'dsh-tower' }]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'fail')
    assert.equal(doctor.ok, false)
    assert.match(row.detail, /another loader row in this repository also resolves to "dsh-tower"/)
    assert.match(row.detail, /tower-legacy/)
    assert.doesNotMatch(row.detail, /tower-host/, 'the anchor child is Tower itself, never the conflict')
    assert.doesNotMatch(`${row.detail} ${row.action}`, /dsh-plugins-tower/, 'the retired package name is gone')
    assert.match(row.action, /remove or disable/)
    assert.match(row.action, /restart DSH/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a disabled duplicate dsh-tower row is not a loader conflict (F89 R166)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: shippedLoaderFixture([{ id: 'tower-legacy', name: 'dsh-tower', disabled: true }]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'pass', JSON.stringify(row))
    assert.equal(row.detail, 'no conflicting dsh-tower loader rows')
    assert.doesNotMatch(row.detail, /tower-legacy/, 'a disabled row is installed but not mounted, never a conflict')
    assert.equal(row.action, undefined)
  } finally {
    removeTemp(root)
  }
})

test('doctor: two dsh-tower rows pass when the extra one is disabled (F89 R166)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderFixture([
        { id: 'tower', name: 'dsh-tower' },
        { id: 'tower-2', name: 'dsh-tower', disabled: true },
      ]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'pass', JSON.stringify(row))
    assert.equal(row.detail, 'no conflicting dsh-tower loader rows')
    assert.doesNotMatch(row.detail, /tower-2/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: an explicitly enabled duplicate dsh-tower row still fails (F89 R166)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: shippedLoaderFixture([{ id: 'tower-legacy', name: 'dsh-tower', disabled: false }]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'fail', 'only a true disabled flag is filtered, never an explicit false')
    assert.match(row.detail, /another loader row in this repository also resolves to "dsh-tower"/)
    assert.match(row.detail, /tower-legacy/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: disabled rows in the options and config shapes are not loader conflicts (F89 R166)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: shippedLoaderFixture([
        { id: 'tower-options', name: 'dsh-tower', options: { disabled: true } },
        { id: 'tower-config', name: 'dsh-tower', config: { disabled: true } },
      ]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'pass', JSON.stringify(row))
    assert.equal(row.detail, 'no conflicting dsh-tower loader rows')
    assert.doesNotMatch(row.detail, /tower-options|tower-config/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: an unreadable loader inventory still warns instead of passing (F89)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: {
        entries() {
          throw new Error('loader unavailable')
        },
      },
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'warn')
    assert.equal(row.detail, 'loader inventory unavailable; cannot detect co-installed Tower packages')
    assert.equal(row.action, undefined)
  } finally {
    removeTemp(root)
  }
})

test('doctor: the shared loader inventory still detects conflicting dsh-tower rows (#188)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderFixture([
        { id: 'tower', name: 'dsh-tower' },
        { id: 'tower-2', name: 'dsh-tower' },
      ]),
    },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'loader-conflicts')
    assert.equal(row.status, 'fail')
    assert.match(row.detail, /tower-2/)
    assert.doesNotMatch(`${row.detail} ${row.action}`, /dsh-plugins-tower/)
    assert.match(row.action, /remove or disable/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a visible plugin manager warns with the cost of denying it (#188, #189)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderStoreFixture(),
      permissionPresets: { names: [], current: () => null },
    },
    toolRuntime: { definitions: () => [{ name: 'plugin_manager' }] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'foreign-capabilities')
    assert.equal(row.status, 'warn')
    assert.match(row.detail, /Plugin manager \(warn\+allow\)/)
    assert.match(row.detail, /no longer install or enable a plugin from a session/)
    assert.deepEqual(doctor.foreignCapabilities.present, ['plugin-manager'])
    const report = doctor.foreignCapabilities.capabilities.find((entry) => entry.id === 'plugin-manager')
    assert.equal(report.detectable, true)
    assert.ok(report.evidence.some((entry) => entry.includes('plugin_manager')))
  } finally {
    removeTemp(root)
  }
})

test('doctor: liveshare is detected through the service name the package provides (#188, #189)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderStoreFixture(),
      permissionPresets: { names: [], current: () => null },
      liveshareShares: {},
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'foreign-capabilities')
    assert.equal(row.status, 'warn')
    assert.match(row.detail, /Live sharing \(warn\+allow\)/)
    const liveshare = doctor.foreignCapabilities.capabilities.find((entry) => entry.id === 'liveshare')
    assert.equal(liveshare.present, true)
    assert.equal(liveshare.detectable, true)
    assert.ok(
      liveshare.evidence.some((entry) => entry.includes('liveshareShares service is mounted')),
      'the probe reads the service the package registers',
    )
    assert.match(liveshare.detection, /liveshareShares/)
  } finally {
    removeTemp(root)
  }
})

test('doctor: a disabled capability row is installed but not mounted, and does not warn (#188, #189)', async () => {
  const { root, repo } = seedRepo()
  const disabledRow = { id: 'tool-plugin-manager', name: '@deepseek-ai/dsh-plugin-manager/tools', disabled: true }
  const { tools } = makeCtx({
    services: {
      loader: loaderFixture([disabledRow]),
      permissionPresets: { names: [], current: () => null },
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'foreign-capabilities')
    assert.equal(row.status, 'pass')
    assert.match(row.detail, /installed but not mounted: Plugin manager/)
    assert.deepEqual(doctor.foreignCapabilities.installed, ['plugin-manager'])
    assert.deepEqual(doctor.foreignCapabilities.present, [])
  } finally {
    removeTemp(root)
  }
})

test('doctor: a selected Auto preset repeats the fail-closed child contract (#188)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: loaderStoreFixture(),
      permissionPresets: { names: ['auto'], current: () => 'auto' },
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'foreign-capabilities')
    assert.equal(row.status, 'warn')
    assert.match(row.detail, /Auto review is selected/)
    assert.match(row.detail, /approval policy to never/)
    assert.match(row.detail, /no escalation path/)
    const auto = doctor.foreignCapabilities.capabilities.find((entry) => entry.id === 'auto-review')
    assert.equal(auto.selected, true)
    assert.equal(auto.stance, 'warn+allow')
    assert.match(auto.failureMode, /fails closed/)
  } finally {
    removeTemp(root)
  }
})

test('a deny stance present fails the check while compatibility and deployment-config pass (#188, #189)', () => {
  const deny = foreignCapabilityStatus([
    { id: 'x', name: 'X', stance: 'deny', present: true, installed: true, detectable: true, denialCost: 'x' },
  ])
  assert.equal(deny.status, 'fail')
  assert.match(deny.detail, /cannot enforce that stance/)
  const compatible = foreignCapabilityStatus([
    { id: 'y', name: 'Y', stance: 'compatibility', present: true, installed: true, detectable: true },
  ])
  assert.equal(compatible.status, 'pass')
  assert.match(compatible.detail, /supported and reported: Y \(compatibility\)/)
  const deployment = foreignCapabilityStatus([
    { id: 'z', name: 'Z', stance: 'deployment-config', present: true, installed: true, detectable: true },
  ])
  assert.equal(deployment.status, 'pass')
  assert.match(deployment.detail, /configured at deployment and reported: Z \(deployment-config\)/)
  assert.doesNotMatch(deployment.detail, /supported and reported/)
})

// #224: lock-holds.jsonl grew without bound and this check readFile'd all of it
// to take 200 samples. It must now sample a bounded tail (through the store port,
// so it also works for a non-fs port) and take the totals from the segment
// inventory. The instrumented port fails the read that used to happen.
test('doctor samples a bounded lock-hold window instead of reading the whole log (#224)', async () => {
  const { root, repo } = seedRepo()
  // The instrumented port fails any whole read of the log, so this test cannot
  // pass while the old readFile-based check is in place.
  const reads = { tails: [], whole: [] }
  const { tools } = makeCtx({ deps: instrumentedLockHoldDeps((file) => file.endsWith('lock-holds.jsonl'), reads) })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const holdsFile = lockHoldsPath(tower.paths)
    // A repo-local cap a few KiB wide, and a 5 MiB live log, so the totals say the
    // log is far past twice the cap while the sample window must stay bounded.
    const configFile = path.join(tower.commonDir, 'dsh-tower', 'config.json')
    fs.mkdirSync(path.dirname(configFile), { recursive: true })
    fs.writeFileSync(configFile, JSON.stringify({ lockHolds: { maxBytes: 4096, retention: 2 } }), 'utf8')
    const record = `${JSON.stringify({ at: Date.now(), ms: 12, pid: process.pid })}\n`
    // One record past the ceiling on purpose (#F135): when the record length
    // divides 5 MiB exactly, `repeat()` produced a log of *exactly* 5 MiB and the
    // `size > 5 MiB` assertion below flaked with the test process's pid width.
    const live = record.repeat(Math.ceil((5 * 1024 * 1024) / Buffer.byteLength(record, 'utf8')) + 1)
    fs.writeFileSync(holdsFile, live, 'utf8')
    // A directory in the rotation window makes the rename chain fail, so the log
    // stays unbounded: exactly the state the warn exists to name.
    fs.mkdirSync(`${holdsFile}.1`)

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    assert.equal(row.status, 'warn')
    // The detail states the sample window AND the live total, so an operator can
    // tell a sampled percentile from the whole file.
    assert.match(row.detail, /sampled last \d+ of \d+ B live/)
    assert.match(row.detail, /rotation is failing/)
    assert.match(row.action, /lockHolds\.maxBytes/)
    const sampled = Number(row.detail.match(/sampled last (\d+) of/)[1])
    assert.ok(sampled <= 64 * 1024, `${sampled} B sampled must stay inside the 64 KiB window`)
    assert.ok(fs.statSync(holdsFile).size > 5 * 1024 * 1024)
    // The port proof: the log was never read whole, and the tail request itself
    // stayed inside the documented 64 KiB window.
    assert.deepEqual(reads.whole, [], 'the log must never be read whole')
    assert.ok(reads.tails.length > 0, 'the doctor must sample through readTextTail')
    for (const request of reads.tails) assert.ok(request.maxBytes <= 64 * 1024, `${request.maxBytes} B window is unbounded`)
  } finally {
    removeTemp(root)
  }
})

test('doctor reads at most the configured lock-hold sample count (#224)', async () => {
  const { root, repo } = seedRepo()
  const reads = { tails: [], whole: [] }
  const { tools } = makeCtx({ deps: instrumentedLockHoldDeps((file) => file.endsWith('lock-holds.jsonl'), reads) })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const holdsFile = lockHoldsPath(tower.paths)
    // 500 non-git holds fit inside the 64 KiB window, so the only thing that can
    // keep the row cheap here is the sample count: 200, not the file size.
    const holds = Array.from({ length: 500 }, (_, index) => JSON.stringify({ at: Date.now(), ms: index % 7, pid: process.pid }))
    fs.writeFileSync(holdsFile, `${holds.join('\n')}\n`, 'utf8')
    assert.ok(fs.statSync(holdsFile).size < 64 * 1024, 'the fixture stays inside one sample window')
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    // The row reports exactly the 200 parsed samples, so the percentiles cannot
    // quietly be taken over the whole log.
    assert.match(row.detail, /^200 state sample\(s\):/)
    assert.match(row.detail, /sampled last \d+ of \d+ B live/)
    // The window itself is the documented 64 KiB request: never bigger, and the
    // log is never read whole.
    assert.deepEqual(reads.whole, [], 'the log must never be read whole')
    assert.ok(reads.tails.length > 0, 'the doctor must sample through readTextTail')
    for (const request of reads.tails) assert.equal(request.maxBytes, 64 * 1024)
  } finally {
    removeTemp(root)
  }
})

// R229: immediately after a rotation the live file can hold only a handful of
// holds while the newest segment carries the real history. The row must sample
// across files, newest first, inside one 64 KiB budget; a segment outside the
// configured retention must not be opened, and no file may be read whole.
test('doctor samples the newest rotated lock-hold segment instead of only the live tail (#224/R229)', async () => {
  const { root, repo } = seedRepo()
  const reads = { tails: [], whole: [] }
  const isLockHolds = (file) => /lock-holds\.jsonl(\.\d+)?$/.test(file)
  const { tools } = makeCtx({ deps: instrumentedLockHoldDeps(isLockHolds, reads) })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const holdsFile = lockHoldsPath(tower.paths)
    const configFile = path.join(tower.commonDir, 'dsh-tower', 'config.json')
    fs.mkdirSync(path.dirname(configFile), { recursive: true })
    fs.writeFileSync(configFile, JSON.stringify({ lockHolds: { maxBytes: 4096, retention: 1 } }), 'utf8')
    const hold = (ms) => `${JSON.stringify({ at: Date.now(), ms, pid: process.pid })}\n`
    fs.writeFileSync(holdsFile, hold(5) + hold(5) + hold(5), 'utf8')
    // `.1` is the newest retained segment: 300 holds, the newest 50 at 900 ms.
    const segment = [...Array.from({ length: 250 }, () => hold(10)), ...Array.from({ length: 50 }, () => hold(900))].join('')
    fs.writeFileSync(`${holdsFile}.1`, segment, 'utf8')
    // `.2` is older than the configured retention: its 9999 ms holds must not
    // reach the percentiles, and the file must not be opened at all.
    fs.writeFileSync(`${holdsFile}.2`, hold(9999).repeat(300), 'utf8')

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    // The 200 newest holds are 3 live + 197 from `.1`: p50 10 ms, p95 900 ms.
    // Reading only the live tail would report 3 samples with p50 5 ms.
    assert.match(row.detail, /^200 state sample\(s\): p50 10ms, p95 900ms in /)
    // The window names both files and says only the retained segment was read.
    const segmentBytes = Buffer.byteLength(segment, 'utf8')
    assert.match(row.detail, new RegExp(`\\+ ${segmentBytes} B from 1 of 2 rotated segment\\(s\\)`))
    assert.equal(row.status, 'pass')
    // Every read is a bounded tail of a lock-holds file; `.2` is never opened.
    assert.deepEqual(reads.whole, [], 'no lock-holds file may be read whole')
    assert.deepEqual(
      reads.tails.map((request) => path.basename(request.file)),
      ['lock-holds.jsonl', 'lock-holds.jsonl.1'],
    )
    // The two files share ONE 64 KiB budget: the segment request asks only for
    // what the live tail left, and the bytes actually read sum inside the budget.
    const sampled = row.detail.match(/sampled last (\d+) of \d+ B live \+ (\d+) B from/)
    assert.ok(sampled, 'the window reports the live and segment bytes it read')
    assert.ok(Number(sampled[1]) + Number(sampled[2]) <= 64 * 1024, 'the whole sample stays inside one 64 KiB budget')
    assert.equal(reads.tails[1].maxBytes, 64 * 1024 - Number(sampled[1]))
    for (const request of reads.tails) assert.ok(request.maxBytes <= 64 * 1024)
  } finally {
    removeTemp(root)
  }
})

test('doctor spends the whole sample budget on the live lock-hold tail and skips its segment (#224/R229)', async () => {
  const { root, repo } = seedRepo()
  const reads = { tails: [], whole: [] }
  const isLockHolds = (file) => /lock-holds\.jsonl(\.\d+)?$/.test(file)
  const { tools } = makeCtx({ deps: instrumentedLockHoldDeps(isLockHolds, reads) })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const holdsFile = lockHoldsPath(tower.paths)
    const configFile = path.join(tower.commonDir, 'dsh-tower', 'config.json')
    fs.mkdirSync(path.dirname(configFile), { recursive: true })
    fs.writeFileSync(configFile, JSON.stringify({ lockHolds: { maxBytes: 4096, retention: 2 } }), 'utf8')
    const hold = (ms) => `${JSON.stringify({ at: Date.now(), ms, pid: process.pid })}\n`
    // The live tail alone spends the 64 KiB budget; `.1` may hold different
    // timings but must not be opened, because no budget is left for it.
    const live = hold(7).repeat(2500)
    assert.ok(Buffer.byteLength(live, 'utf8') > 64 * 1024, 'the live fixture fills the sample budget')
    fs.writeFileSync(holdsFile, live, 'utf8')
    fs.writeFileSync(`${holdsFile}.1`, hold(9999).repeat(3), 'utf8')

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    // The percentiles cover the 200 newest rows of the live tail only; 9999 ms
    // values exist solely in `.1`, so their absence proves the segment was skipped.
    assert.match(row.detail, /^200 state sample\(s\): p50 7ms, p95 7ms in /)
    assert.match(row.detail, /\+ 0 B from 0 of 1 rotated segment\(s\)/)
    assert.deepEqual(reads.whole, [], 'no lock-holds file may be read whole')
    assert.equal(reads.tails.length, 1, 'only the live file is sampled once the budget is spent')
    assert.equal(path.basename(reads.tails[0].file), 'lock-holds.jsonl')
    assert.equal(reads.tails[0].maxBytes, 64 * 1024)
  } finally {
    removeTemp(root)
  }
})

test('doctor reports a healthy rotated lock-hold log without warning (#224)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const holdsFile = lockHoldsPath(tower.paths)
    fs.writeFileSync(holdsFile, `${JSON.stringify({ at: Date.now(), ms: 8, pid: process.pid })}\n`, 'utf8')
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    assert.equal(row.status, 'pass')
    assert.match(row.detail, /1 state sample\(s\): p50 8ms, p95 8ms/)
    assert.match(row.detail, /sampled last \d+ of \d+ B live/)
    // #303: an old sample without op/phase stays unlabelled, never misattributed.
    assert.match(row.detail, /; p95 8ms is unlabelled \(legacy or unknown holder: no operation was recorded\)/)
    assert.doesNotMatch(row.detail, /held by/)
    assert.equal(row.action, undefined)
  } finally {
    removeTemp(root)
  }
})

test('doctor reports lock-holds rotation as disabled, not failing, when maxBytes is 0 (#224)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    const configFile = path.join(tower.commonDir, 'dsh-tower', 'config.json')
    fs.mkdirSync(path.dirname(configFile), { recursive: true })
    fs.writeFileSync(configFile, JSON.stringify({ lockHolds: { maxBytes: 0 } }), 'utf8')
    fs.writeFileSync(lockHoldsPath(tower.paths), `${JSON.stringify({ at: Date.now(), ms: 4, pid: process.pid })}\n`, 'utf8')
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    assert.equal(row.status, 'warn')
    assert.match(row.detail, /rotation is disabled \(lockHolds\.maxBytes is 0\)/)
    assert.doesNotMatch(row.detail, /rotation is failing/)
  } finally {
    removeTemp(root)
  }
})

// #249: the recorded base may outlive its branch (a release branch is deleted
// after the cut). While the anchor commit survives, the doctor warns with the
// runnable recreate route; it must never fail a repository that can still merge.
test('#249: doctor warns when the recorded base branch is gone but its anchor commit survives', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    const branch = 'release-2.9.10'
    git(repo, ['branch', branch, git(repo, ['rev-parse', 'HEAD'])])
    await call(tools, 'tower_init', { repoRoot: repo, base: branch }, OWNER)
    const tower = await Tower.open(repo)
    const state = await tower.load()
    assert.equal(state.base, branch)
    assert.ok(state.baseCommit, 'tower_init records the base anchor commit')
    // Cut the release branch and delete it: the anchor is all that is left.
    git(repo, ['checkout', '-b', 'release-line'])
    git(repo, ['branch', '-D', branch])
    assert.throws(() => git(repo, ['rev-parse', '--verify', `refs/heads/${branch}`]))
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'base')
    assert.equal(row.status, 'warn')
    // The detail names the missing ref, the surviving anchor commit and the
    // remedy, so the operator can run it without reading the source.
    assert.match(row.detail, new RegExp(`refs/heads/${branch}`))
    assert.ok(row.detail.includes(state.baseCommit), 'the surviving anchor commit is named')
    assert.ok(row.detail.includes(`git branch ${branch} ${state.baseCommit}`))
    assert.match(row.detail, /run tower\.repo\.init\(\{ base: "release-2\.9\.10", reanchor: true \}\) inside tower_script/)
    assert.doesNotMatch(row.detail, /\btower_init\b/, 'the base-warning remedy names only the callable 3.0 facade path')
  } finally {
    removeTemp(root)
  }
})

test('#249: doctor passes a healthy repository whose base branch still resolves', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    const branch = 'release-2.9.10'
    const head = git(repo, ['rev-parse', 'HEAD'])
    git(repo, ['branch', branch, head])
    await call(tools, 'tower_init', { repoRoot: repo, base: branch }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'base')
    assert.equal(row.status, 'pass')
    assert.equal(row.action, undefined)
    assert.match(row.detail, new RegExp(`base "${branch}" resolves to ${head.slice(0, 12)}`))
  } finally {
    removeTemp(root)
  }
})

// #287/R248: a terminal ending that nothing acted on is visible to the operator.
// The checks are advisory (doctor.ok stays true) and they must stop warning as
// soon as the mission moves or a replacement row exists, so they never nag about
// work already handled. `dead-attempts` is only for unexpected causes; ordinary
// endings are `stopped-attempts`.
test('#287 doctor: dead-attempts warns only without a replacement and mission movement', async () => {
  const { root, repo } = seedRepo('dsh-tower-doctor-dead-attempts-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Dead attempt', scope: ['src/**'], tasks: ['write'] }] })
    await tower.mission({ id: 'M1', status: 'active' })
    const now = Date.now()
    const state = await tower.load()
    // The mission moved when it was planned/activated; the death must be the
    // newest thing on it for the warning to fire.
    const planned = state.missions.find((entry) => entry.id === 'M1')
    planned.updatedAt = now - 10 * 60_000
    state.attempts = [
      {
        attemptId: 'attempt-dead-1',
        missionId: 'M1',
        rosterName: 'worker-m1',
        agentId: 'agent-m1',
        startedAt: now - 5 * 60_000,
        endedAt: now - 60_000,
        state: 'ended',
        cause: 'crash',
        code: null,
        signal: null,
        message: 'the child exited with code 1',
        lastEvent: null,
        checkpointId: null,
      },
    ]
    state.roster = []
    state.revision += 1
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)

    let doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    let check = doctor.checks.find((entry) => entry.id === 'dead-attempts')
    assert.ok(check, 'doctor reports the dead-attempts check')
    assert.equal(check.status, 'warn', JSON.stringify(check))
    assert.match(check.detail, /worker-m1 \(M1\) died: crash \(attempt attempt-dead-1\)/)
    assert.match(check.action, /tower\.agent\.spawn\(\{ missionId, role: "worker" \}\) inside tower_script/)
    assert.match(check.action, /tower\.mission\.update\(\{ missionId, status: "completed" \}\)/)
    assert.doesNotMatch(check.action, /\btower_spawn\b|\btower_mission\b/, 'the dead-attempt remedy names only callable facade methods')
    assert.equal(doctor.ok, true, 'the warning is advisory, not a failure')
    let stopped = doctor.checks.find((entry) => entry.id === 'stopped-attempts')
    assert.ok(stopped, 'doctor always reports the stopped-attempts check')
    assert.equal(stopped.status, 'pass', 'a crash is an unexpected death, not an ordinary stop')

    // R248: only unexpected causes (crash/timeout/quota/provider) are deaths.
    // The same ending recorded as `report` is an ordinary stop and must be
    // reported as `stopped-attempts`, never as `dead-attempts`.
    const reported = await tower.load()
    reported.attempts[0].cause = 'report'
    reported.revision += 1
    validateState(reported, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, reported)
    doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    check = doctor.checks.find((entry) => entry.id === 'dead-attempts')
    assert.equal(check.status, 'pass', 'a report ending is never a death')
    stopped = doctor.checks.find((entry) => entry.id === 'stopped-attempts')
    assert.equal(stopped.status, 'warn', JSON.stringify(stopped))
    assert.match(stopped.detail, /worker-m1 \(M1\) ended without completing the mission: report \(attempt attempt-dead-1\)/)
    assert.match(stopped.action, /tower\.agent\.spawn\(\{ missionId, role: "worker" \}\) inside tower_script/)
    assert.doesNotMatch(stopped.action, /\btower_spawn\b|\btower_mission\b/, 'the stopped-attempt remedy names only callable facade methods')
    assert.equal(doctor.ok, true)

    // Back to the unexpected cause for the replacement/movement assertions.
    const crashed = await tower.load()
    crashed.attempts[0].cause = 'crash'
    crashed.revision += 1
    validateState(crashed, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, crashed)

    // A replacement row newer than the death means the death was handled.
    const replaced = await tower.load()
    replaced.roster = [{ name: 'worker-m1b', agentId: 'agent-m1b', missionId: 'M1', state: 'active', spawnedAt: now }]
    replaced.revision += 1
    validateState(replaced, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, replaced)
    doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    check = doctor.checks.find((entry) => entry.id === 'dead-attempts')
    assert.equal(check.status, 'pass')

    // Mission movement (updatedAt later than the death) is the other remedy.
    const moved = await tower.load()
    moved.roster = []
    const mission = moved.missions.find((entry) => entry.id === 'M1')
    mission.status = 'completed'
    mission.completedAt = now
    mission.updatedAt = now
    moved.revision += 1
    validateState(moved, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, moved)
    doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    check = doctor.checks.find((entry) => entry.id === 'dead-attempts')
    assert.equal(check.status, 'pass')
  } finally {
    removeTemp(root)
  }
})

// #303: the lock-hold samples carry ms but no operation. These tests pin the
// deterministic attribution rule and its honest refusals; the doctor row keeps
// the existing p50/p95 numbers and the raw bounded sample accounting.
test('#303: a dominant operation holding the p95 worst case is named with its phase and sample count', () => {
  const rows = [
    ...Array.from({ length: 18 }, () => ({ ms: 5, op: 'tower_status', phase: 'state' })),
    { ms: 900, op: 'tower_teardown', phase: 'mutate' },
    { ms: 800, op: 'tower_teardown', phase: 'mutate' },
    // Git holds are not state-lock samples and must not move p50/p95 or attribution.
    { ms: 99999, op: 'tower_merge', phase: 'merge', kind: 'git' },
  ]
  const summary = attributeLockHolds(rows)
  assert.equal(summary.count, 20)
  assert.equal(summary.p50, 5)
  assert.equal(summary.p95, 900)
  assert.equal(summary.attribution, 'p95 900ms held by tower_teardown (mutate) across 2 samples')
  // The p95 tail is every sample at or above 900 ms: only that one hold here.
  assert.deepEqual(summary.holder, { op: 'tower_teardown', phase: 'mutate', samples: 2, tailSamples: 1, tailSize: 1 })
})

test('#303: p95 attribution uses the p95 tail, so fast-caller jitter does not dilute a dominant slow operation', () => {
  const rows = [
    ...Array.from({ length: 40 }, (_, index) => ({ ms: 1 + (index % 17), op: 'tower_status', phase: 'state' })),
    ...Array.from({ length: 5 }, () => ({ ms: 500, op: 'tower_teardown', phase: 'mutate' })),
  ]
  const summary = attributeLockHolds(rows)
  assert.equal(summary.count, 45)
  assert.equal(summary.p95, 500)
  assert.equal(summary.attribution, 'p95 500ms held by tower_teardown (mutate) across 5 samples')
})

test('#303: p95 attribution reports when no single operation dominates the p95 tail', () => {
  // The p95 value (200 ms) is held only by tower_a, but four tower_b holds are
  // worse, so tower_a owns only 1/5 of the p95 tail: no single operation dominates.
  const minority = [
    ...Array.from({ length: 95 }, () => ({ ms: 5, op: 'tower_status', phase: 'state' })),
    { ms: 200, op: 'tower_a', phase: 'slow' },
    ...Array.from({ length: 4 }, () => ({ ms: 500, op: 'tower_b', phase: 'slow' })),
  ]
  const split = attributeLockHolds(minority)
  assert.equal(split.p50, 5)
  assert.equal(split.p95, 200)
  assert.equal(split.holder, null)
  assert.equal(split.attribution, 'no single operation dominates')

  // Two operations tie at the p95 latency itself: never pick one arbitrarily.
  const tied = [
    ...Array.from({ length: 18 }, () => ({ ms: 5, op: 'tower_status', phase: 'state' })),
    { ms: 900, op: 'tower_a', phase: 'slow' },
    { ms: 900, op: 'tower_b', phase: 'mutate' },
  ]
  const tie = attributeLockHolds(tied)
  assert.equal(tie.p95, 900)
  assert.equal(tie.holder, null)
  assert.equal(tie.attribution, 'no single operation dominates')
})

test('#303: legacy or unknown p95 holds are reported as unlabelled, never misattributed', () => {
  const legacyP95 = [
    ...Array.from({ length: 19 }, () => ({ ms: 5, op: 'tower_status', phase: 'state' })),
    { at: 1, ms: 900, pid: 1, phase: 'state-lock' },
  ]
  const legacy = attributeLockHolds(legacyP95)
  assert.equal(legacy.p50, 5)
  assert.equal(legacy.p95, 900)
  assert.equal(legacy.holder, null)
  assert.match(legacy.attribution, /^p95 900ms is unlabelled \(legacy or unknown holder: no operation was recorded\)$/)
  assert.doesNotMatch(legacy.attribution, /tower_status|held by/)

  // A new writer outside any tool frame records the honest 'unknown': it is
  // also unlabelled, never turned into an operation name.
  const unknown = attributeLockHolds([
    ...Array.from({ length: 19 }, () => ({ ms: 5, op: 'tower_status', phase: 'state' })),
    { ms: 900, op: 'unknown', phase: 'state' },
  ])
  assert.equal(unknown.holder, null)
  assert.match(unknown.attribution, /unlabelled/)

  // Legacy and labelled samples tied at p95: not enough to name the labelled one.
  const mixedTie = attributeLockHolds([
    ...Array.from({ length: 18 }, () => ({ ms: 5, op: 'tower_status', phase: 'state' })),
    { ms: 900, op: 'tower_teardown', phase: 'mutate' },
    { ms: 900, pid: 1, phase: 'state-lock' },
  ])
  assert.equal(mixedTie.holder, null)
  assert.equal(mixedTie.attribution, 'no single operation dominates')
})

test('#303: doctor attributes the p95 state-lock hold recorded from two real withLock callers', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const tower = await Tower.open(repo)
    // Start from an empty telemetry file: tower_init's own holds are not part of
    // this controlled fixture.
    fs.rmSync(lockHoldsPath(tower.paths), { force: true })
    const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    // 52 fast holds plus 8 slow holds: n=60 and the p95 order statistic is the
    // 6th-slowest hold, which can only come from the slow caller (>=80 ms vs a
    // few ms for the fast caller). Same lock, same repo, real withLock releases.
    for (let index = 0; index < 52; index += 1) {
      await withCallContext({ tool: 'tower_status' }, () => withLock(tower.paths, async () => index))
    }
    for (let index = 0; index < 8; index += 1) {
      await withCallContext({ tool: 'tower_teardown' }, () =>
        withLock(
          tower.paths,
          async () => {
            await delay(80)
            return index
          },
          { phase: 'mutate' },
        ))
    }

    const samples = fs
      .readFileSync(lockHoldsPath(tower.paths), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
    const stateSamples = samples.filter((hold) => hold.kind !== 'git')
    assert.equal(stateSamples.length, 60, 'every withLock release wrote one state-lock sample')
    for (const hold of stateSamples) {
      assert.equal(typeof hold.at, 'number')
      assert.equal(hold.pid, process.pid)
      assert.ok(Number.isFinite(hold.ms) && hold.ms >= 0)
      assert.equal(typeof hold.op, 'string')
      assert.ok(hold.op.length > 0, 'every state sample names its operation')
      assert.equal(typeof hold.phase, 'string')
      assert.ok(hold.phase.length > 0, 'every state sample names its phase')
    }
    const fast = stateSamples.filter((hold) => hold.op === 'tower_status')
    const slow = stateSamples.filter((hold) => hold.op === 'tower_teardown')
    assert.equal(fast.length, 52)
    assert.equal(slow.length, 8)
    assert.ok(fast.every((hold) => hold.phase === 'state'))
    assert.ok(slow.every((hold) => hold.phase === 'mutate'))
    // The doctor's p95 is an order statistic over these samples. A loaded CI host can
    // stall "fast" awaits far past the deliberate 80 ms delays (observed once: one
    // tower_status hold took 86 s; another run put a tower_status hold at the p95 rank
    // itself), so do not assume which caller occupies the rank. Derive the expected
    // attribution from the samples the doctor will read; the pure attribution tests
    // above are the oracle for the dominance rule.
    const sortedState = [...stateSamples].sort((a, b) => a.ms - b.ms)
    const p95 = sortedState[Math.floor(0.95 * stateSamples.length)].ms
    const tail = stateSamples.filter((hold) => hold.ms >= p95)
    const atP95 = tail.filter((hold) => hold.ms === p95)
    const labels = new Set(atP95.map((hold) => hold.op))

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'lock-holds')
    // #352: lock-holds is 'warn' exactly when the recorded p95 exceeds 1000 ms,
    // otherwise 'pass'. A loaded CI host can stall "fast" holds past that
    // threshold (three release 2.11.5 failures), so a hardcoded 'pass' here is a
    // flaky test. Derive the expected status from the observed samples instead;
    // the test stays load-bearing in both directions:
    //   - slow run (p95 > 1000): red unless the doctor really returns 'warn' and
    //     the detail names this p95 as the slow-mutation problem;
    //   - fast run (p95 <= 1000): red if the doctor returns 'warn' or leaks the
    //     slow-mutation warning into a passing row.
    // Attribution is still asserted from the samples below in either case.
    const expectedStatus = p95 > 1000 ? 'warn' : 'pass'
    assert.equal(
      row.status,
      expectedStatus,
      `lock-holds status must follow recorded p95 ${p95}ms across the 1000ms threshold: ${row.detail}`,
    )
    assert.match(
      row.detail,
      new RegExp(`^60 state sample\\(s\\): p50 \\d+ms, p95 ${p95}ms in sampled last \\d+ of \\d+ B live`),
    )
    if (expectedStatus === 'warn') {
      assert.ok(
        row.detail.includes(`${p95}ms p95: a mutation is holding the state lock across slow work`),
        `p95 over 1000ms must warn with the recorded value, got: ${row.detail}`,
      )
    } else {
      assert.doesNotMatch(
        row.detail,
        /\d+ms p95: a mutation is holding the state lock across slow work/,
        `p95 at or below 1000ms must not carry the slow-mutation warning, got: ${row.detail}`,
      )
    }
    const attributed = row.detail.match(/; p95 (\d+)ms held by ([\w-]+) \(([\w-]+)\) across (\d+) samples/)
    const op = labels.size === 1 ? [...labels][0] : null
    const ownedTail = op === null ? [] : tail.filter((hold) => hold.op === op)
    if (op === null || ownedTail.length * 2 < tail.length) {
      assert.match(row.detail, /no single operation dominates/, `no dominant label at p95: ${row.detail}`)
    } else {
      const representative = atP95.find((hold) => hold.op === op)
      const total = stateSamples.filter((hold) => hold.op === op).length
      assert.ok(attributed, `doctor must attribute p95, got: ${row.detail}`)
      assert.equal(Number(attributed[1]), p95, 'reported p95 must equal the 95th percentile of the recorded samples')
      assert.equal(attributed[2], op)
      assert.equal(attributed[3], representative.phase)
      assert.equal(Number(attributed[4]), total)
    }
    // The raw samples stay readable on disk for drill-down.
    assert.equal(samples.length, stateSamples.length)
  } finally {
    removeTemp(root)
  }
})

// #276: the one-minor legacy separate UI bundle window.
test('doctor: legacy-ui-bundle warns with the explicit removal remedy for a legacy separate UI row (#276)', async () => {
  for (const legacy of [
    { id: 'tower-ui', name: 'dsh-tower-ui' },
    { id: 'tower-ui', name: 'dsh-tower-ui', disabled: true },
  ]) {
    const { root, repo } = seedRepo()
    const { tools } = makeCtx({
      services: {
        loader: shippedLoaderFixture([legacy]),
        permissionPresets: { names: [], current: () => null },
      },
      toolRuntime: { definitions: () => [] },
    })
    try {
      await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
      const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
      const row = doctor.checks.find((entry) => entry.id === 'legacy-ui-bundle')
      assert.ok(row, 'doctor includes the legacy-ui-bundle row')
      assert.equal(row.status, 'warn')
      assert.match(row.detail, /tower-ui/)
      assert.match(row.detail, /dsh-tower-ui/)
      assert.match(row.detail, /3\.0\.x/)
      assert.match(row.detail, /3\.1\.0/)
      assert.match(row.detail, /one-minor compatibility window/)
      assert.match(row.detail, /explicit upgrade script surfaces and cleans/)
      assert.match(row.action, /node scripts\/upgrade-profile\.mjs --profile <profile-dir> --version <version> --apply/)
      assert.match(row.action, /dependency, dsh\.profile\.bundles entry and loader row with backups/)
      assert.match(row.action, /pnpm remove dsh-tower-ui/)
      assert.match(row.action, /dsh plugin --profile <name> remove dsh-tower-ui/)
      assert.match(row.action, /reload the profile/)
      assert.match(row.action, /keep only dsh-tower/)
    } finally {
      removeTemp(root)
    }
  }
})

test('doctor: legacy-ui-bundle passes for a clean profile and warns when the inventory is unreadable (#276)', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx({
    services: {
      loader: shippedLoaderFixture(),
      permissionPresets: { names: [], current: () => null },
    },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, OWNER)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const row = doctor.checks.find((entry) => entry.id === 'legacy-ui-bundle')
    assert.equal(row.status, 'pass')
    assert.match(row.detail, /no legacy separate Tower UI bundle row/)
  } finally {
    removeTemp(root)
  }

  const second = seedRepo()
  const { tools: noLoader } = makeCtx({
    services: { permissionPresets: { names: [], current: () => null } },
    toolRuntime: { definitions: () => [] },
  })
  try {
    await call(noLoader, 'tower_init', { repoRoot: second.repo }, OWNER)
    const doctor = await call(noLoader, 'tower_inspect', { view: 'doctor', repoRoot: second.repo })
    const row = doctor.checks.find((entry) => entry.id === 'legacy-ui-bundle')
    assert.equal(row.status, 'warn')
    assert.match(row.detail, /loader inventory unavailable/)
  } finally {
    removeTemp(second.root)
  }
})
