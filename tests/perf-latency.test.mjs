import './helpers/ptc-stub.mjs'
// #240: Tower read paths stop paying twice for the same facts. This file counts
// the work one tool call asks for (repository resolutions, state-document loads,
// git process invocations) and asserts the counts, never a wall clock. The #271
// timing envelope is enabled next to the counters so a reader can see both the
// split and the latency without either one standing in for the other.
//
// The numbers are the pre-#240 baseline measured against the same fixture:
//   tower_inspect status (dashboard): 2 resolutions, 6 loads, 5 git processes
//   tower_inspect status (missionId): 2 resolutions, 6 loads, 3 git processes
// #240 brought them to 1 / 1 / 2. #349 then moved the HEAD label and reviewed
// branch tips onto validated filesystem facts, so the same calls are now
// 1 / 1 / 0 on a warm repository cache; diff keeps only its four real range
// probes (merge-base + the three parallel reads). The last test deliberately
// disables the state memo's stat signature and shows the old six parses
// returning, so a future regression makes the counter (and this file) fail
// instead of quietly costing time.
// Run with: node --test tests/perf-latency.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { createDefaultDeps } from '../adapters/default.js'
import { callContext, withCallContext } from '../adapters/call-context.js'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry, registerComponent } from '../host/capability-registry.js'
import { configureTiming, __testResetTiming } from '../host/tool-timing.js'
import { validateJsonSchema } from './schema-validator.mjs'

const exec = { agent: { id: 'tower-perf' } }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-perf-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/**
 * One counted view of the work a call performs. `gitCalls` counts the port reads
 * that spawn a git process (git, tryGit, worktreeChanges, diffChanges); the
 * three spawns inside a repository resolution are counted by `repoResolutions`.
 */
function counter() {
  return { repoResolutions: 0, stateLoads: 0, gitCalls: 0 }
}

function instrumentedDeps(counts, { stat } = {}) {
  const base = createDefaultDeps()
  return createDefaultDeps({
    store: stat ? { ...base.store, stat } : base.store,
    vcs: {
      ...base.vcs,
      resolveRepo: (...args) => {
        // Count the resolutions that actually run: inside a call frame the memo
        // answers a repeated ask, and paying for one answer twice is the bug
        // this file exists to catch.
        const frame = callContext()
        const memo = frame?.repoResolutions instanceof Map ? frame.repoResolutions : null
        const counted = !memo || !memo.has(path.resolve(args[0]))
        if (counted) counts.repoResolutions += 1
        return base.vcs.resolveRepo(...args)
      },
      git: (...args) => {
        counts.gitCalls += 1
        return base.vcs.git(...args)
      },
      tryGit: (...args) => {
        counts.gitCalls += 1
        return base.vcs.tryGit(...args)
      },
      worktreeChanges: (...args) => {
        counts.gitCalls += 1
        return base.vcs.worktreeChanges(...args)
      },
      diffChanges: (...args) => {
        counts.gitCalls += 1
        return base.vcs.diffChanges(...args)
      },
    },
    state: {
      loadStateFile: (input) => {
        counts.stateLoads += 1
        return base.state.loadStateFile(input)
      },
    },
  })
}

function makeCtx(deps) {
  __testResetComponentRegistry()
  registerComponent('tower-board')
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
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  // #408/#418 made automatic cleanup default-on in production, and #470 keeps
  // the scheduler and roster watchdog timers default-on in core registration.
  // Durable writes during fixture seeding arm the scheduler's detached
  // setTimeout(0) tick (plus its fallback timer), and a watchdog interval can
  // run a progress pass; either background writer can load state after reset()
  // while this file is counting one tool call. `cleanup:false` only removes the
  // cleanup writer, so this harness explicitly passes all three ordinary-host
  // opt-out seams (`cleanup:false`, `scheduler:false`, `watchdog:false`):
  // registerTowerTools installs no timer or background runtime here, without a
  // partial runtime mock. Production core registration keeps every default on;
  // scheduling, watchdog and cleanup are covered by cleanup-runtime.test.mjs,
  // cleanup-race.test.mjs and spawn-scheduler-race.test.mjs.
  registerTowerTools(ctx, { deps, cleanup: false, scheduler: false, watchdog: false })
  withRepoRootCwd(tools)
  return { ctx, tools }
}

