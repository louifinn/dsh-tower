// #349: bounded activity-log tail reader.
//
// `readActivityTail` used to read and parse every byte of the live log (and
// every rotated segment it needed) only to keep the newest `limit` entries.
// This reader walks each file backwards from its end in fixed-size chunks,
// parsing complete lines newest-first and stopping as soon as `limit` valid
// entries have been collected. Rotation semantics are unchanged: the live file
// is read first, then `.1`, `.2`, ... (newest segment first), and the result is
// returned in chronological order. Corrupt and truncated lines are tolerated
// exactly as before; a file with no usable lines is still read in bounded
// chunks, never with one whole-file read.
import path from 'node:path'
import { fsp } from './store-fs.js'
import { activitySegmentIndices, activitySegmentPath } from './persistence.js'

/** Bytes read per backwards step. The last step may be shorter. */
export const ACTIVITY_TAIL_CHUNK_BYTES = 8 * 1024

/**
 * Find the previous newline at or before `before` in `buffer`, or -1.
 * @param {Buffer} buffer
 * @param {number} before
 */
function previousNewline(buffer, before) {
  for (let index = Math.min(before, buffer.length) - 1; index >= 0; index -= 1) {
    if (buffer[index] === 0x0a) return index
  }
  return -1
}

/**
 * Parse one complete line slice into `collected` (newest-first order). Empty or
 * corrupt lines are skipped, matching the tolerant whole-file reader.
 * @param {Buffer} buffer
 * @param {number} start
 * @param {number} end
 * @param {unknown[]} collected
 */
function collectLine(buffer, start, end, collected) {
  if (end <= start) return
  try {
    collected.push(JSON.parse(buffer.subarray(start, end).toString('utf8')))
  } catch {
    // Tolerate a corrupt or partially written line; keep reading older lines.
  }
}

/**
 * Read one file backwards, appending up to `wanted` newest valid entries to
 * `collected` (newest-first across files).
 * @param {string} file
 * @param {number} wanted
 * @param {unknown[]} collected
 * @param {{ bytesRead: number, filesRead: number }} stats
 */
async function readFileNewestFirst(file, wanted, collected, stats) {
  let handle
  try {
    handle = await fsp.open(file, 'r')
  } catch {
    // Missing or unreadable (including a directory where a segment belongs) is
    // the same empty answer the previous whole-file reader produced.
    return
  }
  try {
    let size
    try {
      size = (await handle.stat()).size
    } catch {
      return
    }
    stats.filesRead += 1
    let readStart = size
    /** Bytes of the oldest, possibly-partial line not yet resolved. */
    let carry = Buffer.alloc(0)
    while (readStart > 0 && collected.length < wanted) {
      const length = Math.min(ACTIVITY_TAIL_CHUNK_BYTES, readStart)
      readStart -= length
      const chunk = Buffer.allocUnsafe(length)
      let bytesRead = 0
      try {
        ;({ bytesRead } = await handle.read(chunk, 0, length, readStart))
      } catch {
        return
      }
      if (bytesRead <= 0) break
      stats.bytesRead += bytesRead
      const piece = chunk.subarray(0, bytesRead)
      const buffer = carry.length > 0 ? Buffer.concat([piece, carry]) : piece
      // `buffer` is ordered oldest -> newest. The bytes before the first
      // newline may belong to a line that began before this window; they stay
      // in `carry` until the file start (or an older chunk) completes them.
      const lastNewline = previousNewline(buffer, buffer.length)
      if (lastNewline === -1) {
        carry = Buffer.from(buffer)
        continue
      }
      const firstNewlineIndex = buffer.indexOf(0x0a)
      // Walk complete lines newest -> oldest. The final segment after the last
      // newline is complete only if it has bytes (a trailing newline is empty).
      let end = buffer.length
      let newline = lastNewline
      while (newline >= firstNewlineIndex) {
        collectLine(buffer, newline + 1, end, collected)
        if (collected.length >= wanted) break
        end = newline
        newline = previousNewline(buffer, newline)
      }
      if (collected.length >= wanted) return
      carry = Buffer.from(buffer.subarray(0, firstNewlineIndex))
    }
    if (collected.length < wanted && readStart === 0 && carry.length > 0) {
      collectLine(carry, 0, carry.length, collected)
    }
  } finally {
    await handle.close().catch(() => {})
  }
}

/**
 * Bounded tail read with its measured I/O evidence. `bytesRead` counts bytes
 * actually requested from the live file and any segments opened; `filesRead`
 * counts files opened. Exported for deterministic tests and benchmarks that
 * assert a read did not walk the whole log.
 * @param {string} file
 * @param {number} [limit]
 * @returns {Promise<{ entries: unknown[], bytesRead: number, filesRead: number }>}
 */
export async function readActivityTailMeasured(file, limit = 12) {
  const wanted = Number.isInteger(limit) && limit > 0 ? limit : 12
  const stats = { bytesRead: 0, filesRead: 0 }
  /** Newest-first while reading; reversed once at the end. */
  const collected = []
  await readFileNewestFirst(file, wanted, collected, stats)
  if (collected.length < wanted) {
    const names = await fsp.readdir(path.dirname(file)).catch(() => [])
    const indices = activitySegmentIndices(file, names).sort((a, b) => a - b)
    for (const index of indices) {
      if (collected.length >= wanted) break
      await readFileNewestFirst(activitySegmentPath(file, index), wanted, collected, stats)
    }
  }
  collected.reverse()
  return { entries: collected, bytesRead: stats.bytesRead, filesRead: stats.filesRead }
}

/**
 * Last `limit` activity entries in chronological order, read with bounded tail
 * windows (newest live bytes first, then rotated segments newest-first).
 * @param {string} file
 * @param {number} [limit]
 * @returns {Promise<unknown[]>}
 */
export async function readActivityTail(file, limit = 12) {
  return (await readActivityTailMeasured(file, limit)).entries
}
