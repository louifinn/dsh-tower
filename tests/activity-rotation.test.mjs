import './helpers/ptc-stub.mjs'
// Bounded activity-log rotation (#M76, W5-B).
//
// activity.jsonl is the append-only audit trail. It must stay bounded without
// ever losing a line that was already written: the live file is renamed to a
// numbered segment, reads follow the segments in chronological order, and a
// failed rotation falls back to appending to the live file instead of dropping
// the record. These tests use real temp files (the adapter is the unit that
// owns the filesystem) but no Git repository and no timers.
//
// Run with: node --test tests/activity-rotation.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import {
  appendJsonl,
  appendTelemetryJsonl,
  activityPolicy,
  activityRotationPlan,
  activitySegmentIndices,
  activitySegmentPath,
  parseJsonlText,
  repoLogPolicy,
  shouldRotateActivity,
} from '../adapters/persistence.js'
import {
  appendLockHold,
  inspectActivityLog,
  lockHoldsPath,
  pathsFor,
  readActivityTail,
  readTextTail,
  withGitLock,
  withLock,
} from '../adapters/store.js'

const lineBytes = (value) => Buffer.byteLength(`${JSON.stringify(value)}\n`, 'utf8')

function tempFile(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-activity-'))
  t.after(() => removeTemp(root))
  return { root, file: path.join(root, 'activity.jsonl') }
}

test('activityPolicy keeps the bounded default, disables on zero and clamps retention', () => {
  assert.deepEqual(activityPolicy(), { maxBytes: 4 * 1024 * 1024, retention: 5, enabled: true })
  assert.deepEqual(activityPolicy({ maxBytes: 0 }), { maxBytes: 0, retention: 5, enabled: false })
  assert.deepEqual(activityPolicy({ maxBytes: 1024, retention: 0 }), { maxBytes: 1024, retention: 1, enabled: true })
  assert.deepEqual(activityPolicy({ maxBytes: -1, retention: 1000 }), { maxBytes: 0, retention: 100, enabled: false })
})

test('activitySegmentIndices parses only numbered siblings and orders them ascending', () => {
  assert.deepEqual(
    activitySegmentIndices('/tmp/activity.jsonl', [
      'activity.jsonl',
      'activity.jsonl.1',
      'activity.jsonl.10',
      'activity.jsonl.2',
      'activity.jsonl.0',
      'activity.jsonl.x',
      'other.jsonl.3',
      'activity.jsonl.2.bak',
    ]),
    [1, 2, 10],
  )
  assert.deepEqual(activitySegmentIndices('/tmp/activity.jsonl', []), [])
})

test('shouldRotateActivity only crosses a positive cap on a non-empty live file', () => {
  assert.equal(shouldRotateActivity(0, 10, 5), false)
  assert.equal(shouldRotateActivity(5, 10, 5), true)
  assert.equal(shouldRotateActivity(5, 10, 0), false)
  assert.equal(shouldRotateActivity(5, 1, 100), false)
})

test('activityRotationPlan prunes the whole window above retention, shifts up, then rotates the live file', () => {
  const file = path.join(os.tmpdir(), 'activity.jsonl')
  const plan = activityRotationPlan(file, 2)
  // Every stale segment must go, not only the oldest index: lowering retention
  // from 4 to 2 has to remove `.2`, `.3` and `.4` on the next rotation.
  assert.deepEqual(plan.remove, Array.from({ length: 99 }, (_, offset) => `${file}.${offset + 2}`))
  assert.deepEqual(plan.moves, [{ from: `${file}.1`, to: `${file}.2` }])
  assert.equal(plan.liveTo, `${file}.1`)

  assert.deepEqual(activityRotationPlan(file, 1).remove, Array.from({ length: 100 }, (_, offset) => `${file}.${offset + 1}`))

  const plan3 = activityRotationPlan(file, 3)
  assert.deepEqual(plan3.remove, Array.from({ length: 98 }, (_, offset) => `${file}.${offset + 3}`))
  assert.deepEqual(plan3.moves, [
    { from: `${file}.2`, to: `${file}.3` },
    { from: `${file}.1`, to: `${file}.2` },
  ])

  // The top of the range is the adapter's own clamp: no removal beyond 100.
  assert.deepEqual(activityRotationPlan(file, 100).remove, [`${file}.100`])
  assert.deepEqual(activityRotationPlan(file, 1000).remove, [`${file}.100`])
})

