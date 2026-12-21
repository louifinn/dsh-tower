import './helpers/ptc-stub.mjs'
// #349 read-path guarantees and output equality:
//  * read-only tools write nothing through the StorePort — no state, activity,
//    board or lock file changes — and in particular tower_finding list and
//    tower_batch status no longer rewrite the board;
//  * tower_inspect preflight writes only its documented gate.aggregate
//    activity telemetry, never state/board/locks;
//  * normal outputs are byte-for-byte equal across a cold and a warm cached
//    call, and a state mutation or corrupt state is observed by the next call
//    (no stale cross-call leakage).
import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { buildFixture, fixtureDefinition, removeFixture, SLOW_DISK_DELAY_MS } from '../scripts/bench/fixtures.mjs'
import { resetBenchTiming, callRegisteredTool, createBenchHarness, createSubagentsCatalog, towerExecFor } from '../scripts/bench/harness.mjs'
import { createDefaultDeps } from '../adapters/default.js'

/** @type {Awaited<ReturnType<typeof buildFixture>>} */
let fixture
/** @type {any} */
let harness
/** @type {Array<{ method: string, args: any[] }>} */
let writes = []
let paths

const WRITE_METHODS = new Set([
  'acquireCommitLock',
  'appendJsonl',
  'appendLockHold',
  'appendText',
  'clearStateCommitLock',
  'copyFileExclusive',
  'ensureDir',
  'releaseCommitLock',
  'rename',
  'renameWithRetry',
  'rmdir',
  'symlink',
  'unlink',
  'withGitLock',
  'withLock',
  'writeJsonAtomic',
  'writeJsonAtomicSync',
  'writeStateLocked',
  'writeText',
])

function trackingStore(base) {
  // The real StorePort is frozen and non-configurable, so wrap by copying its
  // callable surface (all implementations are closure functions, no `this`).
  const wrapped = { ...base }
  for (const prop of WRITE_METHODS) {
    const value = base[prop]
    if (typeof value !== 'function') continue
    wrapped[prop] = (...args) => {
      writes.push({ method: prop, args })
      return value(...args)
    }
  }
  return wrapped
}

function call(tool, args = {}) {
  return callRegisteredTool(harness.tools, tool, args, towerExecFor(fixture.repo))
}

function snapshotTree(dir) {
  const out = new Map()
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const stat = fs.statSync(full)
        out.set(path.relative(dir, full), { bytes: fs.readFileSync(full), mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino })
      }
    }
  }
  walk(dir)
  return out
}

function snapshotExtra(files) {
  const out = new Map()
  for (const file of files) {
    if (!fs.existsSync(file)) continue
    const stat = fs.statSync(file)
    out.set(file, { bytes: fs.readFileSync(file), mtimeMs: stat.mtimeMs, size: stat.size, ino: stat.ino })
  }
  return out
}

function assertUnchanged(before, after, label) {
  assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(), `${label}: file set must not change`)
  for (const [name, prior] of before) {
    const later = after.get(name)
    assert.deepEqual(later.bytes, prior.bytes, `${label}: ${name} bytes changed`)
    assert.equal(later.mtimeMs, prior.mtimeMs, `${label}: ${name} mtime changed (file was rewritten)`)
    assert.equal(later.ino, prior.ino, `${label}: ${name} identity changed`)
  }
}

before(async () => {
  fixture = await buildFixture(fixtureDefinition('small'), { slowDiskDelayMs: SLOW_DISK_DELAY_MS })
  const base = createDefaultDeps()
  const deps = createDefaultDeps({ store: trackingStore(base.store) })
  harness = createBenchHarness(deps, { timing: false, subagents: createSubagentsCatalog(fixture.rosterCatalog) })
  paths = base.store.pathsFor(path.join(fixture.repo, '.git'))
})

after(() => {
  if (harness) harness.dispose()
  resetBenchTiming()
  if (fixture) removeFixture(fixture)
})

