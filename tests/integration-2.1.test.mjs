import './helpers/ptc-stub.mjs'
// Integration coverage for the 2.1 additions: test discovery/admission,
// batches, leases, legacy import/map, doctor, references/review policy,
// stale-worker gating, board location and delivery acknowledgements.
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
import { Config, resolveTowerConfig } from '../host/config.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-21-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  // Deterministic fixture bytes on every platform (Windows defaults to CRLF).
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function writeRepoConfig(repo, value) {
  const file = path.join(repo, '.git', 'dsh-tower', 'config.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value))
}

function makeCtx(options = {}) {
  const tools = new Map()
  const activations = []
  let seq = 0
  const subagents = {
    list: () => ['spawn'],
    startActivation: async (input) => {
      seq += 1
      const childId = options.childId ?? `child-${seq}`
      activations.push({ ...input, childId })
      return {
        childId,
        // #448: the fake Host turn stays open so the manual-owned plan attempt
        // remains the active owning attempt until tower_complete is called.
        result: options.pending === false
          ? Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null })
          : new Promise(() => {}),
      }
    },
    sendMessage: async () => {},
    listDescendants: async () => options.descendants ?? [],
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
      if (name === 'hmr') return undefined
      return undefined
    },
    emit() {},
    tools: { register: (definition) => (tools.set(definition.name, definition), () => {}), guard: () => () => {}, restrict() {} },
    systemPrompt: { section() {} },
    inject(_deps, callback) { callback(ctx) },
  }
  return { ctx, tools, activations }
}

const towerExec = { agent: { id: 'tower-agent' } }
const call = (tools, name, args, exec = towerExec) => tools.get(name).execute(args, exec)

afterEach(() => {
  // Component rows are process-global: keep every test's mount set explicit.
  __testResetComponentRegistry()
})

async function initPlan(tools, repo, missions = [{ title: 'M one', scope: ['src/**'] }]) {
  await call(tools, 'tower_init', { repoRoot: repo })
  return call(tools, 'tower_plan', { repoRoot: repo, missions })
}

