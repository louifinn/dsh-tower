import './helpers/ptc-stub.mjs'
// Protocol end-to-end test through the Tower domain class: real git repository,
// real worktree, no DSH runtime and no model calls.
// Run with: node --test "tests/*.test.mjs"
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { validateJsonSchema } from './schema-validator.mjs'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A fresh repository with deterministic line endings (F29: a global
 * core.autocrlf=true rewrites the seed README and makes it look out of scope). */
function initRepo(repo) {
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
}

/** True when `file` exists at `commit` — a probe, not a command that throws. */
function atCommit(cwd, commit, file) {
  try {
    execFileSync('git', ['cat-file', '-e', `${commit}:${file}`], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    return true
  } catch {
    return false
  }
}

/** Minimal `subagents` stand-in: records activations, never calls a model. */
function fakeSubagents() {
  let seq = 0
  const activations = []
  return {
    activations,
    list: () => ['spawn'],
    async startActivation(input) {
      seq += 1
      const childId = `child-${seq}`
      activations.push({ ...input, childId })
      return {
        childId,
        result: new Promise(() => {}), // #448: keep the manual plan attempt live until the worker reports through the protocol
      }
    },
    async sendMessage() {},
    async listDescendants() {
      return []
    },
  }
}

/** Register the real tool surface on a minimal host context. */
function makeCtx(services = {}) {
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      return services[name]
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
  // #470: this suite drives manual spawning from plan nodes it creates itself,
  // so it opts out of the ambient scheduler/watchdog timers explicitly instead
  // of depending on timing. Production core registration keeps both default-on.
  registerTowerTools(ctx, { watchdog: false, scheduler: false })
  withRepoRootCwd(tools)
  return { ctx, tools }
}

async function call(tools, name, args, exec = { agent: { id: 'tower-e2e' } }) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  const value = await tool.execute(args, exec)
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
  return value
}

test('tower protocol: init → plan → complete → review → merge → teardown', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)

  try {
    const tower = await Tower.open(repo)
    const initialized = await tower.init({})
    assert.equal(initialized.created, true)
    assert.ok(initialized.base)

    const planned = await tower.plan({
      missions: [
        { title: 'Feature A', scope: ['src/a/**'], tasks: ['write a', 'commit a'] },
        { title: 'Feature B', scope: ['src/b/**'], tasks: ['write b'] },
      ],
    })
    assert.equal(planned.missions.length, 2)
    const mission = planned.missions[0]

    const provisioned = await tower.provision({ missionId: mission.id })
    const wt = provisioned.worktree.path
    assert.ok(fs.existsSync(wt))
    fs.mkdirSync(path.join(wt, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a', 'out.txt'), 'a\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 feature a'])

    await tower.mission({ id: mission.id, status: 'active' })
    await tower.mission({ id: mission.id, task_done: 'write a' })
    await tower.mission({ id: mission.id, task_done: 'commit a' })

    const fakeAgent = 'agent-e2e'
    await tower.recordSpawn({
      missionId: mission.id,
      name: 'worker-e2e',
      role: 'worker',
      agentId: fakeAgent,
      parentSessionId: 'session-e2e',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })

    // Unread inbox messages block completion. ADR 0025 makes reading pure: the
    // read alone acknowledges nothing; explicit ack:true unblocks completion.
    await tower.recordMessage({ from: 'tower', to: 'all', subject: 'gate', body: 'read me before completing' })
    await assert.rejects(
      () => tower.complete({ missionId: mission.id, agentId: fakeAgent, report: 'premature' }),
      /unread inbox/,
    )
    const page = await tower.inbox({ reader: 'worker-e2e' })
    assert.equal(page.unreadRemaining, 1, 'a pure read leaves the notice unread')
    await assert.rejects(
      () => tower.complete({ missionId: mission.id, agentId: fakeAgent, report: 'still premature' }),
      /unread inbox/,
    )
    const acked = await tower.inbox({ reader: 'worker-e2e', ack: true })
    assert.equal(acked.unreadRemaining, 0)
    assert.equal(acked.messages[0].acknowledged, true)
    const completed = await tower.complete({ missionId: mission.id, agentId: fakeAgent, report: 'done' })
    assert.equal(completed.mission.status, 'completed')
    assert.equal(completed.commits, 1)

    const finding = await tower.addFinding({
      type: 'improve',
      title: 'trailing newline',
      summary: 'missing newline',
      details: 'cosmetic',
      suggested_fix: 'add one',
      reportedBy: 'reviewer-e2e',
      missionId: mission.id,
    })
    assert.equal(finding.id, 'F1')

    const review = await tower.submitReview({
      missionId: mission.id,
      agentId: 'not-in-roster',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'single in-scope file',
      actor: { name: 'tower', role: 'tower' },
      breakGlassReason: 'protocol e2e has no independent reviewer',
    })
    assert.equal(review.missionStatus, 'completed')
    assert.equal(review.review.reviewedCommit.length, 40)
    assert.equal(review.branchTip, review.review.reviewedCommit)

    const gate = await tower.evaluateGate({ missionId: mission.id, activity: {} })
    assert.equal(gate.ok, true, JSON.stringify(gate.blockers))

    const merged = await tower.merge({ missionId: mission.id, activity: {} })
    assert.equal(merged.ok, true, JSON.stringify(merged))
    assert.equal(merged.parents.length, 2)

    // #287: only an authoritative absent reading proves the worker gone; a bare
    // activity map is not evidence and would keep the checkout (quiet/unknown).
    const torn = await tower.teardown({
      activity: {},
      parentStatus: { 'session-e2e': 'ok' },
      parentAuthoritative: { 'session-e2e': true },
    })
    assert.deepEqual(torn.removed, [mission.id], JSON.stringify(torn))
    assert.equal(fs.existsSync(wt), false)

    const status = await tower.status()
    assert.equal(status.counts.merged, 1)
    assert.ok(status.reviews >= 1)
  } finally {
    removeTemp(root)
  }
})

test('tower plan: overlapping scopes auto-add a dependency and cycles are rejected', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-plan-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)

  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    const planned = await tower.plan({
      missions: [
        { title: 'Overlap one', scope: ['src/shared/**'] },
        { title: 'Overlap two', scope: ['src/shared/deep/**'] },
      ],
    })
    assert.deepEqual(planned.missions[1].deps, [planned.missions[0].id])

    await assert.rejects(
      () =>
        tower.plan({
          missions: [{ title: 'Bad dependency', scope: ['c/**'], deps: ['M99'] }],
        }),
      /unknown mission/,
    )
  } finally {
    removeTemp(root)
  }
})

/** Build a repository with one completed, clean-reviewed mission. */
async function reviewedMission(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)

  const tower = await Tower.open(repo)
  await tower.init({})
  await tower.plan({
    missions: [{ title: 'Merge case', scope: ['src/**'], tasks: ['write file', 'commit'] }],
  })
  const provisioned = await tower.provision({ missionId: 'M1' })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', 'M1 a'])

  await tower.mission({ id: 'M1', status: 'active' })
  await tower.mission({ id: 'M1', task_done: 'write file' })
  await tower.mission({ id: 'M1', task_done: 'commit' })
  const agentId = 'agent-merge-e2e'
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-merge-e2e',
    role: 'worker',
    agentId,
    parentSessionId: 'session-e2e',
    cwd: wt,
    branch: provisioned.worktree.branch,
  })
  await tower.complete({ missionId: 'M1', agentId, report: 'done' })
  await tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-not-in-roster',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'single in-scope file',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'protocol e2e has no independent reviewer',
  })
  return { root, repo, tower, wt, branch: provisioned.worktree.branch }
}

test('merge reconciles a merge commit that landed before the tool recorded it', async () => {
  const ctx = await reviewedMission('dsh-tower-reconcile-')
  try {
    git(ctx.repo, ['merge', '--no-ff', ctx.branch, '-m', 'manual merge'])
    const manualTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal(result.reconciled, true)
    assert.equal(result.mergedCommit, manualTip)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), manualTip, 'must not create a second merge commit')
    const status = await ctx.tower.status()
    assert.equal(status.counts.merged, 1)
    assert.equal(status.missions[0].status, 'merged')
    assert.equal(status.missions[0].mergedCommit, manualTip)
  } finally {
    removeTemp(ctx.root)
  }
})

test('rebase leaves an already-landed branch untouched and merge records it', async () => {
  const ctx = await reviewedMission('dsh-tower-rebase-landed-')
  try {
    git(ctx.repo, ['merge', '--no-ff', ctx.branch, '-m', 'manual merge'])
    const manualTip = git(ctx.repo, ['rev-parse', 'HEAD'])
    const reviewedTip = git(ctx.wt, ['rev-parse', 'HEAD'])

    const rebase = await ctx.tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(rebase.ok, true)
    assert.equal(rebase.alreadyMerged, true)
    assert.equal(rebase.skipped, true)
    assert.equal(rebase.newTip, reviewedTip)
    assert.equal(git(ctx.wt, ['rev-parse', 'HEAD']), reviewedTip, 'branch tip must not be fast-forwarded to base')

    // The exact shape from the report: the branch was fast-forwarded to the base tip.
    git(ctx.wt, ['reset', '--hard', manualTip])
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, true)
    assert.equal(result.reconciled, true)
    assert.equal(result.mergedCommit, manualTip)
    const status = await ctx.tower.status()
    assert.equal(status.missions[0].status, 'merged')
  } finally {
    removeTemp(ctx.root)
  }
})