test('lowering retention prunes every higher segment and keeps the newest data', async (t) => {
  const { root, file } = tempFile(t)
  const writeLines = (target, entries) => {
    fs.writeFileSync(target, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''), 'utf8')
  }
  // Four rotated segments (.1 newest … .4 oldest) plus the live file, as left
  // behind by retention 4. Line id 4 is the newest line.
  writeLines(file, [{ index: 4 }])
  for (let index = 1; index <= 4; index += 1) writeLines(activitySegmentPath(file, index), [{ index: 4 - index }])

  await appendJsonl(file, { index: 5 }, { maxBytes: 1, retention: 2 })

  const names = fs.readdirSync(root).filter((name) => /^activity\.jsonl\.\d+$/.test(name)).sort()
  assert.deepEqual(names, ['activity.jsonl.1', 'activity.jsonl.2'], 'stale segments above the new retention are gone')
  // The retained history is the newest suffix: 0, 1 and 2 were pruned.
  assert.deepEqual((await readActivityTail(file, 100)).map((entry) => entry.index), [3, 4, 5])
  assert.equal(fs.readFileSync(activitySegmentPath(file, 2), 'utf8'), '{"index":3}\n')
  assert.equal(fs.readFileSync(activitySegmentPath(file, 1), 'utf8'), '{"index":4}\n')

  const inspected = await inspectActivityLog(file, { maxBytes: 1, retention: 2 })
  assert.equal(inspected.retention, 2)
  assert.deepEqual(inspected.segments.map((segment) => segment.index), [1, 2])
})

test('appending past the cap rotates and keeps the newest retention segments plus the live file', async (t) => {
  const { file } = tempFile(t)
  const entries = Array.from({ length: 5 }, (_, index) => ({ at: `2026-11-12T00:00:0${index}Z`, type: 'mission.note', index }))
  const maxBytes = Math.ceil(lineBytes(entries[0]) * 1.5)
  for (const entry of entries) await appendJsonl(file, entry, { maxBytes, retention: 2 })

  for (const index of [0, 1]) {
    assert.equal(fs.existsSync(activitySegmentPath(file, index + 1)), true, `expected segment ${index + 1}`)
  }
  // Entries 0 and 1 are the two oldest and fall outside retention 2 + live.
  assert.deepEqual((await readActivityTail(file, 100)).map((entry) => entry.index), [2, 3, 4])
  assert.deepEqual((await readActivityTail(file, 2)).map((entry) => entry.index), [3, 4])

  const inspected = await inspectActivityLog(file, { maxBytes, retention: 2 })
  assert.equal(inspected.rotationEnabled, true)
  assert.equal(inspected.retention, 2)
  assert.deepEqual(inspected.segments.map((segment) => segment.index), [1, 2])
  assert.ok(inspected.rotatedBytes > 0)
  assert.ok(inspected.liveBytes > 0)
})

test('readActivityTail tolerates corrupt and truncated lines across segments', async (t) => {
  const { file } = tempFile(t)
  const entries = Array.from({ length: 4 }, (_, index) => ({ index }))
  const maxBytes = Math.ceil(lineBytes(entries[0]) * 1.5)
  for (const entry of entries) await appendJsonl(file, entry, { maxBytes, retention: 3 })

  fs.appendFileSync(file, 'not-json-at-all\n{"index": 99', 'utf8')
  fs.appendFileSync(activitySegmentPath(file, 1), 'also broken\n', 'utf8')

  const tail = await readActivityTail(file, 100)
  assert.deepEqual(tail.map((entry) => entry.index), [0, 1, 2, 3])
})