async function call(tools, name, args) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  const value = await tool.execute(args, exec)
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
  return value
}

function reset(counts) {
  counts.repoResolutions = 0
  counts.stateLoads = 0
  counts.gitCalls = 0
}

function assertCounts(counts, expected, label) {
  assert.deepEqual(
    { repoResolutions: counts.repoResolutions, stateLoads: counts.stateLoads, gitCalls: counts.gitCalls },
    expected,
    `${label}: duplicate work returned (repoResolutions, stateLoads, gitCalls)`,
  )
}

function stateFile(repo) {
  return path.join(repo, '.git', 'dsh-tower', 'state.json')
}

/** Hand-edit the persisted state the way long-lived tooling would have. */
function patchState(repo, mutate) {
  const file = stateFile(repo)
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  mutate(state)
  fs.writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`)
}

/**
 * Three merged build missions whose worktrees exist and whose branches carry a
 * reviewed tip, so the dashboard has to look up one branch tip per mission.
 */
async function seedReviewedDashboard(tools, repo) {
  await call(tools, 'tower_init', { repoRoot: repo })
  const planned = await call(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [
      { title: 'Perf one', scope: ['src/one/**'], allowMissingScope: true },
      { title: 'Perf two', scope: ['src/two/**'], allowMissingScope: true },
      { title: 'Perf three', scope: ['src/three/**'], allowMissingScope: true },
    ],
  })
  const branches = []
  for (const [index, mission] of planned.missions.entries()) {
    const branch = `tower/perf-${index + 1}`
    git(repo, ['branch', branch])
    const tip = git(repo, ['rev-parse', `refs/heads/${branch}`])
    branches.push({ branch, tip })
  }
  patchState(repo, (state) => {
    for (const [index, mission] of planned.missions.entries()) {
      const target = state.missions.find((entry) => entry.id === mission.id)
      target.status = 'merged'
      target.mergedAt = Date.now()
      target.worktree = {
        path: repo,
        realPath: repo,
        branch: branches[index].branch,
        missionId: mission.id,
        baseCommit: branches[index].tip,
        createdAt: Date.now(),
      }
      state.reviews = state.reviews ?? []
      state.reviews.push({
        id: `R${index + 1}`,
        missionId: mission.id,
        branch: branches[index].branch,
        round: 1,
        status: 'clean',
        mergeVerdict: 'merge',
        reviewer: 'reviewer',
        reviewerRole: 'reviewer',
        reviewedCommit: branches[index].tip,
        at: Date.now(),
      })
    }
  })
  return branches
}

/**
 * One active mission on a real linked worktree that carries one commit, so the
 * diff path exercises resolveBaseTip, branchTip, merge-base and the patch reads.
 */
async function seedDiffMission(tools, root, repo) {
  await call(tools, 'tower_init', { repoRoot: repo })
  const planned = await call(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Perf diff', scope: ['src/perf/**'], allowMissingScope: true }],
  })
  const missionId = planned.missions[0].id
  const baseTip = git(repo, ['rev-parse', 'HEAD'])
  const branch = 'tower/perf-diff'
  git(repo, ['branch', branch, 'HEAD'])
  const worktreePath = path.join(root, 'wt')
  git(repo, ['worktree', 'add', worktreePath, branch])
  fs.writeFileSync(path.join(worktreePath, 'perf.txt'), 'perf\n')
  git(worktreePath, ['add', '-A'])
  git(worktreePath, ['commit', '-m', 'perf change'])
  patchState(repo, (state) => {
    const mission = state.missions.find((entry) => entry.id === missionId)
    mission.status = 'active'
    mission.worktree = {
      path: worktreePath,
      realPath: worktreePath,
      branch,
      missionId,
      baseCommit: baseTip,
      createdAt: Date.now(),
    }
  })
  return { missionId, branch, baseTip, worktreePath }
}

afterEach(() => {
  __testResetComponentRegistry()
  __testResetTiming()
})

test('#240 one tower_inspect status call resolves the repository, the state document and the git work once', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const { tools } = makeCtx(instrumentedDeps(counts))
  try {
    await seedReviewedDashboard(tools, repo)
    configureTiming({ diagnostics: { timing: true } })
    reset(counts)
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assertCounts(counts, { repoResolutions: 1, stateLoads: 1, gitCalls: 0 }, 'status dashboard')
    // The payload the counts bought is unchanged: three enriched missions.
    assert.equal(status.missions.length, 3)
    for (const mission of status.missions) {
      assert.ok(mission.review, `${mission.id} keeps its review summary`)
      assert.equal(mission.tipMoved, false)
    }
    // #271 envelope beside the counts, with its documented three keys.
    assert.deepEqual(Object.keys(status.timing).sort(), ['completedAt', 'durationMs', 'requestedAt'])
    assert.equal(typeof status.timing.durationMs, 'number')
    assert.ok(status.timing.completedAt >= status.timing.requestedAt)
  } finally {
    removeTemp(root)
  }
})

test('#240 one single-mission status call reuses the same facts', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const { tools } = makeCtx(instrumentedDeps(counts))
  try {
    await seedReviewedDashboard(tools, repo)
    reset(counts)
    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assertCounts(counts, { repoResolutions: 1, stateLoads: 1, gitCalls: 0 }, 'status missionId')
    assert.equal(status.detail.mission.id, 'M1')
  } finally {
    removeTemp(root)
  }
})

test('#240 one preflight call resolves the repository once', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const { tools } = makeCtx(instrumentedDeps(counts))
  try {
    await seedReviewedDashboard(tools, repo)
    reset(counts)
    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId: 'M1' })
    assert.equal(counts.repoResolutions, 1, 'preflight resolves the repository once')
    assert.equal(counts.stateLoads, 1, 'preflight loads the state document once')
    assert.equal(preflight.view, 'preflight')
    assert.ok(Array.isArray(preflight.blockers))
  } finally {
    removeTemp(root)
  }
})

test('#240 one tower_merge call resolves the repository once', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const { tools } = makeCtx(instrumentedDeps(counts))
  try {
    await seedReviewedDashboard(tools, repo)
    reset(counts)
    // A mutation path pays one repository resolution, like a read path: this
    // mission already landed, so the call reconciles its record.
    await call(tools, 'tower_merge', { repoRoot: repo, missionId: 'M1' })
    assert.equal(counts.repoResolutions, 1, 'the merge path shares the call frame resolution')
  } finally {
    removeTemp(root)
  }
})

test('#240 one diff call reads the state once and keeps the patch reads bounded', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const { tools } = makeCtx(instrumentedDeps(counts))
  try {
    const fixture = await seedDiffMission(tools, root, repo)
    reset(counts)
    const diff = await call(tools, 'tower_inspect', {
      view: 'diff',
      repoRoot: repo,
      missionId: fixture.missionId,
    })
    assert.equal(counts.repoResolutions, 1, 'diff resolves the repository once')
    assert.equal(counts.stateLoads, 1, 'diff loads the state document once')
    // merge-base + the three independent range reads; base and branch tips and
    // the worktree registry check no longer spawn on the warm path (#349).
    assert.equal(counts.gitCalls, 4, 'diff asks git for four range facts, not one process per view need')
    assert.equal(diff.branchTip, git(repo, ['rev-parse', `refs/heads/${fixture.branch}`]))
    assert.equal(diff.mergeBase, fixture.baseTip)
    assert.deepEqual(diff.files, ['A\tperf.txt'])
    assert.equal(diff.commits.length, 1)
    assert.ok(diff.patch.includes('perf.txt'))
  } finally {
    removeTemp(root)
  }
})

test('#240 the repository memo answers inside a call frame and every frame resolves once', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const deps = instrumentedDeps(counts)
  try {
    const frame = { repoResolutions: new Map() }
    let first
    await withCallContext(frame, async () => {
      first = await deps.vcs.resolveRepo(repo)
      const second = await deps.vcs.resolveRepo(repo)
      // One memo entry means both asks were answered by the same resolution.
      assert.equal(frame.repoResolutions.size, 1)
      assert.deepEqual(second, first)
    })
    assert.equal(counts.repoResolutions, 1, 'one call frame runs one resolution')
    assert.equal(frame.repoResolutions.size, 1, 'one memo entry answers the repeated ask')

    // The memo is per call frame: a second frame resolves the repository again
    // because there is no shared facts cache across calls (pre-#240 behaviour).
    await withCallContext({ repoResolutions: new Map() }, () => deps.vcs.resolveRepo(repo))
    assert.equal(counts.repoResolutions, 2, 'a second frame is a second resolution')
  } finally {
    removeTemp(root)
  }
})

test('#240 the state memo is read-only only: it parses once per read call, drops on writeState and never caches persist loads', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const deps = instrumentedDeps(counts)
  const { tools } = makeCtx(deps)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const tower = await Tower.open(repo, deps)
    // A directly opened Tower is a mutation path: the two-phase guards rely on
    // every load being its own document, so the memo must stay off.
    reset(counts)
    await tower.load()
    await tower.load()
    assert.equal(counts.stateLoads, 2, 'a mutation-safe Tower parses each load')
    assert.equal(tower.stateMemo, false, 'the read-only marker is off by default')

    // The host sets the marker for tower_inspect; only then is one parse reused.
    tower.stateMemo = true
    reset(counts)
    const first = await tower.load()
    const second = await tower.load()
    assert.equal(counts.stateLoads, 1, 'two loads of an unchanged document parse once')
    assert.equal(second.revision, first.revision)

    await tower.withStateLock(async (_paths, held) => {
      await tower.writeState(first, held)
    })
    await tower.load()
    assert.equal(counts.stateLoads, 2, 'a state write drops the memo')

    await tower.load({ persist: true })
    assert.equal(counts.stateLoads, 3, 'persist:true always goes through the loader')
  } finally {
    removeTemp(root)
  }
})

test('#240 R241 N241.1 the memo is a read-only marker: a mutation call parses its own copies', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const deps = instrumentedDeps(counts)
  const { tools } = makeCtx(deps)
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    // tower_inspect is the one tool the host marks read-only, so it may reuse a parse.
    reset(counts)
    await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status' })
    assert.equal(counts.stateLoads, 1, 'tower_inspect reuses one parse')
    // A mutation tool must never share that parse: it reads, writes and reads back,
    // so a regression that set the read-only marker for every tool would collapse
    // these loads to one and redden this assertion (N241.1).
    // A refused mutation never writes, so nothing drops a memo mid-call: if the
    // read-only marker leaked to every tool these loads would collapse to one.
    reset(counts)
    await assert.rejects(() => call(tools, 'tower_mission', { repoRoot: repo, missionId: 'M404', status: 'abandoned', note: 'probe' }))
    assert.ok(
      counts.stateLoads > 1,
      `a mutation call parses its own copies of the state (saw ${counts.stateLoads}); enabling the read-only memo for every tool would collapse this to one`,
    )
  } finally {
    removeTemp(root)
  }
})

test('#240 the state memo fails closed: an uninitialized repository is never cached', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const deps = instrumentedDeps(counts)
  try {
    const tower = await Tower.open(repo, deps)
    reset(counts)
    for (const attempt of [1, 2]) {
      await assert.rejects(tower.load(), (error) => error.code === 'not-initialized', `attempt ${attempt} reports not-initialized`)
    }
    // #349: the loader is the one place that probes the file (its readJson
    // ENOENT is translated to not-initialized), so both failed attempts reach
    // it; neither caches a document or a snapshot, and both keep failing.
    assert.equal(counts.stateLoads, 2, 'each missing load reaches the loader and fails closed')
  } finally {
    removeTemp(root)
  }
})

test('#240 mutation proof: without the stat signature the same status call pays the duplicate parses again', async () => {
  const { root, repo } = seedRepo()
  const counts = counter()
  const statThrows = async () => {
    throw new Error('stat disabled by the mutation test')
  }
  const { tools } = makeCtx(instrumentedDeps(counts, { stat: statThrows }))
  try {
    await seedReviewedDashboard(tools, repo)
    reset(counts)
    await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    // The shared Tower still resolves the repository once, but every view load
    // falls back to the loader exactly as it did before #240: six parses for the
    // dashboard (authorization, both status-view loads, ownership, roster, read).
    assert.equal(counts.repoResolutions, 1, 'the repository memo is independent of the state memo')
    assert.equal(counts.stateLoads, 6, 'the pre-#240 duplicate parses return when the signature is unavailable')
    assert.equal(counts.gitCalls, 0, 'HEAD and branch refs are filesystem facts on the warm path')
  } finally {
    removeTemp(root)
  }
})
