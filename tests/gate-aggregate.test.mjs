import './helpers/ptc-stub.mjs'
// #294: the aggregate gate reports what a complete preflight saw instead of
// blocking anything. A full evaluation leaves one `gate.aggregate` activity row
// naming the tip it judged, the base it compared against and how many declared
// checks the tip corroborates; a partial evaluation leaves none. The doctor
// reports the last full gate, never fails health, and the merge/preflight
// blocker lists stay byte-identical for the same fixture.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { Tower } from '../host/tower.js'
import { runPreflightView } from '../tools/views/preflight.js'
import { runDoctorView } from '../tools/views/doctor.js'
import { RESOLVED_REPO_ROOT } from '../host/tool-repo.js'

const TIP = '1'.repeat(40)
const BASE = '2'.repeat(40)
const CHECK_MISSION = {
  id: 'M1',
  status: 'active',
  kind: 'build',
  deps: [],
  completionReport: { checks: [{ name: 'lint' }, { name: 'build' }] },
  checkRuns: [{ name: 'lint', ok: true, commit: TIP, recordedAt: 1 }],
}
const cleanGate = {
  ok: true,
  blockers: [],
  warnings: [],
  branchTip: TIP,
  baseTip: BASE,
  changedFiles: [],
  review: null,
  mission: CHECK_MISSION,
}

/** A tower with a writer and no git: enough for a complete fake preflight. */
function fakePreflight(gate) {
  const rows = []
  const tower = {
    evaluateGate: () => gate,
    load: async () => ({ missions: [CHECK_MISSION] }),
    archiveIndex: async () => ({ ok: true, missions: [] }),
    appendActivity: async (entry) => {
      rows.push(entry)
    },
  }
  return {
    rows,
    deps: {
      openTower: async () => tower,
      observeActivity: async () => ({ activity: {}, parentStatus: {} }),
    },
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-gate-aggregate-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return {
    root,
    repo,
    branch: git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']),
    seed: git(repo, ['rev-parse', 'HEAD']),
  }
}

/** Land one mission-shaped feature branch as a --no-ff merge on the base. */
function mergeWave(repo, branch, name) {
  git(repo, ['checkout', '-b', name, branch])
  fs.writeFileSync(path.join(repo, `${name}.txt`), `${name}\n`)
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', `feat ${name}`])
  git(repo, ['checkout', branch])
  git(repo, ['merge', '--no-ff', '-m', `merge ${name}`, name])
}

/** A tower wrapper backed by the real temporary repository and a fake log tail. */
function doctorTower(repo, { base, activity }) {
  return {
    root: repo,
    paths: { activity: path.join(repo, '.git', 'dsh-tower', 'activity.jsonl') },
    load: async () => ({ base }),
    deps: { store: { readActivityTail: async () => activity } },
    tryGit: async (cwd, args) => {
      try {
        return git(cwd, args)
      } catch {
        return null
      }
    },
    git: async (cwd, args) => git(cwd, args),
    isAncestor: async (cwd, ancestor, descendant) => {
      try {
        git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
        return true
      } catch {
        return false
      }
    },
  }
}

function aggregateEntry(base, tip = TIP) {
  return {
    at: 1,
    type: 'gate.aggregate',
    missionId: 'M1',
    tip,
    base,
    ok: true,
    text: `M1 full gate at tip ${tip} against base ${base}: corroborated 1/2 declared checks`,
  }
}

async function doctorReport(tower) {
  const deps = {
    openTower: async () => tower,
    runDoctor: async () => ({ ok: true, view: 'doctor', checks: [{ id: 'state', status: 'pass', detail: 'ok' }] }),
    createTower: () => tower,
    resolveRepo: async () => tower.root,
    runtimeConfig: () => ({}),
    resolveTowerConfig: () => ({}),
    isConfigResolutionError: () => false,
  }
  return runDoctorView({}, { [RESOLVED_REPO_ROOT]: tower.root }, { agent: { id: 'tower-agent' } }, deps)
}

test('#294 a complete preflight writes exactly one gate.aggregate row naming tip, base and corroboration', async () => {
  const { rows, deps } = fakePreflight(cleanGate)
  const result = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' }, {}, deps)

  assert.equal(result.status, 'complete')
  assert.equal(rows.length, 1, 'one full evaluation writes one row')
  const [row] = rows
  assert.equal(row.type, 'gate.aggregate')
  assert.equal(row.missionId, 'M1')
  assert.equal(row.tip, TIP)
  assert.equal(row.base, BASE)
  assert.equal(row.ok, true)
  assert.match(row.text, new RegExp(TIP))
  assert.match(row.text, new RegExp(BASE))
  assert.match(row.text, /M1 full gate at tip/)
  assert.match(row.text, /corroborated 1\/2 declared checks/)

  const second = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' }, {}, deps)
  assert.equal(second.status, 'complete')
  assert.equal(rows.length, 2, 'a second full evaluation is a second row, never a rewrite')
  assert.equal(rows[1].tip, TIP)
  assert.equal(rows[1].base, BASE)
})

test('#294 plan:false still completes and writes its one row', async () => {
  const { rows, deps } = fakePreflight(cleanGate)
  const result = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1', plan: false }, {}, deps)

  assert.equal(result.status, 'complete')
  assert.deepEqual(result.order, [])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].type, 'gate.aggregate')
})