test('2.1 plan: references and review exemption fields round-trip and validate', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{
        title: 'Exempt',
        scope: ['src/**'],
        references: ['docs/spec.md', 'README.md'],
        reviewPolicy: 'none',
        reviewExemptionReason: 'user-approved documentation-only change',
      }],
    })
    assert.deepEqual(planned.missions[0].references, ['docs/spec.md', 'README.md'])
    assert.equal(planned.missions[0].reviewPolicy, 'none')
    await assert.rejects(
      () => call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Bad', scope: ['src/**'], reviewPolicy: 'none' }] }),
      /reviewExemptionReason/,
    )
  } finally {
    removeTemp(root)
  }
})

test('2.1 discovery: tower_test records one receipt, completion keeps it out of the report, batch closes', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { tests: { admission: 'complete' } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    const pkg = {
      name: 'fixture',
      version: '1.0.0',
      tower: {
        testDiscovery: {
          version: 1,
          commands: [{ id: 'smoke', command: "node -e \"console.log('ok 1 - pass'); console.log('1..1')\"", format: 'node-tap' }],
        },
      },
    }
    fs.writeFileSync(path.join(spawned.worktree.path, 'package.json'), JSON.stringify(pkg))
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])

    const tested = await call(tools, 'tower_test', { repoRoot: repo, missionId })
    assert.equal(tested.configured, true)
    assert.equal(tested.ok, true)
    assert.equal(tested.tests.length, 1)

    const workerExec = { agent: { id: spawned.agentId } }
    await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: 'do it' }, workerExec).catch(() => {})
    const towerView = await (await Tower.open(repo)).missionDetail(missionId)
    for (const task of towerView.mission.tasks.filter((item) => item.status === 'open')) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    const completed = await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    // #149 W4: one evidence shape. The receipt stays in mission.testRuns; the
    // completion report no longer carries a copied `tests` projection.
    assert.equal(completed.mission.completionReport.checks.some((check) => check.name === 'tests'), false)
    // The explicit tower_test receipt plus the admission:'complete' run both
    // live in testRuns; the point is that neither is mirrored into the report.
    assert.equal(completed.mission.testRuns.length, 2)
    assert.ok(completed.mission.testRuns.every((run) => run.ok === true))

    const created = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'create',
      missionIds: [missionId],
      requiredChecks: ['tests'],
    })
    assert.equal(created.ok, true)
    assert.equal(created.batch.status, 'open')
    const closed = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'close',
      batchId: created.batch.id,
      receiptPaths: [],
    })
    assert.equal(closed.ok, true)
    assert.equal(closed.batch.status, 'closed')
  } finally {
    removeTemp(root)
  }
})

test('2.1 discovery: a failing command blocks completion with tests-failed', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { tests: { admission: 'complete' } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.writeFileSync(
      path.join(spawned.worktree.path, 'package.json'),
      JSON.stringify({ name: 'x', version: '1.0.0', tower: { testDiscovery: { version: 1, commands: [{ id: 'fail', command: 'node -e "process.exit(3)"', format: 'node-tap' }] } } }),
    )
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'failing tests'])
    const failed = await call(tools, 'tower_test', { repoRoot: repo, missionId })
    assert.equal(failed.ok, false)
    assert.match(String(failed.error), /fail|exit/i)
    const workerExec = { agent: { id: spawned.agentId } }
    await assert.rejects(
      () => call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec),
      /\[tower:tests-failed\]/,
    )
  } finally {
    removeTemp(root)
  }
})

test('2.1 leases: acquire/status/release, conflict, and spawn.requireLease', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { spawn: { requireLease: 'heavy-ci' } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' }),
      /\[tower:lease-busy\]/,
    )
    const acquired = await call(tools, 'tower_resource', { repoRoot: repo, action: 'acquire', name: 'heavy-ci' })
    assert.equal(acquired.ok, true)
    const token = acquired.lease.token
    await assert.rejects(
      () => call(tools, 'tower_resource', { repoRoot: repo, action: 'acquire', name: 'heavy-ci', token: 'other' }),
      /\[tower:lease-busy\]/,
    )
    const status = await call(tools, 'tower_resource', { repoRoot: repo, action: 'status' })
    assert.equal(status.leases.length, 1)
    await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    const released = await call(tools, 'tower_resource', { repoRoot: repo, action: 'release', name: 'heavy-ci', token })
    assert.equal(released.released, true)
  } finally {
    removeTemp(root)
  }
})

test('2.1 legacy: import a DSH-shaped snapshot and audit-map it to a mission', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const legacyFile = path.join(root, 'legacy-state.json')
    fs.writeFileSync(legacyFile, JSON.stringify({
      schemaVersion: 1,
      repoRoot: repo,
      base: 'main',
      revision: 3,
      missions: [{
        id: 'M7',
        title: 'Legacy mission',
        kind: 'build',
        status: 'paused',
        scope: ['src/**'],
        deps: [],
        tasks: [],
        reviews: [],
        notes: [],
        resources: [],
        reviewPolicy: 'required-clean',
        branch: 'tower/legacy',
        worktree: null,
      }],
      events: [],
      legacySnapshots: [],
    }))
    const imported = await call(tools, 'tower_import', { repoRoot: repo, sourcePath: legacyFile })
    assert.equal(imported.ok, true)
    assert.equal(imported.summary.missionCount, 1)
    assert.ok(imported.summary.sourceHash)
    const mapped = await call(tools, 'tower_import', {
      repoRoot: repo,
      action: 'map',
      sourceHash: imported.summary.sourceHash,
      oldId: 'M7',
      newMissionId: planned.missions[0].id,
    })
    assert.equal(mapped.ok, true)
    assert.equal(mapped.map.oldId, 'M7')
    const listed = await call(tools, 'tower_import', { repoRoot: repo, action: 'status' })
    assert.equal(listed.maps.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('2.1 doctor: reports repository, state and worktree checks without writing', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await initPlan(tools, repo)
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.ok, true)
    assert.ok(doctor.checks.some((check) => check.id === 'state' && check.status === 'pass'))
    assert.ok(doctor.checks.some((check) => check.id === 'git'))
    assert.equal(doctor.environmentContract.repoRoot, repo)
    // #86: the field is populated on every runner (Linux and Windows), not only
    // on the platform the suite was written on.
    assert.equal(doctor.environmentContract.platform, process.platform)
  } finally {
    removeTemp(root)
  }
})

test('2.1 governance: watchdog marks a quiet worker stale and the gate blocks merge', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx({ pending: true })
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    const tower = await Tower.open(repo)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const swept = await tower.sweepRoster({ staleMs: 1, activity: {}, authoritative: true })
    assert.equal(swept.marked.length, 1)
    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.ok(preflight.blockers.some((blocker) => blocker.code === 'worker-stale'))
  } finally {
    removeTemp(root)
  }
})

test('2.1 board/docs: boardLocation repo writes MISSIONS.md at the repository root', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { docs: { boardLocation: 'repo' } })
  const { ctx, tools } = makeCtx()
  // #133: writing the board is the tower-board row, not a config key.
  registerComponent('tower-board')
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await initPlan(tools, repo)
    assert.equal(fs.existsSync(path.join(repo, 'MISSIONS.md')), true)
    assert.equal(fs.existsSync(path.join(repo, '.git', 'dsh-tower', 'MISSIONS.md')), false)
  } finally {
    removeTemp(root)
  }
})

test('2.1 review exemption: gate blocks by default and honors the opt-in with a reason', async () => {
  const { root, repo } = makeRepo()
  // Reviews are optional by default; enable the global gate to test exemption.
  writeRepoConfig(repo, { review: { mode: 'required' } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'No review', scope: ['src/**'], reviewPolicy: 'none', reviewExemptionReason: 'user approved' }],
    })
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])
    const workerExec = { agent: { id: spawned.agentId } }
    for (const task of (await (await Tower.open(repo)).missionDetail(missionId)).mission.tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    const before = await (await Tower.open(repo)).evaluateGate({ missionId, activity: {} })
    assert.ok(before.blockers.some((blocker) => blocker.code === 'review-exemption-invalid'))
    writeRepoConfig(repo, { review: { mode: 'required' }, gates: { allowReviewExemption: true } })
    const after = await (await Tower.open(repo)).evaluateGate({ missionId, activity: {} })
    assert.equal(after.blockers.some((blocker) => blocker.code === 'review-exemption-invalid'), false)
    assert.equal(after.blockers.some((blocker) => blocker.code === 'no-review'), false)
  } finally {
    removeTemp(root)
  }
})

test('2.1 test admission: a failing spawn-time discovery starts no child', async () => {
  const { root, repo } = makeRepo()
  fs.writeFileSync(
    path.join(repo, 'package.json'),
    JSON.stringify({ name: 'x', version: '1.0.0', tower: { testDiscovery: { version: 1, commands: [{ id: 'fail', command: 'node -e "process.exit(2)"', format: 'node-tap' }] } } }),
  )
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'failing discovery'])
  writeRepoConfig(repo, { tests: { admission: 'spawn' } })
  const { ctx, tools, activations } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: planned.missions[0].id, role: 'worker' }),
      /\[tower:tests-failed\]/,
    )
    assert.equal(activations.length, 0)
  } finally {
    removeTemp(root)
  }
})

test('2.1 gates.requireTests: a completed mission without a test run is blocked', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { gates: { requireTests: true } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])
    const workerExec = { agent: { id: spawned.agentId } }
    for (const task of (await (await Tower.open(repo)).missionDetail(missionId)).mission.tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    const gate = await (await Tower.open(repo)).evaluateGate({ missionId, activity: {} })
    assert.ok(gate.blockers.some((blocker) => blocker.code === 'tests-missing'))
    // #140 wiring: the tool path evaluates the gate through a Tower whose port bag
    // carries `deps.components`, so the same blocker names the row when it is off.
    const blockerOf = (result) => (result.missions?.[0]?.gate?.blockers ?? []).find((entry) => entry.code === 'tests-missing')
    // The registry is ref-counted process state: pin the row on and off explicitly
    // rather than decrementing whatever the earlier fixtures registered.
    __testResetComponentRegistry()
    registerComponent('tower-tests')
    const rowOn = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, includeGate: true })
    assert.doesNotMatch(String(blockerOf(rowOn)?.detail), /disabled by component/)
    __testResetComponentRegistry()
    try {
      const off = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, includeGate: true })
      assert.match(String(blockerOf(off)?.detail), /disabled by component tower-tests/)
      assert.match(String(blockerOf(off)?.detail), /re-enable the tower-tests component/)
    } finally {
      __testResetComponentRegistry()
    }
  } finally {
    removeTemp(root)
  }
})

test('2.1 doctor: an uninitialized repository reports state failure instead of throwing', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    assert.equal(doctor.ok, false)
    assert.ok(doctor.checks.some((check) => check.id === 'state' && check.status === 'fail'))
  } finally {
    removeTemp(root)
  }
})

test('2.1 batch: close returns structured blockers when evidence is missing', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])
    const workerExec = { agent: { id: spawned.agentId } }
    for (const task of (await (await Tower.open(repo)).missionDetail(missionId)).mission.tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    const created = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'create',
      missionIds: [missionId],
      requiredChecks: ['missing-check'],
    })
    const closed = await call(tools, 'tower_batch', { repoRoot: repo, action: 'close', batchId: created.batch.id })
    assert.equal(closed.ok, false)
    assert.ok(closed.blockers.length > 0)
    assert.ok(closed.blockers.every((blocker) => typeof blocker.code === 'string' && typeof blocker.detail === 'string'))
    assert.equal(closed.batch.status, 'open')
  } finally {
    removeTemp(root)
  }
})

test('2.1 merge intent: a crash intent that created no commit is cleared by tower_merge', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { gates: { allowReviewExemption: true } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Exempt merge', scope: ['src/**'], reviewPolicy: 'none', reviewExemptionReason: 'user approved' }],
    })
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])
    const workerExec = { agent: { id: spawned.agentId } }
    for (const task of (await (await Tower.open(repo)).missionDetail(missionId)).mission.tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    const tower = await Tower.open(repo)
    const statePath = tower.paths.state
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    state.mergeIntent = {
      missionId,
      baseTip: git(repo, ['rev-parse', 'HEAD']),
      branchTip: git(spawned.worktree.path, ['rev-parse', 'HEAD']),
      startedAt: Date.now(),
    }
    state.revision += 1
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
    const merged = await call(tools, 'tower_merge', { repoRoot: repo, missionId }, towerExec)
    assert.equal(merged.ok, true, JSON.stringify(merged.blockers ?? []))
    const after = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    assert.equal(after.mergeIntent ?? null, null)
    assert.equal(after.missions.find((mission) => mission.id === missionId).status, 'merged')
  } finally {
    removeTemp(root)
  }
})

test('2.0.1 config: explicit legacy allowAgentControl survives Cordis schema defaults', () => {
  const parsed = Config({ allowAgentControl: true, mode: { workspaceLock: true } })
  assert.equal(parsed.allowAgentControl, true)
  assert.equal(parsed.mode.allowAgentControl, undefined)
  assert.equal(resolveTowerConfig(parsed).mode.allowAgentControl, true)
  assert.equal(resolveTowerConfig({}).mode.allowAgentControl, true)
  assert.equal(resolveTowerConfig({ mode: { allowAgentControl: false } }).mode.allowAgentControl, false)
  assert.equal(resolveTowerConfig({}).review.mode, 'optional')
  assert.equal('requireReview' in resolveTowerConfig({}).review, false)
  assert.equal(resolveTowerConfig({ review: { mode: 'required' } }).review.mode, 'required')
})

test('2.0.1 preflight: an unknown mission returns a lossless blocker shape', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const result = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId: 'M99' })
    assert.equal(result.ok, false)
    assert.equal(result.missionId, 'M99')
    assert.equal(result.branchTip, null)
    assert.equal(result.baseTip, null)
    assert.deepEqual(result.changedFiles, [])
    assert.equal(result.review, null)
    assert.ok(result.blockers.some((blocker) => blocker.code === 'mission-missing'))
  } finally {
    removeTemp(root)
  }
})

test('2.0.1 plan: an unknown dependency is an actionable invalid-argument', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await assert.rejects(
      () => call(tools, 'tower_plan', {
        repoRoot: repo,
        missions: [{ title: 'Dependent', scope: ['dep.txt'], deps: ['M42'] }],
      }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /depends on unknown mission/)
        return true
      },
    )
  } finally {
    removeTemp(root)
  }
})

test('2.0.1 spawn: a worker cannot be spawned on a merged or abandoned mission', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools, activations } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const tower = await Tower.open(repo)
    const state = await tower.load()
    state.missions[0].status = 'merged'
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' }),
      /\[tower:invalid-transition\].*merged/,
    )
    assert.equal(activations.length, 0)
  } finally {
    removeTemp(root)
  }
})

test('2.0.1 batch: close accepts a merged member and abandon retires a stale batch', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])
    const workerExec = { agent: { id: spawned.agentId } }
    for (const task of (await (await Tower.open(repo)).missionDetail(missionId)).mission.tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    const created = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'create',
      missionIds: [missionId],
      requiredChecks: ['check'],
    })
    const tower = await Tower.open(repo)
    const state = await tower.load()
    state.missions[0].status = 'merged'
    state.missions[0].mergedCommit = 'f'.repeat(40)
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    const closed = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'close',
      batchId: created.batch.id,
      checks: [{ name: 'check', exitCode: 0, evidence: 'ok' }],
    })
    assert.equal(closed.ok, true, JSON.stringify(closed.blockers))
    assert.equal(closed.batch.status, 'closed')

    const stale = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'create',
      missionIds: [missionId],
    })
    const abandoned = await call(tools, 'tower_batch', {
      repoRoot: repo,
      action: 'abandon',
      batchId: stale.batch.id,
      reason: 'superseded',
    })
    assert.equal(abandoned.ok, true)
    assert.equal(abandoned.batch.status, 'abandoned')
    assert.equal(abandoned.batch.abandonReason, 'superseded')
  } finally {
    removeTemp(root)
  }
})

test('2.0.1 doctor: an intentionally removed worktree is not a failure', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const tower = await Tower.open(repo)
    const state = await tower.load()
    state.missions[0].worktree = {
      path: path.join(root, 'removed-worktree'),
      branch: 'tower/removed',
      baseCommit: 'a'.repeat(40),
    }
    state.missions[0].worktreeRemovedAt = Date.now()
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const worktrees = doctor.checks.find((check) => check.id === 'worktrees')
    assert.equal(worktrees.status, 'pass')
    assert.match(worktrees.detail, /removed by teardown/)
  } finally {
    removeTemp(root)
  }
})

test('2.8.0 review policy: review.mode:optional allows a merge without a reviewer', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { review: { mode: 'optional' } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
    git(spawned.worktree.path, ['add', '-A'])
    git(spawned.worktree.path, ['commit', '-m', 'work'])
    const workerExec = { agent: { id: spawned.agentId } }
    for (const task of (await (await Tower.open(repo)).missionDetail(missionId)).mission.tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
    }
    await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.equal(preflight.blockers.some((blocker) => blocker.code === 'no-review'), false)
    const merged = await call(tools, 'tower_merge', { repoRoot: repo, missionId })
    assert.equal(merged.ok, true, JSON.stringify(merged.blockers))
    assert.ok(merged.mergedCommit)
  } finally {
    removeTemp(root)
  }
})

test('2.8.0 config: a repository that still sets review.requireReview is rejected before mounting', async () => {
  const { root, repo } = makeRepo()
  writeRepoConfig(repo, { review: { requireReview: false } })
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await assert.rejects(
      () => call(tools, 'tower_inspect', { view: 'status', repoRoot: repo }),
      (error) => {
        const text = `${error.code ?? ''} ${error.message ?? error}`
        assert.match(text, /config-unknown-key/)
        assert.match(text, /review\.requireReview/)
        assert.match(text, /review\.mode/)
        return true
      },
    )
  } finally {
    removeTemp(root)
  }
})

test('2.1 delivery: pure inbox read records nothing; explicit ack:true records the acknowledgement timestamp', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: planned.missions[0].id, role: 'worker' })
    await call(tools, 'tower_send', { repoRoot: repo, to: spawned.name, subject: 'hello', body: 'read me' })
    // `tower_inbox` derives the reader from the actor, so it never declared an
    // `agent` argument; the extra key was silently dropped until #230 started
    // refusing undeclared keys (F113).
    const pure = await call(
      tools,
      'tower_inbox',
      { repoRoot: repo },
      { agent: { id: spawned.agentId } },
    )
    assert.equal(pure.messages.length, 1)
    assert.equal(pure.messages[0].acknowledged, false, 'ADR 0025: reading is pure and records no acknowledgement')
    assert.equal(pure.messages[0].ackAt, null)
    // Explicit ack is the acknowledgement path and stamps the durable ackAt.
    const inbox = await call(
      tools,
      'tower_inbox',
      { repoRoot: repo, ack: true },
      { agent: { id: spawned.agentId } },
    )
    assert.equal(inbox.messages.length, 1)
    assert.ok(inbox.messages[0].ackAt)
    assert.equal(inbox.messages[0].acknowledged, true)
    assert.equal(Object.hasOwn(inbox, 'inbox'), false)
  } finally {
    removeTemp(root)
  }
})

/** The one discovery command `completeReadyWorker` configures, so a test can
 * declare exactly that command as a completion check and bind a receipt to it. */
const DISCOVERY_COMMAND = "node -e \"console.log('ok 1 - pass'); console.log('1..1')\""

/**
 * A worker whose mission is ready to complete: one committed source file and
 * one runnable discovery command, so `tower_test` can record a receipt.
 */
async function completeReadyWorker(tools, repo, missionId) {
  const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
  const pkg = {
    name: 'fixture',
    version: '1.0.0',
    tower: {
      testDiscovery: {
        version: 1,
        commands: [{ id: 'smoke', command: DISCOVERY_COMMAND, format: 'node-tap' }],
      },
    },
  }
  fs.writeFileSync(path.join(spawned.worktree.path, 'package.json'), JSON.stringify(pkg))
  fs.mkdirSync(path.join(spawned.worktree.path, 'src'), { recursive: true })
  fs.writeFileSync(path.join(spawned.worktree.path, 'src', 'a.txt'), 'a\n')
  git(spawned.worktree.path, ['add', '-A'])
  git(spawned.worktree.path, ['commit', '-m', 'work'])
  const workerExec = { agent: { id: spawned.agentId } }
  const detail = await (await Tower.open(repo)).missionDetail(missionId)
  for (const task of detail.mission.tasks.filter((entry) => entry.status === 'open')) {
    await call(tools, 'tower_mission', { repoRoot: repo, missionId, taskDone: task.text }, workerExec)
  }
  return { spawned, workerExec }
}

test('#206 complete: a check may cite a recorded test run id', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    const tested = await call(tools, 'tower_test', { repoRoot: repo, missionId })
    assert.equal(tested.configured, true)
    assert.equal(tested.ok, true)
    const runId = tested.receipt.id
    assert.match(String(runId), /^run-\d+$/)
    const completed = await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId, report: 'done', checks: [{ name: 'unit', runId }] },
      workerExec,
    )
    assert.deepEqual(completed.mission.completionReport.checks, [{ name: 'unit', runId }])
    const detail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId })
    assert.ok(Array.isArray(detail.detail.mission.testRuns))
    assert.ok(detail.detail.mission.testRuns.some((run) => run.id === runId))
  } finally {
    removeTemp(root)
  }
})

