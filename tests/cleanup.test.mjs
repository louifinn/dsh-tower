import './helpers/ptc-stub.mjs'
// The shared teardown helper is itself a contract (#91).
//
// Windows can keep a handle on a file inside a temp tree after the test that
// created it has finished, so a bare recursive delete turns a green suite red
// at random. The helper retries transient failures with bounded backoff, moves
// the tree out of the way after the first one, and refuses to delete anything
// outside `os.tmpdir()`.
//
// The retry path is exercised two ways: with injected syscalls on every OS, and
// with a real Windows handle (a file opened with `FileShare.None`). The real
// case is skipped, visibly, off Windows.
//
// #184/#186: mission-worktree teardown lives in `app/teardown.js`, so its
// bounded-retry and `exclude` reporting contracts are pinned here too.
// #185/#187: the explicit opt-in orphan sweep and its three hard protections
// (the main checkout, state-recorded paths, paths outside the worktree root)
// are pinned here; the doctor report over the same inventory lives in
// tests/doctor-ownership.test.mjs.
// #261: the removal batch runs through a bounded four-lane pool
// (`app/teardown-pool.js`) and commits once; the tests at the end pin serial
// equality, per-item isolation, the single state write, and fail-closed
// revision revalidation.
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { CLEANUP_ATTEMPTS, TRANSIENT_CLEANUP_ERRORS, assertTempPath, removeOnce, removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { __testResetComponentRegistry } from '../host/capability-registry.js'
import { inventoryOrphanWorktrees, teardown, teardownWorktreeRoot } from '../app/teardown.js'
import { TEARDOWN_CONCURRENCY, mapBounded } from '../app/teardown-pool.js'
import { DIRECTORY_SCAN_UNSUPPORTED, removeReviewCheckout } from '../app/reviewCheckout.js'
import { createDefaultDeps } from '../adapters/default.js'
import { worktreePath } from '../domain/integration/provision.js'

function tempDir(prefix = 'dsh-tower-cleanup-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function errno(code, message = `synthetic ${code}`) {
  const error = /** @type {Error & {code?: string|number}} */ (new Error(message))
  error.code = code
  return error
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-teardown-') {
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

async function setupRepo(prefix) {
  const { root, repo } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({})
  return { root, repo, tower }
}

/** Write a valid state document directly, the way a crashed writer would. */
function editState(tower, mutate) {
  const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
  mutate(state)
  state.revision += 1
  state.updatedAt = Date.now()
  fs.writeFileSync(tower.paths.state, `${JSON.stringify(state, null, 2)}\n`)
}

/**
 * A merged build mission with a real provisioned checkout and no live agent:
 * exactly the state a merge leaves behind before teardown.
 */
async function mergedMission(tower, title = 'Worktree removal target') {
  const planned = await tower.plan({ missions: [{ title, scope: ['src/**'] }] })
  const mission = planned.missions[0]
  const provisioned = await tower.provision({ missionId: mission.id })
  editState(tower, (state) => {
    const record = state.missions.find((entry) => entry.id === mission.id)
    record.status = 'merged'
    record.mergedCommit = 'a'.repeat(40)
    record.mergedAt = Date.now()
    record.updatedAt = record.mergedAt
    state.roster = []
  })
  return { mission, worktree: provisioned.worktree }
}

/**
 * Replace `tower.git` with a wrapper that fails the first N `worktree remove`
 * calls with the seeded errors, then delegates to the real adapter.
 */
function failWorktreeRemove(tower, errors) {
  const realGit = tower.git.bind(tower)
  const calls = []
  tower.git = async (cwd, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'remove') {
      calls.push(args)
      const error = errors.shift()
      if (error) throw error
    }
    return realGit(cwd, args, options)
  }
  return calls
}

test('assertTempPath: accepts a child of os.tmpdir and refuses everything else', () => {
  const inside = path.join(os.tmpdir(), 'dsh-tower-cleanup-target')
  assert.equal(assertTempPath(inside), path.resolve(inside))

  // The temp root itself is not a test-owned tree.
  assert.throws(() => assertTempPath(os.tmpdir()), /not inside the temp directory/)
  // A path that normalises outside is refused, not merely rejected by prefix.
  assert.throws(() => assertTempPath(path.join(os.tmpdir(), '..', 'escape')), /not inside the temp directory/)
  // A volume root is never a test-owned tree.
  assert.throws(() => assertTempPath(path.parse(os.tmpdir()).root), /not inside the temp directory/)
  assert.throws(() => assertTempPath(''), TypeError)
})

test('removeTemp: removes a tree once and treats an already-missing target as a no-op', () => {
  const root = tempDir()
  fs.mkdirSync(path.join(root, 'repo', '.git'), { recursive: true })
  fs.writeFileSync(path.join(root, 'repo', '.git', 'HEAD'), 'ref: refs/heads/main\n')

  removeTemp(root)
  assert.equal(fs.existsSync(root), false)
  removeTemp(root)
})

test('removeTemp: every transient Windows code retries and then succeeds', () => {
  assert.deepEqual([...TRANSIENT_CLEANUP_ERRORS].sort(), ['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM'])
  for (const code of ['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']) {
    const root = tempDir()
    fs.writeFileSync(path.join(root, 'held.txt'), 'held\n')
    let attempts = 0
    const slept = []
    removeTemp(root, {
      renameOutOfTheWay: false,
      remove(file) {
        attempts += 1
        if (attempts <= 2) throw errno(code)
        removeOnce(file)
      },
      sleep(ms) {
        slept.push(ms)
      },
    })
    assert.equal(attempts, 3, `${code} must be retried`)
    assert.deepEqual(slept, [25, 50], `${code} must back off between attempts`)
    assert.equal(fs.existsSync(root), false)
  }
})

test('removeTemp: moves the tree out of the way, then removes the quarantine', () => {
  const root = tempDir()
  fs.writeFileSync(path.join(root, 'held.txt'), 'held\n')
  const renamed = []
  const slept = []
  removeTemp(root, {
    rename(from, to) {
      renamed.push({ from, to })
      fs.renameSync(from, to)
    },
    remove(file) {
      if (renamed.length === 0) throw errno('EPERM')
      removeOnce(file)
    },
    sleep(ms) {
      slept.push(ms)
    },
  })

  assert.equal(renamed.length, 1, 'the first transient failure must move the tree aside')
  assert.equal(renamed[0].from, root)
  assert.ok(renamed[0].to.startsWith(`${root}.cleanup-`), 'the quarantine must be a sibling with a fresh name')
  assert.equal(assertTempPath(renamed[0].to), path.resolve(renamed[0].to))
  assert.deepEqual(slept, [25])
  assert.equal(fs.existsSync(root), false)
  assert.equal(fs.existsSync(renamed[0].to), false, 'the quarantine must not be left behind')
})

test('removeTemp: a non-transient error fails at once without sleeping', () => {
  const root = tempDir()
  try {
    let attempts = 0
    assert.throws(
      () =>
        removeTemp(root, {
          remove() {
            attempts += 1
            throw errno('EIO')
          },
          rename: () => assert.fail('a non-transient error must not move the tree'),
          sleep: () => assert.fail('a non-transient error must not sleep'),
        }),
      (error) => error?.cause?.code === 'EIO' && /EIO/.test(error.message),
    )
    assert.equal(attempts, 1)
  } finally {
    removeTemp(root)
  }
})

test('removeTemp: a persistent transient hold stops at the retry budget', () => {
  const root = tempDir()
  try {
    let attempts = 0
    const slept = []
    assert.throws(
      () =>
        removeTemp(root, {
          attempts: 3,
          renameOutOfTheWay: false,
          remove() {
            attempts += 1
            throw errno('EPERM')
          },
          sleep(ms) {
            slept.push(ms)
          },
        }),
      (error) => error?.cause?.code === 'EPERM' && error.message.includes(root),
    )
    assert.equal(attempts, 3)
    assert.deepEqual(slept, [25, 50], 'the last attempt must not sleep')
    assert.ok(CLEANUP_ATTEMPTS > 3, 'the production budget must be larger than the seeded one')
  } finally {
    removeTemp(root)
  }
})

test(
  'removeTemp: waits for a real Windows handle, then succeeds',
  {
    skip:
      process.platform === 'win32'
        ? false
        : 'requires a real Windows filesystem (a file opened with FileShare.None blocks deletion only there)',
  },
  async () => {
    const root = tempDir('dsh-tower-cleanup-handle-')
    const file = path.join(root, 'held.txt')
    fs.writeFileSync(file, 'held\n')
    // Windows PowerShell opens the file with FileShare.None, so every delete
    // attempt is EPERM until the child closes it. The child exits by itself
    // while the helper is retrying, so the retry loop is what makes the
    // removal succeed. `ready` is what makes the fixture deterministic: the
    // handle exists before the first attempt.
    const script = [
      "$h = [System.IO.File]::Open($env:DSH_TOWER_HOLD_FILE, 'Open', 'Read', 'None')",
      "[Console]::Out.WriteLine('ready')",
      '[Console]::Out.Flush()',
      'Start-Sleep -Milliseconds 400',
      '$h.Close()',
    ].join('; ')
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, DSH_TOWER_HOLD_FILE: file },
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    const ready = new Promise((resolve, reject) => {
      let output = ''
      child.stdout.on('data', (chunk) => {
        output += chunk
        if (output.includes('ready')) resolve(undefined)
      })
      child.on('error', reject)
      child.on('exit', (code) => {
        if (!output.includes('ready')) reject(new Error(`handle fixture exited before ready (code ${code})`))
      })
    })
    try {
      await ready
      const started = Date.now()
      removeTemp(root)
      const elapsed = Date.now() - started
      assert.equal(fs.existsSync(root), false)
      assert.ok(elapsed >= 100, `the removal must have waited for the handle (waited ${elapsed}ms)`)
    } finally {
      if (child.exitCode === null) child.kill()
      removeTemp(root)
    }
  },
)