const PURE_READS = [
  ['tower_inspect', { view: 'status' }],
  ['tower_inspect', { view: 'status', missionId: 'M3' }],
  ['tower_inspect', { view: 'roster' }],
  ['tower_inspect', { view: 'findings', missionId: 'M3' }],
  ['tower_inspect', { view: 'diff', missionId: 'M1' }],
  ['tower_inspect', { view: 'doctor' }],
  ['tower_finding', { op: 'list' }],
  ['tower_batch', { action: 'status' }],
  ['tower_recover', { action: 'status' }],
  ['tower_resource', { action: 'status' }],
  ['tower_import', { op: 'map', action: 'status' }],
]

test('pure read paths write nothing: no state, activity, board or lock file changes through the StorePort', async () => {
  const stateDir = paths.dir
  const boardCandidates = [path.join(fixture.repo, 'MISSIONS.md'), path.join(stateDir, 'MISSIONS.md')]
  const stateBefore = snapshotTree(stateDir)
  const boardBefore = snapshotExtra(boardCandidates)
  assert.ok(stateBefore.size > 0, 'fixture state directory is populated')
  // tower_init/plan seeded a board; the read paths below must not rewrite it.
  assert.ok(boardBefore.size > 0 || [...stateBefore.keys()].some((name) => name.endsWith('MISSIONS.md')), 'fixture has a board file to protect')
  writes = []
  for (const [tool, args] of PURE_READS) {
    const value = await call(tool, args)
    assert.ok(value && typeof value === 'object', `${tool} returned an object`)
    assert.deepEqual(writes, [], `${tool} ${JSON.stringify(args)} wrote through the StorePort: ${writes.map((entry) => entry.method).join(', ')}`)
  }
  assert.deepEqual(writes, [], 'no read path acquired a lock or appended activity')
  assertUnchanged(stateBefore, snapshotTree(stateDir), 'state directory after pure reads')
  assertUnchanged(boardBefore, snapshotExtra(boardCandidates), 'repository board after pure reads')
  assert.equal(fs.existsSync(paths.lock), false, 'no state lock was created')
  assert.equal(fs.existsSync(paths.gitLock), false, 'no git lock was created')
})

test('normal outputs are equal cold to warm, and the read views keep their shape without degradation markers', async () => {
  for (const [tool, args] of PURE_READS) {
    const first = await call(tool, args)
    const second = await call(tool, args)
    assert.deepEqual(second, first, `${tool} ${JSON.stringify(args)} output must be identical on a warm cached call`)
    for (const marker of ['degraded', 'budgetExceeded', 'degradedReason']) {
      assert.equal(Object.hasOwn(first, marker), false, `${tool} normal output carries no ${marker}`)
    }
  }
  const preflightFirst = await call('tower_inspect', { view: 'preflight', missionId: 'M1' })
  const preflightSecond = await call('tower_inspect', { view: 'preflight', missionId: 'M1' })
  assert.deepEqual(preflightSecond, preflightFirst, 'normal preflight output is identical on a warm cached call')
  assert.equal(preflightFirst.status, 'complete')
  assert.equal(Object.hasOwn(preflightFirst, 'degraded'), false)
})

