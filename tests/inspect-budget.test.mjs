import './helpers/ptc-stub.mjs'
// #349 bounded diff/doctor views. Normal inputs keep their pre-#349 shape and
// markers are absent; a stalled, non-cooperative or oversized Git probe returns
// an explicit degraded / budgetExceeded / truncated result inside the budget
// instead of hanging. Budget expiry is driven by an injected clock (doctor) or
// a short real budget against a promise that never settles (diff), so the tests
// assert markers and control flow, never a wall-clock latency.
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { buildFixture, fixtureDefinition, removeFixture, SLOW_DISK_DELAY_MS } from '../scripts/bench/fixtures.mjs'
import { resetBenchTiming } from '../scripts/bench/harness.mjs'
import { createDefaultDeps } from '../adapters/default.js'
import { Tower } from '../host/tower.js'
import { runDoctor } from '../host/doctor.js'
import { createInspectBudget } from '../host/inspect-budget.js'
import { runDiffView } from '../tools/views/diff.js'
import { parseNumstat } from '../domain/read/views.js'

/** @type {Awaited<ReturnType<typeof buildFixture>>} */
let fixture

before(async () => {
  fixture = await buildFixture(fixtureDefinition('small'), { slowDiskDelayMs: SLOW_DISK_DELAY_MS })
})

after(() => {
  if (fixture) removeFixture(fixture)
  resetBenchTiming()
})

const doctorCtx = { get: (name) => (name === 'subagents' ? { inProcess: true } : undefined) }

test('diff normal result keeps its pre-#349 shape and omits every degradation marker', async () => {
  const tower = await Tower.open(fixture.repo, createDefaultDeps())
  const first = await tower.diff({ missionId: fixture.missionIds.diff })
  assert.deepEqual(Object.keys(first).sort(), [
    'baseTip',
    'branch',
    'branchTip',
    'commits',
    'files',
    'mergeBase',
    'missionId',
    'patch',
    'reviewedCommit',
    'truncated',
  ])
  for (const marker of ['degraded', 'budgetExceeded', 'degradedReason', 'budgetMs', 'elapsedMs', 'hint']) {
    assert.equal(Object.hasOwn(first, marker), false, `normal diff has no ${marker}`)
  }
  assert.equal(first.missionId, fixture.missionIds.diff)
  assert.equal(first.truncated, false)
  assert.ok(first.files.length > 0)
  assert.ok(first.patch.length > 0)
  // A second call (warm range facts) renders byte-for-byte equal output.
  assert.deepEqual(await tower.diff({ missionId: fixture.missionIds.diff }), first)
})

test('diff budget returns explicit markers even when a Git probe never settles or ignores abort', async () => {
  const base = createDefaultDeps()
  const deps = createDefaultDeps({
    vcs: {
      ...base.vcs,
      // Ignores both the signal and every deadline: only the view budget can
      // release the caller. The promise has no timer/handle and cannot keep
      // the process alive.
      git: () => new Promise(() => {}),
    },
  })
  const tower = await Tower.open(fixture.repo, deps)
  const result = await tower.diff({ missionId: fixture.missionIds.diff, budgetMs: 80 })
  assert.equal(result.degraded, true)
  assert.equal(result.budgetExceeded, true)
  assert.equal(result.truncated, true)
  assert.match(result.degradedReason, /diff budget expired|80ms diff budget/)
  assert.equal(result.missionId, fixture.missionIds.diff)
  assert.equal(result.branch, 'tower/bench-m1')
  assert.deepEqual(result.files, [])
  assert.deepEqual(result.commits, [])
  assert.equal(result.patch, '')
  assert.equal(result.budgetMs, 80)
  assert.equal(typeof result.elapsedMs, 'number')
  assert.match(result.hint, /partial read, not a complete patch/)
})