// ---------------------------------------------------------------------------
// #184: bounded retry for `git worktree remove`. A Windows terminal/job tool
// can hold a directory handle, so the first attempts fail EPERM/EBUSY while the
// handle is released; the decision reports the attempt count and a permanent
// failure keeps the mission record instead of losing the checkout path.
// ---------------------------------------------------------------------------

test('teardown: a transient worktree-remove failure retries and reports attempts (#184)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-retry-')
  try {
    const { mission, worktree } = await mergedMission(tower)
    const calls = failWorktreeRemove(tower, [errno('EPERM'), errno('EBUSY')])

    const result = await tower.teardown({})
    assert.equal(calls.length, 3, 'two transient failures then the real removal')
    assert.deepEqual(result.removed, [mission.id])
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'removed')
    assert.equal(decision.attempts, 3, 'the decision reports how many attempts the removal took')
    assert.equal(fs.existsSync(worktree.path), false)
    const after = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal(typeof after.worktreeRemovedAt, 'number')
  } finally {
    removeTemp(root)
  }
})

test('teardown: a permanent worktree-remove failure is tried once and keeps the record (#184)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-permanent-')
  try {
    const { mission, worktree } = await mergedMission(tower)
    const calls = failWorktreeRemove(tower, [new Error(`fatal: '${worktree.path}' is not a working tree`)])

    const result = await tower.teardown({})
    assert.equal(calls.length, 1, 'a non-transient failure is never retried')
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep')
    assert.equal(decision.attempts, 1)
    assert.match(decision.reason, /remove failed after 1 attempt\(s\): .*not a working tree/)
    assert.equal(fs.existsSync(worktree.path), true, 'the checkout is kept')
    const after = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal(after.worktreeRemovedAt, undefined, 'the record still points at the live checkout')
  } finally {
    removeTemp(root)
  }
})

test('teardown: a persistent transient failure stops at the bounded budget and reports the final error (#184)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-budget-')
  try {
    const { mission, worktree } = await mergedMission(tower)
    // A numeric git exit code is not a string code; the permission wording is
    // what marks this as transient (the adapter keeps the spawn code in text).
    const held = errno(128, `git worktree remove failed: fatal: failed to delete '${worktree.path}': Permission denied`)
    const calls = failWorktreeRemove(tower, [held, held, held, held, held])

    const result = await tower.teardown({})
    assert.equal(calls.length, 3, 'the retry budget is bounded')
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep')
    assert.equal(decision.attempts, 3)
    assert.match(decision.reason, /remove failed after 3 attempt\(s\): .*Permission denied/)
    assert.equal(fs.existsSync(worktree.path), true)
    const after = (await tower.load()).missions.find((entry) => entry.id === mission.id)
    assert.equal(after.worktreeRemovedAt, undefined)
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #186: `exclude` ids are diffed against what actually matched, so a typo is
// visible instead of silently keeping nothing.
// ---------------------------------------------------------------------------

test('teardown: a matching exclude id is reported by its protected decision, not as unmatched (#186)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-exclude-match-')
  try {
    const { mission, worktree } = await mergedMission(tower)

    const excluded = await tower.teardown({ exclude: [mission.id], dryRun: true })
    assert.deepEqual(excluded.unmatchedExclude, [])
    const decision = excluded.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'excluded')
    assert.equal(fs.existsSync(worktree.path), true, 'an excluded checkout is kept')

    const empty = await tower.teardown({ exclude: [], dryRun: true })
    assert.deepEqual(empty.unmatchedExclude, [])
    assert.equal(
      empty.decisions.some((entry) => entry.reason === 'exclude did not match any mission'),
      false,
      'an empty exclude list names nothing',
    )
  } finally {
    removeTemp(root)
  }
})

test('teardown: an exclude id that matches nothing is named in the result (#186)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-exclude-typo-')
  try {
    const { mission, worktree } = await mergedMission(tower)

    const result = await tower.teardown({ exclude: ['M99', 'M99'] })
    assert.deepEqual(result.unmatchedExclude, ['M99'], 'the unmatched id is deduped and visible')
    const decision = result.decisions.find((entry) => entry.missionId === 'M99')
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'exclude did not match any mission')
    assert.deepEqual(result.removed, [mission.id], 'the real mission is still torn down')
    assert.equal(fs.existsSync(worktree.path), false)
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #185/#187: an explicit, opt-in orphan sweep over the git registrations Tower
// never recorded. `create_worktree` stays allowed; the sweep is how an operator
// reclaims a checkout a lost record (or a crashed run) left behind. Three hard
// protections — the main checkout, every state-recorded path and every path
// outside the worktree root — are pinned here, as are the default-off stance,
// the dry-run preview and the stale-registration prune.
// ---------------------------------------------------------------------------

/** Path equality that matches Windows' case-insensitive filesystem. */
function samePath(left, right) {
  return path.relative(path.resolve(left), path.resolve(right)) === ''
}

/** Create a real linked checkout under the configured worktree root, unrecorded. */
function addOrphanWorktree(tower, name) {
  const root = teardownWorktreeRoot(tower)
  fs.mkdirSync(root, { recursive: true })
  const checkout = path.join(root, name)
  git(tower.root, ['worktree', 'add', '-b', `orphan-${name}`, checkout, 'HEAD'])
  return checkout
}

/** Create a linked checkout next to the worktree root (outside it). */
function addExternalWorktree(tower, name) {
  const parent = path.dirname(teardownWorktreeRoot(tower))
  fs.mkdirSync(parent, { recursive: true })
  const checkout = path.join(parent, name)
  git(tower.root, ['worktree', 'add', '-b', `external-${name}`, checkout, 'HEAD'])
  return checkout
}

