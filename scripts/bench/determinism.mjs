// #417/R467 determinism check for repeated gate evaluations.
//
// The perf gate must give the same pass/fail verdict for repeated runs of the
// same commit on the same runner class when no code or baseline changed. A
// verdict flip between independently measured real report files is a flake,
// not a signal. The production consumer is `scripts/perf-gate.mjs --reports
// <path>,<path>...`: it evaluates each real file through evaluatePerfGate and
// feeds the actual per-run results to `checkVerdictDeterminism`, publishing the
// stable/flipped summary and exiting nonzero on a flip. This module itself
// performs no I/O and no timing of its own, so the offline suite can also pin
// the stable and flipping shapes directly.

/**
 * @param {Array<{ ok?: boolean }>} results gate results from repeated runs
 * @param {{ expectedVerdict?: boolean }} [options]
 */
export function checkVerdictDeterminism(results, options = {}) {
  if (!Array.isArray(results) || results.length < 2) {
    return {
      ok: false,
      stable: false,
      runs: Array.isArray(results) ? results.length : 0,
      verdicts: [],
      flips: [],
      uniqueVerdicts: [],
      error: 'determinism check needs at least two repeated evaluations',
    }
  }
  const verdicts = results.map((entry) => entry?.ok === true)
  const flips = []
  for (let index = 1; index < verdicts.length; index += 1) {
    if (verdicts[index] !== verdicts[0]) flips.push({ run: index, expected: verdicts[0], actual: verdicts[index] })
  }
  const uniqueVerdicts = [...new Set(verdicts)]
  const stable = flips.length === 0
  const expectedOk = options.expectedVerdict === undefined || uniqueVerdicts[0] === options.expectedVerdict
  return {
    ok: stable && expectedOk,
    stable,
    runs: results.length,
    verdicts,
    flips,
    uniqueVerdicts,
    expectedVerdict: options.expectedVerdict ?? null,
    ...(stable && !expectedOk
      ? { error: `all runs agreed on ${uniqueVerdicts[0] ? 'PASS' : 'FAIL'} but the expected verdict was ${options.expectedVerdict ? 'PASS' : 'FAIL'}` }
      : {}),
    ...(!stable ? { error: `verdict flipped between repeated runs of the same inputs: ${verdicts.map((ok) => (ok ? 'PASS' : 'FAIL')).join(' / ')}` } : {}),
  }
}

/**
 * Throw a descriptive error when repeated evaluations flip. Returns the
 * determinism summary when stable.
 * @param {Array<{ ok?: boolean }>} results
 * @param {{ expectedVerdict?: boolean }} [options]
 */
export function assertVerdictDeterminism(results, options = {}) {
  const summary = checkVerdictDeterminism(results, options)
  if (!summary.ok) throw new Error(summary.error ?? 'perf gate verdict is not deterministic')
  return summary
}