test('#206 complete: an unknown runId is rejected before any state write', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    const tested = await call(tools, 'tower_test', { repoRoot: repo, missionId })
    assert.equal(tested.ok, true)
    const before = await (await Tower.open(repo)).load()
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_complete',
          { repoRoot: repo, missionId, report: 'done', checks: [{ name: 'unit', runId: 'run-404' }] },
          workerExec,
        ),
      (error) => /run-404/.test(error.message) && /recorded test run/.test(error.message),
    )
    const after = await (await Tower.open(repo)).load()
    assert.equal(after.revision, before.revision, 'a rejected runId must not bump the state revision')
    const beforeMission = before.missions.find((mission) => mission.id === missionId)
    const afterMission = after.missions.find((mission) => mission.id === missionId)
    assert.equal(afterMission.testRuns.length, beforeMission.testRuns.length)
    assert.notEqual(afterMission.status, 'completed')
  } finally {
    removeTemp(root)
  }
})

test('#206 complete: legacy hand-filled checks still complete unchanged', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo)
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    const completed = await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId, report: 'done', checks: [{ name: 'manual', command: 'npm test', exitCode: 0, evidence: 'hand' }] },
      workerExec,
    )
    assert.deepEqual(completed.mission.completionReport.checks, [
      { name: 'manual', command: 'npm test', exitCode: 0, evidence: 'hand' },
    ])
  } finally {
    removeTemp(root)
  }
})