/** A planned, provisioned mission with a live recorded checkout (no teardown policy applies). */
async function activeMission(tower, title = 'Protected checkout') {
  const planned = await tower.plan({ missions: [{ title, scope: ['src/**'] }] })
  const mission = planned.missions[0]
  const provisioned = await tower.provision({ missionId: mission.id })
  return { mission, worktree: provisioned.worktree }
}

test('teardown: the orphan sweep is opt-in and a normal teardown leaves an unrecorded checkout alone (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-optin-')
  try {
    const orphan = addOrphanWorktree(tower, 'unrecorded-clean')
    const result = await tower.teardown({})

    assert.equal(Object.hasOwn(result, 'orphanWorktrees'), false, 'a normal teardown returns no orphan report')
    const listed = await tower.deps.vcs.listWorktrees(tower.root)
    assert.ok(listed.some((entry) => samePath(entry.path, orphan)), 'the registration is still there')
    assert.equal(fs.existsSync(orphan), true, 'the checkout is untouched without the opt-in')
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan mode removes a clean unrecorded checkout inside the root and keeps its branch (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-clean-')
  try {
    const orphan = addOrphanWorktree(tower, 'unrecorded-clean')
    const before = await tower.load()

    const result = await tower.teardown({ orphans: true })
    const report = result.orphanWorktrees
    assert.ok(report, 'the opt-in adds the orphan report')
    assert.equal(samePath(report.root, teardownWorktreeRoot(tower)), true)
    const decision = report.decisions.find((entry) => samePath(entry.path, orphan))
    assert.equal(decision.action, 'removed')
    assert.equal(decision.reason, 'eligible')
    assert.equal(decision.name, 'orphan-unrecorded-clean')
    assert.deepEqual(report.removed.map((entry) => path.resolve(entry)), [path.resolve(orphan)])
    assert.deepEqual(report.pruned, [])
    assert.equal(fs.existsSync(orphan), false, 'the clean checkout is removed')
    assert.match(git(tower.root, ['branch', '--list', 'orphan-unrecorded-clean']), /orphan-unrecorded-clean/, 'the branch is not Tower\'s to delete')

    // An unrecorded checkout has no mission to stamp: a successful sweep writes
    // no state record at all.
    const after = await tower.load()
    assert.equal(after.revision, before.revision)
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan mode keeps a dirty unrecorded checkout even with force (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-dirty-')
  try {
    const orphan = addOrphanWorktree(tower, 'unrecorded-dirty')
    fs.writeFileSync(path.join(orphan, 'scratch.txt'), 'scratch\n')

    const result = await tower.teardown({ orphans: true, force: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, orphan))
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'uncommitted changes')
    assert.deepEqual(result.orphanWorktrees.removed, [])
    assert.equal(fs.existsSync(orphan), true, 'only a clean checkout is removed')
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan mode never removes the main checkout, a recorded worktree or an outside path (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-protect-')
  try {
    const { worktree } = await activeMission(tower)
    const external = addExternalWorktree(tower, 'outside-checkout')

    const result = await tower.teardown({ orphans: true })
    const decisions = result.orphanWorktrees.decisions
    const main = decisions.find((entry) => samePath(entry.path, tower.root))
    const recorded = decisions.find((entry) => samePath(entry.path, worktree.path))
    const outside = decisions.find((entry) => samePath(entry.path, external))
    assert.equal(main.action, 'keep')
    assert.equal(main.reason, 'main checkout')
    assert.equal(recorded.action, 'keep')
    assert.equal(recorded.reason, 'referenced by state')
    assert.equal(outside.action, 'keep')
    assert.equal(outside.reason, 'outside the worktree root')
    assert.deepEqual(result.orphanWorktrees.removed, [])
    assert.equal(fs.existsSync(worktree.path), true)
    assert.equal(fs.existsSync(external), true)
  } finally {
    removeTemp(root)
  }
})

test('teardown: a lost state file exposes its old checkout to a re-init, and orphan mode reclaims it (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-lost-state-')
  try {
    const { worktree } = await mergedMission(tower)
    // A lost state file is the scenario the issue names: the checkout survives,
    // the record that pointed at it does not.
    fs.rmSync(tower.paths.state)
    await tower.init({})
    assert.deepEqual((await tower.load()).missions, [], 'the re-initialised state knows no mission')

    const result = await tower.teardown({ orphans: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, worktree.path))
    assert.equal(decision.action, 'removed')
    assert.equal(fs.existsSync(worktree.path), false)
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan dry_run previews decisions and prunes nothing (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-dryrun-')
  try {
    const clean = addOrphanWorktree(tower, 'preview-clean')
    const dirty = addOrphanWorktree(tower, 'preview-dirty')
    fs.writeFileSync(path.join(dirty, 'scratch.txt'), 'scratch\n')

    const result = await tower.teardown({ orphans: true, dryRun: true })
    const decisions = result.orphanWorktrees.decisions
    const cleanRow = decisions.find((entry) => samePath(entry.path, clean))
    const dirtyRow = decisions.find((entry) => samePath(entry.path, dirty))
    assert.equal(cleanRow.action, 'remove', 'a dry run predicts the removal')
    assert.equal(dirtyRow.action, 'keep')
    assert.equal(dirtyRow.reason, 'uncommitted changes')
    assert.deepEqual(result.orphanWorktrees.removed, [])
    assert.deepEqual(result.orphanWorktrees.pruned, [])
    assert.equal(fs.existsSync(clean), true, 'a dry run removes nothing')
    assert.equal(fs.existsSync(dirty), true)
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan mode prunes a stale registration whose directory is gone (#185)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-prune-')
  try {
    const orphan = addOrphanWorktree(tower, 'stale-registration')
    fs.rmSync(orphan, { recursive: true, force: true, maxRetries: 3 })

    const result = await tower.teardown({ orphans: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, orphan))
    assert.equal(decision.action, 'pruned')
    assert.deepEqual(result.orphanWorktrees.pruned.map((entry) => path.resolve(entry)), [path.resolve(orphan)])
    const listed = await tower.deps.vcs.listWorktrees(tower.root)
    assert.equal(listed.some((entry) => samePath(entry.path, orphan)), false, 'git worktree prune cleared the registration')
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// The in-flight reservation is narrow on purpose (#185 R1). A mission only
// reserves `<root>/<id>` while it can still be about to provision it: the shape
// must declare a worktree and the status must not have closed the mission.
// Otherwise the reservation hides a checkout from the orphan sweep forever and
// the doctor can print a bare "no unrecorded worktrees" while it exists.
// ---------------------------------------------------------------------------

test('teardown: a survey mission does not reserve the worktree path, so orphan mode reclaims it (#185 R1)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-survey-reservation-')
  try {
    const planned = await tower.plan({ missions: [{ title: 'Read the seed commit', kind: 'survey' }] })
    const mission = planned.missions[0]
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const checkout = worktreePath(checkoutRoot, mission.id)
    git(tower.root, ['worktree', 'add', '-b', 'survey-unrecorded', checkout, 'HEAD'])

    const result = await tower.teardown({ orphans: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, checkout))
    assert.equal(decision.action, 'removed', 'a survey never provisions a branch worktree, so that path is not in flight')
    assert.equal(fs.existsSync(checkout), false)
  } finally {
    removeTemp(root)
  }
})

test('teardown: a completed mission with no recorded worktree does not reserve its path either (#185 R1)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-completed-reservation-')
  try {
    const planned = await tower.plan({ missions: [{ title: 'Closed build', scope: ['src/**'] }] })
    const mission = planned.missions[0]
    editState(tower, (state) => {
      const record = state.missions.find((entry) => entry.id === mission.id)
      record.status = 'completed'
      record.updatedAt = Date.now()
    })
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const checkout = worktreePath(checkoutRoot, mission.id)
    git(tower.root, ['worktree', 'add', '-b', 'completed-unrecorded', checkout, 'HEAD'])

    const result = await tower.teardown({ orphans: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, checkout))
    assert.equal(decision.action, 'removed', 'a completed mission is past provisioning, so its path is not in flight')
    assert.equal(fs.existsSync(checkout), false)
  } finally {
    removeTemp(root)
  }
})

test('teardown: a provisionable mission with no record yet keeps its in-flight checkout (#185 R1)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-inflight-')
  try {
    const planned = await tower.plan({ missions: [{ title: 'Live build', scope: ['src/**'] }] })
    const mission = planned.missions[0]
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const checkout = worktreePath(checkoutRoot, mission.id)
    git(tower.root, ['worktree', 'add', '-b', 'inflight-unrecorded', checkout, 'HEAD'])

    const result = await tower.teardown({ orphans: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, checkout))
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'a checkout is being provisioned and is not recorded by state yet')
    assert.deepEqual(result.orphanWorktrees.removed, [])
    assert.equal(fs.existsSync(checkout), true, 'a provisionable mission still owns the in-flight window')
  } finally {
    removeTemp(root)
  }
})

test('teardown: an unreadable mission kind keeps its reservation with a reason instead of throwing (#185 R1)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-orphan-unknown-kind-')
  try {
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const checkout = path.join(checkoutRoot, 'M404')
    git(tower.root, ['worktree', 'add', '-b', 'unknown-kind-checkout', checkout, 'HEAD'])
    // A state document the loader refuses cannot be produced through the tools;
    // hand the inventory the mission directly to pin the fail-closed shape read.
    const state = { missions: [{ id: 'M404', kind: 'mystery', status: 'planned' }], roster: [] }

    const inventory = await inventoryOrphanWorktrees(tower, state)
    const decision = inventory.decisions.find((entry) => samePath(entry.path, checkout))
    assert.equal(decision.action, 'keep')
    assert.match(decision.reason, /mission kind could not be read/)
    assert.match(decision.reason, /unknown mission kind "mystery"/)
    assert.equal(inventory.orphans.length, 0)
    assert.equal(inventory.inflight.length, 1)
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #214: a review checkout whose contents were removed can leave an ordinary
// empty directory behind, and `git worktree list` no longer shows it. The shell
// sweep is opt-in like the worktree sweep, removes only empty unrecorded
// directories inside the root, and the review checkout cleanup removes its own
// shell while the roster row still names it.
// ---------------------------------------------------------------------------

test('review checkout cleanup removes the empty shell git leaves behind (#214)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-review-shell-')
  try {
    const shell = path.join(teardownWorktreeRoot(tower), 'M7-review-reviewer-a')
    fs.mkdirSync(shell, { recursive: true })

    const removal = await removeReviewCheckout(tower, shell)
    assert.equal(removal.ok, true, 'an unregistered empty shell is a successful cleanup')
    assert.equal(fs.existsSync(shell), false, 'the empty directory does not survive the cleanup')
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan dry_run previews empty shells and removes nothing (#214)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-leftover-dryrun-')
  try {
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const first = path.join(checkoutRoot, 'M52-review-reviewer-m52-r2')
    const second = path.join(checkoutRoot, 'M54-review-reviewer-m54')
    fs.mkdirSync(first)
    fs.mkdirSync(second)

    const result = await tower.teardown({ orphans: true, dryRun: true })
    const report = result.orphanWorktrees
    const row = report.leftovers.find((entry) => samePath(entry.path, first))
    assert.equal(row.action, 'remove', 'a dry run predicts the shell removal')
    assert.equal(row.reason, 'empty leftover directory')
    assert.deepEqual(report.leftoversRemoved, [])
    assert.equal(fs.existsSync(first), true, 'a dry run removes nothing')
    assert.equal(fs.existsSync(second), true)
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan mode removes empty shells, keeps non-empty directories and writes no state (#214)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-leftover-sweep-')
  try {
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const shell = path.join(checkoutRoot, 'M82-review-reviewer-m82-r2')
    fs.mkdirSync(shell)
    const kept = path.join(checkoutRoot, 'operator-notes')
    fs.mkdirSync(kept)
    fs.writeFileSync(path.join(kept, 'notes.txt'), 'not Tower\'s to delete\n')
    const before = await tower.load()

    const result = await tower.teardown({ orphans: true })
    const report = result.orphanWorktrees
    assert.deepEqual(report.leftoversRemoved.map((entry) => path.resolve(entry)), [path.resolve(shell)])
    assert.equal(fs.existsSync(shell), false, 'the empty shell is removed')
    assert.equal(fs.existsSync(kept), true, 'a non-empty directory is never touched')
    const keptRow = report.leftovers.find((entry) => samePath(entry.path, kept))
    assert.equal(keptRow.action, 'keep')
    assert.equal(keptRow.reason, 'not an empty directory; kept (holds notes.txt)')

    const after = await tower.load()
    assert.equal(after.revision, before.revision, 'the shell sweep writes no state record')
  } finally {
    removeTemp(root)
  }
})

test('teardown: orphan mode never removes a foreign checkout outside the root (#214)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-leftover-foreign-')
  try {
    const foreign = addExternalWorktree(tower, 'foreign-checkout')
    fs.writeFileSync(path.join(foreign, 'scratch.txt'), 'foreign\n')

    const result = await tower.teardown({ orphans: true })
    const decision = result.orphanWorktrees.decisions.find((entry) => samePath(entry.path, foreign))
    assert.equal(decision.action, 'keep')
    assert.equal(decision.reason, 'outside the worktree root')
    assert.equal(
      result.orphanWorktrees.leftovers.some((entry) => samePath(entry.path, foreign)),
      false,
      'a path outside the root is not even scanned as a leftover',
    )
    assert.equal(fs.existsSync(foreign), true)
  } finally {
    removeTemp(root)
  }
})

test('teardown: a store without directory enumeration reports the shell sweep as unavailable (#214)', async () => {
  const { root, repo } = seedRepo('dsh-tower-leftover-nofs-')
  const base = createDefaultDeps()
  const { readdir: _readdir, rmdir: _rmdir, ...store } = base.store
  const tower = await Tower.open(repo, { ...base, store })
  try {
    await tower.init({})
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const shell = path.join(checkoutRoot, 'M91-review-reviewer-m91')
    fs.mkdirSync(shell)

    const result = await tower.teardown({ orphans: true })
    const report = result.orphanWorktrees
    assert.equal(report.leftoversUnavailable, DIRECTORY_SCAN_UNSUPPORTED)
    assert.deepEqual(report.leftoversRemoved, [], 'nothing is removed without the capability')
    assert.equal(fs.existsSync(shell), true, 'the shell survives a store that cannot enumerate directories')
    assert.ok(
      result.warnings.some((line) => /does not expose directory enumeration/.test(line)),
      'the report names the missing capability instead of claiming a clean sweep',
    )
    assert.ok(
      result.warnings.some((line) => /tower\.repo\.teardown\(\{ orphans: true \}\) inside tower_script cannot clean review-checkout shells/.test(line)),
      'the warning names the operation that cannot work',
    )
  } finally {
    removeTemp(root)
  }
})

// #227: the shells that survived the #214 sweep on this machine held the
// `node_modules` junction `spawn.nodeModules: "link"` creates, so `readdir` saw
// an entry and the empty rule could never fire. A shell whose only entries are
// links whose canonical target sits inside the repository is removable; every
// other entry keeps it and is named in the reason.
test('teardown: a shell holding only a node_modules junction is swept and its target survives (#227)', async () => {
  const { root, repo, tower } = await setupRepo('dsh-tower-leftover-link-')
  try {
    const target = seedDependencies(repo)
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const shell = path.join(checkoutRoot, 'M64-review-reviewer-m64')
    fs.mkdirSync(shell)
    const linkPath = linkDependencies(target, shell)

    const preview = await tower.teardown({ orphans: true, dryRun: true })
    const previewRow = preview.orphanWorktrees.leftovers.find((entry) => samePath(entry.path, shell))
    assert.equal(previewRow.action, 'remove', 'a shell holding only a dependency link is a removable leftover')
    assert.match(previewRow.reason, /dependency link/)
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'a dry run unlinks nothing')

    const result = await tower.teardown({ orphans: true })
    const report = result.orphanWorktrees
    assert.deepEqual(report.leftoversRemoved.map((entry) => path.resolve(entry)), [path.resolve(shell)])
    const sweptRow = report.leftovers.find((entry) => samePath(entry.path, shell))
    assert.equal(sweptRow.action, 'removed')
    assert.match(sweptRow.reason, /dependency link/)
    assert.deepEqual(sweptRow.links, [{ name: 'node_modules', target: fs.realpathSync.native(target) }])
    assert.equal(fs.existsSync(shell), false, 'the link-only shell is removed')
    assert.equal(fs.existsSync(path.join(target, 'sentinel.txt')), true, 'the junction target and its contents survive')
  } finally {
    removeTemp(root)
  }
})

test('teardown: a leftover with a real file or a foreign junction is kept and the reason names it (#227)', async () => {
  const { root, repo, tower } = await setupRepo('dsh-tower-leftover-blocked-')
  const foreignRoot = tempDir('dsh-tower-foreign-deps-')
  try {
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const withFile = path.join(checkoutRoot, 'M65-review-reviewer-m65')
    fs.mkdirSync(withFile)
    fs.writeFileSync(path.join(withFile, 'notes.txt'), 'not Tower\'s to delete\n')
    const foreignTarget = path.join(foreignRoot, 'deps')
    fs.mkdirSync(foreignTarget, { recursive: true })
    fs.writeFileSync(path.join(foreignTarget, 'sentinel.txt'), 'keep\n')
    const withForeign = path.join(checkoutRoot, 'M66-review-reviewer-m66')
    fs.mkdirSync(withForeign)
    const foreignLink = path.join(withForeign, 'node_modules')
    fs.symlinkSync(foreignTarget, foreignLink, 'junction')

    const result = await tower.teardown({ orphans: true })
    const report = result.orphanWorktrees
    assert.deepEqual(report.leftoversRemoved, [], 'neither shape is a removable leftover')

    const fileRow = report.leftovers.find((entry) => samePath(entry.path, withFile))
    assert.equal(fileRow.action, 'keep')
    assert.match(fileRow.reason, /notes\.txt/, 'the reason names the file that blocked the removal')

    const foreignRow = report.leftovers.find((entry) => samePath(entry.path, withForeign))
    assert.equal(foreignRow.action, 'keep')
    assert.match(foreignRow.reason, /outside the repository and the worktree root/)
    assert.ok(foreignRow.reason.includes(fs.realpathSync.native(foreignTarget)), 'the reason names the foreign target')

    assert.equal(fs.existsSync(path.join(withFile, 'notes.txt')), true)
    assert.equal(fs.existsSync(withForeign), true)
    assert.equal(fs.lstatSync(foreignLink).isSymbolicLink(), true, 'the foreign junction itself is untouched')
    assert.equal(fs.existsSync(path.join(foreignTarget, 'sentinel.txt')), true)
  } finally {
    removeTemp(root)
    removeTemp(foreignRoot)
  }
})

// #234: a merged mission keeps its `worktree` record after teardown, with
// `worktreeRemovedAt` as the stamp. The path is not a live checkout any more, so
// it must not protect the shell that stayed behind — and the report says how
// many paths the scan was allowed to see.
test('teardown: a stamped worktree path is released to the sweep and the report counts it (#234)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-leftover-released-')
  try {
    const { mission, worktree } = await mergedMission(tower)
    const removal = await tower.teardown({ force: true })
    assert.ok(removal.removed.includes(mission.id), 'the checkout is removed and its record stamped')
    const state = await tower.load()
    assert.equal(typeof state.missions.find((entry) => entry.id === mission.id).worktreeRemovedAt, 'number')
    fs.mkdirSync(worktree.path, { recursive: true })

    const preview = await tower.teardown({ orphans: true, dryRun: true })
    assert.equal(preview.orphanWorktrees.leftoversReleased, 1, 'the stamped path is released, not skipped')
    const row = preview.orphanWorktrees.leftovers.find((entry) => samePath(entry.path, worktree.path))
    assert.ok(row, 'the released path is inspected instead of being skipped as referenced')
    assert.equal(row.action, 'remove')
    assert.equal(row.reason, 'empty leftover directory')

    const swept = await tower.teardown({ orphans: true })
    assert.deepEqual(swept.orphanWorktrees.leftoversRemoved.map((entry) => path.resolve(entry)), [path.resolve(worktree.path)])
    assert.equal(fs.existsSync(worktree.path), false)

    const after = await tower.teardown({ orphans: true, dryRun: true })
    assert.deepEqual(after.orphanWorktrees.leftovers, [], 'the shell is gone')
    assert.equal(after.orphanWorktrees.leftoversReleased, 1, 'an empty leftovers list is explained by the released count')
  } finally {
    removeTemp(root)
  }
})