test('merge hook failure aborts cleanly and leaves the mission retryable', async () => {
  const ctx = await reviewedMission('dsh-tower-hook-')
  try {
    const hooks = path.join(ctx.repo, '.git', 'hooks')
    fs.mkdirSync(hooks, { recursive: true })
    const hook = path.join(hooks, 'pre-merge-commit')
    fs.writeFileSync(hook, '#!/bin/sh\necho "pre-merge hook failure" >&2\nexit 1\n')
    try {
      fs.chmodSync(hook, 0o755)
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }

    const before = git(ctx.repo, ['rev-parse', 'HEAD'])
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {} })
    assert.equal(result.ok, false)
    assert.equal(result.blockers[0].code, 'merge-hook-failed')
    assert.equal(['aborted', 'aborted-after-lock-cleanup', 'none'].includes(result.blockers[0].cleanup), true)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), before, 'HEAD must be unchanged')
    assert.equal(git(ctx.repo, ['status', '--porcelain']), '', 'index/worktree must be restored')
    assert.equal(fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD')), false, 'MERGE_HEAD must be gone')
    const status = await ctx.tower.status()
    assert.equal(status.missions[0].status, 'completed', 'mission must stay retryable')
  } finally {
    removeTemp(ctx.root)
  }
})

test('merge hook timeout is reported as merge-hook-failed and leaves a clean repo', async () => {
  const ctx = await reviewedMission('dsh-tower-hook-timeout-')
  const stopFile = path.join(ctx.root, 'stop-hook')
  try {
    const hooks = path.join(ctx.repo, '.git', 'hooks')
    fs.mkdirSync(hooks, { recursive: true })
    const hook = path.join(hooks, 'pre-merge-commit')
    // The hook waits for a marker file so the killed git process does not leave
    // an unkillable `sleep` holding the temporary directory on Windows.
    fs.writeFileSync(
      hook,
      `#!/bin/sh\nwhile [ ! -f "${stopFile.replace(/\\/g, '/')}" ]; do sleep 1; done\nexit 0\n`,
    )
    try {
      fs.chmodSync(hook, 0o755)
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }

    const before = git(ctx.repo, ['rev-parse', 'HEAD'])
    const result = await ctx.tower.merge({ missionId: 'M1', activity: {}, timeoutMs: 1000 })
    assert.equal(result.ok, false)
    assert.equal(result.blockers[0].code, 'merge-hook-failed')
    assert.equal(result.blockers[0].timeout, true)
    assert.equal(git(ctx.repo, ['rev-parse', 'HEAD']), before, 'HEAD must be unchanged')
    assert.equal(git(ctx.repo, ['status', '--porcelain']), '', 'index/worktree must be restored')
    assert.equal(fs.existsSync(path.join(ctx.repo, '.git', 'MERGE_HEAD')), false, 'MERGE_HEAD must be gone')
    assert.equal(fs.existsSync(path.join(ctx.repo, '.git', 'index.lock')), false, 'stale index.lock must be gone')
    const status = await ctx.tower.status()
    assert.equal(status.missions[0].status, 'completed', 'mission must stay retryable')
  } finally {
    fs.writeFileSync(stopFile, 'stop\n')
    await new Promise((resolve) => setTimeout(resolve, 1500))
    removeTemp(ctx.root)
  }
})