test('#206 preflight: an unverified command claim is a warning, not a blocker', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo, [{ title: 'M one', scope: ['src/**', 'package.json'] }])
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId, report: 'done', checks: [{ name: 'manual', command: 'npm test', exitCode: 0 }] },
      workerExec,
    )
    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.equal(
      preflight.blockers.some((blocker) => blocker.code === 'checks-unverified'),
      false,
      'the unverified claim is advisory: it must not enter the blocker list',
    )
    const warning = preflight.warnings.find((entry) => entry.code === 'checks-unverified')
    assert.ok(warning, JSON.stringify(preflight.warnings))
    assert.equal(warning.missionId, missionId)
    assert.match(warning.message, /npm test/)
    assert.match(warning.message, /runId/)
    assert.match(warning.message, /tower_test/)
    assert.equal(preflight.ok, true, 'the warning must not block preflight')
  } finally {
    removeTemp(root)
  }
})

// #310: evidence binds to a commit. The declared check has no receipt yet, so
// preflight names the command and the remedy; a tower_test run at the tip carries
// {missionId, commit} and clears the warning as `passed at <sha>`.
test('#310 tower_test: a tip receipt records mission and commit and clears the warning', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo, [{ title: 'M one', scope: ['src/**', 'package.json'] }])
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    await call(
      tools,
      'tower_complete',
      {
        repoRoot: repo,
        missionId,
        report: 'done',
        checks: [{ name: 'smoke', command: DISCOVERY_COMMAND, exitCode: 0 }],
      },
      workerExec,
    )
    const before = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    const beforeWarnings = before.warnings.filter((entry) => entry.code === 'checks-unverified')
    assert.equal(beforeWarnings.length, 1, JSON.stringify(before.warnings))
    assert.equal(beforeWarnings[0].state, 'missing')
    assert.equal(beforeWarnings[0].check, 'smoke')
    assert.match(beforeWarnings[0].message, /record_check/)
    assert.ok(String(beforeWarnings[0].message).includes(DISCOVERY_COMMAND))

    const tested = await call(tools, 'tower_test', { repoRoot: repo, missionId })
    assert.equal(tested.ok, true, JSON.stringify(tested))
    assert.equal(tested.receipt.missionId, missionId)
    assert.equal(tested.receipt.commit, tested.treeTip, 'the receipt records the commit discovery ran on')
    const tip = tested.treeTip

    const after = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.deepEqual(after.warnings.filter((entry) => entry.code === 'checks-unverified'), [])
    const resolved = after.checks.find((entry) => entry.name === 'smoke')
    assert.ok(resolved, JSON.stringify(after.checks))
    assert.equal(resolved.state, 'passed')
    assert.equal(resolved.resolution, `passed at ${tip}`)
    assert.equal(after.ok, true)
  } finally {
    removeTemp(root)
  }
})