test('teardown: a merged mission without the removal stamp still protects its path (#234)', async () => {
  const { root, tower } = await setupRepo('dsh-tower-leftover-protected-')
  try {
    const { mission, worktree } = await mergedMission(tower)
    // The directory disappears without Tower stamping the record: the path is
    // still claimed, so a shell there is not a leftover.
    await tower.git(tower.root, ['worktree', 'remove', '--force', worktree.path])
    fs.mkdirSync(worktree.path, { recursive: true })

    const preview = await tower.teardown({ orphans: true, dryRun: true })
    assert.equal(preview.orphanWorktrees.leftoversReleased, 0)
    assert.equal(
      preview.orphanWorktrees.leftovers.some((entry) => samePath(entry.path, worktree.path)),
      false,
      'a recorded path without the stamp stays protected',
    )
    const state = await tower.load()
    assert.equal(state.missions.find((entry) => entry.id === mission.id).worktreeRemovedAt, undefined)
    assert.equal(fs.existsSync(worktree.path), true)
  } finally {
    removeTemp(root)
  }
})

// #218/F100: a worktree may hold a `node_modules` junction to the baseline
// checkout's installed dependencies. Teardown must unlink only the link the
// worktree record names, never recurse through it, and keep (with a reason) any
// link it cannot prove it created. The target sentinel proves the target was
// untouched in every case.
function seedDependencies(repo) {
  const target = path.join(repo, 'node_modules')
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'sentinel.txt'), 'keep\n')
  return target
}