test('a rotation failure falls back to the live file and never loses the appended line', async (t) => {
  const { file } = tempFile(t)
  const first = { index: 0 }
  const second = { index: 1 }
  const maxBytes = 1 // every non-empty append wants to rotate
  await appendJsonl(file, first, { maxBytes, retention: 1 })

  // A directory where the oldest segment belongs makes the unlink/rename of
  // the rotation plan fail; the adapter must append to the live file instead.
  fs.mkdirSync(activitySegmentPath(file, 1))
  await appendJsonl(file, second, { maxBytes, retention: 1 })

  const live = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.deepEqual(live, [first, second])
  assert.equal(fs.statSync(activitySegmentPath(file, 1)).isDirectory(), true)
})

test('rotation disabled keeps appending to the live file without creating segments', async (t) => {
  const { file } = tempFile(t)
  for (let index = 0; index < 3; index += 1) await appendJsonl(file, { index }, { maxBytes: 0 })
  assert.deepEqual((await readActivityTail(file, 10)).map((entry) => entry.index), [0, 1, 2])
  assert.equal(fs.existsSync(activitySegmentPath(file, 1)), false)
  const inspected = await inspectActivityLog(file, { maxBytes: 0 })
  assert.equal(inspected.rotationEnabled, false)
  assert.deepEqual(inspected.segments, [])
})

// #224: lock-holds.jsonl is the same kind of append-only telemetry as
// activity.jsonl (one line per lock release) but it grew without bound. It now
// goes through the very same rotation primitives, with the policy read from the
// repository layer inside the store adapter — the release callers only ever pass
// lock options, so nothing in app/** can thread a cap through to them.
function tempTower(t, config) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-lock-holds-'))
  t.after(() => removeTemp(root))
  const paths = pathsFor(root)
  fs.mkdirSync(paths.dir, { recursive: true })
  if (config !== undefined) fs.writeFileSync(path.join(paths.dir, 'config.json'), JSON.stringify(config), 'utf8')
  return { root, paths, file: lockHoldsPath(paths) }
}

/** Total bytes of the live log plus every rotated segment. */
function logBytes(file) {
  const indices = activitySegmentIndices(file, fs.readdirSync(path.dirname(file)))
  return fs.statSync(file).size + indices.reduce((sum, index) => sum + fs.statSync(activitySegmentPath(file, index)).size, 0)
}

function holdRecords(file) {
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
}

test('the lock-hold rotation policy is read from the repository layer, not threaded from the app', async (t) => {
  const { paths, file } = tempTower(t)
  // No repository layer, malformed text and an oversized document all fall back
  // to the documented bounded default instead of failing a lock release.
  assert.deepEqual(await repoLogPolicy(paths.dir, 'lockHolds'), { maxBytes: 4 * 1024 * 1024, retention: 5, enabled: true })
  fs.writeFileSync(path.join(paths.dir, 'config.json'), '{ not json', 'utf8')
  assert.deepEqual(await repoLogPolicy(paths.dir, 'lockHolds'), { maxBytes: 4 * 1024 * 1024, retention: 5, enabled: true })
  fs.writeFileSync(path.join(paths.dir, 'config.json'), JSON.stringify({ lockHolds: { maxBytes: 0, retention: 0 } }), 'utf8')
  // `retention: 0` is refused by the schema; an adapter that still sees it clamps
  // to the smallest window rather than writing an unrotatable log.
  assert.deepEqual(await repoLogPolicy(paths.dir, 'lockHolds'), { maxBytes: 0, retention: 1, enabled: false })
  fs.writeFileSync(path.join(paths.dir, 'config.json'), JSON.stringify({ lockHolds: { maxBytes: 1024, retention: 3 } }), 'utf8')
  assert.deepEqual(await repoLogPolicy(paths.dir, 'lockHolds'), { maxBytes: 1024, retention: 3, enabled: true })
  // The activity group is a different key: it must not leak into lock-holds.
  assert.deepEqual(await repoLogPolicy(paths.dir, 'activity'), { maxBytes: 4 * 1024 * 1024, retention: 5, enabled: true })
  // #224: the path stays derived. `pathsFor` is compared key-for-key with the
  // in-memory port double, so the log may not become a key of it.
  assert.equal(Object.prototype.hasOwnProperty.call(paths, 'lockHolds'), false)
  assert.equal(file, path.join(paths.dir, 'lock-holds.jsonl'))
})