// #310: a run performed outside Tower (a hand gate, a CI job) binds the same
// way through `tower_mission record_check`, and it is durable state.
test('#310 record_check: an outside run at the tip clears the warning and survives a reload', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo, [{ title: 'M one', scope: ['src/**', 'package.json'] }])
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    await call(
      tools,
      'tower_complete',
      {
        repoRoot: repo,
        missionId,
        report: 'done',
        checks: [{ name: 'manual', command: 'npm test', exitCode: 0 }],
      },
      workerExec,
    )
    const before = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.equal(before.warnings.filter((entry) => entry.code === 'checks-unverified').length, 1)
    const tip = before.branchTip
    assert.match(String(tip), /^[0-9a-f]{40}$/)

    const recorded = await call(tools, 'tower_mission', {
      repoRoot: repo,
      missionId,
      record_check: { name: 'manual', ok: true, detail: 'hand gate on the release candidate' },
    })
    assert.deepEqual(recorded.changed, ['record_check'])
    assert.equal(recorded.record_check.name, 'manual')
    assert.equal(recorded.record_check.ok, true)
    assert.equal(recorded.record_check.commit, tip, 'record_check defaults to the mission tip')
    assert.equal(recorded.record_check.state, 'passed')
    assert.equal(recorded.record_check.resolution, `passed at ${tip}`)

    // The run is state on disk, not a cache entry: a fresh open reads it back.
    const reopened = await Tower.open(repo)
    const state = await reopened.load()
    const mission = state.missions.find((entry) => entry.id === missionId)
    assert.equal(mission.checkRuns.length, 1)
    assert.deepEqual(
      { name: mission.checkRuns[0].name, ok: mission.checkRuns[0].ok, commit: mission.checkRuns[0].commit },
      { name: 'manual', ok: true, commit: tip },
    )

    const after = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.deepEqual(after.warnings.filter((entry) => entry.code === 'checks-unverified'), [])
    const row = after.checks.find((entry) => entry.name === 'manual')
    assert.equal(row.state, 'passed')
    assert.equal(row.resolution, `passed at ${tip}`)
    assert.equal(row.commit, tip)
  } finally {
    removeTemp(root)
  }
})