test('diff output-buffer overflow is an explicit degraded/truncated result, not an opaque throw', async () => {
  const base = createDefaultDeps()
  const deps = createDefaultDeps({
    vcs: {
      ...base.vcs,
      git: (cwd, args, options) => {
        if (args[0] === 'diff' && args.length === 2) {
          return Promise.reject(Object.assign(new Error('stdout maxBuffer exceeded'), { bufferOverflow: true }))
        }
        return base.vcs.git(cwd, args, options)
      },
    },
  })
  const tower = await Tower.open(fixture.repo, deps)
  const result = await tower.diff({ missionId: fixture.missionIds.diff })
  assert.equal(result.degraded, true)
  assert.equal(result.budgetExceeded, true)
  assert.equal(result.truncated, true)
  assert.match(result.degradedReason, /exceeded the adapter buffer cap/)
  assert.equal(result.baseTip.length, 40)
  assert.equal(result.branchTip.length, 40)
  assert.equal(result.mergeBase.length, 40)
  assert.equal(result.patch, '')
})

test('tower_inspect diff view passes degradation markers through unchanged', async () => {
  const degraded = {
    missionId: 'M1',
    branch: 'tower/bench-m1',
    baseTip: '',
    branchTip: '',
    reviewedCommit: null,
    mergeBase: '',
    files: [],
    commits: [],
    truncated: true,
    patch: '',
    degraded: true,
    budgetExceeded: true,
    degradedReason: 'budget expired',
  }
  const view = await runDiffView(
    { missionId: 'M1' },
    {},
    { role: 'tower' },
    { openTower: async () => ({ diff: async () => degraded }) },
  )
  assert.strictEqual(view, degraded)
})

test('F293-3: stat:true succeeds with the unchanged pre-rework projection and no degradation markers', async () => {
  const tower = await Tower.open(fixture.repo, createDefaultDeps())
  const full = await tower.diff({ missionId: fixture.missionIds.diff })
  const numstat = await tower.git(tower.root, ['diff', '--numstat', `${full.mergeBase}..${full.branchTip}`])
  const expected = { ...full, stat: parseNumstat(numstat) }
  delete expected.patch
  delete expected.truncated
  const calls = []
  const view = await runDiffView(
    { missionId: fixture.missionIds.diff, stat: true },
    {},
    { role: 'tower' },
    {
      openTower: async () => ({
        diff: async (input) => {
          calls.push(input)
          return tower.diff(input)
        },
      }),
    },
  )
  assert.deepEqual(view, expected, 'stat projection matches the historical {...rest, stat} output exactly')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].stat, true, 'the view delegates stat to tower.diff instead of probing after it')
  assert.equal(view.patch, undefined)
  assert.equal(view.truncated, undefined)
  assert.equal(view.degraded, undefined)
  assert.equal(view.budgetExceeded, undefined)
  assert.ok(view.stat.length > 0)
})

test('F293-3: a numstat probe that never settles times out inside the same diff budget with explicit markers', async () => {
  const base = createDefaultDeps()
  let numstatCalls = 0
  const deps = createDefaultDeps({
    vcs: {
      ...base.vcs,
      git: (cwd, args, options) => {
        // Only the stat:true probe hangs; it ignores both signal and deadline,
        // so only the shared diff budget can release the caller.
        if (args[0] === 'diff' && args[1] === '--numstat') {
          numstatCalls += 1
          return new Promise(() => {})
        }
        return base.vcs.git(cwd, args, options)
      },
    },
  })
  const tower = await Tower.open(fixture.repo, deps)
  const result = await tower.diff({ missionId: fixture.missionIds.diff, stat: true, budgetMs: 80 })
  assert.equal(numstatCalls, 1, 'stat:true ran exactly one numstat probe inside tower.diff')
  assert.equal(result.degraded, true)
  assert.equal(result.budgetExceeded, true)
  assert.equal(result.truncated, true)
  assert.equal(Object.hasOwn(result, 'stat'), false, 'a degraded stat read never fabricates counts')
  assert.match(result.degradedReason, /diff budget expired|80ms diff budget/)
  assert.equal(result.budgetMs, 80)
  assert.match(result.hint, /partial read, not a complete patch/)
  // stat:false keeps its exact previous behavior and never starts a numstat.
  const plain = await tower.diff({ missionId: fixture.missionIds.diff })
  assert.equal(numstatCalls, 1, 'ordinary diff reads do not pay the numstat probe')
  assert.equal(Object.hasOwn(plain, 'stat'), false)
  assert.equal(plain.degraded, undefined)
})

