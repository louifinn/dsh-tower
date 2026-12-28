// In-job reference sample for the #417 perf gate.
//
// Shared CI runners occasionally pause the process for tens or hundreds of
// milliseconds while the host is busy. A static same-class baseline cannot
// distinguish that host stall from a code regression. The harness therefore
// measures a tiny, code-independent timer workload immediately before and
// after every measured row. The gate compares the row's reference latency
// with the same reference recorded in the baseline for that runner class and
// scales the baseline allowance by the observed load factor. The scaling is
// explicit in the gate result and failure text and is never applied to the
// absolute ceiling. A code regression does not slow this timer reference, so
// a sustained regression still fails; a healthy run's factor is one.
//
// Baseline rows captured before #417 have no reference latency. For those
// captures only, the reference workload's nominal timer delay (10 ms) is the
// conservative healthy-run reference: an old capture was taken when the timer
// resolved near nominal, and any measured reference far above nominal on the
// current run is load. A legacy synthetic baseline without runner provenance
// has no fallback and stays fully static.
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export const REFERENCE_WORKLOAD = 'node-timer-median'
export const REFERENCE_DELAY_MS = 10
/** Conservative healthy-run reference for captures made before per-row references existed. */
export const REFERENCE_NOMINAL_MS = 10
export const REFERENCE_SAMPLES_PER_PROBE = 2
/** Upper bound on load scaling so an extreme outlier cannot disable the gate. */
export const MAX_LOAD_FACTOR = 8
/**
 * Ordinary timer-resolution jitter below this ratio stays fully static. A
 * measured reference at least 25% slower than the baseline reference is
 * treated as visible runner load and scaled explicitly.
 */
export const REFERENCE_LOAD_THRESHOLD = 1.25

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle]
}

function round(value, digits = 3) {
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/**
 * Measure the reference timer workload. The default clock and sleep are real
 * `performance.now()` and `setTimeout`; tests inject a fake sleep/clock so no
 * wall-clock assertion runs in the offline suite.
 * @param {{ samples?: number, delayMs?: number, now?: () => number, sleep?: (ms: number) => Promise<any> }} [options]
 */
export async function measureReference(options = {}) {
  const samples = Number.isInteger(options.samples) && options.samples > 0 ? options.samples : REFERENCE_SAMPLES_PER_PROBE
  const delayMs = typeof options.delayMs === 'number' && options.delayMs > 0 ? options.delayMs : REFERENCE_DELAY_MS
  const now = typeof options.now === 'function' ? options.now : () => performance.now()
  const sleep =
    typeof options.sleep === 'function'
      ? options.sleep
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const samplesMs = []
  for (let index = 0; index < samples; index += 1) {
    const started = now()
    await sleep(delayMs)
    samplesMs.push(Math.max(0, round(now() - started)))
  }
  return {
    workload: REFERENCE_WORKLOAD,
    delayMs,
    samplesMs,
    medianMs: round(median(samplesMs)),
  }
}

function positiveFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/** True when a value is a usable measured reference record. */
export function isValidReferenceRecord(value) {
  if (!isPlainObject(value)) return false
  if (typeof value.workload !== 'string' || value.workload.trim().length === 0) return false
  if (!positiveFinite(value.medianMs)) return false
  if (value.delayMs !== undefined && (!positiveFinite(value.delayMs) || value.delayMs < REFERENCE_DELAY_MS)) return false
  if (value.nominalMs !== undefined && !positiveFinite(value.nominalMs)) return false
  if (value.observedMedianMs !== undefined && !positiveFinite(value.observedMedianMs)) return false
  if (value.maxMs !== undefined && !positiveFinite(value.maxMs)) return false
  if (value.samplesMs !== undefined) {
    if (!Array.isArray(value.samplesMs) || value.samplesMs.length === 0) return false
    if (!value.samplesMs.every((entry) => typeof entry === 'number' && Number.isFinite(entry) && entry >= 0)) return false
  }
  return true
}

/**
 * Load factor from measured and baseline reference latencies. A healthy run
 * (measured at or below the baseline reference, or within ordinary timer
 * jitter below REFERENCE_LOAD_THRESHOLD) yields exactly 1; a slower runner
 * yields the measured/baseline ratio, capped at MAX_LOAD_FACTOR.
 * @param {number | null | undefined} measuredReferenceMs
 * @param {number | null | undefined} baselineReferenceMs
 */
export function loadFactorFor(measuredReferenceMs, baselineReferenceMs) {
  if (typeof measuredReferenceMs !== 'number' || !Number.isFinite(measuredReferenceMs) || measuredReferenceMs <= 0) return 1
  if (typeof baselineReferenceMs !== 'number' || !Number.isFinite(baselineReferenceMs) || baselineReferenceMs <= 0) return 1
  const ratio = measuredReferenceMs / baselineReferenceMs
  if (!Number.isFinite(ratio) || ratio < REFERENCE_LOAD_THRESHOLD) return 1
  return round(Math.min(MAX_LOAD_FACTOR, ratio), 4)
}