test('a synthetic 5 MiB lock-hold log rotates at the next release and the shared helper sees its segments', async (t) => {
  const MAX_BYTES = 1024 * 1024
  const RETENTION = 5
  const FIVE_MIB = 5 * 1024 * 1024
  const { paths, file } = tempTower(t, { lockHolds: { maxBytes: MAX_BYTES, retention: RETENTION } })
  // Stale segments an older, higher retention would have left behind: they must
  // shift up rather than be re-read as the newest history.
  const stale = `${JSON.stringify({ at: 1, ms: 1, pid: 1 })}\n`.repeat(8192)
  const STALE_BYTES = Buffer.byteLength(stale, 'utf8')
  for (let index = 1; index <= 3; index += 1) fs.writeFileSync(activitySegmentPath(file, index), stale, 'utf8')
  // The unbounded log from before #224: 5 MiB of real JSONL records.
  const record = `${JSON.stringify({ at: 0, ms: 7, pid: 1 })}\n`
  const live = record.repeat(Math.ceil(FIVE_MIB / Buffer.byteLength(record, 'utf8')))
  fs.writeFileSync(file, live, 'utf8')
  assert.ok(fs.statSync(file).size >= FIVE_MIB, 'the fixture is a 5 MiB live log')
  const before = logBytes(file)

  // One mutation is enough: the rotation runs inside the lock release, before the
  // new telemetry line is appended.
  assert.equal(await withLock(paths, async () => 'mutation-applied'), 'mutation-applied')

  const log = await inspectActivityLog(file, { maxBytes: MAX_BYTES, retention: RETENTION })
  assert.equal(log.rotationEnabled, true)
  assert.equal(log.retention, RETENTION)
  // Same `<file>.<index>` naming as the activity log, so the same helper (and
  // tower_status) discovers both logs without knowing which one it has.
  assert.deepEqual(log.segments.map((segment) => segment.index), [1, 2, 3, 4])
  assert.deepEqual(activitySegmentIndices(file, fs.readdirSync(paths.dir)), [1, 2, 3, 4])
  // The 5 MiB file is now segment `.1` untouched; the three stale segments moved
  // up by one and no history was dropped.
  assert.equal(log.segments.find((segment) => segment.index === 1).bytes, Buffer.byteLength(live, 'utf8'))
  assert.deepEqual(log.segments.filter((segment) => segment.index > 1).map((segment) => segment.bytes), [STALE_BYTES, STALE_BYTES, STALE_BYTES])
  // The rotation is bounded: the whole window stays inside maxBytes*(retention+1)
  // and nothing that was already written disappeared.
  assert.ok(log.liveBytes + log.rotatedBytes <= MAX_BYTES * (RETENTION + 1), 'the rotated window is bounded')
  assert.ok(log.liveBytes + log.rotatedBytes >= before, 'rotation never drops a line that was already written')
  // The release itself appended to a fresh live file after the rename.
  const appended = holdRecords(file)
  assert.equal(appended.length, 1, 'only the new telemetry line is in the fresh live file')
  assert.equal(appended[0].pid, process.pid)
  // tower_status / doctor read the tail through the same rotation-aware reader.
  assert.deepEqual((await readActivityTail(file, 2)).map((entry) => entry.ms), [7, appended[0].ms])
})

test('lock-hold appends stay inside maxBytes*(retention+1) and keep the newest records', async (t) => {
  const MAX_BYTES = 512
  const RETENTION = 2
  const { paths, file } = tempTower(t, { lockHolds: { maxBytes: MAX_BYTES, retention: RETENTION } })
  const TOTAL = 120
  for (let index = 0; index < TOTAL; index += 1) await appendLockHold(paths, { at: index, ms: index, pid: process.pid })

  const log = await inspectActivityLog(file, { maxBytes: MAX_BYTES, retention: RETENTION })
  assert.deepEqual(log.segments.map((segment) => segment.index), [1, 2])
  assert.ok(log.liveBytes + log.rotatedBytes <= MAX_BYTES * (RETENTION + 1), `${log.liveBytes + log.rotatedBytes} B fits the ${MAX_BYTES} B window`)
  // Nothing already written is dropped from the newest suffix, in order.
  assert.deepEqual((await readActivityTail(file, 3)).map((entry) => entry.at), [TOTAL - 3, TOTAL - 2, TOTAL - 1])
  // A second process-wide source of lock-holds (the git mutex) lands in the same
  // log through the same appender, distinguishable by `kind`.
  assert.equal(await withGitLock(paths, async () => 'git-applied'), 'git-applied')
  const records = holdRecords(file)
  assert.equal(records.at(-1).kind, 'git')
  assert.equal(records.at(-1).ms >= 0, true)
})

