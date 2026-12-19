// #211/#368: pure `tower_inspect doctor` reply projections. Extracted from
// views.js so that read-model file stays inside the 800-line ceiling.
// @ts-check

/**
 * Every doctor check status the compact counts always carry, even when its
 * count is zero. Any other status a report actually uses is counted alongside
 * these (missing/malformed statuses count as `unknown`).
 */
export const DOCTOR_CHECK_STATUSES = Object.freeze(['pass', 'warn', 'fail', 'skip'])

/**
 * `tower_inspect doctor` projections. Defaults are the untouched report.
 * `checks:true` alone returns `{ok, checks}` with every row unchanged.
 * `compact:true` (which wins over `checks:true`) returns the bounded summary
 * `{ok, total, counts, checks}`: `total` is the full check-row count, `counts`
 * maps every status to its count (so the counts sum to `total`), and `checks`
 * carries only non-passing rows, each retaining its full original object
 * (`id`, `status`, `detail`, `action` and any other field). Passing rows are
 * omitted entirely; their number is `counts.pass`. A missing/malformed report
 * or `checks` list degrades to zero rows instead of throwing.
 * @param {any} report
 * @param {{ checks?: boolean, compact?: boolean }} [input]
 * @returns {any}
 */
export function doctorProjection(report, input = {}) {
  if (!input.checks && !input.compact) return report
  const source = report && typeof report === 'object' ? report : {}
  const raw = Array.isArray(source.checks) ? source.checks : []
  if (!input.compact) return { ok: source.ok, checks: raw }
  /** @type {Record<string, number>} */
  const counts = {}
  for (const status of DOCTOR_CHECK_STATUSES) counts[status] = 0
  /** @type {any[]} */
  const checks = []
  let total = 0
  for (const row of raw) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue
    const status = typeof row.status === 'string' && row.status.length > 0 ? row.status : 'unknown'
    counts[status] = (counts[status] ?? 0) + 1
    total += 1
    if (status !== 'pass') checks.push({ ...row, status })
  }
  return { ok: source.ok === true, total, counts, checks }
}