test('#294 a partial preflight writes no gate.aggregate row', async () => {
  const rows = []
  let now = 1_000_000
  const tower = {
    evaluateGate: async () => {
      // Spend the whole budget inside the gate phase.
      now += 61_000
      return cleanGate
    },
    load: async () => {
      throw new Error('the state phase must not run after the budget is spent')
    },
    archiveIndex: async () => ({ ok: true, missions: [] }),
    appendActivity: async (entry) => {
      rows.push(entry)
    },
  }
  const result = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: '/repo', missionId: 'M1' }, {}, {
    now: () => now,
    openTower: async () => tower,
    observeActivity: async () => ({ activity: {}, parentStatus: {} }),
  })

  assert.equal(result.status, 'partial')
  assert.equal(result.phase, 'gate')
  assert.deepEqual(rows, [], 'a truncated evaluation is not a verdict')
})

test('#294 doctor reports the last full gate at the base it judged and counts merges since', async () => {
  const { root, repo, branch, seed } = seedRepo()
  try {
    const first = await doctorReport(doctorTower(repo, { base: branch, activity: [aggregateEntry(seed)] }))
    const row = first.checks.find((entry) => entry.id === 'aggregate')
    assert.ok(row, JSON.stringify(first.checks))
    assert.equal(row.status, 'warn', 'the report is advisory, never a failure')
    assert.equal(row.detail, `aggregate: last full gate passed at ${seed}; 0 mission(s) merged since`)
    assert.equal(first.ok, true, 'the row never changes overall health')

    mergeWave(repo, branch, 'wave-one')
    mergeWave(repo, branch, 'wave-two')
    const second = await doctorReport(doctorTower(repo, { base: branch, activity: [aggregateEntry(seed)] }))
    assert.equal(
      second.checks.find((entry) => entry.id === 'aggregate').detail,
      `aggregate: last full gate passed at ${seed}; 2 mission(s) merged since`,
    )
    assert.equal(second.ok, true)
  } finally {
    removeTemp(root)
  }
})

test('#294 doctor says no recorded full gate and leaves overall health unchanged', async () => {
  const { root, repo, branch } = seedRepo()
  try {
    const report = await doctorReport(doctorTower(repo, { base: branch, activity: [] }))
    const row = report.checks.find((entry) => entry.id === 'aggregate')
    assert.ok(row)
    assert.equal(row.status, 'warn')
    assert.equal(row.detail, 'aggregate: no recorded full gate')
    assert.equal(report.ok, true)
  } finally {
    removeTemp(root)
  }
})

test('#294 a blocked complete preflight writes ok:false and the doctor never calls it a pass', async () => {
  const { root, repo, branch, seed } = seedRepo()
  try {
    // A mission that has a worktree and branch but no clean review at its tip:
    // the evaluation completes, and the refusal is what the row must record.
    const blockedGate = {
      ...cleanGate,
      ok: false,
      blockers: [{ code: 'review-missing', detail: `mission M1 has no clean review at ${TIP}` }],
      baseTip: seed,
      mission: {
        ...CHECK_MISSION,
        worktree: { path: path.join(root, 'M1'), branch: 'tower/m1-blocked', baseCommit: seed },
      },
    }
    const { rows, deps } = fakePreflight(blockedGate)
    const result = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: repo, missionId: 'M1' }, {}, deps)
    assert.equal(result.status, 'complete')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].ok, false, 'the row records the refusal, not a pass')
    assert.match(rows[0].text, /corroborated 1\/2 declared checks/)

    const report = await doctorReport(doctorTower(repo, { base: branch, activity: rows }))
    const row = report.checks.find((entry) => entry.id === 'aggregate')
    assert.ok(row)
    assert.equal(row.status, 'warn')
    assert.equal(
      row.detail,
      `aggregate: last full gate completed with blockers at ${seed}; 0 mission(s) merged since`,
    )
    assert.ok(!row.detail.includes('passed'), 'a refusal is never reported as a pass')
    assert.equal(report.ok, true)
  } finally {
    removeTemp(root)
  }
})

test('#294 the aggregate row never changes the merge or preflight blockers for the same fixture', async () => {
  const { root, repo } = seedRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-gate-aggregate' })
    await tower.plan({ missions: [{ title: 'Aggregate snapshot', scope: ['README.md'] }] })

    const before = await tower.evaluateGate({ missionId: 'M1', activity: {}, parentStatus: {}, action: 'merge' })
    const rows = []
    const append = tower.appendActivity.bind(tower)
    tower.appendActivity = async (entry) => {
      rows.push(entry)
      return append(entry)
    }
    const view = await runPreflightView({}, { [RESOLVED_REPO_ROOT]: repo, missionId: 'M1', plan: false }, {}, {
      openTower: async () => tower,
      observeActivity: async () => ({ activity: {}, parentStatus: {} }),
    })
    const after = await tower.evaluateGate({ missionId: 'M1', activity: {}, parentStatus: {}, action: 'merge' })

    assert.equal(view.status, 'complete')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].type, 'gate.aggregate')
    assert.equal(rows[0].ok, false, 'the planned-mission evaluation refused, and the row says so')
    // The refusal codes are the fixture's snapshot, unchanged by the new row.
    assert.deepEqual(
      view.blockers.map((blocker) => blocker.code),
      ['mission-not-completed', 'branch-missing'],
    )
    assert.equal(
      JSON.stringify(view.blockers),
      JSON.stringify(after.blockers),
      'tower_inspect preflight and the merge gate refuse with the same blockers',
    )
    assert.equal(
      JSON.stringify(after.blockers),
      JSON.stringify(before.blockers),
      'writing the aggregate row changed no blocker',
    )
  } finally {
    removeTemp(root)
  }
})