test('F293-3: a numstat probe that times out or overflows degrades explicitly instead of throwing', async () => {
  const base = createDefaultDeps()
  for (const [label, failure] of [
    ['timedOut', Object.assign(new Error('git timed out'), { timedOut: true })],
    ['bufferOverflow', Object.assign(new Error('stdout maxBuffer exceeded'), { bufferOverflow: true })],
  ]) {
    let numstatCalls = 0
    const deps = createDefaultDeps({
      vcs: {
        ...base.vcs,
        git: (cwd, args, options) => {
          if (args[0] === 'diff' && args[1] === '--numstat') {
            numstatCalls += 1
            return Promise.reject(failure)
          }
          return base.vcs.git(cwd, args, options)
        },
      },
    })
    const tower = await Tower.open(fixture.repo, deps)
    const result = await tower.diff({ missionId: fixture.missionIds.diff, stat: true })
    assert.equal(numstatCalls, 1, `${label}: one bounded numstat probe`)
    assert.equal(result.degraded, true, `${label}: explicit degraded marker`)
    assert.equal(result.budgetExceeded, true, `${label}: explicit budgetExceeded marker`)
    assert.equal(result.truncated, true, `${label}: explicit truncated marker`)
    assert.equal(Object.hasOwn(result, 'stat'), false, `${label}: no fabricated counts`)
    assert.match(result.degradedReason, label === 'timedOut' ? /git probe .* timed out/ : /exceeded the adapter buffer cap/)
  }
})

test('F293-3: tower_inspect stat:true passes a degraded diff through with no follow-up probe or empty-ref Git call', async () => {
  const degraded = {
    missionId: 'M1',
    branch: 'tower/bench-m1',
    baseTip: '',
    branchTip: '',
    reviewedCommit: null,
    mergeBase: '',
    files: [],
    commits: [],
    truncated: true,
    patch: '',
    degraded: true,
    budgetExceeded: true,
    degradedReason: 'the 80ms diff budget expired after 81ms',
  }
  let gitCalls = 0
  const git = () => {
    gitCalls += 1
    return Promise.reject(new Error('the stat view must not probe git after tower.diff returned'))
  }
  const view = await runDiffView(
    { missionId: 'M1', stat: true },
    {},
    { role: 'tower' },
    {
      openTower: async () => ({
        root: '/repo',
        diff: async (input) => {
          assert.equal(input.stat, true, 'the bounded diff is asked for stat itself')
          return degraded
        },
        git,
      }),
    },
  )
  assert.strictEqual(view, degraded, 'degraded markers survive unchanged; no opaque GitError replaces them')
  assert.equal(gitCalls, 0, 'no follow-up git diff --numstat (in particular not on the empty range "..") was issued')
  assert.equal(view.degraded, true)
  assert.equal(view.budgetExceeded, true)
  assert.equal(view.truncated, true)
  assert.equal(Object.hasOwn(view, 'stat'), false)
})

test('doctor normal report keeps its exact pre-#349 shape: no markers, no budget row, deterministic repeats', async () => {
  const base = createDefaultDeps()
  let statusCalls = 0
  const vcs = {
    ...base.vcs,
    worktreeChanges: (cwd, options) => {
      statusCalls += 1
      return base.vcs.worktreeChanges(cwd, options)
    },
  }
  const tower = await Tower.open(fixture.repo, createDefaultDeps({ vcs }))
  const budget = createInspectBudget({ budgetMs: 30_000, timer: false, now: () => 0 })
  const report = await runDoctor({ tower, ctx: doctorCtx, agent: { id: 'tower-bench' }, budget })
  for (const marker of ['degraded', 'budgetExceeded', 'truncated', 'degradedReason', 'skippedChecks', 'elapsedMs', 'budgetMs']) {
    assert.equal(Object.hasOwn(report, marker), false, `normal doctor report has no ${marker}`)
  }
  assert.equal(report.checks.some((entry) => entry.id === 'budget'), false)
  assert.equal(report.checks.some((entry) => entry.id === 'worktrees' && entry.status === 'pass'), true)
  // Full-audit control: with the budget intact the link audit completes and
  // keeps its ordinary pass/clean renderer (never the partial warning).
  const links = report.checks.find((entry) => entry.id === 'worktree-links')
  assert.equal(links.status, 'pass')
  assert.match(links.detail, /no dangling or unrecorded worktree links/)
  assert.equal(report.checks.some((entry) => entry.id === 'worktrees-orphans'), true)
  assert.ok(statusCalls > 0, 'the normal doctor did run its worktree status probes')
  // A repeat with a fresh but non-expiring budget renders the same report.
  const repeat = await runDoctor({
    tower,
    ctx: doctorCtx,
    agent: { id: 'tower-bench' },
    budget: createInspectBudget({ budgetMs: 30_000, timer: false, now: () => 0 }),
  })
  assert.deepEqual(repeat, report)
})