// #310: record_check corroborates a claim; it never invents one. An undeclared
// name and a non-sha commit are refused before the state is written.
test('#310 record_check: an undeclared name and a non-sha commit are refused', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo, [{ title: 'M one', scope: ['src/**', 'package.json'] }])
    const missionId = planned.missions[0].id
    const { workerExec } = await completeReadyWorker(tools, repo, missionId)
    await call(
      tools,
      'tower_complete',
      {
        repoRoot: repo,
        missionId,
        report: 'done',
        checks: [{ name: 'manual', command: 'npm test', exitCode: 0 }],
      },
      workerExec,
    )
    const before = await (await Tower.open(repo)).load()
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, missionId, record_check: { name: 'lint', ok: true } }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /never declared/)
        assert.match(error.message, /manual/)
        return true
      },
    )
    await assert.rejects(
      () =>
        call(tools, 'tower_mission', {
          repoRoot: repo,
          missionId,
          record_check: { name: 'manual', ok: true, commit: 'HEAD' },
        }),
      (error) => {
        assert.equal(error.code, 'invalid-argument')
        assert.match(error.message, /40-character/)
        assert.match(error.message, /commit/)
        return true
      },
    )
    const after = await (await Tower.open(repo)).load()
    assert.equal(after.revision, before.revision, 'a refused run must not bump the revision')
    assert.equal(after.missions.find((entry) => entry.id === missionId).checkRuns, undefined)
  } finally {
    removeTemp(root)
  }
})