test('lockHolds.maxBytes: 0 keeps today\'s single unbounded file', async (t) => {
  const { paths, file } = tempTower(t, { lockHolds: { maxBytes: 0 } })
  assert.equal(await withLock(paths, async () => 'state'), 'state')
  assert.equal(await withGitLock(paths, async () => 'git'), 'git')
  assert.deepEqual(activitySegmentIndices(file, fs.readdirSync(paths.dir)), [])
  assert.equal(fs.existsSync(activitySegmentPath(file, 1)), false)
  const records = holdRecords(file)
  assert.equal(records.length, 2, 'both releases are recorded in the single file')
  assert.equal(records[0].pid, process.pid)
  assert.equal(records[1].kind, 'git')
  const log = await inspectActivityLog(file, { maxBytes: 0 })
  assert.equal(log.rotationEnabled, false)
  assert.equal(log.maxBytes, 0)
  assert.deepEqual(log.segments, [])
})

test('a rotation failure never blocks a lock release and is reported once to the activity log', async (t) => {
  const { paths, file } = tempTower(t, { lockHolds: { maxBytes: 256, retention: 1 } })
  const seeded = `${JSON.stringify({ at: 0, ms: 1, pid: 1 })}\n`.repeat(20)
  fs.writeFileSync(file, seeded, 'utf8')
  // A directory where segment `.1` belongs makes the plan's unlink of that
  // segment fail (a rename would happily move a directory, an unlink will not),
  // so every release has to fall back to the live file instead of failing.
  fs.mkdirSync(activitySegmentPath(file, 1))

  assert.equal(await withLock(paths, async () => 'mutation-applied'), 'mutation-applied')
  assert.equal(await withLock(paths, async () => 'mutation-applied-again'), 'mutation-applied-again')

  // Both releases are still recorded — an unbounded log beats a lost record.
  const records = holdRecords(file)
  assert.equal(records.length, 22)
  assert.equal(records.at(-1).pid, process.pid)
  assert.equal(fs.statSync(activitySegmentPath(file, 1)).isDirectory(), true)

  // The operator is told once, not once per release: the failure is a property
  // of the file, and repeating it would flood the activity log.
  const reported = (await readActivityTail(paths.activity, 100)).filter((entry) => entry.type === 'lock-holds')
  assert.equal(reported.length, 1)
  assert.match(reported[0].text, /lock-holds rotation failed/)
  assert.equal(reported[0].at > 0, true)
})

test('readTextTail bounds the window and parseJsonlText drops the partial first line', async (t) => {
  const { root } = tempTower(t)
  const file = path.join(root, 'big.jsonl')
  const record = `${JSON.stringify({ at: 1, ms: 2, pid: 3 })}\n`
  const text = record.repeat(4096)
  fs.writeFileSync(file, text, 'utf8')
  const size = fs.statSync(file).size

  const tail = await readTextTail(file, 1024)
  assert.equal(tail.bytes, 1024, 'the reader returns exactly the bounded window')
  assert.equal(tail.size, size)
  assert.equal(tail.truncatedStart, true)
  assert.equal(tail.text, text.slice(-1024))

  const whole = await readTextTail(file, size * 2)
  assert.equal(whole.bytes, size)
  assert.equal(whole.truncatedStart, false)
  assert.equal(whole.text, text)

  assert.deepEqual(await readTextTail(path.join(root, 'missing.jsonl'), 16), { text: '', bytes: 0, size: 0, truncatedStart: false })

  // The window starts mid-record, so the leading partial line is dropped; a
  // corrupt line later in the window is skipped too.
  const parsed = parseJsonlText(tail.text, { truncatedStart: true, limit: 2 })
  assert.deepEqual(parsed, [{ at: 1, ms: 2, pid: 3 }, { at: 1, ms: 2, pid: 3 }])
  assert.deepEqual(parseJsonlText('{"a":1}\nnot-json\n{"a":2}\n'), [{ a: 1 }, { a: 2 }])
  assert.deepEqual(parseJsonlText(`junk\n${record}`, { truncatedStart: false, limit: 1 }), [{ at: 1, ms: 2, pid: 3 }])
})