test('registered tower_mission edits a planned mission scope and keeps it planned', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-planned-edit-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Planning edit', scope: ['src/**'] }],
    })
    const id = planned.missions[0].id
    const edited = await call(tools, 'tower_mission', { repoRoot: repo, id, scope: ['src/lib/**'] })
    assert.equal(edited.mission.status, 'planned')
    assert.equal(edited.mission.scopeGeneration, 2)
    assert.deepEqual(edited.mission.scope, ['src/lib/**'])
  } finally {
    removeTemp(root)
  }
})

test('registered tower_mission forwards allowMissingScope on a widen', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-hatch-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  // A tracked directory makes docs/future a dead end until the hatch is passed.
  fs.mkdirSync(path.join(repo, 'docs', 'guide'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'docs', 'guide', 'one.md'), 'guide\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'guide'])
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Hatch widen', scope: ['src/**'] }],
    })
    const id = planned.missions[0].id
    await call(tools, 'tower_mission', { repoRoot: repo, id, status: 'active' })

    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id, scope: ['docs/new-page.md'] }),
      (error) =>
        error.code === 'invalid-argument' &&
        error.details?.operation === 'widen' &&
        /no tracked file matches/.test(error.message),
    )

    const widened = await call(tools, 'tower_mission', {
      repoRoot: repo,
      id,
      scope: ['docs/new-page.md'],
      allowMissingScope: true,
    })
    assert.equal(widened.mission.status, 'active')
    assert.equal(widened.mission.scopeGeneration, 2)
    assert.deepEqual(widened.mission.scope, ['docs/new-page.md'])
    // The hatch is an input decision, not a stored mission field: prove that on
    // the raw state document instead of trusting the returned mission view.
    const raw = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), 'utf8'))
    const stored = raw.missions.find((mission) => mission.id === id)
    assert.ok(stored)
    assert.equal(Object.hasOwn(stored, 'allowMissingScope'), false)
    assert.equal(stored.scopeGeneration, 2)
    assert.deepEqual(stored.scope, ['docs/new-page.md'])

    // A trailing directory entry is a tree the mission will create, and the
    // hatch stays reachable for it too.
    const future = await call(tools, 'tower_mission', {
      repoRoot: repo,
      id,
      scope: ['docs/future/'],
      allowMissingScope: true,
    })
    assert.equal(future.mission.scopeGeneration, 3)
    assert.ok(future.mission.scope[0].startsWith('docs/future'), JSON.stringify(future.mission.scope))
  } finally {
    removeTemp(root)
  }
})

test('tower_inspect status shows the deferred flag on the dashboard and mission detail', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-deferred-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Deferred visibility', scope: ['src/**'] }],
    })
    const id = planned.missions[0].id
    await call(tools, 'tower_mission', { repoRoot: repo, id, deferred: true })

    const shown = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: id })
    assert.equal(shown.missions[0].deferred, true)
    assert.equal(shown.detail.mission.deferred, true)
    // `deferred` is a mission field, unlike the `allowMissingScope` input
    // hatch: the raw state document carries it.
    const raw = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), 'utf8'))
    const stored = raw.missions.find((mission) => mission.id === id)
    assert.equal(stored.deferred, true)

    await call(tools, 'tower_mission', { repoRoot: repo, id, deferred: false })
    const cleared = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: id })
    assert.equal(cleared.missions[0].deferred, false)
    assert.equal(cleared.detail.mission.deferred, false)
    const clearedRaw = JSON.parse(fs.readFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), 'utf8'))
    const clearedStored = clearedRaw.missions.find((mission) => mission.id === id)
    assert.equal(Object.hasOwn(clearedStored, 'deferred'), false)
  } finally {
    removeTemp(root)
  }
})

test('registered tower_mission appends tasks and refuses them on a terminal mission', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-task-add-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Task appends', scope: ['src/**'], tasks: ['write code'] }],
    })
    const id = planned.missions[0].id
    const before = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: id })
    const appended = await call(tools, 'tower_mission', {
      repoRoot: repo,
      missionId: id,
      taskAdd: ['appended one', 'appended two'],
      full: true,
    })
    assert.equal(appended.revision, before.revision + 1)
    assert.deepEqual(
      appended.mission.tasks.map((task) => ({ text: task.text, status: task.status })),
      [
        { text: 'write code', status: 'open' },
        { text: 'appended one', status: 'open' },
        { text: 'appended two', status: 'open' },
      ],
    )
    assert.equal(appended.mission.tasks.filter((task) => task.status === 'open').length, 3)

    // Complete directly through tower_mission (not tower_complete) to reach a
    // terminal status without satisfying the completion gate.
    await call(tools, 'tower_mission', { repoRoot: repo, id, status: 'active' })
    await call(tools, 'tower_mission', { repoRoot: repo, id, status: 'completed' })
    const rawBefore = fs.readFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), 'utf8')
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id, task_add: ['too late'] }),
      (error) => error.code === 'invalid-transition' && /terminal mission cannot append tasks/.test(error.message),
    )
    const rawAfter = fs.readFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), 'utf8')
    assert.equal(rawAfter, rawBefore, 'a refused append must not change state')
  } finally {
    removeTemp(root)
  }
})

test('registered tower_inspect preflight orders dependency merges before a stale-base rebase', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-resolution-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Dependency work', scope: ['src/a/**'] },
        { title: 'Dependent work', scope: ['src/b/**'], deps: ['M1'] },
      ],
    })
    const tower = await Tower.open(repo)
    const first = await tower.provision({ missionId: planned.missions[0].id })
    fs.mkdirSync(path.join(first.worktree.path, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(first.worktree.path, 'src', 'a', 'a.txt'), 'a\n')
    git(first.worktree.path, ['add', '-A'])
    git(first.worktree.path, ['commit', '-m', 'dependency work'])

    const second = await tower.provision({ missionId: planned.missions[1].id })
    fs.mkdirSync(path.join(second.worktree.path, 'src', 'b'), { recursive: true })
    fs.writeFileSync(path.join(second.worktree.path, 'src', 'b', 'b.txt'), 'b\n')
    git(second.worktree.path, ['add', '-A'])
    git(second.worktree.path, ['commit', '-m', 'dependent work'])

    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', status: 'completed' })
    await tower.mission({ id: 'M2', status: 'active' })
    // Move the base after both branches were cut: M2 is now stale.
    fs.writeFileSync(path.join(repo, 'base.txt'), 'base moved\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'base moves'])

    const preflight = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'preflight', missionId: 'M2' })
    assert.equal(preflight.cycle, null)
    assert.equal(preflight.order[0].action, 'merge-dependency')
    assert.equal(preflight.order[0].missionId, 'M1')
    assert.equal(preflight.order[1].action, 'rebase')
    for (const blocker of preflight.blockers) {
      assert.ok(blocker.resolution.length > 0, `${blocker.code} has no resolution`)
    }
    const stale = preflight.blockers.find((blocker) => blocker.code === 'stale-base')
    assert.ok(stale, JSON.stringify(preflight.blockers))
    assert.deepEqual(stale.resolution, [{ step: 1, action: 'rebase' }])
    const dependency = preflight.blockers.find((blocker) => blocker.code === 'deps-unmerged')
    assert.ok(dependency, JSON.stringify(preflight.blockers))
    assert.deepEqual(dependency.resolution, [{ step: 1, action: 'merge-dependency', missionId: 'M1' }])

    // #291/F162: the landed half of the same fork. Merge the branch into the
    // base directly and write no Tower record, so the base now contains the
    // branch tip: preflight must name the record call on the same `stale-base`
    // code, and the plan must never ask for a rebase that can only answer
    // `alreadyMerged`.
    git(repo, ['merge', '--no-ff', second.worktree.branch, '-m', 'landed merge'])
    const landedPreflight = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'preflight', missionId: 'M2' })
    const landed = landedPreflight.blockers.find((blocker) => blocker.code === 'stale-base')
    assert.ok(landed, JSON.stringify(landedPreflight.blockers))
    assert.deepEqual(landed.details, { landed: true })
    assert.match(landed.detail, /call tower_merge to record the landed merge/)
    assert.deepEqual(landed.resolution, [{ step: 1, action: 'record-landed-merge' }])
    assert.ok(landedPreflight.order.some((step) => step.action === 'record-landed-merge'))
    assert.ok(!landedPreflight.order.some((step) => step.action === 'rebase'))
  } finally {
    removeTemp(root)
  }
})

test('registered tower_inspect preflight completes a survey dependency instead of merging it (#208 R182)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-survey-resolution-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Survey the area', kind: 'survey' },
        { title: 'Build from the survey', scope: ['src/**'], deps: ['M1'] },
      ],
    })
    const tower = await Tower.open(repo)
    await tower.mission({ id: 'M1', status: 'active' })

    const preflight = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'preflight', missionId: 'M2' })
    assert.equal(preflight.cycle, null)
    const dependencyStep = preflight.order.find((step) => step.missionId === 'M1')
    assert.ok(dependencyStep, JSON.stringify(preflight.order))
    assert.equal(dependencyStep.action, 'complete-mission')
    assert.equal(
      preflight.order.some((step) => step.action === 'merge-dependency' && step.missionId === 'M1'),
      false,
      JSON.stringify(preflight.order),
    )
    const dependency = preflight.blockers.find((blocker) => blocker.code === 'deps-unmerged')
    assert.ok(dependency, JSON.stringify(preflight.blockers))
    assert.deepEqual(dependency.resolution, [{ step: 1, action: 'complete-mission', missionId: 'M1' }])
  } finally {
    removeTemp(root)
  }
})

test('registered tower_plan warns about a ** mission while other work is in flight', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-broad-scope-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const first = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Feature work', scope: ['src/**'] }],
    })
    const id = first.missions[0].id

    // A whole-repository mission is legal but fences every later widen, so the
    // plan warns without blocking and names the ordering fix.
    const broad = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Release prep', scope: ['**'] }],
    })
    assert.equal(broad.missions[0].status, 'planned')
    const warning = broad.warnings?.find((entry) => entry.code === 'broad-scope')
    assert.ok(warning, JSON.stringify(broad.warnings))
    assert.equal(warning.missionId, broad.missions[0].id)
    assert.deepEqual(warning.missionIds, [id])
    assert.match(warning.message, /claims the whole repository/)
    assert.match(warning.message, /plan the release-preparation mission last/)
    assert.match(warning.message, /deferred|pause/)

    // Clearing the ordering (defer the open mission, abandon the broad one) makes
    // the same broad scope quiet: the warning is advisory, never a standing flag.
    await call(tools, 'tower_mission', { repoRoot: repo, id, deferred: true })
    await call(tools, 'tower_mission', {
      repoRoot: repo,
      id: broad.missions[0].id,
      status: 'abandoned',
      note: 'ordered after the feature work',
    })
    const quiet = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Release prep later', scope: ['**'] }],
    })
    assert.equal(quiet.missions[0].status, 'planned')
    assert.equal(quiet.warnings, undefined)
  } finally {
    removeTemp(root)
  }
})

test('a same-batch broad-scope warning names a companion mission once', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-protocol-broad-scope-batch-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    // Both missions are created by the same call, so the warning runs after
    // applyPlan has already pushed them onto state.missions (F98).
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Release prep', scope: ['**'] },
        { title: 'Feature work', scope: ['src/**'] },
      ],
    })
    const [broad, companion] = planned.missions
    assert.deepEqual(broad.scope, ['**'])
    const warning = planned.warnings?.find((entry) => entry.code === 'broad-scope')
    assert.ok(warning, JSON.stringify(planned.warnings))
    assert.equal(warning.missionId, broad.id)
    // The companion is one mission even though applyPlan already appended it to
    // the state array the warning reads: its id must appear once in the list
    // and once in the prose, not once per copy.
    assert.deepEqual(warning.missionIds, [companion.id])
    assert.equal(warning.message.split(companion.id).length - 1, 1)
    assert.match(warning.message, new RegExp(`while ${companion.id} is still planned or active`))
  } finally {
    removeTemp(root)
  }
})

// #215: plan/spawn must refuse a checkout that is not `state.base`. The check
// runs before any state write, so a refused plan leaves state.json byte-identical.
test('tower_plan refuses a checkout that is not state.base and writes no state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-base-mismatch-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    const statePath = tower.paths.state
    const before = fs.readFileSync(statePath)
    const base = (await tower.load()).base
    git(repo, ['checkout', '-b', 'side-branch'])

    await assert.rejects(
      () => tower.plan({ missions: [{ title: 'Feature', scope: ['src/feature/**'] }] }),
      (error) => {
        assert.equal(error.code, 'base-mismatch')
        assert.match(error.message, new RegExp(`state\\.base is "${base}"`))
        assert.match(error.message, /side-branch/)
        assert.match(error.message, new RegExp(`check out "${base}"`))
        assert.match(error.message, /tower\.repo\.init\(\{ base: "side-branch", reanchor: true \}\) inside tower_script/)
        assert.match(error.message, /reanchor: true/)
        return true
      },
    )
    assert.deepEqual(fs.readFileSync(statePath), before, 'a refused plan must not write state.json')

    // The status view shows both sides and warns about the mismatch.
    const status = await tower.status()
    assert.equal(status.base, base)
    assert.equal(status.head, 'side-branch')
    assert.match(status.baseWarning, /state\.base/)
    assert.match(status.baseWarning, /side-branch/)

    // On the base branch the same plan succeeds.
    git(repo, ['checkout', base])
    const planned = await tower.plan({ missions: [{ title: 'Feature', scope: ['src/feature/**'] }] })
    assert.equal(planned.missions.length, 1)
  } finally {
    removeTemp(root)
  }
})

// #215: the reanchor refusal names the missions that block the move, so the
// operator knows which ones must be closed first.
test('tower_init reanchor refusal lists the blocking mission ids', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reanchor-ids-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    const base = (await tower.load()).base
    git(repo, ['branch', 'release'])
    await tower.plan({ missions: [{ title: 'Open mission', scope: ['src/**'] }] })

    await assert.rejects(
      () => tower.init({ base: 'release', reanchor: true }),
      (error) => {
        assert.equal(error.code, 'invalid-transition')
        assert.match(error.message, /cannot reanchor base while 1 mission\(s\) are not merged or abandoned/)
        assert.match(error.message, /M1/)
        return true
      },
    )
    const state = await tower.load()
    assert.equal(state.base, base, 'a refused reanchor leaves the base alone')
    assert.equal(state.missions[0].status, 'planned')
  } finally {
    removeTemp(root)
  }
})

// #216: bulk tower_mission. `ids` is the pure-lifecycle shorthand; every mission
// gets its own activity record and the call keeps exactly one bulk record.
test('tower_mission bulk abandon records one activity per mission plus one bulk record', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-bulk-abandon-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({
      missions: [
        { title: 'First', scope: ['src/first/**'] },
        { title: 'Second', scope: ['src/second/**'] },
        { title: 'Third', scope: ['src/third/**'] },
      ],
    })
    const beforeRevision = (await tower.load()).revision
    const result = await tower.mission({ ids: ['M1', 'M2', 'M3'], status: 'abandoned', note: 'cleanup after plan' })

    assert.equal(result.atomic, true)
    assert.equal(result.revision, beforeRevision + 1)
    assert.deepEqual(result.missions.map((mission) => mission.id), ['M1', 'M2', 'M3'])
    assert.ok(result.missions.every((mission) => mission.status === 'abandoned'))

    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    const perMission = activity.filter((entry) => entry.type === 'mission' && entry.missionId !== undefined)
    assert.deepEqual(perMission.map((entry) => entry.missionId).sort(), ['M1', 'M2', 'M3'])
    const bulk = activity.filter((entry) => entry.type === 'mission.bulk')
    assert.equal(bulk.length, 1)
    assert.match(bulk[0].text, /M1, M2, M3/)
    assert.match(bulk[0].text, /atomic/)
  } finally {
    removeTemp(root)
  }
})

// #216: atomic:true is all-or-nothing — an unknown id rolls the whole batch back
// before the single state write.
test('tower_mission bulk is all-or-nothing on an unknown id', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-bulk-atomic-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({
      missions: [
        { title: 'First', scope: ['src/first/**'] },
        { title: 'Second', scope: ['src/second/**'] },
      ],
    })
    const statePath = tower.paths.state
    const before = fs.readFileSync(statePath)
    await assert.rejects(
      () => tower.mission({ missions: [{ id: 'M1', status: 'abandoned', note: 'gone' }, { id: 'M99', note: 'unknown' }] }),
      (error) => error.code === 'mission-not-found' && /M99/.test(error.message),
    )
    assert.deepEqual(fs.readFileSync(statePath), before, 'a rolled-back batch must not write state.json')
    const state = await tower.load()
    assert.equal(state.missions.find((mission) => mission.id === 'M1').status, 'planned')
  } finally {
    removeTemp(root)
  }
})

// #216: the bulk item form mixes lifecycle and scope; the shorthand stays
// lifecycle-only and points at the per-mission form for anything else.
test('tower_mission bulk applies status and scope per mission', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-bulk-mixed-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({
      missions: [
        { title: 'First', scope: ['src/first/**'] },
        { title: 'Second', scope: ['src/second/**'] },
      ],
    })
    const result = await tower.mission({
      missions: [
        { id: 'M1', status: 'active', scope: ['src/first/deep/**'] },
        { id: 'M2', deferred: true, note: 'wait for M1' },
      ],
    })
    const [first, second] = result.missions
    assert.equal(first.status, 'active')
    assert.deepEqual(first.scope, ['src/first/deep/**'])
    assert.equal(second.deferred, true)

    await assert.rejects(
      () => tower.mission({ ids: ['M1'], task_done: 'write it' }),
      (error) => error.code === 'invalid-argument' && /missions/.test(error.message),
    )
  } finally {
    removeTemp(root)
  }
})

// #216: atomic:false applies items in order, keeps going after a failure, and
// reports each item instead of rolling the successful ones back.
test('tower_mission bulk partial mode reports each item and keeps successes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-bulk-partial-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({
      missions: [
        { title: 'First', scope: ['src/first/**'] },
        { title: 'Second', scope: ['src/second/**'] },
      ],
    })
    const beforeRevision = (await tower.load()).revision
    const result = await tower.mission({
      missions: [
        { id: 'M1', status: 'active' },
        { id: 'M99', status: 'active' },
      ],
      atomic: false,
    })
    assert.equal(result.atomic, false)
    assert.deepEqual(result.results.map((entry) => entry.ok), [true, false])
    assert.equal(result.results[1].code, 'mission-not-found')
    assert.match(result.results[1].error, /M99/)
    assert.equal(result.revision, beforeRevision + 1)
    assert.deepEqual(result.missions.map((mission) => mission.id), ['M1'])
    const state = await tower.load()
    assert.equal(state.missions.find((mission) => mission.id === 'M1').status, 'active')
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    const bulk = activity.filter((entry) => entry.type === 'mission.bulk')
    assert.equal(bulk.length, 1)
    assert.match(bulk[0].text, /partial/)
    assert.match(bulk[0].text, /M1/)
    assert.match(bulk[0].text, /M99/)
  } finally {
    removeTemp(root)
  }
})

/** Tracked seed directories make a widened fence match real files (#200). */
function seedTracked(repo, files) {
  for (const file of files) {
    const target = path.join(repo, file)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, `${file}\n`)
  }
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'fixtures'])
}

