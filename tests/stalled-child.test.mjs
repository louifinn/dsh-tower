import './helpers/ptc-stub.mjs'
// #309: a live child that yields nothing must be visible.
//
// Retro evidence: the first worker-m220 ran 75 minutes with zero edits and a
// 743 KB session; the only detection path was a manual `git status` in its
// worktree, and `tower_inspect` view:"roster" kept saying `running`. These tests
// drive the real watchdog tick, the real sampler and the roster view against a
// temporary Git repository:
//
// 1. an activation that takes turns but produces nothing is `stalled` after the
//    window, with `edits: 0, commits: 0` and exactly one activity row — and the
//    status dashboard's ordinary activity tail shows it;
// 2. write -> idle past the window -> write again yields exactly two
//    transitions, and a row that is writing is never stalled;
// 3. facts that cannot be sampled (git fails) never render `stalled: true`, and
//    the unknown sample neither enters nor leaves the verdict;
// 4. a resumed activation does not inherit the previous turn's facts or spawn
//    time;
// 5. the sampler reads the worktree and git only — never a session file — and
//    its two git reads carry the 2 s bound.
//
// Run with: node --test tests/stalled-child.test.mjs
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { status } from '../app/read.js'
import { reconcileWokenTurn } from '../app/spawn.js'
import { watchdogTick } from '../host/tool-capabilities.js'
import {
  PROGRESS_GIT_TIMEOUT_MS,
  STALLED_WINDOW_MS,
  recordRosterProgress,
  sampleRosterProgress,
} from '../host/tool-progress.js'
import { runRosterView } from '../tools/views/roster.js'
import { rosterStallVerdict } from '../domain/collab/roster.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'

const MINUTE = 60_000
/** The watchdog's spawn.staleMs in these tests; the stalled window is the module constant. */
const STALE_MS = 30_000

/** @type {string[]} */
const roots = []

afterEach(() => {
  while (roots.length > 0) removeTemp(roots.pop())
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

/** A real repository with a real Tower and one live worker row whose checkout is the repo. */
async function seeded({ ageMs = 0 } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-stalled-'))
  roots.push(root)
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: [{ title: 'stalled child', scope: ['src/**'] }] })
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-m1',
    role: 'worker',
    agentId: 'agent-live',
    parentSessionId: 'tower-agent',
    cwd: repo,
    branch: null,
  })
  if (ageMs > 0) {
    const now = Date.now()
    await mutateRow(tower, (row) => {
      row.spawnedAt = now - ageMs
    })
  }
  return { root, repo, tower }
}

/** The watchdog and the roster view only ask `subagents.listDescendants`. */
function fakeCtx(listDescendants) {
  const list = typeof listDescendants === 'function' ? listDescendants : async () => listDescendants
  return { get: (name) => (name === 'subagents' ? { listDescendants: list } : undefined) }
}

const present = () => fakeCtx([{ id: 'agent-live', activity: 'running' }])

async function rosterRow(tower) {
  const state = await tower.load()
  const row = (state.roster ?? []).find((entry) => entry.agentId === 'agent-live')
  assert.ok(row, 'roster row agent-live must exist')
  return row
}