test('doctor budget expiry during worktree inspection degrades explicitly and stops launching probes', async () => {
  const base = createDefaultDeps()
  let expiredClock = false
  let statusCalls = 0
  const vcs = {
    ...base.vcs,
    listWorktrees: async (cwd, options) => {
      // The clock advances while the registry read is in flight; the next
      // cooperative check must observe elapsed >= budget, whether the Git read
      // answers or is itself cut off by the remaining time.
      expiredClock = true
      return base.vcs.listWorktrees(cwd, options)
    },
    worktreeChanges: (cwd, options) => {
      statusCalls += 1
      return base.vcs.worktreeChanges(cwd, options)
    },
  }
  const tower = await Tower.open(fixture.repo, createDefaultDeps({ vcs }))
  const budget = createInspectBudget({ budgetMs: 50, timer: false, now: () => (expiredClock ? 1000 : 0) })
  const report = await runDoctor({ tower, ctx: doctorCtx, agent: { id: 'tower-bench' }, budget })
  assert.equal(report.degraded, true)
  assert.equal(report.budgetExceeded, true)
  assert.equal(report.truncated, true)
  assert.equal(report.ok, false, 'a partial doctor report is never a clean bill of health')
  assert.match(report.degradedReason, /doctor budget 50ms exhausted during worktrees/)
  assert.equal(report.budgetMs, 50)
  assert.equal(report.elapsedMs, 1000)
  assert.ok(report.skippedChecks.includes('worktrees'))
  assert.ok(report.skippedChecks.includes('worktree-links'), 'the incomplete link audit is named in skippedChecks')
  assert.ok(report.skippedChecks.includes('worktrees-orphans'))
  assert.equal(statusCalls, 0, 'no status probe was started after the budget expired')
  const budgetRow = report.checks.find((entry) => entry.id === 'budget')
  assert.ok(budgetRow, 'the explicit budget row is visible in checks')
  assert.equal(budgetRow.status, 'warn')
  assert.match(budgetRow.detail, /exceeded its 50ms read budget during worktrees/)
  const worktrees = report.checks.find((entry) => entry.id === 'worktrees')
  assert.equal(worktrees.status, 'warn')
  assert.match(worktrees.detail, /doctor budget exhausted after inspecting 0 of \d+ recorded worktree/)
  // Rework F293-2: zero link probes ran because the budget expired first, so
  // the links row must be an explicit warn partial/not-checked row, never pass.
  const links = report.checks.find((entry) => entry.id === 'worktree-links')
  assert.ok(links, 'the worktree-links row is still present in the partial report')
  assert.equal(links.status, 'warn', 'an audit that never ran can never be reported as pass')
  assert.match(links.detail, /worktree link audit not checked completely/)
  assert.match(links.detail, /doctor budget expired after checking 0 of \d+ recorded worktree/)
  assert.match(links.detail, /not a clean pass/)
  assert.doesNotMatch(links.detail, /no dangling or unrecorded worktree links/)
  assert.match(links.action, /partial link audit is not a clean pass/)
  const orphans = report.checks.find((entry) => entry.id === 'worktrees-orphans')
  assert.equal(orphans.status, 'warn')
  assert.match(orphans.detail, /not checked: the doctor budget expired/)
})