// #219: one call defers the planned neighbours a widen collides with, under the
// same single revision bump, with one activity record per neighbour so the
// deferral is visible on the neighbour's own timeline.
test('#219 a widen defers planned neighbours in one call', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-widen-one-call-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  seedTracked(repo, ['src/a/a.txt', 'src/shared/s.txt', 'other/o.txt'])
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Receiver', scope: ['src/a/**'] },
        { title: 'Neighbour', scope: ['src/shared/**'] },
        { title: 'Bystander', scope: ['other/**'] },
      ],
    })
    const [receiver, neighbour] = planned.missions.map((mission) => mission.id)
    await call(tools, 'tower_mission', { repoRoot: repo, id: receiver, status: 'active' })
    const tower = await Tower.open(repo)
    const beforeRevision = (await tower.load()).revision

    const widened = await call(tools, 'tower_mission', {
      repoRoot: repo,
      id: receiver,
      scope: ['src/**'],
      widen: { mode: 'defer-conflicts' },
    })
    assert.equal(widened.revision, beforeRevision + 1, 'one call adds exactly one revision')
    assert.equal(widened.mission.status, 'active')
    assert.equal(widened.mission.scopeGeneration, 2)
    assert.deepEqual(widened.mission.scope, ['src/**'])
    assert.deepEqual(widened.widen, { mode: 'defer-conflicts', deferred: [neighbour], restored: [], statusKept: false })

    const state = await tower.load()
    const stored = state.missions.find((mission) => mission.id === neighbour)
    assert.equal(stored.status, 'planned', 'a deferred neighbour keeps its status')
    assert.equal(stored.deferred, true)
    assert.deepEqual(state.missions.find((mission) => mission.id === receiver).deferralsCreated, [neighbour])

    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    const perMission = activity.filter((entry) => entry.type === 'mission' && entry.missionId !== undefined)
    // The widening writes the receiver record plus one record per neighbour, in
    // that order, and nothing else.
    const widening = perMission.slice(-2)
    assert.deepEqual(widening.map((entry) => entry.missionId), [receiver, neighbour])
    assert.match(widening[0].text, /scope widened/)
    assert.equal(widening[1].text, `deferred by widen of ${receiver}`)
  } finally {
    removeTemp(root)
  }
})

// #219 task 5: keepStatus leaves a completed mission completed, so the reviewer
// can be spawned immediately instead of the tower patching the status back.
test('#219 keepStatus keeps a completed mission completed for its reviewer', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-widen-keep-status-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  seedTracked(repo, ['src/a/a.txt', 'other/o.txt'])
  const { tools } = makeCtx({
    subagents: fakeSubagents(),
    agentPresets: { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] },
  })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Finished', scope: ['src/a/**'], tasks: ['work'] },
        { title: 'Other', scope: ['other/**'] },
      ],
    })
    const id = planned.missions[0].id
    const tower = await Tower.open(repo)
    const provisioned = await tower.provision({ missionId: id })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a', 'work.txt'), 'work\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', `${id} work`])
    await tower.mission({ id, status: 'active' })
    await tower.mission({ id, task_done: 'work' })
    await tower.recordSpawn({
      missionId: id,
      name: `worker-${id.toLowerCase()}`,
      role: 'worker',
      agentId: `agent-${id}`,
      parentSessionId: 'session-e2e',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    await tower.complete({ missionId: id, agentId: `agent-${id}`, report: 'done' })

    const kept = await call(tools, 'tower_mission', {
      repoRoot: repo,
      id,
      scope: ['src/**'],
      widen: { keepStatus: true },
    })
    assert.equal(kept.mission.status, 'completed', 'keepStatus must not return the mission to active')
    assert.equal(kept.mission.scopeGeneration, 2)
    assert.deepEqual(kept.mission.scope, ['src/**'])
    assert.equal(kept.widen.statusKept, true)

    // The reviewer prerequisite is a status check, so no intermediate patch.
    const reviewer = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: id, role: 'reviewer' })
    assert.equal(reviewer.role, 'reviewer')
    assert.ok(reviewer.agentId)
    const after = await tower.load()
    assert.equal(after.missions.find((mission) => mission.id === id).status, 'completed')
  } finally {
    removeTemp(root)
  }
})

// #219 tasks 2 and 3: the default mode is the historical refusal, but it names
// every conflicting neighbour with its status and kind; an in-flight neighbour
// is never auto-deferred.
test('#219 a widen refuses by default and never strands an active neighbour', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-widen-refusal-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  seedTracked(repo, ['src/a/a.txt', 'src/shared/s.txt', 'src/deep/d.txt'])
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Receiver', scope: ['src/a/**'] },
        { title: 'Planned neighbour', scope: ['src/shared/**'] },
        { title: 'Active neighbour', scope: ['src/deep/**'] },
      ],
    })
    const [receiver, plannedId, activeId] = planned.missions.map((mission) => mission.id)
    await call(tools, 'tower_mission', { repoRoot: repo, id: receiver, status: 'active' })
    await call(tools, 'tower_mission', { repoRoot: repo, id: activeId, status: 'active' })
    const tower = await Tower.open(repo)
    const before = await tower.load()

    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: receiver, scope: ['src/**'] }),
      (error) =>
        error.code === 'invalid-argument' &&
        /widened scope overlaps mission /.test(error.message) &&
        new RegExp(`widened scope overlaps mission [^;]*${plannedId}`).test(error.message) &&
        new RegExp(`widened scope overlaps mission [^;]*${activeId}`).test(error.message) &&
        /: planned build/.test(error.message) &&
        /: active build/.test(error.message),
    )

    await assert.rejects(
      () =>
        call(tools, 'tower_mission', {
          repoRoot: repo,
          id: receiver,
          scope: ['src/**'],
          widen: { mode: 'defer-conflicts' },
        }),
      (error) =>
        error.code === 'invalid-argument' &&
        /a deferral would strand in-flight work/.test(error.message) &&
        new RegExp(`${activeId}: active build`).test(error.message),
    )

    const after = await tower.load()
    assert.equal(after.revision, before.revision, 'a refused widen writes nothing')
    for (const missionId of [plannedId, activeId]) {
      const stored = after.missions.find((mission) => mission.id === missionId)
      assert.equal(Object.hasOwn(stored, 'deferred'), false, `${missionId} must not be deferred`)
    }
  } finally {
    removeTemp(root)
  }
})

// #222: a completion must record the files the worker actually touched. The
// branch diff is the authority: a worker that never declares a single file
// still leaves evidence, and a commit outside its fence is named rather than
// passing silently.
test('#222 completion records a footprint derived from the branch diff', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Footprint case', scope: ['src/a/**'], tasks: ['write a'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a', 'in.txt'), 'in\n')
    fs.mkdirSync(path.join(wt, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'docs', 'stray.md'), 'stray\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 in and out'])
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', task_done: 'write a' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'session-m1',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })

    const completed = await tower.complete({ missionId: 'M1', agentId: 'agent-m1', report: 'done' })
    assert.equal(completed.mission.status, 'completed', 'an out-of-fence commit never fails the completion')
    const footprint = completed.mission.completionReport.footprint
    assert.ok(footprint, 'a completion always records the derived footprint')
    assert.deepEqual(footprint.insideScope, ['src/a/in.txt'])
    assert.deepEqual(footprint.outsideScope, ['docs/stray.md'])
    assert.deepEqual(footprint.changed, ['docs/stray.md', 'src/a/in.txt'])
    assert.deepEqual(footprint.scope, ['src/a/**'])
    assert.equal(footprint.scopeGeneration, 1)
    assert.equal(footprint.widenAt, null)
    assert.equal(footprint.widenedTo, null)
    assert.deepEqual(footprint.declared, [], 'the worker declared nothing')
    assert.deepEqual(footprint.mismatch, [], 'nothing was declared, so nothing is contradicted')
  } finally {
    removeTemp(root)
  }
})

// #222 task 2: a declared file the diff does not contain is a contradicted
// claim, not a failure. The union is reported and a mismatch note rides the
// completion, so the tower can see both what was claimed and what happened.
test('#222 a declared file the diff lacks becomes a mismatch note, never a failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-mismatch-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Mismatch case', scope: ['src/a/**'], tasks: ['write a'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a', 'in.txt'), 'in\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 only in'])
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', task_done: 'write a' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'session-m1',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })

    const completed = await tower.complete({
      missionId: 'M1',
      agentId: 'agent-m1',
      report: 'done',
      files: ['src/a/in.txt', 'src/a/imaginary.txt'],
    })
    assert.equal(completed.mission.status, 'completed', 'a contradicted declaration never fails the completion')
    const footprint = completed.mission.completionReport.footprint
    assert.deepEqual(footprint.declared, ['src/a/imaginary.txt', 'src/a/in.txt'])
    assert.deepEqual(footprint.changed, ['src/a/imaginary.txt', 'src/a/in.txt'], 'the union is reported')
    assert.deepEqual(footprint.insideScope, ['src/a/imaginary.txt', 'src/a/in.txt'])
    assert.deepEqual(footprint.mismatch, [
      'src/a/imaginary.txt (declared, absent from the branch diff)',
    ])
    assert.match(
      footprint.mismatchNote,
      /declaration and the branch diff disagree: src\/a\/imaginary\.txt \(declared, absent from the branch diff\)/,
    )
  } finally {
    removeTemp(root)
  }
})

// #222 task 3: the preflight blocker names the outside-scope files it found and
// carries them as an array, because the human-readable detail truncates at 8.
test('#222 preflight carries the outside-scope files as an array in the blocker', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-gate-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Gate case', scope: ['src/a/**'], tasks: ['write a'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    for (const file of ['docs/one.md', 'docs/two.md', 'src/a/in.txt']) {
      const target = path.join(wt, file)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, `${file}\n`)
    }
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 in and out'])

    const gate = await tower.evaluateGate({ missionId: 'M1', activity: {} })
    const blocker = gate.blockers.find((entry) => entry.code === 'out-of-scope')
    assert.ok(blocker, JSON.stringify(gate.blockers))
    assert.deepEqual(blocker.details.outsideScope, ['docs/one.md', 'docs/two.md'], 'every outside path, not just the first 8')
    assert.match(blocker.detail, /docs\/one\.md/)
  } finally {
    removeTemp(root)
  }
})

// #222 task 4: a later reader must be able to tell a planned fence from a
// widened one. The footprint keeps the split as of completion plus the widen
// provenance the lifecycle already records.
test('#222 the footprint keeps inside/outside plus widenAt and widenedTo', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-widen-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  seedTracked(repo, ['src/a/a.txt', 'docs/guide/quickstart.md'])
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Widen case', scope: ['src/a/**'], tasks: ['write a'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', scope: ['src/a/**', 'docs/guide/**'] })
    const widenedAt = Date.now()
    for (const file of ['src/a/a.txt', 'docs/guide/quickstart.md']) {
      fs.writeFileSync(path.join(wt, file), `${file} edited\n`)
    }
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 edited in the widened fence'])
    await tower.mission({ id: 'M1', task_done: 'write a' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'session-m1',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })

    const completed = await tower.complete({ missionId: 'M1', agentId: 'agent-m1', report: 'done' })
    const footprint = completed.mission.completionReport.footprint
    assert.equal(footprint.scopeGeneration, 2, 'the widen bumped the generation')
    assert.deepEqual(footprint.scope, ['src/a/**', 'docs/guide/**'])
    assert.deepEqual(footprint.widenedTo, ['src/a/**', 'docs/guide/**'], 'the widened fence is recorded verbatim')
    assert.equal(typeof footprint.widenAt, 'number', 'the widen timestamp is recorded')
    assert.ok(footprint.widenAt <= widenedAt + 60_000, 'the timestamp is the widen activity record')
    assert.deepEqual(footprint.insideScope, ['docs/guide/quickstart.md', 'src/a/a.txt'])
    assert.deepEqual(footprint.outsideScope, [], 'both files are inside the widened fence')
  } finally {
    removeTemp(root)
  }
})

test('mission transitions: blocked resumes through clear_blockers and can complete again', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-transition-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Transition case', scope: ['src/**'] }] })
    await tower.mission({ id: 'M1', status: 'active' })
    // #149 W3: blocked is derived from open blockers; the mission resumes by
    // clearing them, never by a status patch that skips the blocker record.
    await tower.mission({ id: 'M1', blocker: 'test block' })
    const resumed = await tower.mission({ id: 'M1', clear_blockers: true })
    assert.equal(resumed.mission.status, 'active')
    assert.deepEqual(resumed.mission.blockers, [])
    const completed = await tower.mission({ id: 'M1', status: 'completed' })
    assert.equal(completed.mission.status, 'completed')
  } finally {
    removeTemp(root)
  }
})

// #222 task 6: the footprint inputs must be reachable from the advertised tool
// surface. `tower_complete` sets additionalProperties:false, so an undeclared
// argument is refused before it runs — this proves `files` is in the contract
// and that the schema the registry publishes accepts it.
test('#222 tower_complete accepts the declared files argument and records the union', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-tool-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx({ subagents: fakeSubagents() })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Footprint tool case', scope: ['src/a/**'], tasks: ['write a'] }],
    })
    const provisioned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a', 'in.txt'), 'in\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 in'])
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'write a' })
    const exec = { agent: { id: provisioned.agentId } }
    const completed = await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId: 'M1', report: 'done', files: ['src/a/in.txt', 'src/a/ghost.txt'] },
      exec,
    )
    const footprint = completed.mission.completionReport.footprint
    assert.deepEqual(footprint.declared, ['src/a/ghost.txt', 'src/a/in.txt'])
    assert.deepEqual(footprint.changed, ['src/a/ghost.txt', 'src/a/in.txt'])
    assert.deepEqual(footprint.mismatch, ['src/a/ghost.txt (declared, absent from the branch diff)'])
    assert.match(footprint.mismatchNote, /declared, absent from the branch diff/)
  } finally {
    removeTemp(root)
  }
})

// R211: the recorded footprint must read the same split as the merge gate, or a
// case-only path can be accepted at preflight and then reported to the reviewer
// as an out-of-scope change — a false accusation. This pins the whole chain on a
// case-insensitive checkout: gate accepts, footprint says inside, briefing stays
// silent. It asserts the two agree in one test so a future drift reddens here.
test('#222 on a case-insensitive checkout the gate and the footprint agree on a case-only path', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-case-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    // The mode a real Windows/macOS checkout detects at `tower_init`, injected so
    // the case-insensitive branch runs on a case-sensitive CI filesystem too.
    const statePath = path.join(repo, '.git', 'dsh-tower', 'state.json')
    const seeded = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    seeded.caseInsensitive = true
    fs.writeFileSync(statePath, JSON.stringify(seeded, null, 2))

    await tower.plan({ missions: [{ title: 'Case-only footprint', scope: ['src/Api/**'], tasks: ['write api'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    // The file differs from the fence only by case: on this checkout, in scope.
    fs.mkdirSync(path.join(wt, 'src', 'api'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'api', 'x.js'), 'x\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 case-only path'])

    // The gate is the authority on permission: it accepts the case-only path,
    // and rejects an unrelated one, on the same state the footprint will read.
    const gate = await tower.evaluateGate({ missionId: 'M1', activity: {} })
    assert.equal(
      gate.blockers.some((blocker) => blocker.code === 'out-of-scope'),
      false,
      `the gate must accept src/api/x.js under src/Api/** on a case-insensitive checkout: ${JSON.stringify(gate.blockers)}`,
    )

    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', task_done: 'write api' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'session-m1',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    const completed = await tower.complete({ missionId: 'M1', agentId: 'agent-m1', report: 'done' })
    assert.equal(completed.mission.status, 'completed')
    const footprint = completed.mission.completionReport.footprint
    assert.deepEqual(footprint.insideScope, ['src/api/x.js'], 'the footprint reads the same split the gate accepted')
    assert.deepEqual(footprint.outsideScope, [], 'a case-only path is never an out-of-scope accusation')

    // And the reviewer briefing, which renders outsideScope verbatim, stays quiet.
    const { buildSpawnBriefing } = await import('../app/spawn-support.js')
    const context = buildSpawnBriefing({
      role: 'reviewer',
      towerRoot: repo,
      context: {
        base: 'main',
        mission: completed.mission,
        deps: [],
        reviews: [],
        findings: [],
        completionReport: completed.mission.completionReport,
      },
      worktree: { path: wt, branch: provisioned.worktree.branch, baseCommit: provisioned.worktree.baseCommit },
      review: null,
      instructions: undefined,
    })
    assert.doesNotMatch(context, /Outside the mission scope/, 'the briefing must not accuse a gate-approved path')
  } finally {
    removeTemp(root)
  }
})

// R212: the footprint and the merge gate must diff from the same anchor, not
// merely with the same comparison mode. `worktree.baseCommit` is written once at
// provisioning and `tower_rebase` records only `mission.rebase`
// (app/rebase.js:284), so after a rebase a diff from that stale anchor lists
// every path the BASE changed since provisioning — other missions' files. This
// test drives the supported route (worker stops -> tower_rebase -> completion)
// and pins the recorded footprint and the reviewer prompt against that bug.
test('#222 a rebased branch records only its own files, anchored like the merge gate', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-footprint-rebase-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Rebase footprint', scope: ['src/mine/**'], tasks: ['write mine'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    const provisionedBase = provisioned.worktree.baseCommit

    // 1. The mission commits one file inside its own fence.
    fs.mkdirSync(path.join(wt, 'src', 'mine'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'mine', 'own.txt'), 'mine\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 own file'])

    // 2. Another mission lands on the base: a commit that touches a different
    // file. `git diff <stale baseCommit>..<rebased tip>` would report it.
    fs.mkdirSync(path.join(repo, 'src', 'theirs'), { recursive: true })
    fs.writeFileSync(path.join(repo, 'src', 'theirs', 'landed.txt'), 'theirs\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'other mission lands'])
    const baseTip = git(repo, ['rev-parse', 'HEAD'])

    // 3. The worker has stopped, so the supported route lets the tower rebase.
    // `activity: {}` models the stopped worker: `liveAgentFor` refuses a rebase
    // only when the catalog reports the row's agent as 'running'.
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', task_done: 'write mine' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'session-m1',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    const rebased = await tower.rebase({ missionId: 'M1', activity: {} })
    assert.equal(rebased.ok, true, `tower_rebase must succeed: ${JSON.stringify(rebased)}`)

    // The precondition that makes the bug possible: the branch tip now contains
    // the base-side file, while the recorded provisioning anchor does not.
    const rebasedTip = await tower.branchTip({ id: 'M1', worktree: { branch: provisioned.worktree.branch } })
    assert.equal(
      atCommit(repo, rebasedTip, 'src/theirs/landed.txt'),
      true,
      'precondition: the rebased tip contains the base-side file',
    )
    assert.equal(
      atCommit(repo, provisionedBase, 'src/theirs/landed.txt'),
      false,
      'precondition: the provisioning anchor predates the base-side file',
    )
    // The red-first proof, asserted on real git: diffing from the stale anchor
    // reports the base-side path, which is the bug this test guards.
    const staleDiff = git(wt, ['diff', '--name-only', `${provisionedBase}..${rebasedTip}`])
      .split('\n')
      .filter(Boolean)
    assert.ok(
      staleDiff.includes('src/theirs/landed.txt'),
      `red-first: the old worktree.baseCommit anchor reports the base-side file (${JSON.stringify(staleDiff)})`,
    )

    // 4. Complete and inspect the derived footprint.
    // The gate on the same state resolves its own diff: it must name the same
    // set, so the record and the gate cannot disagree after a rebase.
    const gate = await tower.evaluateGate({ missionId: 'M1', activity: {} })
    assert.equal(
      gate.blockers.some((blocker) => blocker.code === 'out-of-scope'),
      false,
      `the gate accepts the rebased in-fence branch: ${JSON.stringify(gate.blockers)}`,
    )
    const completed = await tower.complete({ missionId: 'M1', agentId: 'agent-m1', report: 'done' })
    assert.equal(completed.mission.status, 'completed')
    const footprint = completed.mission.completionReport.footprint
    assert.deepEqual(
      footprint.changed,
      ['src/mine/own.txt'],
      `the footprint must exclude the base-side file: ${JSON.stringify(footprint.changed)}`,
    )
    assert.deepEqual(
      footprint.outsideScope,
      [],
      `a base-side file is never an out-of-scope accusation: ${JSON.stringify(footprint.outsideScope)}`,
    )
    assert.deepEqual(footprint.insideScope, ['src/mine/own.txt'])

    // And the reviewer briefing stays silent about a scope it never violated.
    const { buildSpawnBriefing } = await import('../app/spawn-support.js')
    const context = buildSpawnBriefing({
      role: 'reviewer',
      towerRoot: repo,
      context: {
        base: 'main',
        mission: completed.mission,
        deps: [],
        reviews: [],
        findings: [],
        completionReport: completed.mission.completionReport,
      },
      worktree: { path: wt, branch: provisioned.worktree.branch, baseCommit: provisioned.worktree.baseCommit },
      review: null,
      instructions: undefined,
    })
    assert.doesNotMatch(
      context,
      /Outside the mission scope/,
      'a rebased branch must not print a false out-of-scope accusation',
    )
    assert.equal(rebased.baseTip, baseTip, 'sanity: the rebase replayed onto the base tip the test advanced')
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #287: liveness is evidence, not a verdict the dispatch layer may invent. The
// interrupt tool refuses to write a stopped state from unknown evidence, delivers
// a quiet stop without terminalising the row, retires a catalog-gone row it can
// no longer staff, and the watchdog reconciliation blocks a mission only when the
// dead worker was its last live worker.
// ---------------------------------------------------------------------------

test('#287/R248 interrupt: quiet delivers the stop without terminalising, gone retires the row', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-interrupt-liveness-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  let descendants = []
  const subagents = {
    list: () => ['spawn'],
    sendMessage: async () => {},
    interrupt: async () => {},
    listDescendants: async () => descendants,
  }
  const { tools } = makeCtx({ subagents })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Quiet interrupt', scope: ['src/**'] }, { title: 'Gone interrupt', scope: ['src/**'] }] })
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M2', status: 'active' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-quiet',
      role: 'worker',
      agentId: 'agent-quiet',
      parentSessionId: 'tower-parent',
      cwd: null,
      branch: null,
    })
    await tower.recordSpawn({
      missionId: 'M2',
      name: 'worker-gone',
      role: 'worker',
      agentId: 'agent-gone',
      parentSessionId: 'tower-parent',
      cwd: null,
      branch: null,
    })

    // An empty list is not authoritative (#241/F73): the row is quiet. R248: the
    // stop is delivered, but a weak read may never write the terminal
    // `interrupted` state or close the open attempt — the receipt says the stop
    // could not be confirmed and the row only carries the turn stop.
    descendants = []
    const quietAttempt = await (await import('../app/attempts.js')).beginAttempt(tower, {
      missionId: 'M1',
      rosterName: 'worker-quiet',
      agentId: 'agent-quiet',
    })
    const quiet = await call(tools, 'tower_interrupt', { repoRoot: repo, agentId: 'agent-quiet' })
    assert.equal(quiet.ok, true)
    assert.equal(quiet.interrupted, false)
    assert.equal(quiet.requested, true)
    assert.equal(quiet.liveness.verdict, 'quiet')
    assert.match(quiet.note, /could not be confirmed/)
    const afterQuiet = await tower.load()
    const quietRow = afterQuiet.roster.find((row) => row.agentId === 'agent-quiet')
    assert.equal(quietRow.state, 'active', 'a weak read never terminalises the row')
    assert.equal(typeof quietRow.turnInterruptedAt, 'number')
    assert.equal(
      afterQuiet.attempts.find((attempt) => attempt.attemptId === quietAttempt.attemptId).state,
      'started',
      'the open attempt stays open',
    )
    const quietActivity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    assert.ok(quietActivity.some((entry) => entry.text.includes('turn interrupted (unconfirmed)')))

    // An authoritative inactive reading is gone (#319). The catalog is exactly
    // what can be wrong here, so a gone row is no longer left active as an
    // idempotent no-op: the tool reports the stop was not delivered, retires the
    // row it can no longer staff, and writes no stopped state it cannot prove.
    descendants = [{ id: 'agent-gone', activity: 'inactive' }]
    const gone = await call(tools, 'tower_interrupt', { repoRoot: repo, agentId: 'agent-gone' })
    assert.equal(gone.ok, true)
    assert.equal(gone.interrupted, false)
    assert.equal(gone.entry?.name, 'worker-gone')
    assert.equal(gone.liveness.verdict, 'gone')
    assert.equal(gone.details?.liveness?.verdict, 'gone')
    assert.match(gone.details?.liveness?.reason, /reports this agent inactive/)
    assert.match(gone.reason, /liveness is gone/)
    assert.equal(gone.retired, true, 'a catalog-gone row is retired in the same call')
    assert.equal(gone.details?.retired, true)
    assert.match(gone.nextAction, /roster row was retired/)
    const afterGone = await tower.load()
    assert.equal(
      afterGone.roster.find((row) => row.agentId === 'agent-gone').state,
      'retired',
      '#319: gone means it — the row is retired, not left active',
    )
  } finally {
    removeTemp(root)
  }
})

test('#287 reconciliation: a last-worker death blocks the mission, another live worker keeps it', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reconcile-liveness-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Last worker died', scope: ['src/**'] }, { title: 'Still staffed', scope: ['src/**'] }] })
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M2', status: 'active' })
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-m1', role: 'worker', agentId: 'agent-m1', parentSessionId: 'tower-parent', cwd: null, branch: null })
    await tower.recordSpawn({ missionId: 'M2', name: 'worker-a', role: 'worker', agentId: 'agent-a', parentSessionId: 'tower-parent', cwd: null, branch: null })
    const { beginAttempt } = await import('../app/attempts.js')
    const deadM1 = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1', agentId: 'agent-m1' })
    await beginAttempt(tower, { missionId: 'M2', rosterName: 'worker-a', agentId: 'agent-a' })

    // A second live worker on M2, aged past `staleMs` like the rest of the row.
    const aged = await tower.load()
    const agedAt = Date.now() - 10 * 60_000
    for (const row of aged.roster) row.spawnedAt = agedAt
    aged.roster.push({
      name: 'worker-b',
      role: 'worker',
      missionId: 'M2',
      agentId: 'agent-b',
      parentSessionId: 'tower-parent',
      state: 'active',
      spawnedAt: agedAt,
    })
    fs.writeFileSync(tower.paths.state, JSON.stringify(aged, null, 2))

    const swept = await tower.sweepRoster({
      staleMs: 30_000,
      authoritative: true,
      activity: { 'agent-b': 'running' },
    })
    assert.ok(swept.resolved.includes(deadM1.attemptId), 'the open attempt is resolved by the sweep')

    const state = await tower.load()
    const m1 = state.missions.find((mission) => mission.id === 'M1')
    assert.equal(m1.status, 'blocked', 'the last worker death blocks the mission')
    assert.equal(m1.blockers.length, 1)
    const text = m1.blockers[0]
    assert.match(text, /worker-died/)
    assert.match(text, new RegExp(deadM1.attemptId), 'the blocker names the attempt')
    assert.match(text, /crash/, 'the blocker names the cause')
    assert.match(text, /spawn a replacement/, 'the blocker names the first remedy')
    assert.match(text, /clear_blockers:true/, 'the blocker names the manual remedy')

    const m2 = state.missions.find((mission) => mission.id === 'M2')
    assert.equal(m2.status, 'active', 'a mission with another live worker is untouched')
    assert.deepEqual(m2.blockers ?? [], [])

    // Exactly one watchdog activity row for the mission movement.
    const rows = fs
      .readFileSync(tower.paths.activity, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.type === 'watchdog' && entry.missionId === 'M1' && /blocked: worker-died/.test(entry.text))
    assert.equal(rows.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('#287/R248: a recorded replacement clears the worker-died blocker and can complete', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reconcile-replacement-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx({ subagents: fakeSubagents() })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const tower = await Tower.open(repo)
    await tower.plan({ missions: [{ title: 'Replace the dead worker', scope: ['src/**'], tasks: ['work'] }] })
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'tower-parent',
      cwd: null,
      branch: null,
    })
    const { beginAttempt } = await import('../app/attempts.js')
    await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1', agentId: 'agent-m1' })

    // Simulate the watchdog proving the child's turn ended: age the row past
    // `spawn.staleMs` so an authoritative sweep with no activity marks it stale
    // and closes the open attempt as a crash.
    const before = await tower.load()
    const agedAt = Date.now() - 10 * 60_000
    for (const row of before.roster) row.spawnedAt = agedAt
    fs.writeFileSync(tower.paths.state, JSON.stringify(before, null, 2))
    const swept = await tower.sweepRoster({ staleMs: 30_000, authoritative: true, activity: {} })
    assert.ok(swept.resolved.length >= 1, 'the sweep resolves the started attempt')
    const blocked = await tower.load()
    const blockedMission = blocked.missions.find((mission) => mission.id === 'M1')
    assert.equal(blockedMission.status, 'blocked')
    assert.match(blockedMission.blockers[0], /worker-died/)

    // Recording a replacement is the advertised remedy: the same state write
    // clears the blocker and resolves the status back to `active`.
    const replacement = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    const resumed = await tower.load()
    const resumedMission = resumed.missions.find((mission) => mission.id === 'M1')
    assert.equal(resumedMission.status, 'active', 'the replacement clears the blocker')
    assert.deepEqual(resumedMission.blockers, [])
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    assert.ok(
      activity.some((line) => line.text.includes('worker-died cleared: replacement') && line.text.includes(replacement.name)),
      'the clear names the replacement',
    )

    const preflight = await call(tools, 'tower_inspect', { view: 'preflight', repoRoot: repo, missionId: 'M1' })
    assert.ok(!JSON.stringify(preflight).includes('worker-died'), 'preflight has no worker-died blocker')

    // The replacement can now finish the mission it replaced the worker on.
    fs.mkdirSync(path.join(replacement.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(replacement.worktree.path, 'src', 'done.txt'), 'done\n')
    git(replacement.worktree.path, ['add', '-A'])
    git(replacement.worktree.path, ['commit', '-m', 'M1 replacement work'])
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'work' })
    const completed = await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId: 'M1', report: 'replacement finished' },
      { agent: { id: replacement.agentId } },
    )
    assert.equal(completed.mission.status, 'completed')
  } finally {
    removeTemp(root)
  }
})

test('#287/#244: the ordinary report ending never blocks the mission it reports', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reconcile-report-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Reporting worker', scope: ['src/**'] }] })
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'tower-parent',
      cwd: null,
      branch: null,
    })
    const { beginAttempt } = await import('../app/attempts.js')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1', agentId: 'agent-m1' })

    // The catalog answered and the child's turn has ended: the attempt closes as
    // `report` (the child reported back), which is bookkeeping, not a death. The
    // mission must stay active so the worker can still call tower_complete.
    const swept = await tower.sweepRoster({
      staleMs: 30_000,
      authoritative: true,
      activity: { 'agent-m1': 'inactive' },
    })
    assert.deepEqual(swept.idled, ['worker-m1'], 'the idle turn is recorded')
    assert.ok(swept.resolved.includes(started.attemptId), 'the idle turn closes its attempt')
    const state = await tower.load()
    const attempt = state.attempts.find((entry) => entry.attemptId === started.attemptId)
    assert.equal(attempt.cause, 'report')
    const m1 = state.missions.find((mission) => mission.id === 'M1')
    assert.equal(m1.status, 'active', 'a report ending does not block the mission')
    assert.deepEqual(m1.blockers ?? [], [])
  } finally {
    removeTemp(root)
  }
})

// #290: change-kind tools answer with a compact summary by default; `full:true`
// restores the body they returned before the split. These four tests pin the
// rule for tower_mission, tower_spawn, tower_merge and tower_teardown, and the
// actor-shape test below pins #292 at the app/lifecycle seam where the actor is
// consumed (the tool contract deliberately does not declare `actor`).
test('#290 tower_mission defaults to a sub-2 KB summary; full:true returns the 26-task body', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-summary-tool-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx({ subagents: fakeSubagents() })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const tasks = Array.from({ length: 26 }, (_, index) => `task ${index + 1}`)
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Summary budget', scope: ['src/**'], tasks }],
    })
    const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    const wt = spawned.worktree.path
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'out.txt'), 'summary\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 summary body'])
    for (const task of tasks) {
      await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: task })
    }
    const report = 'R'.repeat(7000)
    await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId: 'M1', report },
      { agent: { id: spawned.agentId } },
    )

    const summary = await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', note: 'after completion' })
    assert.equal(summary.mission.id, 'M1')
    assert.deepEqual(summary.changed, ['note'])
    assert.equal(Object.hasOwn(summary.mission, 'completionReport'), false, 'no report body in the default reply')
    assert.equal(Array.isArray(summary.mission.tasks), false, 'task entries stay behind full:true')
    assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 2048, 'the default reply must stay under 2 KB')

    const body = await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', note: 'second note', full: true })
    assert.equal(body.mission.tasks.length, 26)
    assert.equal(body.mission.completionReport.report.length, 7000)
    assert.ok(Buffer.byteLength(JSON.stringify(body)) > 7000, 'full:true carries the body')

    const tower = await Tower.open(repo)
    const appResult = await tower.mission({ id: 'M1', note: 'app-level note' })
    assert.deepEqual(Object.keys(body.mission).sort(), Object.keys(appResult.mission).sort())

    // #F161 (N251.4): the note path alone would not catch a status-only
    // regression that returned the body again, so pin that change kind too.
    const statusOnly = await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', status: 'active' })
    assert.deepEqual(statusOnly.changed, ['status'])
    assert.equal(Object.hasOwn(statusOnly.mission, 'completionReport'), false, 'no report body on a status change')
    assert.equal(Array.isArray(statusOnly.mission.tasks), false, 'task entries stay behind full:true')
    assert.ok(Buffer.byteLength(JSON.stringify(statusOnly)) < 2048, 'a status-only reply must stay under 2 KB')
  } finally {
    removeTemp(root)
  }
})

test('#290 tower_teardown returns counts and one-line decisions by default', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-teardown-summary-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx({ subagents: fakeSubagents() })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: ['a', 'b', 'c'].map((leaf) => ({ title: `Summary ${leaf}`, scope: [`src/${leaf}/**`], tasks: ['work'] })),
    })
    /** @type {string[]} */
    const worktrees = []
    for (const id of ['M1', 'M2', 'M3']) {
      const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: id, role: 'worker' })
      worktrees.push(spawned.worktree.path)
    }
    await call(tools, 'tower_mission', {
      repoRoot: repo,
      ids: ['M1', 'M2', 'M3'],
      status: 'abandoned',
      note: 'summary teardown',
    })

    const summary = await call(tools, 'tower_teardown', { repoRoot: repo, dry_run: true })
    assert.equal(summary.counts.decisions, 3)
    assert.equal(summary.decisions.length, 3)
    for (const line of summary.decisions) {
      for (const key of Object.keys(line)) {
        assert.ok(
          ['missionId', 'action', 'reason', 'branch', 'repaired'].includes(key),
          `the decision one-liner must not carry ${key}`,
        )
      }
    }
    const serialized = JSON.stringify(summary)
    assert.equal(serialized.includes('"path"'), false, 'no checkout path key in the summary')
    for (const worktree of worktrees) {
      assert.equal(serialized.includes(JSON.stringify(worktree).slice(1, -1)), false, 'no checkout path value')
    }

    const full = await call(tools, 'tower_teardown', { repoRoot: repo, dry_run: true, full: true })
    assert.equal(full.decisions.length, 3)
    assert.equal(Object.hasOwn(full, 'counts'), false, 'full:true is the raw result, without the summary counts')

    // The sweep's decisions carry their checkout path; the summary drops it and
    // full:true is the only mode that hands the object back verbatim.
    const sweep = await call(tools, 'tower_teardown', { repoRoot: repo, dry_run: true, orphans: true })
    assert.equal(sweep.orphanWorktrees.decisions.length, 4, 'main checkout + three recorded worktrees')
    assert.equal(JSON.stringify(sweep).includes('"path"'), false, 'the orphan summary also drops paths')
    const sweepFull = await call(tools, 'tower_teardown', { repoRoot: repo, dry_run: true, orphans: true, full: true })
    assert.equal(sweepFull.orphanWorktrees.decisions.length, 4)
    assert.ok(
      sweepFull.orphanWorktrees.decisions.some((decision) => typeof decision.path === 'string'),
      'full:true keeps the decision objects',
    )
  } finally {
    removeTemp(root)
  }
})

