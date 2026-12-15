// #303: lock-hold sampling and per-operation attribution live in their own
// module so host/doctor.js stays inside its 800-line ceiling.
import { inspectActivityLog, lockHoldsPath, readTextTail } from '../adapters/store.js'
import { readJsonlSample } from '../adapters/persistence.js'

// #224: the bounded lock-holds window; the row costs the same on a 5 MB log as on an empty one.
export const LOCK_HOLDS_SAMPLE_BYTES = 64 * 1024
// The row keeps its historical newest-200 sample accounting.
const MAX_LOCK_HOLDS_SAMPLES = 200
const UNKNOWN_OP = 'unknown'

/**
 * @typedef {{ ms: number, op: string | null, phase: string | null, order: number }} LockHoldSample
 * @typedef {{ op: string, phase: string | null, samples: number, tailSamples: number, tailSize: number }} LockHoldHolder
 * @typedef {{ count: number, p50: number | null, p95: number | null, holder: LockHoldHolder | null, attribution: string }} LockHoldSummary
 */

/** The operation label stored on a hold sample; legacy/unknown samples have none. */
function operationOf(hold) {
  const raw = typeof hold?.op === 'string' ? hold.op.trim() : ''
  return raw !== '' && raw.toLowerCase() !== UNKNOWN_OP ? raw : null
}

/** The optional phase label stored on a hold sample. */
function phaseOf(hold) {
  const raw = typeof hold?.phase === 'string' ? hold.phase.trim() : ''
  return raw === '' ? null : raw
}

/** A lock-hold sample belongs to the state lock unless it is a git mutex hold. */
function isStateHold(hold) {
  return Boolean(hold) && hold.kind !== 'git' && hold.phase !== 'git' && Number.isFinite(hold.ms)
}

/**
 * Summarize sampled state-lock holds and attribute the p95 latency to the one
 * operation holding it, or say that no single operation dominates.
 *
 * Dominance rule (#303), deterministic over the chronological input:
 *  - p50/p95 are the existing order statistics over every valid state sample,
 *    labelled or legacy; the raw samples are never rewritten or dropped.
 *  - The p95 tail is every sample with `ms >= p95`.
 *  - Candidate: every sample with `ms === p95` must carry the same operation
 *    label (a tie between operations, or any legacy/unknown sample at p95, is
 *    never misattributed).
 *  - Dominance: the candidate must own at least half of the p95 tail. The
 *    named sentence reports its total count in the sampled window.
 *  - Otherwise the attribution is `no single operation dominates`, or the
 *    explicit unlabelled sentence when no sample at p95 has a label at all.
 *
 * @param {any[]} rows raw sampled rows, chronological
 * @returns {LockHoldSummary}
 */
export function attributeLockHolds(rows) {
  const holds = /** @type {LockHoldSample[]} */ ((Array.isArray(rows) ? rows : [])
    .filter(isStateHold)
    .map((hold, order) => ({ ms: hold.ms, op: operationOf(hold), phase: phaseOf(hold), order })))
  const sorted = [...holds].sort((a, b) => a.ms - b.ms || a.order - b.order)
  const count = sorted.length
  if (count === 0) return { count: 0, p50: null, p95: null, holder: null, attribution: '' }
  const at = (/** @type {number} */ q) => sorted[Math.min(count - 1, Math.floor(q * count))]
  const p50 = at(0.5).ms
  const p95 = at(0.95).ms
  const tail = sorted.filter((hold) => hold.ms >= p95)
  const p95Holds = tail.filter((hold) => hold.ms === p95)
  const labels = new Set(p95Holds.map((hold) => hold.op))
  if (labels.size === 1 && labels.has(null)) {
    return {
      count, p50, p95, holder: null,
      attribution: `p95 ${p95}ms is unlabelled (legacy or unknown holder: no operation was recorded)`,
    }
  }
  if (labels.size !== 1 || labels.has(null)) {
    return { count, p50, p95, holder: null, attribution: 'no single operation dominates' }
  }
  const op = /** @type {string} */ ([...labels][0])
  const ownedTail = tail.filter((hold) => hold.op === op)
  if (ownedTail.length * 2 < tail.length) {
    return { count, p50, p95, holder: null, attribution: 'no single operation dominates' }
  }
  const representative = p95Holds.find((hold) => hold.op === op)
  const phase = representative?.phase ?? null
  const samples = holds.filter((hold) => hold.op === op).length
  const holder = { op, phase, samples, tailSamples: ownedTail.length, tailSize: tail.length }
  const phaseText = phase === null ? '' : ` (${phase})`
  return {
    count, p50, p95, holder,
    attribution: `p95 ${p95}ms held by ${op}${phaseText} across ${samples} sample${samples === 1 ? '' : 's'}`,
  }
}

/**
 * The `lock-holds` doctor row: sample the newest bounded window of
 * lock-holds.jsonl, report p50/p95 plus the operation holding the p95 worst
 * case when one dominates, and keep the rotation/slowness warnings unchanged.
 * @param {any} tower
 * @param {{ lockHolds?: any }} [config]
 */
export async function lockHoldsCheck(tower, config = {}) {
  const lockHoldsFile = lockHoldsPath(tower.paths)
  const readTail = tower.deps?.store?.readTextTail ?? readTextTail
  const log = await inspectActivityLog(lockHoldsFile, config.lockHolds ?? {}).catch(() => null)
  const sample = await readJsonlSample(readTail, lockHoldsFile, log, LOCK_HOLDS_SAMPLE_BYTES)
  // Chronological rows, so the last 200 are the newest holds; percentiles are
  // about the state lock because git holds may span a merge (#93).
  const rows = /** @type {any[]} */ (sample.rows.slice(-MAX_LOCK_HOLDS_SAMPLES))
  const summary = attributeLockHolds(rows)
  const liveBytes = log?.liveBytes ?? sample.live?.size ?? 0
  const window = `sampled last ${sample.live?.bytes ?? 0} of ${liveBytes} B live + ${sample.segmentBytes} B from ${sample.segmentsRead} of ${log?.segments?.length ?? 0} rotated segment(s) (${log?.rotatedBytes ?? 0} B)`
  const problems = []
  if (log !== null && !log.rotationEnabled) problems.push('rotation is disabled (lockHolds.maxBytes is 0)')
  else if (log !== null && liveBytes > log.maxBytes * 2) problems.push(`${liveBytes} B live is past twice the ${log.maxBytes} B cap, so rotation is failing`)
  if (summary.p95 !== null && summary.p95 > 1000) problems.push(`${summary.p95}ms p95: a mutation is holding the state lock across slow work`)
  const remedy = problems.length === 0 ? undefined : 'repair or raise lockHolds.maxBytes in the profile or repository configuration, or prune the log by hand; the write path itself is unaffected'
  const summaryText = summary.count === 0
    ? 'no state-lock samples'
    : `${summary.count} state sample(s): p50 ${summary.p50}ms, p95 ${summary.p95}ms in ${window}; ${summary.attribution}`
  const detail = `${summaryText}${summary.count === 0 ? ` in ${window}` : ''}${problems.length ? ` — ${problems.join('; ')}` : ''}`
  return {
    id: 'lock-holds',
    status: problems.length === 0 ? 'pass' : 'warn',
    detail,
    ...(remedy ? { action: remedy } : {}),
  }
}