function linkDependencies(target, worktreePath) {
  const linkPath = path.join(worktreePath, 'node_modules')
  fs.symlinkSync(target, linkPath, 'junction')
  return linkPath
}

test('teardown: the recorded node_modules junction is unlinked and its target is untouched (#218)', async () => {
  const { root, repo, tower } = await setupRepo('dsh-tower-link-recorded-')
  try {
    const target = seedDependencies(repo)
    const { mission, worktree } = await mergedMission(tower)
    const linkPath = linkDependencies(target, worktree.path)
    editState(tower, (state) => {
      const record = state.missions.find((entry) => entry.id === mission.id)
      record.worktree.nodeModulesLink = { target, path: linkPath, createdAt: Date.now() }
    })

    const result = await tower.teardown({ force: true })

    assert.ok(result.removed.includes(mission.id))
    assert.equal(fs.existsSync(worktree.path), false, 'the checkout was removed')
    assert.equal(fs.existsSync(path.join(target, 'sentinel.txt')), true, 'the link target and its contents survive')
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'removed')
    assert.deepEqual(decision.nodeModulesLink, { action: 'removed', path: linkPath, target })
  } finally {
    removeTemp(root)
  }
})

test('teardown: an unrecorded junction keeps the checkout instead of being followed (#218/F100)', async () => {
  const { root, repo, tower } = await setupRepo('dsh-tower-link-unrecorded-')
  try {
    const target = seedDependencies(repo)
    const { mission, worktree } = await mergedMission(tower)
    const linkPath = linkDependencies(target, worktree.path)

    const result = await tower.teardown({ force: true })

    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep')
    assert.match(decision.reason, /link Tower did not create|unrecorded link/)
    assert.equal(fs.existsSync(worktree.path), true, 'the checkout is kept, not partially deleted')
    assert.equal(fs.lstatSync(linkPath).isSymbolicLink(), true, 'the junction itself is untouched')
    assert.equal(fs.existsSync(path.join(target, 'sentinel.txt')), true, 'the target and its contents survive')
    assert.equal(result.removed.includes(mission.id), false)
  } finally {
    removeTemp(root)
  }
})