// #224: a lock-holds log that sits exactly at the size cap and already owns the
// whole retention window must rotate by renaming, never by truncating: the live
// file becomes `.1` byte for byte, the surviving segments shift up one, and the
// oldest segment (index == retention) is the one that goes. A truncate-in-place
// or a rotation skipped at the boundary reddens here.
test('a lock-hold file at the retention cap is rotated, not truncated, and the oldest segment goes', async (t) => {
  const MAX_BYTES = 512
  const RETENTION = 2
  const { paths, file } = tempTower(t, { lockHolds: { maxBytes: MAX_BYTES, retention: RETENTION } })
  const record = `${JSON.stringify({ at: 0, ms: 1, pid: 1 })}\n`
  const recordBytes = Buffer.byteLength(record, 'utf8')
  // A live file at the cap: the next line crosses it, which is exactly when the
  // old implementation would have had to truncate to stay inside the bound.
  const liveAtCap = record.repeat(Math.floor(MAX_BYTES / recordBytes))
  assert.ok(Buffer.byteLength(liveAtCap, 'utf8') <= MAX_BYTES && Buffer.byteLength(liveAtCap, 'utf8') > MAX_BYTES / 2)
  fs.writeFileSync(file, liveAtCap, 'utf8')
  // The retention window is already full: `.1` is the newest segment, `.2` the
  // oldest one and therefore the one this rotation must drop.
  const newestSegment = `${JSON.stringify({ at: -1, ms: 2, pid: 2 })}\n`
  const oldestSegment = `${JSON.stringify({ at: -2, ms: 3, pid: 3 })}\n`
  fs.writeFileSync(activitySegmentPath(file, 1), newestSegment, 'utf8')
  fs.writeFileSync(activitySegmentPath(file, 2), oldestSegment, 'utf8')

  assert.equal(await withLock(paths, async () => 'mutation-applied'), 'mutation-applied')

  // The old live file was renamed whole — byte for byte — rather than truncated
  // or emptied in place.
  assert.equal(fs.readFileSync(activitySegmentPath(file, 1), 'utf8'), liveAtCap)
  // `.1` shifted to `.2` and the oldest segment is gone, not re-read as history.
  assert.equal(fs.readFileSync(activitySegmentPath(file, 2), 'utf8'), newestSegment)
  assert.deepEqual(activitySegmentIndices(file, fs.readdirSync(paths.dir)), [1, 2])
  assert.notEqual(fs.readFileSync(activitySegmentPath(file, 2), 'utf8'), oldestSegment)
  // The release appended to a fresh live file: the log stayed bounded instead of
  // growing past the cap, and the new line is the only record in it.
  const fresh = holdRecords(file)
  assert.equal(fresh.length, 1)
  assert.equal(fresh[0].pid, process.pid)
  // The live file is the new line only: a truncate-in-place would have left the
  // old records in it, and a skipped rotation would have kept growing it.
  assert.ok(fs.statSync(file).size < Buffer.byteLength(liveAtCap, 'utf8'))
  const log = await inspectActivityLog(file, { maxBytes: MAX_BYTES, retention: RETENTION })
  assert.equal(log.rotationEnabled, true)
  assert.deepEqual(log.segments.map((segment) => segment.index), [1, 2])
  assert.equal(log.segments.find((segment) => segment.index === 1).bytes, Buffer.byteLength(liveAtCap, 'utf8'))
})
