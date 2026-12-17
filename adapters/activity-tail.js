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
 * Rework N372.3: maximum bytes of one unresolved (newline-less) line carried
 * across chunk reads. A corrupt or unterminated line longer than this is
 * skipped like any other corrupt line while scanning backwards in fixed-size
 * chunks, instead of concatenating megabytes with quadratic cost. Real
 * activity records are fractions of a kilobyte; valid lines larger than this
 * cap are treated as corrupt and ignored.
 */
export const ACTIVITY_TAIL_MAX_LINE_BYTES = 1024 * 1024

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
    /**
     * Chunks of the newest, not-yet-terminated line, ordered oldest -> newest.
     * New chunks are prepended without copying; the parts are joined only when
     * a newline actually resolves the line. Their total bytes are bounded by
     * ACTIVITY_TAIL_MAX_LINE_BYTES.
     * @type {Buffer[]}
     */
    let carryParts = []
    let carryBytes = 0
    /**
     * True while scanning backwards through bytes that belong to an
     * over-long line already dropped by the cap. No buffering happens until
     * a newline proves where that line started and older normal lines begin.
     */
    let skippingOverlong = false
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
      const newlineInPiece = previousNewline(piece, piece.length) !== -1
      /** @type {Buffer} */
      let buffer
      // When finishing an over-long line, the newest segment of this chunk is
      // that dropped line itself; only older complete lines are valid.
      let skipNewestSegment = false
      if (skippingOverlong) {
        if (!newlineInPiece) continue
        skippingOverlong = false
        buffer = piece
        skipNewestSegment = true
      } else if (carryParts.length === 0) {
        if (!newlineInPiece) {
          if (piece.length > ACTIVITY_TAIL_MAX_LINE_BYTES) {
            // A newline-less run larger than the cap is corrupt/oversized.
            // Drop it and scan older chunks without accumulating bytes.
            skippingOverlong = true
          } else {
            carryParts = [piece]
            carryBytes = piece.length
          }
          continue
        }
        buffer = piece
      } else {
        if (!newlineInPiece) {
          if (carryBytes + piece.length > ACTIVITY_TAIL_MAX_LINE_BYTES) {
            // The unresolved line exceeded the cap before any newline: release
            // its parts and skip the remaining bytes in place.
            carryParts = []
            carryBytes = 0
            skippingOverlong = true
          } else {
            // The new piece is older than every chunk already carried.
            carryParts = [piece, ...carryParts]
            carryBytes += piece.length
          }
          continue
        }
        // This older piece contains the newline that terminates the newest
        // unresolved line; join it once (bounded by cap + one chunk window).
        buffer = Buffer.concat([piece, ...carryParts])
        carryParts = []
        carryBytes = 0
      }
      // `buffer` is ordered oldest -> newest. The bytes before the first
      // newline may belong to a line that began before this window; they stay
      // as the carry for the next older chunk.
      const lastNewline = previousNewline(buffer, buffer.length)
      const firstNewlineIndex = buffer.indexOf(0x0a)
      // Walk complete lines newest -> oldest. The final segment after the last
      // newline is complete only if it has bytes (a trailing newline is empty).
      let end = buffer.length
      let newline = lastNewline
      while (newline >= firstNewlineIndex) {
        if (!skipNewestSegment) collectLine(buffer, newline + 1, end, collected)
        skipNewestSegment = false
        if (collected.length >= wanted) break
        end = newline
        newline = previousNewline(buffer, newline)
      }
      if (collected.length >= wanted) return
      const prefix = buffer.subarray(0, firstNewlineIndex)
      if (prefix.length > ACTIVITY_TAIL_MAX_LINE_BYTES) {
        skippingOverlong = true
      } else if (prefix.length > 0) {
        carryParts = [Buffer.from(prefix)]
        carryBytes = prefix.length
      }
    }
    if (collected.length < wanted && readStart === 0 && carryParts.length > 0 && !skippingOverlong) {
      const carry = Buffer.concat(carryParts)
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