test('teardown: residual entries are settled without recursion — empty dirs removed, files kept (#218/F100)', async () => {
  const { root, repo, tower } = await setupRepo('dsh-tower-link-residual-')
  try {
    const { mission, worktree } = await mergedMission(tower)
    // Simulate the shell `git worktree remove` can leave behind on Windows: the
    // checkout registration is gone, but the directory reappears with junk.
    const realGit = tower.git.bind(tower)
    tower.git = async (cwd, args, options) => {
      const output = await realGit(cwd, args, options)
      if (args[0] === 'worktree' && args[1] === 'remove') {
        fs.mkdirSync(path.join(worktree.path, 'empty-leftover'), { recursive: true })
        fs.writeFileSync(path.join(worktree.path, 'leftover-notes.txt'), 'keep\n')
      }
      return output
    }

    const result = await tower.teardown({ force: true })

    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'removed')
    const residuals = new Map((decision.residuals ?? []).map((entry) => [entry.name, entry]))
    assert.equal(residuals.get('empty-leftover')?.action, 'removed', 'an empty directory is removed')
    assert.equal(residuals.get('leftover-notes.txt')?.action, 'kept', 'an unknown file is kept with a decision')
    assert.equal(fs.existsSync(path.join(worktree.path, 'empty-leftover')), false)
    assert.equal(fs.existsSync(path.join(worktree.path, 'leftover-notes.txt')), true)
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #242: teardown trusts only evidence it actually has. The `activity` map alone
// cannot prove a roster row stopped: an unreadable or non-authoritative catalog
// read keeps the checkout, while an authoritative read with no live row still
// removes it.
// #249: the recorded base anchor resolves already-landed work after the branch
// is gone, so a completed mission is told to record the merge instead of being
// reported as merely incomplete.
// ---------------------------------------------------------------------------

afterEach(() => {
  __testResetComponentRegistry()
})

/** Open a repo owned by `tower-agent` so the registered tool authorizes (#242). */
async function setupToolRepo(prefix) {
  const { root, repo } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  return { root, repo, tower }
}

/**
 * Minimal host context for exercising the registered `tower_teardown` tool.
 * `listDescendants` is the fake catalog read: return rows, return none, or throw.
 */
function makeToolCtx({ listDescendants = async () => [] } = {}) {
  const tools = new Map()
  const subagents = {
    list: () => ['spawn'],
    startActivation: async () => ({
      childId: 'child-1',
      result: Promise.resolve({ stopReason: 'completed', output: [] }),
    }),
    sendMessage: async () => {},
    listDescendants,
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
      return undefined
    },
    emit() {},
    tools: {
      register: (definition) => (tools.set(definition.name, definition), () => {}),
      guard: () => () => {},
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools }
}

/** A merged mission whose roster still carries a live-looking worker row (#242). */
async function mergedMissionWithLiveRow(tower) {
  const { mission, worktree } = await mergedMission(tower)
  editState(tower, (state) => {
    state.roster = [
      {
        name: 'worker-m1',
        role: 'worker',
        agentId: 'agent-live',
        missionId: mission.id,
        parentSessionId: 'tower-agent',
        state: 'active',
        cwd: worktree.path,
      },
    ]
  })
  return { mission, worktree }
}

test('#242: a throwing catalog keeps a live-looking checkout and names the cause', async () => {
  const { root, repo, tower } = await setupToolRepo('dsh-tower-teardown-catalog-throw-')
  try {
    const { mission, worktree } = await mergedMissionWithLiveRow(tower)
    const { ctx, tools } = makeToolCtx({
      listDescendants: async () => {
        throw new Error('catalog crashed')
      },
    })
    registerTowerTools(ctx)
    withRepoRootCwd(tools)

    const result = await tools.get('tower_teardown').execute({ repoRoot: repo, dry_run: true }, { agent: { id: 'tower-agent' } })
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep', JSON.stringify(decision))
    assert.match(decision.reason, /the roster row is active/)
    assert.match(decision.reason, /subagent catalog could not be read/)
    assert.match(decision.reason, /catalog crashed/, 'the operator sees the actual catalog failure')
    assert.equal(fs.existsSync(worktree.path), true, 'the checkout stays put')
    assert.equal(result.removed.includes(mission.id), false)
  } finally {
    removeTemp(root)
  }
})

test('#242: an empty catalog read is absence of evidence, not proof the agent stopped', async () => {
  const { root, repo, tower } = await setupToolRepo('dsh-tower-teardown-catalog-empty-')
  try {
    const { mission, worktree } = await mergedMissionWithLiveRow(tower)
    const { ctx, tools } = makeToolCtx({ listDescendants: async () => [] })
    registerTowerTools(ctx)
    withRepoRootCwd(tools)

    const result = await tools.get('tower_teardown').execute({ repoRoot: repo, dry_run: true }, { agent: { id: 'tower-agent' } })
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep', JSON.stringify(decision))
    assert.match(decision.reason, /the roster row is active/)
    // #287: an empty list is not authoritative; the row is quiet or unknown and
    // the keep reason names the verdict instead of asserting the agent stopped.
    assert.match(decision.reason, /liveness is (quiet|unknown)/)
    assert.match(decision.reason, /was not authoritative/)
    assert.equal(fs.existsSync(worktree.path), true)
  } finally {
    removeTemp(root)
  }
})

test('#242: an authoritative catalog read with no live row still allows removal', async () => {
  const { root, repo, tower } = await setupToolRepo('dsh-tower-teardown-catalog-authoritative-')
  try {
    const { mission, worktree } = await mergedMissionWithLiveRow(tower)
    // The parent answered: the catalog is readable, but agent-live is not running.
    const { ctx, tools } = makeToolCtx({ listDescendants: async () => [{ id: 'agent-other', activity: 'inactive' }] })
    registerTowerTools(ctx)
    withRepoRootCwd(tools)

    const result = await tools.get('tower_teardown').execute({ repoRoot: repo, dry_run: true }, { agent: { id: 'tower-agent' } })
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'remove', JSON.stringify(decision))
    assert.equal(fs.existsSync(worktree.path), true, 'a dry run removes nothing')
  } finally {
    removeTemp(root)
  }
})

test('#242: a bare activity map is not evidence of absence either, so the row stays', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-legacy-activity-')
  try {
    const { mission } = await mergedMissionWithLiveRow(tower)

    // #287 removes the pre-#242 escape hatch: a direct caller that passes only
    // `activity` has not read the catalog, so its map cannot prove the row gone.
    const legacy = await tower.teardown({ dryRun: true, activity: {} })
    const legacyDecision = legacy.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(legacyDecision.action, 'keep', JSON.stringify(legacyDecision))
    assert.match(legacyDecision.reason, /liveness is unknown/)
    assert.match(legacyDecision.reason, /no authoritative read/)

    // An observation that could not read the catalog keeps it.
    const unknown = await tower.teardown({
      dryRun: true,
      activity: {},
      parentStatus: { 'tower-agent': 'unavailable: catalog unavailable' },
      parentAuthoritative: { 'tower-agent': false },
    })
    const unknownDecision = unknown.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(unknownDecision.action, 'keep')
    assert.match(unknownDecision.reason, /subagent catalog could not be read/)
  } finally {
    removeTemp(root)
  }
})