/** Rewrite the persisted roster the way a previous process would have. */
async function mutateRow(tower, mutate) {
  const state = await tower.load()
  const row = (state.roster ?? []).find((entry) => entry.agentId === 'agent-live')
  assert.ok(row, 'roster row agent-live must exist')
  mutate(row, state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
  return state
}

/** The rows of the activity log, newest last. */
function activityRows(tower) {
  if (!fs.existsSync(tower.paths.activity)) return []
  return fs
    .readFileSync(tower.paths.activity, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
}

function transitionTexts(tower) {
  return activityRows(tower)
    .map((row) => (typeof row.text === 'string' ? row.text : ''))
    .filter((text) => text.startsWith('stalled ') || text.startsWith('recovered '))
}

/** The real roster view over the real tower (its catalog says the child is running). */
async function rosterView(tower, repo) {
  return runRosterView(fakeCtx([{ id: 'agent-live', activity: 'running' }]), { [RESOLVED_REPO_ROOT]: repo }, {}, {
    openTower: async () => tower,
  })
}

test('#309 an empty activation is stalled after the window with the numbers and one row', async () => {
  const { repo, tower } = await seeded({ ageMs: 25 * MINUTE })
  const stale = STALE_MS

  const first = await watchdogTick(present(), tower, stale)
  assert.equal(first.skipped, undefined)
  assert.equal(first.progress?.recorded, true)
  assert.deepEqual(first.progress.entered.map((item) => item.name), ['worker-m1'])

  const row = await rosterRow(tower)
  assert.equal(row.edits, 0)
  assert.equal(row.commits, 0)
  assert.equal(row.lastWriteAt, undefined, 'nothing was ever written, so there is no last write')
  assert.equal(row.lastEventAt, row.spawnedAt, 'a catalog sighting is not an event')
  assert.equal(row.stalled, true)
  assert.ok(Number.isFinite(row.stalledAt), 'the recorded transition is stamped')

  const view = await rosterView(tower, repo)
  const shown = view.roster[0]
  assert.equal(shown.stalled, true)
  assert.equal(shown.progress.edits, 0)
  assert.equal(shown.progress.commits, 0)
  assert.equal(shown.progress.lastWrite, 'never')
  assert.match(shown.progress.summary, /^edits: 0, commits: 0, last write: never, last event: 2[56] min ago$/)
  assert.equal(shown.stalledReason, undefined, 'a known verdict never explains itself as unknown')

  // tower_status needs no special read: the transition rides the ordinary
  // bounded activity tail the dashboard already renders.
  const dashboard = await status(tower)
  const lines = dashboard.activity.filter(
    (entry) => typeof entry.text === 'string' && entry.text.startsWith('stalled worker-m1: '),
  )
  assert.equal(lines.length, 1)
  assert.match(lines[0].text, /^stalled worker-m1: edits: 0, commits: 0, last write: never, last event: 2[56] min ago$/)

  // A later tick with the same facts and the same verdict writes nothing.
  const stalledAt = row.stalledAt
  const second = await watchdogTick(present(), tower, stale)
  assert.equal(second.progress?.recorded, false)
  assert.equal(transitionTexts(tower).length, 1, 'exactly one row per transition, never one per tick')
  assert.equal((await rosterRow(tower)).stalledAt, stalledAt)
})

test('#309 write, idle past the window, write again: exactly two transitions and never stalled while writing', async () => {
  const { repo, tower } = await seeded({ ageMs: 2 * MINUTE })
  const t0 = Date.now()

  const clean = await recordRosterProgress(tower, { now: t0 })
  assert.equal(clean.recorded, true)
  let row = await rosterRow(tower)
  assert.equal(row.edits, 0)
  assert.equal(row.commits, 0)
  assert.equal(row.stalled, undefined, 'a fresh activation is inside the window')

  // The child writes: the sampler sees the new entry and a fresh mtime. Both
  // files sit at the repository root so each is its own porcelain entry (a
  // wholly untracked directory is one entry, whatever it holds).
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n')
  const writing = await recordRosterProgress(tower, { now: t0 + 2 * MINUTE })
  assert.equal(writing.recorded, true)
  row = await rosterRow(tower)
  assert.equal(row.edits, 1)
  assert.equal(row.stalled, undefined, 'a child that is writing is never stalled')
  assert.ok(row.lastEventAt >= t0 + 2 * MINUTE, 'observed work is an event')
  assert.equal((await rosterView(tower, repo)).roster[0].stalled, false)

  // Idle for longer than the window: the row enters the verdict once.
  const idle = await recordRosterProgress(tower, { now: t0 + 30 * MINUTE })
  assert.equal(idle.recorded, true)
  assert.deepEqual(idle.entered.map((item) => item.name), ['worker-m1'])
  row = await rosterRow(tower)
  assert.equal(row.stalled, true)
  assert.equal(row.edits, 1)
  assert.equal(row.commits, 0)

  // Another write ends it: one `recovered` row, never `stalled` again.
  fs.writeFileSync(path.join(repo, 'b.txt'), 'two\n')
  const again = await recordRosterProgress(tower, { now: t0 + 31 * MINUTE })
  assert.equal(again.recorded, true)
  assert.deepEqual(again.recovered.map((item) => item.name), ['worker-m1'])
  row = await rosterRow(tower)
  assert.equal(row.stalled, undefined)
  assert.equal(row.stalledAt, undefined)
  assert.equal(row.edits, 2)

  const texts = transitionTexts(tower)
  assert.equal(texts.length, 2, 'one stalled row and one recovered row')
  assert.match(texts[0], /^stalled worker-m1: edits: 1, commits: 0, last write: \d+ min ago, last event: \d+ min ago$/)
  assert.match(texts[1], /^recovered worker-m1: edits: 2, commits: 0, last write: \d+ min ago, last event: /)
  const view = await rosterView(tower, repo)
  assert.equal(view.roster[0].stalled, false)
  assert.equal(view.roster[0].progress.edits, 2)
})

test('#309 unknown facts are never stalled and neither enter nor leave the verdict', async () => {
  const { repo, tower } = await seeded({ ageMs: 25 * MINUTE })
  const now = Date.now()
  const unknown = async () =>
    new Map([['agent-live', { known: false, at: now, reason: 'git status failed: boom' }]])

  const first = await recordRosterProgress(tower, { now, sampler: unknown })
  assert.equal(first.recorded, true)
  assert.deepEqual(first.entered, [], 'an unreadable worktree is not evidence of a stall')
  let row = await rosterRow(tower)
  assert.equal(row.progressUnknown, 'git status failed: boom')
  assert.equal(row.stalled, undefined)
  assert.equal(row.edits, undefined, 'a failed sample never asserts zero')

  const view = await rosterView(tower, repo)
  assert.equal(view.roster[0].stalled, false)
  assert.equal(view.roster[0].progress, undefined)
  assert.equal(view.roster[0].stalledReason, 'facts unknown: git status failed: boom')
  assert.deepEqual(transitionTexts(tower), [])

  // A sampler that throws is reported, not turned into a verdict or a crash.
  const broken = await recordRosterProgress(tower, {
    now,
    sampler: async () => {
      throw new Error('kaboom')
    },
  })
  assert.equal(broken.recorded, false)
  assert.match(broken.failed, /kaboom/)
  assert.deepEqual(transitionTexts(tower), [])

  // A later readable sample resumes the same transition: exactly one row, and
  // the unknown phase left no residue.
  const good = async () => new Map([['agent-live', { known: true, at: now + 21 * MINUTE, edits: 0, commits: 0, lastWriteAt: null }]])
  const second = await recordRosterProgress(tower, { now: now + 21 * MINUTE, sampler: good })
  assert.deepEqual(second.entered.map((item) => item.name), ['worker-m1'])
  row = await rosterRow(tower)
  assert.equal(row.progressUnknown, undefined)
  assert.equal(row.stalled, true)
  assert.equal(transitionTexts(tower).length, 1)
})

test('#309 a resumed activation does not inherit the previous spawn time or facts', async () => {
  const { repo, tower } = await seeded()
  // #309 R272 F2: a commit made before the wake belongs to the previous
  // activation. If the sampler keeps counting from the spawn tip, the resumed
  // turn reports it as its own work and the stall is postponed by a tick.
  fs.writeFileSync(path.join(repo, 'before-wake.txt'), 'previous activation\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'before the wake'])
  const old = Date.now() - 40 * MINUTE
  await mutateRow(tower, (row) => {
    row.state = 'inactive'
    row.spawnedAt = old
    row.lastEventAt = old
    row.lastWriteAt = old
    row.edits = 5
    row.commits = 3
    row.stalled = true
    row.stalledAt = old
  })

  const woken = await reconcileWokenTurn(tower, { agentId: 'agent-live' })
  assert.ok(woken.spawnedAt > old, 'the wake starts a new activation')
  assert.equal(woken.edits, undefined)
  assert.equal(woken.commits, undefined)
  assert.equal(woken.lastWriteAt, undefined)
  assert.equal(woken.lastEventAt, undefined)
  assert.equal(woken.stalled, undefined)
  assert.equal(woken.stalledAt, undefined)

  assert.equal(woken.progressBase, null, 'a wake leaves no base for the new activation')

  const sampled = await recordRosterProgress(tower, { now: Date.now() })
  assert.equal(sampled.recorded, true)
  let row = await rosterRow(tower)
  assert.equal(row.edits, 0)
  assert.equal(row.commits, 0, 'the pre-wake commit belongs to the previous activation')
  assert.equal(row.stalled, undefined)
  assert.equal(row.lastEventAt, row.spawnedAt)
  assert.equal(row.progressBase, git(repo, ['rev-parse', 'HEAD']), 'the first sample pins the new base')
  assert.equal((await rosterView(tower, repo)).roster[0].stalled, false)

  // Work produced after the wake is counted from the pinned base.
  fs.writeFileSync(path.join(repo, 'after-wake.txt'), 'this activation\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'after the wake'])
  await recordRosterProgress(tower, { now: Date.now() + 1000 })
  row = await rosterRow(tower)
  assert.equal(row.commits, 1, 'commits after the wake are the activation\'s own work')
})

test('#309 a reviewer row is never sampled and never reads as stalled', async () => {
  const worktree = path.resolve('X:/review-checkout')
  const fakeTower = {
    deps: {
      vcs: {
        async worktreeChanges() {
          return []
        },
      },
      store: {
        async stat() {
          return { mtimeMs: 0, isDirectory: () => true }
        },
      },
    },
    async tryGit() {
      return '0'
    },
  }
  const reviewer = {
    name: 'reviewer-m1',
    agentId: 'agent-review',
    role: 'reviewer',
    state: 'active',
    missionId: 'M1',
    spawnedAt: 1,
    lastEventAt: 1,
  }
  const mission = { id: 'M1', kind: 'build', worktree: { path: worktree, baseCommit: 'base-sha' } }
  const samples = await sampleRosterProgress(fakeTower, [reviewer], { now: 40 * MINUTE, missions: [mission] })
  assert.equal(samples.size, 0, 'a no-shell review checkout produces no progress facts')
  const verdict = rosterStallVerdict(reviewer, { now: 40 * MINUTE, windowMs: STALLED_WINDOW_MS })
  assert.equal(verdict.live, true)
  assert.equal(verdict.stalled, false, 'an unsampled read-only row is never stalled')
  assert.equal(verdict.reason, 'no-sample')
})

test('#309 a row that stopped being live cannot stay stalled', async () => {
  const { tower } = await seeded({ ageMs: 25 * MINUTE })
  await watchdogTick(present(), tower, STALE_MS)
  assert.equal((await rosterRow(tower)).stalled, true)
  assert.equal(transitionTexts(tower).length, 1)

  // The row leaves the live set (a catalogue ending, a retire, a takeover). The
  // persisted verdict must not survive it: the next recorder pass clears it
  // without inventing a recovery row for an agent that is no longer running.
  const swept = await tower.sweepRoster({
    staleMs: STALE_MS,
    activity: { 'agent-live': 'inactive' },
    authoritative: true,
  })
  assert.deepEqual(swept.idled, ['worker-m1'], 'the authoritative catalogue retires the row')
  const row = await rosterRow(tower)
  assert.equal(row.state, 'inactive')
  assert.equal(row.stalled, undefined, 'a dead row carries no stall verdict')
  assert.equal(row.stalledAt, undefined)
  assert.equal(transitionTexts(tower).length, 1, 'no recovery row for a row that never recovered')
})

test('#309 the sampler reads the worktree and git only, with bounded reads', async () => {
  assert.equal(STALLED_WINDOW_MS, 20 * MINUTE)
  assert.equal(PROGRESS_GIT_TIMEOUT_MS, 2_000)
  const worktree = path.resolve('X:/stalled-worktree')
  const statted = []
  const gits = []
  const calls = { worktreeChanges: [] }
  /** A tower-shaped object with only the ports the sampler may use. */
  const fakeTower = {
    deps: {
      vcs: {
        async worktreeChanges(cwd, options) {
          calls.worktreeChanges.push({ cwd, options })
          return [
            { status: 'M', path: 'src/a.txt' },
            { status: 'M', path: 'src/b.txt' },
          ]
        },
      },
      store: {
        async stat(target) {
          statted.push(target)
          return { mtimeMs: target === worktree ? 0 : 12_345, isDirectory: () => true }
        },
      },
    },
    async tryGit(cwd, args, options) {
      gits.push({ cwd, args, options })
      return '2'
    },
  }
  const row = { name: 'worker-m1', agentId: 'agent-live', state: 'active', missionId: 'M1', spawnedAt: 1, spawnTip: 'base-sha' }
  const mission = { id: 'M1', worktree: { path: worktree, baseCommit: 'base-sha' } }
  const samples = await sampleRosterProgress(fakeTower, [row], { now: 2, missions: [mission] })
  const sample = samples.get('agent-live')
  assert.deepEqual(sample, { known: true, at: 2, base: 'base-sha', edits: 2, commits: 2, lastWriteAt: 12_345 })

  assert.equal(calls.worktreeChanges.length, 1)
  assert.equal(calls.worktreeChanges[0].cwd, worktree)
  assert.equal(calls.worktreeChanges[0].options.timeoutMs, PROGRESS_GIT_TIMEOUT_MS)
  assert.equal(gits.length, 1)
  assert.deepEqual(gits[0].args, ['rev-list', '--count', 'base-sha..HEAD'])
  assert.equal(gits[0].options.timeoutMs, PROGRESS_GIT_TIMEOUT_MS)
  const touched = [...statted, ...gits.map((call) => call.cwd)]
  for (const target of touched) {
    const resolved = path.resolve(target)
    assert.ok(
      resolved === worktree || resolved.startsWith(`${worktree}${path.sep}`),
      `the sampler only reads the worktree, not ${target}`,
    )
    assert.doesNotMatch(resolved, /session|transcript|\.jsonl/i)
  }

  // A git failure is unknown, never zero.
  const failing = {
    ...fakeTower,
    deps: {
      vcs: {
        async worktreeChanges() {
          throw new Error('git status failed: boom')
        },
      },
      store: fakeTower.deps.store,
    },
  }
  const unknown = await sampleRosterProgress(failing, [row], { now: 2, missions: [mission] })
  assert.equal(unknown.get('agent-live').known, false)
  assert.match(unknown.get('agent-live').reason, /git status failed: boom/)

  // A missing worktree records nothing at all (the row is not rewritten).
  const missing = {
    ...fakeTower,
    deps: { vcs: fakeTower.deps.vcs, store: { async stat() { throw new Error('ENOENT') } } },
  }
  const none = await sampleRosterProgress(missing, [row], { now: 2, missions: [mission] })
  assert.equal(none.size, 0)

  // A survey row is never sampled: it reads the shared checkout or a detached
  // sandbox, whose dirt and commits belong to other missions, and a write-based
  // verdict would flag every long read-only survey.
  const beforeSurvey = calls.worktreeChanges.length
  const survey = await sampleRosterProgress(fakeTower, [row], {
    now: 2,
    missions: [{ id: 'M1', kind: 'survey', worktree: null }],
  })
  assert.equal(survey.size, 0)
  assert.equal(calls.worktreeChanges.length, beforeSurvey)
})

test('#309 the verdict is pure: not live, no window and no sample are never stalled', () => {
  const now = 25 * MINUTE
  assert.equal(
    rosterStallVerdict({ state: 'inactive', spawnedAt: 1 }, { now, windowMs: STALLED_WINDOW_MS }).stalled,
    false,
  )
  assert.equal(
    rosterStallVerdict({ state: 'active', spawnedAt: 1, edits: 0, commits: 0 }, { now, windowMs: 0 }).reason,
    'window-disabled',
  )
  assert.equal(
    rosterStallVerdict({ state: 'active', spawnedAt: 1 }, { now, windowMs: STALLED_WINDOW_MS }).reason,
    'no-sample',
  )
  const unknown = rosterStallVerdict(
    { state: 'active', spawnedAt: 1, edits: 0, commits: 0, progressUnknown: 'git status failed' },
    { now, windowMs: STALLED_WINDOW_MS },
  )
  assert.equal(unknown.stalled, false)
  assert.equal(unknown.reason, 'facts-unknown')
  const stalled = rosterStallVerdict(
    { state: 'active', spawnedAt: 1, lastWriteAt: null, lastEventAt: 1, edits: 0, commits: 0 },
    { now, windowMs: STALLED_WINDOW_MS },
  )
  assert.equal(stalled.stalled, true)
  assert.equal(stalled.reason, 'no-progress')
})