test('#290 tower_spawn defaults to the placement summary and full:true adds the report fields', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-spawn-summary-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx({ subagents: fakeSubagents() })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Summary one', scope: ['src/one/**'], tasks: ['work'] },
        { title: 'Summary two', scope: ['src/two/**'], tasks: ['work'] },
      ],
    })
    const summary = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    assert.equal(summary.missionId, 'M1')
    assert.equal(summary.activation.childId, summary.agentId)
    assert.equal(summary.rosterEntry.name, summary.name)
    assert.equal(Object.hasOwn(summary, 'maxDepth'), false, 'report-only fields stay behind full:true')

    const full = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M2', role: 'worker', full: true })
    assert.equal(full.missionId, 'M2')
    assert.equal(typeof full.maxDepth, 'number')
    assert.equal(full.activation.childId, full.agentId)
    assert.equal(full.rosterEntry.name, full.name)
  } finally {
    removeTemp(root)
  }
})

test('#290 tower_merge keeps its commit facts in both modes and full:true adds the mission record', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-merge-summary-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  const { tools } = makeCtx({ subagents: fakeSubagents() })
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Merge summary', scope: ['src/**'], tasks: ['work'] }],
    })
    const worker = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
    const wt = worker.worktree.path
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'out.txt'), 'merge\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 merge body'])
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'work' })
    await call(tools, 'tower_complete', { repoRoot: repo, missionId: 'M1', report: 'done' }, { agent: { id: worker.agentId } })
    const reviewer = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'reviewer' })
    await call(
      tools,
      'tower_review',
      {
        repoRoot: repo,
        missionId: 'M1',
        status: 'clean',
        merge: 'merge',
        findings: [],
        decision: 'summary walk verified',
      },
      { agent: { id: reviewer.agentId } },
    )

    const merged = await call(tools, 'tower_merge', { repoRoot: repo, missionId: 'M1' })
    assert.equal(merged.ok, true)
    for (const key of ['mergedCommit', 'baseTip', 'branchTip']) {
      assert.match(merged[key], /^[0-9a-f]{40}$/, `${key} is a commit SHA in the default reply`)
    }
    assert.equal(Object.hasOwn(merged, 'mission'), false, 'the default merge adds no mission body')

    const full = await call(tools, 'tower_merge', { repoRoot: repo, missionId: 'M1', full: true })
    assert.equal(full.ok, true)
    assert.equal(full.mission.id, 'M1')
    assert.equal(full.merged.mergedCommit, merged.mergedCommit)
  } finally {
    removeTemp(root)
  }
})

test('#292 actor strings normalize at the lifecycle seam; a real mismatch stays not-authorized', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-actor-shape-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  initRepo(repo)
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Actor shape', scope: ['src/**'], tasks: ['work'] }] })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'tower-parent',
      cwd: null,
      branch: null,
    })

    const byString = await tower.mission({ id: 'M1', note: 'string actor', actor: 'tower' })
    assert.equal(byString.mission.notes.length, 1)
    const byObject = await tower.mission({ id: 'M1', note: 'object actor', actor: { name: 'tower', role: 'tower' } })
    assert.equal(byObject.mission.notes.length, 2)
    const omitted = await tower.mission({ id: 'M1', note: 'omitted actor' })
    assert.equal(omitted.mission.notes.length, 3)

    const revision = (await tower.load()).revision
    await assert.rejects(
      () => tower.mission({ id: 'M1', note: 'bad actor', actor: 'nope' }),
      (error) => error.code === 'invalid-argument' && error.message.includes('{name, role}'),
    )
    assert.equal((await tower.load()).revision, revision, 'a bad actor shape writes no state')
    await assert.rejects(
      () => tower.mission({ id: 'M1', task_add: ['nope'], actor: { name: 'worker-other', role: 'worker' } }),
      (error) => error.code === 'not-authorized',
    )
  } finally {
    removeTemp(root)
  }
})