// #310: a rebase rewrites the branch, so a receipt from the old tip is no longer
// evidence. The warning returns (advisory only) and shows the commit that ran.
test('#310 preflight: a moved tip brings the warning back with the old sha', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const planned = await initPlan(tools, repo, [{ title: 'M one', scope: ['src/**', 'package.json'] }])
    const missionId = planned.missions[0].id
    const { spawned, workerExec } = await completeReadyWorker(tools, repo, missionId)
    const tested = await call(tools, 'tower_test', { repoRoot: repo, missionId })
    assert.equal(tested.ok, true, JSON.stringify(tested))
    const oldTip = tested.treeTip
    await call(
      tools,
      'tower_complete',
      {
        repoRoot: repo,
        missionId,
        report: 'done',
        checks: [{ name: 'smoke', command: DISCOVERY_COMMAND, exitCode: 0 }],
      },
      workerExec,
    )
    const clean = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.deepEqual(clean.warnings.filter((entry) => entry.code === 'checks-unverified'), [])

    // The equivalent of a rebase for tip comparison: the branch tip moves on.
    git(spawned.worktree.path, ['commit', '--allow-empty', '-m', 'rebase the branch'])
    const moved = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId })
    assert.notEqual(moved.branchTip, oldTip)
    const warning = moved.warnings.find((entry) => entry.code === 'checks-unverified')
    assert.ok(warning, JSON.stringify(moved.warnings))
    assert.equal(warning.state, 'stale')
    assert.equal(warning.resolution, `no recorded run at ${moved.branchTip}`)
    assert.match(warning.message, new RegExp(`no recorded run at ${moved.branchTip}`))
    assert.match(warning.message, new RegExp(oldTip))
    assert.doesNotMatch(warning.resolution, /^passed/)
    const row = moved.checks.find((entry) => entry.name === 'smoke')
    assert.equal(row.commit, oldTip, 'the stale row keeps the commit that actually ran')
    assert.equal(row.resolution, `no recorded run at ${moved.branchTip}`)
    assert.equal(moved.ok, true, 'a stale run is advisory, never a blocker')
    assert.equal(moved.blockers.some((blocker) => blocker.code === 'checks-unverified'), false)
  } finally {
    removeTemp(root)
  }
})
