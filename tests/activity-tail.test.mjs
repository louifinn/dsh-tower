// #349 bounded activity-tail reader: deterministic byte/read counts prove a
// read path never parses the whole log. No timing assertions.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { ACTIVITY_TAIL_CHUNK_BYTES, readActivityTail, readActivityTailMeasured } from '../adapters/activity-tail.js'
import { activitySegmentPath } from '../adapters/persistence.js'

function tempLog(t, prefix = 'dsh-tower-activity-tail-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => removeTemp(root))
  return { root, file: path.join(root, 'activity.jsonl') }
}

test('bounded tail reads and parses only the newest window of a multi-megabyte live log', async (t) => {
  const { file } = tempLog(t)
  const total = 60_000
  const lines = []
  for (let index = 0; index < total; index += 1) {
    lines.push(JSON.stringify({ index, text: 'x'.repeat(64) }))
  }
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8')
  const size = fs.statSync(file).size
  assert.ok(size > 4 * 1024 * 1024, 'fixture is multi-megabyte')

  const originalParse = JSON.parse
  let parsed = 0
  JSON.parse = (...args) => {
    parsed += 1
    return originalParse(...args)
  }
  let measured
  try {
    measured = await readActivityTailMeasured(file, 12)
  } finally {
    JSON.parse = originalParse
  }
  assert.deepEqual(measured.entries.map((entry) => entry.index), Array.from({ length: 12 }, (_, i) => total - 12 + i))
  assert.equal(measured.filesRead, 1, 'only the live file is opened')
  assert.ok(measured.bytesRead <= ACTIVITY_TAIL_CHUNK_BYTES, `read ${measured.bytesRead} bytes, expected at most one chunk`)
  assert.ok(measured.bytesRead < size / 100, 'bytes read are a tiny fraction of the whole log')
  assert.equal(parsed, 12, 'only the wanted newest lines are parsed, not the 60,000-line log')
  assert.deepEqual((await readActivityTail(file, 12)).map((entry) => entry.index), measured.entries.map((entry) => entry.index))
})

test('bounded tail preserves newest-first segment traversal and chronological output order', async (t) => {
  const { file } = tempLog(t)
  const writeRange = (target, from, to) => {
    const rows = []
    for (let index = from; index <= to; index += 1) rows.push(JSON.stringify({ index }))
    fs.writeFileSync(target, `${rows.join('\n')}\n`, 'utf8')
  }
  writeRange(file, 100, 102)
  writeRange(activitySegmentPath(file, 1), 80, 99)
  writeRange(activitySegmentPath(file, 2), 60, 79)
  const liveSize = fs.statSync(file).size
  const segmentOneSize = fs.statSync(activitySegmentPath(file, 1)).size
  const segmentTwoSize = fs.statSync(activitySegmentPath(file, 2)).size

  const newest = await readActivityTailMeasured(file, 12)
  assert.deepEqual(newest.entries.map((entry) => entry.index), Array.from({ length: 12 }, (_, i) => 91 + i))
  assert.equal(newest.filesRead, 2, 'the oldest segment is never opened when .1 plus live already supply the tail')
  assert.equal(newest.bytesRead, liveSize + segmentOneSize, 'only the bounded live and .1 windows are read')
  assert.ok(newest.bytesRead < liveSize + segmentOneSize + segmentTwoSize)

  const all = await readActivityTailMeasured(file, 45)
  assert.deepEqual(all.entries.map((entry) => entry.index), Array.from({ length: 43 }, (_, i) => 60 + i))
  assert.equal(all.filesRead, 3)
  assert.ok(all.bytesRead <= liveSize + segmentOneSize + segmentTwoSize)
})

test('bounded tail crosses chunk boundaries, multibyte UTF-8 lines and tolerates corrupt/truncated lines without a whole-log parse', async (t) => {
  const { file } = tempLog(t)
  const total = 30
  const body = '中'.repeat(3200)
  const rows = []
  for (let index = 0; index < total; index += 1) rows.push(JSON.stringify({ index, text: body }))
  fs.writeFileSync(file, `${rows.join('\n')}\nnot-json-at-all\n{"index": 999`, 'utf8')
  const size = fs.statSync(file).size
  assert.ok(size > 250 * 1024, 'every record is larger than one chunk')
  const measured = await readActivityTailMeasured(file, 5)
  assert.deepEqual(measured.entries.map((entry) => entry.index), [25, 26, 27, 28, 29], 'corrupt tail lines are skipped and older valid lines collected')
  for (const entry of measured.entries) {
    assert.equal(entry.text.length, 3200, 'a multibyte line split across chunk reads stays intact')
    assert.equal(entry.text, body)
  }
  assert.equal(measured.filesRead, 1)
  assert.ok(measured.bytesRead <= ACTIVITY_TAIL_CHUNK_BYTES * 8, `read ${measured.bytesRead} bytes across chunk boundaries`)
  assert.ok(measured.bytesRead < size / 4, 'still a small bounded suffix of the log')
})

test('bounded tail reads a final line without trailing newline and returns empty for missing files', async (t) => {
  const { root, file } = tempLog(t)
  fs.writeFileSync(file, [0, 1, 2, 3, 4].map((index) => JSON.stringify({ index })).join('\n'), 'utf8')
  const measured = await readActivityTailMeasured(file, 2)
  assert.deepEqual(measured.entries.map((entry) => entry.index), [3, 4])
  assert.equal(measured.filesRead, 1)
  assert.deepEqual(await readActivityTailMeasured(path.join(root, 'missing.jsonl'), 4), { entries: [], bytesRead: 0, filesRead: 0 })
  assert.deepEqual(await readActivityTail(path.join(root, 'missing.jsonl'), 4), [])
})
