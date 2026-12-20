import './helpers/ptc-stub.mjs'
// tower_status: paged mission lists, full mission detail, markdown board,
// includeGate digests and the MISSIONS.md artifact written by mutations.
// Run with: node --test tests/status.test.mjs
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
import { boardMarkdown } from '../domain/report.js'
import { parseNumstat } from '../domain/read/views.js'
import { validateJsonSchema } from './schema-validator.mjs'
import { sweepArchive } from '../app/archive.js'
import { validateState } from '../domain/state.js'
import { writeJsonAtomic } from '../adapters/store.js'

const exec = { agent: { id: 'tower-status' } }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-status-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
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

function makeCtx() {
  // #133: status fixtures read MISSIONS.md, so the board row must be mounted.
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
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  return { ctx, tools }
}

afterEach(() => {
  __testResetComponentRegistry()
})

async function call(tools, name, args, execOverride = exec) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  const value = await tool.execute(args, execOverride)
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], `${name}: ${violations.join('; ')}`)
  return value
}

test('pagination: total/offset/limit/nextOffset page the mission list deterministically', async () => {
  const { root, repo } = seedRepo()
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Page one', scope: ['a/**'] },
        { title: 'Page two', scope: ['b/**'] },
        { title: 'Page three', scope: ['c/**'] },
      ],
    })
    assert.deepEqual(planned.missions.map((mission) => mission.id), ['M1', 'M2', 'M3'])

    const all = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assert.equal(all.total, 3)
    assert.equal(all.offset, 0)
    assert.equal(all.missions.length, 3)
    assert.equal(all.nextOffset, null)
    assert.equal(all.missions[0].id, 'M1')
    assert.equal(path.resolve(all.boardPath), path.resolve(path.join(all.commonDir, 'dsh-tower', 'MISSIONS.md')))

    const first = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, limit: 2 })
    assert.equal(first.total, 3)
    assert.equal(first.missions.length, 2)
    assert.equal(first.nextOffset, 2)
    assert.deepEqual(first.missions.map((mission) => mission.id), ['M1', 'M2'])

    const second = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, offset: 2, limit: 2 })
    assert.equal(second.missions.length, 1)
    assert.equal(second.nextOffset, null)
    assert.deepEqual(second.missions.map((mission) => mission.id), ['M3'])

    // Past the end is an empty page, never an error.
    const past = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, offset: 5, limit: 2 })
    assert.equal(past.missions.length, 0)
    assert.equal(past.nextOffset, null)

    // limit is clamped to the documented 1..100 range.
    const clamped = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, limit: 1000 })
    assert.equal(clamped.missions.length, 3)

    // format:"markdown" returns the human-readable board in the same value.
    const markdown = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, format: 'markdown' })
    assert.match(markdown.markdown, /^# Tower missions — /)
    assert.ok(markdown.markdown.includes('| Mission | Status | Kind | Title | Owner |'))
    assert.ok(markdown.markdown.includes('| M1 | planned |'))
    assert.ok(markdown.markdown.includes('| M2 | planned |'))

    // Mutations write MISSIONS.md next to state.json.
    const boardFile = all.boardPath
    assert.ok(fs.existsSync(boardFile), `MISSIONS.md must exist at ${boardFile}`)
    const board = fs.readFileSync(boardFile, 'utf8')
    assert.ok(board.includes('| M1 | planned |'))
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', note: 'board update' })
    assert.ok(fs.readFileSync(boardFile, 'utf8').includes('| M1 | planned |'))
  } finally {
    removeTemp(root)
  }
})

// #233: a large state must stay bounded. The page carries at most `limit` rows,
// says how many exist in total, and walks to the end through `nextOffset` — so a
// caller that reads the reply can page without ever touching the whole table.
test('pagination stays bounded on a large state and nextOffset walks to total', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-bounded-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    const planned = await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: Array.from({ length: 25 }, (_unused, index) => ({
        title: `Bounded ${index + 1}`,
        scope: [`area-${index + 1}/**`],
      })),
    })
    assert.equal(planned.missions.length, 25)

    // The default page is bounded: 20 rows of a 25-mission state.
    const first = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assert.equal(first.limit, 20)
    assert.equal(first.total, 25)
    assert.equal(first.offset, 0)
    assert.ok(first.missions.length <= first.limit, `page must not exceed limit, was ${first.missions.length}`)
    assert.equal(first.missions.length, 20)
    assert.equal(first.nextOffset, 20)

    // Walk nextOffset to the end: every page honours the bound, the union is
    // exactly the missions in the declared order, and the last page ends the walk.
    const seen = []
    let cursor = 0
    let pages = 0
    while (cursor !== null) {
      const page = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, offset: cursor, limit: 6 })
      assert.equal(page.limit, 6)
      assert.equal(page.total, 25)
      assert.equal(page.offset, cursor)
      assert.ok(page.missions.length <= 6, `page at ${cursor} returned ${page.missions.length} rows`)
      seen.push(...page.missions.map((mission) => mission.id))
      cursor = page.nextOffset
      pages += 1
      assert.ok(pages <= 10, 'the nextOffset walk must terminate')
    }
    assert.equal(pages, 5)
    assert.equal(seen.length, 25)
    assert.deepEqual(seen, Array.from({ length: 25 }, (_unused, index) => `M${index + 1}`))

    // An oversized request is clamped and echoed back as the effective limit, so
    // the response alone tells the caller how big the page actually was.
    const clamped = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, limit: 500 })
    assert.equal(clamped.limit, 100)
    assert.equal(clamped.missions.length, 25)
    assert.equal(clamped.nextOffset, null)

    // A whole-state read is still impossible: even the largest allowed page is
    // bounded by the documented maximum, never by the size of the state.
    assert.ok(clamped.missions.length <= 100)
  } finally {
    removeTemp(root)
  }
})

test('includeGate: every paged mission carries a preflight-style digest', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-gate-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Gate one', scope: ['a/**'] },
        { title: 'Gate two', scope: ['b/**'] },
      ],
    })
    const paged = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, includeGate: true, limit: 1 })
    assert.equal(paged.missions.length, 1)
    assert.equal(typeof paged.missions[0].gate, 'object')
    assert.equal(paged.missions[0].gate.ok, false)
    const codes = paged.missions[0].gate.blockers.map((blocker) => blocker.code)
    assert.ok(codes.includes('mission-not-completed'), `expected mission-not-completed, saw ${codes.join(',')}`)
    // A digest is a summary, not the full gate object: no worktree/tip fields.
    assert.equal(paged.missions[0].gate.branchTip, undefined)
  } finally {
    removeTemp(root)
  }
})

test('missionId detail returns tasks, notes, reviews, findings, completion report and activity', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-detail-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Detail case', scope: ['src/**'], tasks: ['implement', 'verify'] }],
    })
    const tower = await Tower.open(repo)
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 work'])

    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', status: 'active' })
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', taskDone: 'implement' })
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', taskDone: 'verify' })
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', note: 'ready for review' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-status-worker',
      parentSessionId: 'session-status',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    await call(tools, 'tower_complete', {
      repoRoot: repo,
      missionId: 'M1',
      report: 'detail report',
      checks: [{ name: 'unit tests', command: 'npm test', exitCode: 0, evidence: 'green' }],
    }, { agent: { id: 'agent-status-worker' } })
    const finding = await call(tools, 'tower_finding', {
      repoRoot: repo,
      type: 'improve',
      title: 'detail finding',
      summary: 'status detail fixture',
      details: 'details',
      suggested_fix: 'fix it',
      missionId: 'M1',
    })
    await call(tools, 'tower_review', {
      repoRoot: repo,
      missionId: 'M1',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'detail review',
      checks: ['diff'],
      breakGlassReason: 'status fixture has no independent reviewer',
    })

    const detail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.equal(detail.missionId, 'M1')
    assert.equal(detail.detail.mission.id, 'M1')
    assert.equal(detail.detail.mission.status, 'completed')
    assert.deepEqual(
      detail.detail.mission.tasks.map((task) => [task.text, task.status]),
      [['implement', 'done'], ['verify', 'done']],
    )
    assert.ok(detail.detail.mission.notes.includes('ready for review'))
    assert.ok(detail.detail.mission.notes.some((note) => /review round 1 by tower: clean/.test(note)))
    assert.equal(detail.detail.reviews.length, 1)
    assert.equal(detail.detail.reviews[0].status, 'clean')
    assert.equal(detail.detail.reviews[0].mergeVerdict, 'merge')
    assert.equal(detail.detail.findings.length, 1)
    assert.equal(detail.detail.findings[0].id, finding.id)
    assert.equal(detail.detail.mission.completionReport.report, 'detail report')
    assert.equal(detail.detail.mission.completionReport.checks[0].name, 'unit tests')
    assert.ok(Array.isArray(detail.detail.activity) && detail.detail.activity.length > 0, 'activity must be included')
    assert.ok(detail.detail.activity.some((entry) => entry.type === 'complete'))
    assert.equal(detail.counts.completed, 1)
    assert.equal(detail.reviews, 1)
    assert.equal(detail.findings, 1)

    // Unknown ids still fail with the stable mission code.
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo, missionId: 'M99' }, exec),
      /\[tower:mission-not-found\]/,
    )
  } finally {
    removeTemp(root)
  }
})

test('missionId detail projects at most three turns, newest first, read-only', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-turns-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Turn projection', scope: ['src/**'] }],
    })
    const tower = await Tower.open(repo)
    const state = await tower.load()
    state.turns = [1, 2, 3, 4].map((n) => ({
      id: `turn-${n}`,
      missionId: 'M1',
      agentId: `agent-${n}`,
      rosterName: `worker-${n}`,
      reason: n % 2 === 0 ? 'wake' : 'spawn',
      openedAt: n,
      closedAt: n + 10,
      outcome: 'died',
      tip: null,
      promptedBy: n % 2 === 0 ? `msg-${n}` : null,
    }))
    fs.writeFileSync(tower.paths.state, JSON.stringify(state))

    const detail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.equal(detail.detail.turns.length, 3, 'the detail is bounded to three turns')
    assert.deepEqual(
      detail.detail.turns.map((turn) => turn.id),
      ['turn-4', 'turn-3', 'turn-2'],
      'newest first',
    )
    assert.deepEqual(
      detail.detail.turns.map((turn) => turn.promptedBy),
      ['msg-4', null, 'msg-2'],
    )
    const after = await tower.load()
    assert.equal(after.turns.length, 4, 'the projection is read-only: the ledger was not pruned')
  } finally {
    removeTemp(root)
  }
})

test('projections: fields, sinceRevision and worktree dirty diagnostics are opt-in', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-projections-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Projection one', scope: ['src/**'] },
        { title: 'Projection two', scope: ['lib/**'] },
      ],
    })
    const tower = await Tower.open(repo)
    // An old roster row: it was written before the revision the caller asks
    // about, so `sinceRevision` must keep it out.
    await tower.reserveRoster({
      missionId: 'M2',
      name: 'worker-m2',
      role: 'worker',
      parentSessionId: 'tower-agent',
    })
    const baseline = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const provisioned = await tower.provision({ missionId: 'M1' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-m1',
      parentSessionId: 'tower-agent',
      cwd: provisioned.worktree.path,
      branch: provisioned.worktree.branch,
    })

    // fields projects every mission entry to the requested keys.
    const projected = await call(tools, 'tower_inspect', {
      view: 'status',
      repoRoot: repo,
      fields: ['id', 'status'],
    })
    assert.equal(projected.missions.length, 2)
    for (const mission of projected.missions) {
      assert.deepEqual(Object.keys(mission).sort(), ['id', 'status'])
    }

    // sinceRevision keeps only rows written after that revision: M1 and its
    // worker, not the older M2 reservation or M2 itself.
    const changed = await call(tools, 'tower_inspect', {
      view: 'status',
      repoRoot: repo,
      sinceRevision: baseline.revision,
    })
    assert.deepEqual(changed.missions.map((mission) => mission.id), ['M1'])
    assert.equal(changed.roster, 1)

    // A clean worktree is explicitly false/0; a half-modified one is true/1.
    const clean = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const cleanMission = clean.missions.find((mission) => mission.id === 'M1')
    assert.equal(cleanMission.worktreeDirty, false)
    assert.equal(cleanMission.uncommittedPathCount, 0)
    fs.mkdirSync(path.join(provisioned.worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(provisioned.worktree.path, 'src', 'half.txt'), 'uncommitted\n')
    const dirty = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    const dirtyMission = dirty.missions.find((mission) => mission.id === 'M1')
    assert.equal(dirtyMission.worktreeDirty, true)
    assert.equal(dirtyMission.uncommittedPathCount, 1)
  } finally {
    removeTemp(root)
  }
})

test('sinceRevision boundary: mission writes bump the revision without stamping rows', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-boundary-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Boundary one', scope: ['src/**'] },
        { title: 'Boundary two', scope: ['lib/**'] },
      ],
    })
    const baseline = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    // A note is a real mission write: it bumps `state.revision`, but no row
    // stamp is written. This is the documented boundary `sinceRevision`
    // advertises, not a bug: the mission row must be omitted for a positive
    // value (`missions` is a row list) and returned when the filter is 0.
    // `roster` is a filtered row *count*, not a row list, so it stays 0.
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', note: 'stamped nowhere' })

    const since = await call(tools, 'tower_inspect', {
      view: 'status',
      repoRoot: repo,
      sinceRevision: baseline.revision,
    })
    assert.deepEqual(since.missions, [], 'an unstamped mission write is omitted for a positive sinceRevision')
    assert.equal(since.roster, 0)

    const all = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, sinceRevision: 0 })
    assert.deepEqual(all.missions.map((mission) => mission.id), ['M1', 'M2'])
  } finally {
    removeTemp(root)
  }
})

test('diff stat: per-file line counts instead of patch bytes', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-diffstat-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', { repoRoot: repo, missions: [{ title: 'Stat case', scope: ['src/**'] }] })
    const tower = await Tower.open(repo)
    const provisioned = await tower.provision({ missionId: 'M1' })
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', status: 'active' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'one\ntwo\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 work'])

    const full = await call(tools, 'tower_inspect', { view: 'diff', repoRoot: repo, missionId: 'M1' })
    assert.equal(typeof full.patch, 'string')
    assert.ok(full.patch.length > 0)

    const stat = await call(tools, 'tower_inspect', {
      view: 'diff',
      repoRoot: repo,
      missionId: 'M1',
      stat: true,
    })
    assert.deepEqual(stat.stat, [{ path: 'src/a.txt', added: 2, deleted: 0 }])
    assert.equal(stat.patch, undefined, 'stat mode never returns patch bytes')
    assert.equal(stat.truncated, undefined)
    assert.doesNotMatch(JSON.stringify(stat), /@@/)
  } finally {
    removeTemp(root)
  }
})

test('markdown board: the newest same-round verdict is latest, storage order is untouched', () => {
  const state = {
    repoRoot: '/repo',
    base: 'main',
    revision: 3,
    updatedAt: 1_700_000_000_000,
    missions: [
      {
        id: 'M1',
        status: 'completed',
        kind: 'build',
        title: 'Same round board',
        owner: 'worker-m1',
        tasks: [],
        worktree: { path: '/wt', branch: 'tower/m1', baseCommit: 'b' },
      },
    ],
    findings: [],
    roster: [],
    // Append order is the audit trail: the stale route was recorded first.
    reviews: [
      {
        id: 'R1',
        missionId: 'M1',
        branch: 'tower/m1',
        round: 1,
        seq: 1,
        status: 'p1-1items',
        mergeVerdict: 'fix-then-merge',
      },
      {
        id: 'R2',
        missionId: 'M1',
        branch: 'tower/m1',
        round: 1,
        seq: 2,
        status: 'clean',
        mergeVerdict: 'merge',
      },
    ],
  }
  const board = boardMarkdown(state)
  // The board labels the row by round: both same-round rows would print R1, so
  // the status/verdict text is the load-bearing part. A round-only reducer picks
  // the first stored row and prints "R1 p1-1items/fix-then-merge" here.
  assert.ok(
    board.includes('| M1 | completed | build | Same round board | worker-m1 | 0/0/0 | R1 clean/merge | — |'),
    board,
  )
  assert.doesNotMatch(board, /p1-1items/, 'the stale same-round verdict must not be the latest on the board')
  assert.deepEqual(
    state.reviews.map((entry) => entry.id),
    ['R1', 'R2'],
    'projecting the board must not reorder the ledger',
  )
})

test('parseNumstat: binary counts become null and tabbed paths stay intact', () => {
  assert.deepEqual(
    parseNumstat('3\t1\tsrc/a.txt\n-\t-\tassets/logo.png\n1\t2\tdir/with\ttab.txt\n'),
    [
      { path: 'src/a.txt', added: 3, deleted: 1 },
      { path: 'assets/logo.png', added: null, deleted: null },
      { path: 'dir/with\ttab.txt', added: 1, deleted: 2 },
    ],
  )
})

// #250: a realistic mission with three review rounds of multi-KB prose. The
// stored rows carry the fields a real reviewRecord() writes (decision, checks,
// notes with full text and structured findings), so projecting them away is
// measured against actual payloads rather than tiny placeholders.

function reviewRounds(missionId, prose) {
  const now = 1_790_000_000_000
  return [1, 2, 3].map((round) => {
    const at = now - (3 - round) * 60_000
    const clean = round === 3
    return {
      id: `R${round}`,
      seq: round,
      missionId,
      branch: 'tower/m1-review',
      round,
      status: clean ? 'clean' : 'p1-1items',
      mergeVerdict: clean ? 'merge' : 'fix-then-merge',
      reviewedCommit: 'c'.repeat(40),
      at,
      reviewer: 'reviewer-1',
      reviewerRole: 'reviewer',
      decision: `Round ${round} decision: ${prose}`,
      checks: ['diff', 'unit tests'],
      notes: [
        {
          id: `N${round}.1`,
          reviewId: `R${round}`,
          round,
          reviewer: 'reviewer-1',
          at,
          text: `Round ${round} note: ${prose}`,
          state: 'open',
        },
      ],
      findings: clean
        ? []
        : [
            {
              id: `F${round}-1`,
              severity: 'p1',
              file: 'src/a.txt',
              line: round,
              requirement: `Round ${round} requirement: ${prose}`,
              status: 'fixed',
              note: `Round ${round} fix note: ${prose}`,
            },
          ],
    }
  })
}

test('#250 missionId detail returns verdict headers by default, none keeps the count, full keeps prose and detailFields projects detail keys', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-reviews-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Review projection', scope: ['src/**'], tasks: ['implement'] }],
    })
    const tower = await Tower.open(repo)
    const state = await tower.load()
    const prose = 'review-prose-'.repeat(320)
    state.reviews = reviewRounds('M1', prose)
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)

    const headerKeys = ['at', 'id', 'mergeVerdict', 'reviewedCommit', 'reviewer', 'reviewerRole', 'round', 'seq', 'status']

    // Default: one small verdict header per round, newest first, no prose.
    const defaultDetail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.equal(defaultDetail.detail.reviewCount, 3)
    assert.deepEqual(defaultDetail.detail.reviews.map((review) => review.id), ['R3', 'R2', 'R1'])
    for (const header of defaultDetail.detail.reviews) {
      assert.deepEqual(Object.keys(header).sort(), headerKeys)
      for (const proseKey of ['notes', 'findings', 'decision', 'checks', 'breakGlassReason']) {
        assert.equal(proseKey in header, false, `verdict header must not carry ${proseKey}`)
      }
    }
    assert.deepEqual(defaultDetail.detail.reviews[0], {
      id: 'R3',
      seq: 3,
      round: 3,
      status: 'clean',
      mergeVerdict: 'merge',
      reviewer: 'reviewer-1',
      reviewerRole: 'reviewer',
      reviewedCommit: 'c'.repeat(40),
      at: 1_790_000_000_000,
    })
    assert.doesNotMatch(JSON.stringify(defaultDetail.detail.reviews), /review-prose-/)

    const explicitVerdicts = await call(tools, 'tower_inspect', {
      view: 'status', repoRoot: repo, missionId: 'M1', reviews: 'verdicts',
    })
    assert.deepEqual(explicitVerdicts.detail, defaultDetail.detail, 'verdicts is the documented default')

    // The bounded reply is under the 8 KB ceiling, both the review block and
    // the whole tool result. The ceiling is pinned here so prose cannot creep
    // back into the default detail silently.
    const verdictReviewBytes = Buffer.byteLength(JSON.stringify(defaultDetail.detail.reviews), 'utf8')
    const verdictResultBytes = Buffer.byteLength(JSON.stringify(defaultDetail), 'utf8')
    assert.ok(verdictReviewBytes < 8 * 1024, `detail.reviews under verdicts is ${verdictReviewBytes} bytes, must stay < 8192`)
    assert.ok(verdictResultBytes < 8 * 1024, `whole verdicts result is ${verdictResultBytes} bytes, must stay < 8192`)

    // none: no review entries at all, still knows there were three rounds.
    const none = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1', reviews: 'none' })
    assert.deepEqual(none.detail.reviews, [])
    assert.equal(none.detail.reviewCount, 3)
    const noneResultBytes = Buffer.byteLength(JSON.stringify(none), 'utf8')
    const noneReviewBytes = Buffer.byteLength(JSON.stringify(none.detail.reviews), 'utf8')
    assert.ok(noneReviewBytes < verdictReviewBytes, `none reviews ${noneReviewBytes} must be smaller than verdicts ${verdictReviewBytes}`)
    assert.ok(noneResultBytes < verdictResultBytes, `none result ${noneResultBytes} must be smaller than verdicts ${verdictResultBytes}`)
    assert.doesNotMatch(JSON.stringify(none), /review-prose-/)

    // full: the previous complete review rows and prose, and no new reviewCount.
    const full = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1', reviews: 'full' })
    assert.equal(full.detail.reviewCount, undefined, 'full keeps the old detail shape')
    assert.equal(full.detail.reviews.length, 3)
    const fullBytes = Buffer.byteLength(JSON.stringify(full), 'utf8')
    assert.ok(fullBytes > 8 * 1024, `full result is ${fullBytes} bytes and must still carry the prose`)
    assert.ok(fullBytes > verdictResultBytes)
    const oldFull = await tower.missionDetail('M1')
    assert.deepEqual(full.detail.reviews, oldFull.reviews, 'full is byte-equivalent (deep equal) to the previous tower.missionDetail rows')
    const fullByRound = Object.fromEntries(full.detail.reviews.map((review) => [review.id, review]))
    assert.equal(fullByRound.R1.decision, `Round 1 decision: ${prose}`)
    assert.equal(fullByRound.R1.notes[0].text, `Round 1 note: ${prose}`)
    assert.equal(fullByRound.R1.findings[0].requirement, `Round 1 requirement: ${prose}`)
    assert.equal(fullByRound.R1.checks[0], 'diff')

    // detailFields selects top-level detail keys after projection; unknown keys
    // are omitted and fields still projects only the missions rows.
    const projected = await call(tools, 'tower_inspect', {
      view: 'status',
      repoRoot: repo,
      missionId: 'M1',
      detailFields: ['mission', 'reviewCount', 'doesNotExist'],
      fields: ['id', 'status'],
    })
    assert.deepEqual(Object.keys(projected.detail).sort(), ['mission', 'reviewCount'])
    assert.equal(projected.detail.reviewCount, 3)
    assert.equal(projected.detail.reviews, undefined)
    assert.equal(projected.detail.mission.id, 'M1')
    assert.deepEqual(Object.keys(projected.missions[0]).sort(), ['id', 'status'])

    // detailFields composes with the projection: ask for the full reviews only.
    const onlyFullReviews = await call(tools, 'tower_inspect', {
      view: 'status', repoRoot: repo, missionId: 'M1', reviews: 'full', detailFields: ['reviews'],
    })
    assert.deepEqual(Object.keys(onlyFullReviews.detail), ['reviews'])
    assert.equal(onlyFullReviews.detail.reviews[0].decision, `Round 3 decision: ${prose}`)

    // fields alone never silently lands on detail, and detailFields alone never
    // changes the missions rows projection semantics.
    const rowsOnly = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1', fields: ['id'] })
    assert.deepEqual(Object.keys(rowsOnly.missions[0]), ['id'])
    assert.equal(rowsOnly.detail.reviewCount, 3)
    assert.equal(rowsOnly.detail.reviews.length, 3)
    assert.equal(rowsOnly.detail.mission.id, 'M1')
  } finally {
    removeTemp(root)
  }
})

test('#250 archived mission detail applies the same review projection', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-reviews-archived-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Archived review projection', scope: ['src/**'], tasks: ['implement'] }],
    })
    const tower = await Tower.open(repo)
    const state = await tower.load()
    const prose = 'archived-prose-'.repeat(320)
    const old = Date.now() - 60 * 24 * 60 * 60 * 1000
    Object.assign(state.missions[0], { status: 'merged', mergedAt: old, updatedAt: old, owner: 'worker-m1' })
    state.reviews = reviewRounds('M1', prose)
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)
    const swept = await sweepArchive(tower, state)
    assert.deepEqual(swept.archived, ['M1'], 'fixture must really move M1 into the archive')
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)

    const defaultDetail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.equal(defaultDetail.detail.archived, true)
    assert.equal(defaultDetail.detail.reviewCount, 3)
    assert.deepEqual(defaultDetail.detail.reviews.map((review) => review.id), ['R3', 'R2', 'R1'])
    assert.equal(defaultDetail.detail.reviews[0].status, 'clean')
    assert.equal(defaultDetail.detail.reviews[0].mergeVerdict, 'merge')
    assert.equal(defaultDetail.detail.reviews[0].reviewer, 'reviewer-1')
    assert.equal(defaultDetail.detail.reviews[0].reviewedCommit, 'c'.repeat(40))
    assert.doesNotMatch(JSON.stringify(defaultDetail.detail.reviews), /archived-prose-/)
    assert.equal(defaultDetail.missions[0].archived, true)

    const none = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1', reviews: 'none' })
    assert.deepEqual(none.detail.reviews, [])
    assert.equal(none.detail.reviewCount, 3)
    assert.equal(none.detail.archived, true)

    const full = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1', reviews: 'full' })
    assert.equal(full.detail.reviewCount, undefined)
    assert.equal(full.detail.reviews.length, 3)
    assert.equal(full.detail.reviews[0].decision, `Round 3 decision: ${prose}`)
    assert.equal(full.detail.reviews[0].notes[0].text, `Round 3 note: ${prose}`)
  } finally {
    removeTemp(root)
  }
})

test('#250 a hot mission status detail reads one mission and never assembles the whole index', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-single-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Single read one', scope: ['src/**'] },
        { title: 'Single read two', scope: ['lib/**'] },
      ],
    })
    const tower = await Tower.open(repo)
    // Same envelope fields as the old status({missionIds:[id]}) row source.
    const single = await tower.missionStatus('M1')
    const legacy = await tower.status({ missionIds: ['M1'] })
    assert.deepEqual(single.missions, legacy.missions, 'the single-mission row is the same enriched row')
    assert.equal(single.missions.length, 1)
    assert.equal(single.revision, legacy.revision)
    assert.deepEqual(single.counts, legacy.counts)
    assert.deepEqual(single.gitLock, legacy.gitLock)
    assert.equal(single.head, legacy.head)
    assert.equal(single.statePath, legacy.statePath)
    assert.equal(typeof single.archivedMissions, 'number', 'the historical numeric archive count is preserved')
    assert.equal(single.archivedMissions, legacy.archivedMissions)
    assert.deepEqual(single.archive, legacy.archive, 'the historical archive view is preserved')
    assert.equal(single.archive.count, 0)

    // host.Tower extends the app Tower facade, so the methods live one prototype up.
    const towerProto = Object.getPrototypeOf(Tower.prototype)
    const originalStatus = towerProto.status
    const originalArchiveIndex = towerProto.archiveIndex
    const originalEnriched = towerProto.enrichedMissions
    let statusCalls = 0
    let archiveIndexCalls = 0
    const enrichedOnly = []
    towerProto.status = async function patchedStatus(...args) {
      statusCalls += 1
      return originalStatus.apply(this, args)
    }
    towerProto.archiveIndex = async function patchedArchiveIndex(...args) {
      archiveIndexCalls += 1
      return originalArchiveIndex.apply(this, args)
    }
    towerProto.enrichedMissions = async function patchedEnriched(state, onlyIds) {
      enrichedOnly.push(...(Array.isArray(onlyIds) ? onlyIds : []))
      return originalEnriched.call(this, state, onlyIds)
    }
    try {
      const detail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
      assert.equal(detail.missionId, 'M1')
      assert.equal(detail.detail.mission.id, 'M1')
      assert.deepEqual(detail.missions.map((mission) => mission.id), ['M1'])
      assert.equal(detail.counts.planned, 2, 'status counts still describe the whole state')
      assert.equal(statusCalls, 0, 'the missionId branch must not call the whole-index status() path')
      assert.equal(archiveIndexCalls, 1, 'a hot mission read makes one compact archive-index summary read for its envelope')
      assert.equal(detail.archivedMissions, 0, 'the tool reply keeps the historical numeric archive count')
      assert.deepEqual(detail.archive, { count: 0, years: [], file: single.archive.file, present: false, unreadable: false }, 'the tool reply keeps the archive view')
      assert.deepEqual(enrichedOnly, ['M1'], 'only the requested mission is enriched')

      // The dashboard path is unchanged: it still pages through status() and
      // reads the archive index for its archive view.
      const dashboard = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
      assert.equal(dashboard.total, 2)
      assert.equal(dashboard.missions.length, 2)
      assert.ok(statusCalls >= 1, 'the dashboard still uses status()')
      assert.ok(archiveIndexCalls > 1, 'the dashboard still reports the archive view')
      assert.equal(dashboard.archive.count, 0)
    } finally {
      towerProto.status = originalStatus
      towerProto.archiveIndex = originalArchiveIndex
      towerProto.enrichedMissions = originalEnriched
    }
  } finally {
    removeTemp(root)
  }
})

// #250/R342 F269-1: the single-mission path keeps the cheap enrichment (only
// the requested hot mission, never whole-index status()) but must still return
// the historical top-level envelope: archivedMissions is a number and archive
// is the archiveIndex view, even when the archive actually holds missions.
test('#250/R342 hot mission detail preserves the historical archive envelope beside a non-empty archive', async () => {
  const { root, repo } = seedRepo('dsh-tower-status-single-envelope-')
  const { tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Hot mission with reviews', scope: ['src/**'] },
        { title: 'Archived mission beside it', scope: ['lib/**'] },
      ],
    })
    const tower = await Tower.open(repo)
    const state = await tower.load()
    const prose = 'envelope-prose-'.repeat(320)
    const old = Date.now() - 60 * 24 * 60 * 60 * 1000
    const archivedMission = state.missions.find((mission) => mission.id === 'M2')
    Object.assign(archivedMission, { status: 'merged', mergedAt: old, updatedAt: old, owner: 'worker-m2' })
    state.reviews = reviewRounds('M1', prose)
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)
    const swept = await sweepArchive(tower, state)
    assert.deepEqual(swept.archived, ['M2'], 'fixture must move M2 into the archive and leave M1 hot')
    validateState(state, tower.paths.state)
    await writeJsonAtomic(tower.paths.state, state)
    assert.deepEqual(state.missions.map((mission) => mission.id), ['M1'])

    const single = await tower.missionStatus('M1')
    const legacy = await tower.status({ missionIds: ['M1'] })
    assert.equal(typeof single.archivedMissions, 'number', 'archivedMissions is the historical number, never null for a readable archive')
    assert.equal(single.archivedMissions, 1)
    assert.equal(single.archivedMissions, legacy.archivedMissions, 'archivedMissions matches the historical status() reply')
    assert.deepEqual(single.archive, legacy.archive, 'archive view matches the historical status() reply')
    assert.equal(single.archive.count, 1)
    assert.equal(single.archive.present, true)
    assert.deepEqual(single.missions, legacy.missions, 'the hot mission row matches status({missionIds})')
    assert.deepEqual(single.missions.map((mission) => mission.id), ['M1'], 'a hot mission read never adds the archived M2 row')

    // Every reviews mode keeps that envelope; full is the previous reply:
    // numeric archivedMissions + archive object, plus the complete review rows.
    const toolEnvelope = async (reviews) => {
      const reply = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1', ...(reviews ? { reviews } : {}) })
      assert.equal(reply.archivedMissions, 1, `${reviews ?? 'default'} keeps numeric archivedMissions`)
      assert.deepEqual(reply.archive, legacy.archive, `${reviews ?? 'default'} keeps the archive view`)
      assert.deepEqual(reply.missions.map((mission) => mission.id), ['M1'], `${reviews ?? 'default'} keeps only the hot mission row`)
      return reply
    }
    const defaultReply = await toolEnvelope(undefined)
    assert.equal(defaultReply.detail.reviewCount, 3)
    assert.equal(defaultReply.detail.reviews.length, 3)
    const noneReply = await toolEnvelope('none')
    assert.deepEqual(noneReply.detail.reviews, [])
    assert.equal(noneReply.detail.reviewCount, 3)
    const fullReply = await toolEnvelope('full')
    assert.equal(typeof fullReply.archivedMissions, 'number')
    assert.equal(fullReply.archive.count, 1)
    assert.equal('reviewCount' in fullReply.detail, false)
    assert.equal(fullReply.detail.reviews.length, 3)
    assert.equal(fullReply.detail.reviews[0].decision, `Round 3 decision: ${prose}`)
    assert.equal(fullReply.detail.reviews[0].notes[0].text, `Round 3 note: ${prose}`)
    assert.doesNotMatch(JSON.stringify(defaultReply.detail.reviews), /envelope-prose-/)
  } finally {
    removeTemp(root)
  }
})