test('#287 teardown: keep live/quiet/unknown, remove only gone — one case per verdict', async () => {
  const { root, tower } = await setupRepo('dsh-tower-teardown-liveness-')
  try {
    const { mission, worktree } = await mergedMissionWithLiveRow(tower)
    const decide = async (observation, label) => {
      const result = await tower.teardown({ dryRun: true, activity: observation.activity, parentStatus: observation.parentStatus, parentAuthoritative: observation.parentAuthoritative })
      const decision = result.decisions.find((entry) => entry.missionId === mission.id)
      assert.ok(decision, `${label}: the mission is in the teardown decision list`)
      return decision
    }
    const authoritative = { 'tower-agent': true }
    const ok = { 'tower-agent': 'ok' }

    // unknown: an unreadable read, no open attempt, no recent write.
    const unknown = await decide({ activity: {}, parentStatus: ok, parentAuthoritative: { 'tower-agent': false } }, 'unknown')
    assert.equal(unknown.action, 'keep', JSON.stringify(unknown))
    assert.match(unknown.reason, /liveness is unknown/)

    // quiet: an attempt is still open, so the agent may still answer.
    const { beginAttempt } = await import('../app/attempts.js')
    await beginAttempt(tower, { missionId: mission.id, rosterName: 'worker-m1', agentId: 'agent-live' })
    const quiet = await decide({ activity: {}, parentStatus: ok, parentAuthoritative: { 'tower-agent': false } }, 'quiet')
    assert.equal(quiet.action, 'keep', JSON.stringify(quiet))
    assert.match(quiet.reason, /liveness is quiet/)
    assert.match(quiet.reason, /may still answer/)

    // live: evidence of life beats the failed/terminal row state.
    const live = await decide({ activity: { 'agent-live': 'running' }, parentStatus: ok, parentAuthoritative: authoritative }, 'live')
    assert.equal(live.action, 'keep', JSON.stringify(live))
    assert.equal(live.reason, 'live agent')

    // gone: an authoritative read reports the agent inactive.
    const gone = await decide({ activity: { 'agent-live': 'inactive' }, parentStatus: ok, parentAuthoritative: authoritative }, 'gone')
    assert.equal(gone.action, 'remove', JSON.stringify(gone))
    assert.equal(fs.existsSync(worktree.path), true, 'a dry run removes nothing')
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// #239: the tools that decide about one mission must not pay for a catalog read
// of an unrelated mission's parent. The read is the expensive part, so the
// count of `listDescendants` calls is the property under test.
// ---------------------------------------------------------------------------

/** A tool ctx whose fake catalog records every parent it is asked about. */
function countingToolCtx() {
  /** @type {string[]} */
  const reads = []
  const { ctx, tools } = makeToolCtx({
    listDescendants: async (parent) => {
      reads.push(parent)
      return []
    },
  })
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  return { reads, ctx, tools }
}

/** A second, planned mission with a terminal roster row whose parent is readable. */
async function seedBystanderTerminalRow(tower, missionId) {
  editState(tower, (state) => {
    state.roster = [
      {
        name: 'worker-old',
        role: 'worker',
        agentId: 'agent-old',
        missionId,
        parentSessionId: 'tower-parent',
        state: 'retired',
        spawnedAt: Date.now() - 60_000,
        updatedAt: Date.now() - 60_000,
      },
    ]
  })
}

test('#239: teardown of a merged mission reads no catalog for a terminal bystander', async () => {
  const { root, repo, tower } = await setupToolRepo('dsh-tower-teardown-catalog-scope-')
  try {
    const { mission } = await mergedMission(tower)
    const bystander = await tower.plan({ missions: [{ title: 'Bystander', scope: ['src/**'] }] })
    await seedBystanderTerminalRow(tower, bystander.missions[0].id)

    const { reads, ctx, tools } = countingToolCtx()
    const result = await tools
      .get('tower_teardown')
      .execute({ repoRoot: repo, dry_run: true }, { agent: { id: 'tower-agent' } })

    assert.deepEqual(reads, [], 'a terminal row of a mission teardown cannot act on is never read')
    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'remove', 'the merged mission is still removable')
  } finally {
    removeTemp(root)
  }
})

test('#239: the merge gate reads no catalog when its mission has no roster row', async () => {
  const { root, repo, tower } = await setupToolRepo('dsh-tower-merge-catalog-scope-')
  try {
    const planned = await tower.plan({
      missions: [
        { title: 'Gate target', scope: ['src/**'] },
        { title: 'Bystander', scope: ['src/**'] },
      ],
    })
    const target = planned.missions[0]
    await seedBystanderTerminalRow(tower, planned.missions[1].id)

    const { reads, ctx, tools } = countingToolCtx()
    const result = await tools
      .get('tower_merge')
      .execute({ repoRoot: repo, missionId: target.id }, { agent: { id: 'tower-agent' } })

    assert.deepEqual(reads, [], 'the gate of a mission with no roster row reads nothing')
    assert.equal(result.ok, false, 'a planned mission is still refused')
    assert.ok(Array.isArray(result.blockers) && result.blockers.length > 0)
  } finally {
    removeTemp(root)
  }
})

test('#239: send to one target reads only that target parent', async () => {
  const { root, repo, tower } = await setupToolRepo('dsh-tower-send-catalog-scope-')
  try {
    await tower.plan({
      missions: [
        { title: 'Recipient mission', scope: ['src/**'] },
        { title: 'Bystander mission', scope: ['src/**'] },
      ],
    })
    editState(tower, (state) => {
      state.roster = [
        {
          name: 'worker-a',
          role: 'worker',
          agentId: 'agent-a',
          missionId: 'M1',
          parentSessionId: 'tower-parent-a',
          state: 'active',
        },
        {
          name: 'worker-b',
          role: 'worker',
          agentId: 'agent-b',
          missionId: 'M2',
          parentSessionId: 'tower-parent-b',
          state: 'active',
        },
      ]
    })

    const { reads, ctx, tools } = countingToolCtx()
    const result = await tools
      .get('tower_send')
      .execute({ repoRoot: repo, to: 'worker-a', subject: 'hello', body: 'read me' }, { agent: { id: 'tower-agent' } })

    assert.deepEqual(reads, ['tower-parent-a'], 'only the target parent is read')
    assert.equal(result.deliveries.length, 1)
    assert.equal(result.deliveries[0].target, 'worker-a')
  } finally {
    removeTemp(root)
  }
})

test('#249: a deleted base branch still resolves the recorded anchor for landed work', async () => {
  const { root, repo, tower } = await setupRepo('dsh-tower-teardown-base-anchor-')
  try {
    const { mission, worktree } = await activeMission(tower, 'Landed completed mission')
    fs.mkdirSync(path.join(worktree.path, 'src'), { recursive: true })
    fs.writeFileSync(path.join(worktree.path, 'src', 'landed.txt'), 'landed\n')
    git(worktree.path, ['add', '-A'])
    git(worktree.path, ['commit', '-m', 'landed'])
    const before = await tower.load()
    const record = before.missions.find((entry) => entry.id === mission.id)
    const base = before.base

    // The mission branch's content reaches the base without the merge record;
    // a later base commit keeps the branch tip distinct from the base tip.
    git(repo, ['merge', '--ff-only', record.worktree.branch])
    fs.writeFileSync(path.join(repo, 'after-merge.txt'), 'after\n')
    git(repo, ['add', '-A'])
    git(repo, ['commit', '-m', 'after the landed branch'])
    editState(tower, (state) => {
      const row = state.missions.find((entry) => entry.id === mission.id)
      row.status = 'completed'
      row.updatedAt = Date.now()
    })
    // Reanchor while the branch still exists, so the recorded anchor is the
    // landed tip; then delete the branch the name used to resolve.
    await tower.init({ reanchor: true, base })
    git(repo, ['checkout', '--detach'])
    git(repo, ['branch', '-D', base])

    const result = await tower.teardown({ dryRun: true })

    const decision = result.decisions.find((entry) => entry.missionId === mission.id)
    assert.equal(decision.action, 'keep', JSON.stringify(decision))
    assert.match(decision.reason, /already in the base — record it first/)
    assert.equal(fs.existsSync(worktree.path), true)
  } finally {
    removeTemp(root)
  }
})

/**
 * #261: replace `tower.git` so a `worktree remove` of exactly `targetPath`
 * fails with `error`; every other call (including other removals) stays real.
 */
function failRemoveFor(tower, targetPath, error) {
  const realGit = tower.git.bind(tower)
  tower.git = async (cwd, args, options) => {
    if (args[0] === 'worktree' && args[1] === 'remove' && args.includes(targetPath)) throw error
    return realGit(cwd, args, options)
  }
}

test('#261: the bounded pool produces the same decisions as a serial run', async () => {
  async function run(concurrency) {
    const { root, tower } = await setupRepo('dsh-tower-pool-order-')
    try {
      const missions = []
      for (const title of ['Pool one', 'Pool two', 'Pool three']) missions.push(await mergedMission(tower, title))
      // The middle candidate fails permanently (one attempt), so both paths carry
      // a keep between two removed decisions.
      failRemoveFor(tower, missions[1].worktree.path, new Error('synthetic permanent removal failure'))
      const result = await teardown(tower, {}, { concurrency })
      return { decisions: result.decisions, removed: result.removed }
    } finally {
      removeTemp(root)
    }
  }

  const serial = await run(1)
  const pooled = await run(TEARDOWN_CONCURRENCY)
  assert.deepEqual(pooled.decisions, serial.decisions)
  assert.deepEqual(pooled.removed, serial.removed)
  assert.deepEqual(serial.decisions.map((decision) => decision.action), ['removed', 'keep', 'removed'])
  assert.equal(serial.decisions[1].attempts, 1)
  assert.match(serial.decisions[1].reason, /remove failed after 1 attempt\(s\)/)
})

test('#261: one failing candidate keeps only itself and the batch writes state once', async () => {
  const { root, tower } = await setupRepo('dsh-tower-pool-isolation-')
  try {
    const missions = []
    for (const title of ['Isolation one', 'Isolation two', 'Isolation three']) missions.push(await mergedMission(tower, title))
    failRemoveFor(tower, missions[1].worktree.path, new Error('synthetic permanent removal failure'))
    const realWriteState = tower.writeState.bind(tower)
    let writes = 0
    tower.writeState = async (state, held) => {
      writes += 1
      return realWriteState(state, held)
    }
    const result = await tower.teardown({})

    assert.equal(writes, 1)
    assert.deepEqual(result.removed, [missions[0].mission.id, missions[2].mission.id])
    assert.deepEqual(result.decisions.map((decision) => [decision.missionId, decision.action]), [
      [missions[0].mission.id, 'removed'],
      [missions[1].mission.id, 'keep'],
      [missions[2].mission.id, 'removed'],
    ])
    assert.match(result.decisions[1].reason, /remove failed after 1 attempt\(s\)/)
    assert.equal(fs.existsSync(missions[0].worktree.path), false)
    assert.equal(fs.existsSync(missions[1].worktree.path), true)
    assert.equal(fs.existsSync(missions[2].worktree.path), false)
  } finally {
    removeTemp(root)
  }
})

test('#261: four removals are recorded in a single state commit', async () => {
  const { root, tower } = await setupRepo('dsh-tower-pool-commit-')
  try {
    const missions = []
    for (const title of ['Commit one', 'Commit two', 'Commit three', 'Commit four']) missions.push(await mergedMission(tower, title))
    const before = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision
    const realWriteState = tower.writeState.bind(tower)
    let writes = 0
    tower.writeState = async (state, held) => {
      writes += 1
      return realWriteState(state, held)
    }
    const result = await tower.teardown({})

    assert.equal(writes, 1)
    assert.equal(result.removed.length, 4)
    assert.deepEqual(result.decisions.map((decision) => decision.action), ['removed', 'removed', 'removed', 'removed'])
    assert.deepEqual(result.decisions.map((decision) => decision.missionId), missions.map((entry) => entry.mission.id))
    const after = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision
    assert.equal(after, before + 1)
    for (const entry of missions) assert.equal(fs.existsSync(entry.worktree.path), false)
  } finally {
    removeTemp(root)
  }
})

test('#261: a revision landed mid-batch fails closed without clobbering it', async () => {
  const { root, tower } = await setupRepo('dsh-tower-pool-stale-')
  try {
    const first = await mergedMission(tower, 'Stale first')
    const second = await mergedMission(tower, 'Stale second')
    const realGit = tower.git.bind(tower)
    let foreignRevision = null
    let flipped = false
    tower.git = async (cwd, args, options) => {
      const result = await realGit(cwd, args, options)
      if (!flipped && args[0] === 'worktree' && args[1] === 'remove' && args.includes(first.worktree.path)) {
        flipped = true
        // A foreign writer lands between the two candidates: state moves on and
        // the second mission is no longer removable.
        editState(tower, (state) => {
          state.missions.find((entry) => entry.id === second.mission.id).status = 'active'
        })
        foreignRevision = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8')).revision
      }
      return result
    }
    const realWriteState = tower.writeState.bind(tower)
    let writes = 0
    tower.writeState = async (state, held) => {
      writes += 1
      return realWriteState(state, held)
    }

    let error = null
    try {
      await teardown(tower, {}, { concurrency: 1 })
    } catch (caught) {
      error = caught
    }

    assert.ok(error, 'the batch should fail closed')
    assert.equal(error.code, 'stale-base')
    assert.match(error.message, /No state was written/)
    assert.match(error.message, new RegExp(first.mission.id))
    assert.equal(writes, 0)
    const state = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
    assert.equal(state.revision, foreignRevision)
    assert.equal(state.missions.find((entry) => entry.id === second.mission.id).status, 'active')
    assert.equal(fs.existsSync(first.worktree.path), false)
    assert.equal(fs.existsSync(second.worktree.path), true)
  } finally {
    removeTemp(root)
  }
})

test('#261: mapBounded never exceeds four lanes and keeps input order', async () => {
  assert.equal(TEARDOWN_CONCURRENCY, 4)
  assert.deepEqual(await mapBounded([], 4, async () => 1), [])
  const items = [0, 1, 2, 3, 4, 5]
  let running = 0
  let peak = 0
  const results = await mapBounded(items, 99, async (item) => {
    running += 1
    peak = Math.max(peak, running)
    await new Promise((resolve) => setTimeout(resolve, (items.length - item) * 5))
    running -= 1
    return item * 10
  })
  assert.deepEqual(results, [0, 10, 20, 30, 40, 50])
  assert.equal(peak, TEARDOWN_CONCURRENCY)
})

test('#261: mapBounded stops starting work after the first rejection', async () => {
  const started = []
  const finished = []
  let error = null
  try {
    await mapBounded([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item)
      if (item === 1) throw new Error('lane boom')
      await new Promise((resolve) => setTimeout(resolve, 20))
      finished.push(item)
      return item
    })
  } catch (caught) {
    error = caught
  }
  assert.ok(error)
  assert.equal(error.message, 'lane boom')
  // The in-flight sibling finishes and is awaited; nothing new starts afterwards.
  assert.deepEqual(started, [0, 1])
  assert.deepEqual(finished, [0])
})