test('preflight writes only its documented gate.aggregate activity telemetry — never state, board or locks', async () => {
  const stateDir = paths.dir
  const boardCandidates = [path.join(fixture.repo, 'MISSIONS.md'), path.join(stateDir, 'MISSIONS.md')]
  const stateBefore = snapshotTree(stateDir)
  const boardBefore = snapshotExtra(boardCandidates)
  const activityBefore = fs.readFileSync(paths.activity)
  writes = []
  const view = await call('tower_inspect', { view: 'preflight', missionId: 'M1' })
  assert.equal(view.status, 'complete')
  assert.ok(writes.length >= 1, 'the complete preflight recorded its activity row')
  for (const entry of writes) {
    assert.equal(entry.method, 'appendJsonl', `only an activity append is allowed, saw ${entry.method}`)
    assert.equal(entry.args[0], paths.activity, 'the append destination is the activity log')
  }
  const stateAfter = snapshotTree(stateDir)
  // Every file except the activity log is untouched byte-for-byte and mtime-for-mtime.
  const filteredBefore = new Map([...stateBefore].filter(([name]) => name !== path.basename(paths.activity)))
  const filteredAfter = new Map([...stateAfter].filter(([name]) => name !== path.basename(paths.activity)))
  assertUnchanged(filteredBefore, filteredAfter, 'state directory except activity log after preflight')
  assertUnchanged(boardBefore, snapshotExtra(boardCandidates), 'board after preflight')
  assert.equal(fs.existsSync(paths.lock), false, 'preflight created no state lock')
  assert.equal(fs.existsSync(paths.gitLock), false, 'preflight created no git lock')
  const activityAfter = fs.readFileSync(paths.activity)
  assert.deepEqual(activityAfter.subarray(0, activityBefore.length), activityBefore, 'activity log is append-only')
  const appended = activityAfter.subarray(activityBefore.length).toString('utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  assert.equal(appended.length, 1)
  assert.equal(appended[0].type, 'gate.aggregate')
  assert.equal(appended[0].missionId, 'M1')
})

test('a mutation is visible to the next cached read, and corrupt state is reported instead of serving the old snapshot', async () => {
  const before = await call('tower_inspect', { view: 'status' })
  const previousRevision = before.revision
  const listBefore = await call('tower_finding', { op: 'list' })
  const totalBefore = Number.isInteger(listBefore.total) ? listBefore.total : (listBefore.findings?.length ?? 0)
  const reported = await call('tower_finding', {
    op: 'report',
    type: 'bug',
    title: 'cache freshness probe',
    summary: 'a report mutates state and must appear immediately in the next list',
    details: 'revision-correct read test',
    suggested_fix: 'none needed',
    missionId: 'M1',
  })
  assert.ok(reported && typeof reported === 'object', 'the report mutation returned its finding')
  const listAfter = await call('tower_finding', { op: 'list' })
  const totalAfter = Number.isInteger(listAfter.total) ? listAfter.total : (listAfter.findings?.length ?? 0)
  assert.equal(totalAfter, totalBefore + 1, 'tower_finding list observes the newly reported finding immediately')
  assert.equal(listAfter.findings.some((finding) => finding.title === 'cache freshness probe'), true)
  const afterReport = await call('tower_inspect', { view: 'status' })
  assert.ok(afterReport.revision > previousRevision, 'the next status read observes the finding mutation')
  const mutated = await call('tower_mission', { missionId: 'M1', note: 'fresh after cache' })
  assert.ok(mutated.revision > afterReport.revision, 'tower_mission committed another revision')
  const afterMutation = await call('tower_inspect', { view: 'status' })
  assert.equal(afterMutation.revision, mutated.revision, 'the next status read observes the committed revision')
  assert.equal(afterMutation.missions.length, before.missions.length)

  // Corrupt the state document: the cached old snapshot must not be returned.
  const goodBytes = fs.readFileSync(paths.state)
  fs.writeFileSync(paths.state, '{"schemaVersion":5,"revision":', 'utf8')
  const degraded = await call('tower_inspect', { view: 'status' })
  assert.equal(typeof degraded.stateError, 'string')
  assert.match(degraded.stateError, /state-corrupt|corrupt tower state/)
  assert.deepEqual(degraded.missions, [], 'corrupt state degrades to an empty dashboard, never the cached missions')
  assert.equal(degraded.ok, false)
  // Restoring the committed document returns the fresh committed revision.
  fs.writeFileSync(paths.state, goodBytes)
  const restored = await call('tower_inspect', { view: 'status' })
  assert.equal(restored.revision, mutated.revision)
  assert.equal(restored.missions.length, before.missions.length)
})
