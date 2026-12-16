// Pure latency statistics for the #347 developer benchmark harness.
//
// Every sample is a measured integer from the #271 timing envelope's
// `durationMs` field. Nothing here estimates, smooths, drops or post-processes a
// sample. The quantile rule is nearest-rank: sort ascending, rank =
// ceil(q / 100 * n), value = sorted[rank - 1]. It is discrete, needs no
// interpolation and always returns a value that was actually measured.
export const QUANTILE_METHOD = 'nearest-rank'

/**
 * Validate one measured sample list.
 * @param {unknown} samples
 * @returns {number[]}
 */
export function assertSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError('a latency sample list must be a non-empty array')
  }
  for (const sample of samples) {
    if (typeof sample !== 'number' || !Number.isFinite(sample) || sample < 0) {
      throw new TypeError(`latency samples must be finite non-negative numbers (got ${JSON.stringify(sample)})`)
    }
  }
  return samples
}

/**
 * Nearest-rank percentile over measured samples.
 * @param {number[]} samples
 * @param {number} q percentile in (0, 100]
 * @returns {number}
 */
export function percentile(samples, q) {
  assertSamples(samples)
  if (typeof q !== 'number' || !Number.isFinite(q) || q <= 0 || q > 100) {
    throw new RangeError(`percentile q must be in (0, 100] (got ${JSON.stringify(q)})`)
  }
  const sorted = [...samples].sort((a, b) => a - b)
  const rank = Math.ceil((q * sorted.length) / 100)
  return sorted[rank - 1]
}

/**
 * p50/p95/p99 plus min/max/calls over the measured samples.
 * @param {number[]} samples
 * @returns {{ calls: number, min: number, p50: number, p95: number, p99: number, max: number }}
 */
export function summarizeSamples(samples) {
  assertSamples(samples)
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    calls: sorted.length,
    min: sorted[0],
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted[sorted.length - 1],
  }
}

/**
 * Lower median of a non-empty numeric list (nearest-rank p50). Used by the
 * slow-disk self-check so it shares the same documented rule.
 * @param {number[]} values
 * @returns {number}
 */
export function median(values) {
  return percentile(values, 50)
}
