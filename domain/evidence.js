// One evidence contract (#149 W4). "Did the work pass checks?" has exactly one
// answer shape and one reader:
//
//   * a completion report's `checks` (an assertion the caller recorded), and
//   * a test-discovery receipt in `mission.testRuns` (machine evidence bound to
//     the tree tip the discovery ran on).
//
// Every consumer — the merge gate's test blocker, batch close/status, the
// shape completion invariants and the tools that record evidence — calls this
// module. The shape declares which sources appertain (`shape.evidence`); the
// generic layers never read `completionReport.checks` or `mission.testRuns`
// themselves, and no layer copies a receipt into a completion report.
//
// A normalized record is the unit both kinds of evidence share:
//   { names, name, source, ok, command, exitCode, evidence, treeTip, entry }
//
// @ts-check
import { isReviewerRole, isWorkerRole } from './roles.js'

/** @typedef {'completionReport' | 'testRuns' | 'input'} EvidenceSource */
/**
 * @typedef {{
 *   completionChecks: boolean,
 *   testReceipts: false | 'tip-bound',
 * }} EvidenceContract
 */
/**
 * @typedef {{
 *   names: string[],
 *   name: string,
 *   source: EvidenceSource,
 *   ok: boolean | null,
 *   command: string | null,
 *   exitCode: number | null,
 *   evidence: string | null,
 *   treeTip: string | null,
 *   entry: Record<string, any>,
 * }} EvidenceEntry
 */

/** Provenance labels reported by every reader. */
export const EVIDENCE_SOURCE = Object.freeze({
  COMPLETION: /** @type {const} */ ('completionReport'),
  DISCOVERY: /** @type {const} */ ('testRuns'),
  INPUT: /** @type {const} */ ('input'),
})

/**
 * A nameless discovery receipt answers to both names: `tests` is the name the
 * built-in test tool has always used, `tower_test` the synthetic name older
 * integrations attached to the same receipt.
 */
export const TEST_EVIDENCE_NAMES = Object.freeze(['tests', 'tower_test'])

/**
 * #279: `node --test` (and `tap`) exit 0 when the selection matched nothing —
 * a broken glob, a stale `--test-name-pattern`, a renamed file — so a run that
 * executed no test at all otherwise records a green receipt. The verdict is
 * `inconclusive`, never `failed`: nothing proved the code wrong, and nothing
 * proved it right either.
 */
export const NO_TESTS_RAN_REASON = 'no tests ran: the command exited 0 without executing a test'

/**
 * #320: the other unknown. A zero-exit run can print no runner summary at all —
 * a custom harness, or an Electron host that started the app instead of Node —
 * and the count is then unknown, never zero. It cannot be reported as a pass
 * either, but it must not borrow `NO_TESTS_RAN_REASON`: the output never claimed
 * that tests ran and found none, it never claimed anything.
 */
export const NO_TEST_SUMMARY_REASON = 'no test-runner summary: the command exited 0 but printed no test count'

/** Roles whose verification receipts may corroborate a completion check (#252). */
export const RECEIPT_SOURCE_ROLES = Object.freeze(['worker', 'reviewer'])

/**
 * Whether a recorded test receipt names an acceptable source for one mission
 * (#252): either no source at all (legacy receipts and tower_test discovery,
 * which records no actor), or a non-empty `by`/`role` pair where a worker is
 * the mission's owner and a reviewer is not the owner. A receipt tagged for
 * another mission is never admissible.
 * @param {Record<string, any>} stored
 * @param {any} mission
 * @param {string} missionId
 * @returns {{ admissible: boolean, by: string | null, role: string | null, reason: string | null }}
 */
export function receiptSource(stored, mission, missionId) {
  const by = typeof stored?.by === 'string' ? stored.by.trim() : ''
  const role = typeof stored?.role === 'string' ? stored.role.trim() : ''
  const recordedMission = typeof stored?.missionId === 'string' ? stored.missionId.trim() : ''
  const raw = { by: by || null, role: role || null }
  if (recordedMission && missionId && recordedMission !== missionId) {
    return { ...raw, admissible: false, reason: `receipt belongs to mission ${recordedMission}, not ${missionId}` }
  }
  if (!by && !role) return { ...raw, admissible: true, reason: null }
  if (!by || !role) return { ...raw, admissible: false, reason: 'the receipt source is incomplete (both by and role are required)' }
  if (!RECEIPT_SOURCE_ROLES.includes(role)) {
    return { ...raw, admissible: false, reason: `${role} ${by} is neither the mission's owning worker nor an assigned reviewer` }
  }
  const owner = typeof mission?.owner === 'string' ? mission.owner.trim() : ''
  if (isWorkerRole(role) && owner && by !== owner) {
    return { ...raw, admissible: false, reason: `worker ${by} is not the owner of mission ${missionId} (owner: ${owner})` }
  }
  if (isReviewerRole(role) && owner && by === owner) {
    return { ...raw, admissible: false, reason: `reviewer ${by} is the mission's owning worker, not an assigned reviewer` }
  }
  return { ...raw, admissible: true, reason: null }
}

/** @param {{ by?: string | null, role?: string | null } | null} [source] */
export function receiptSourceLabel(source) {
  return source?.by && source?.role ? ` (${source.role} receipt by ${source.by})` : ''
}
/**
 * Read one `ℹ <label> N` / `# <label> N` summary line from a test runner's
 * output. Both node's spec reporter (`ℹ tests 12`) and TAP (`# tests 12`) use
 * the same label set, so one reader covers both formats.
 * @param {string} text
 * @param {string} label
 * @returns {number | null}
 */
function summaryNumber(text, label) {
  const match = new RegExp(`(?:^|\\n)[^\\S\\n]*(?:\\u2139|#)\\s+${label}\\s+(\\d+)\\b`).exec(text)
  return match ? Number(match[1]) : null
}

/**
 * How many tests a run actually executed, from the runner's own summary.
 * `tests` is authoritative when present; otherwise `pass` + `fail`. A run whose
 * output carries no summary line at all (a crash before the reporter started,
 * a custom harness) returns null: the count is unknown, and #320 makes that its
 * own inconclusive verdict rather than a pass.
 * @param {string | undefined | null} stdout
 * @returns {number | null}
 */
export function executedTestCount(stdout) {
  const text = typeof stdout === 'string' ? stdout : ''
  const tests = summaryNumber(text, 'tests')
  if (tests !== null) return tests
  const pass = summaryNumber(text, 'pass')
  if (pass === null) return null
  const fail = summaryNumber(text, 'fail')
  return fail === null ? pass : pass + fail
}

/**
 * The single verdict rule for a test-class run (#279, #320). A zero exit with
 * zero executed tests is `inconclusive`, not a pass; a zero exit whose output
 * carries no runner summary at all is `inconclusive` too, with its own reason,
 * because the count is unknown rather than zero. A non-zero exit keeps the
 * exit-code answer: the exit code already says it failed.
 * @param {{ exitCode: number | null | undefined, executed: number | null }} run
 * @returns {{ ok: boolean, inconclusive: boolean, reason: string | null }}
 */
export function testRunVerdict({ exitCode, executed }) {
  if (exitCode === 0 && executed === 0) {
    return { ok: false, inconclusive: true, reason: NO_TESTS_RAN_REASON }
  }
  if (exitCode === 0 && executed === null) {
    return { ok: false, inconclusive: true, reason: NO_TEST_SUMMARY_REASON }
  }
  return { ok: exitCode === 0, inconclusive: false, reason: null }
}

/**
 * The last non-empty line of a run's output, clipped — enough context for a
 * reader to see why the run executed nothing without carrying the whole log.
 * @param {string | undefined | null} output
 * @param {number} [limit]
 * @returns {string}
 */
export function outputTail(output, limit = 240) {
  const lines = String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length === 0 ? '' : lines[lines.length - 1].slice(0, limit)
}

/** @param {unknown} value */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

/** @param {unknown} value */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Project a recorded value onto the lossless-JSON boundary the DSH Host
 * enforces for every successful tool result (#236). The Host snapshots the
 * returned value with `snapshotJsonValue` before it validates the declared
 * schema; an own key whose value is `undefined` is not a JSON value, so the
 * whole call fails with
 * `tool "<name>" returned invalid output: value is not lossless JSON`.
 * Schema validation alone does not catch it: it skips a declared property
 * whose value is `undefined`.
 *
 * The single rule this helper makes explicit: the tool layer owns
 * losslessness. A tool payload must be JSON data when it leaves the handler,
 * so an absent optional field is omitted rather than written as `undefined`.
 * This is a deep copy, so the recorded value is never reshaped. `null`
 * (recorded evidence, e.g. a passing receipt's `error`), `false`, `0` and `''`
 * are meaningful and survive untouched. Only plain objects are recursed into;
 * any other object (Date, Map, class instance) is returned as-is so the Host
 * rejects it loudly instead of silently receiving `{}`. Arrays must stay
 * dense: an `undefined` element throws, because a sparse JSON array cannot be
 * represented losslessly.
 *
 * @param {unknown} value
 * @param {string} [path] name used in thrown messages
 * @returns {any}
 */
export function withoutUndefined(value, path = 'value') {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      if (entry === undefined) {
        throw new TypeError(`${path}[${index}] is undefined; a lossless JSON array must stay dense`)
      }
      return withoutUndefined(entry, `${path}[${index}]`)
    })
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return value
  /** @type {Record<string, any>} */
  const copy = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    copy[key] = withoutUndefined(entry, `${path}.${key}`)
  }
  return copy
}

/**
 * @param {Record<string, any>} entry
 * @returns {boolean}
 */
function isDiscoveryReceipt(entry) {
  return Array.isArray(entry.commands) && Array.isArray(entry.tests)
}

/**
 * @param {Record<string, any>} entry
 * @returns {string[]}
 */
function namesOf(entry) {
  if (isDiscoveryReceipt(entry)) return [...TEST_EVIDENCE_NAMES]
  for (const candidate of [entry.name, entry.id, entry.check]) {
    if (nonEmptyString(candidate)) return [String(candidate).trim()]
  }
  return []
}

/**
 * @param {Record<string, any>} entry
 * @returns {boolean | null}
 */
function outcomeOf(entry) {
  if (typeof entry.status === 'string') {
    const status = entry.status.trim().toLowerCase()
    if (['pass', 'passed', 'ok', 'success', 'succeeded', 'green', 'clean'].includes(status)) return true
    if (['fail', 'failed', 'error', 'failure', 'red', 'not-clean'].includes(status)) return false
  }
  if (typeof entry.ok === 'boolean') return entry.ok
  if (typeof entry.pass === 'boolean') return entry.pass
  if (typeof entry.success === 'boolean') return entry.success
  if (entry.exitCode !== undefined && entry.exitCode !== null) {
    const exitCode = typeof entry.exitCode === 'number' ? entry.exitCode : Number(entry.exitCode)
    if (Number.isFinite(exitCode)) return exitCode === 0
  }
  if (entry.error !== undefined && entry.error !== null && entry.error !== '') return false
  return null
}

/**
 * @param {Record<string, any>} entry
 * @returns {string | null}
 */
function receiptCommand(entry) {
  const commands = Array.isArray(entry.commands) ? entry.commands : []
  const rendered = commands
    .filter((command) => isPlainObject(command))
    .map((command) => `${command.id ?? '?'}: ${command.command ?? '?'}`)
    .join('; ')
  return rendered || null
}

/**
 * @param {Record<string, any>} entry
 * @returns {number | null}
 */
function receiptExitCode(entry) {
  const commands = Array.isArray(entry.commands) ? entry.commands : []
  if (commands.length === 0) return null
  const failed = commands.find((command) => isPlainObject(command) && command.exitCode !== 0)
  if (!failed) return 0
  return typeof failed.exitCode === 'number' ? failed.exitCode : 1
}

/**
 * @param {Record<string, any>} entry
 * @param {boolean} [ranNothing] - a receipt that claims a pass without a single
 *   executed test cannot be reported as passing evidence (Refs #279).
 * @returns {string | null}
 */
function receiptEvidence(entry, ranNothing = false) {
  if (ranNothing) {
    return `test discovery reported no executed tests: ${String(entry.error ?? 'the receipt recorded no executed tests').slice(0, 300)}`
  }
  if (entry.ok === true) {
    const count = Array.isArray(entry.tests) ? entry.tests.length : 0
    const tip = String(entry.treeTip ?? '').slice(0, 12)
    return `${count} test(s) passed${tip ? ` at ${tip}` : ''}; receipt ${entry.receiptPath ?? entry.diagnosticsPath ?? '(none)'}`
  }
  return `test discovery failed: ${String(entry.error ?? 'unknown').slice(0, 300)}`
}

/**
 * Normalize one evidence source entry. Returns null for an entry that names no
 * check and for a non-object, so a reader never silently invents evidence.
 * @param {unknown} raw
 * @param {EvidenceSource} source
 * @returns {EvidenceEntry | null}
 */
export function normalizeEvidence(raw, source) {
  if (!isPlainObject(raw)) return null
  const entry = /** @type {Record<string, any>} */ (raw)
  const names = namesOf(entry)
  if (names.length === 0) return null
  const receipt = isDiscoveryReceipt(entry)
  const recorded = outcomeOf(entry)
  // #279: a discovery receipt with no executed tests is never passing evidence,
  // even when an older recorder persisted it with `ok: true`.
  const ranNothing = receipt && recorded === true && entry.tests.length === 0
  return {
    names,
    name: names[0],
    source,
    ok: ranNothing ? false : recorded,
    command: receipt ? receiptCommand(entry) : nonEmptyString(entry.command) ? String(entry.command) : null,
    exitCode: receipt
      ? receiptExitCode(entry)
      : typeof entry.exitCode === 'number'
        ? entry.exitCode
        : null,
    evidence: receipt
      ? receiptEvidence(entry, ranNothing)
      : nonEmptyString(entry.evidence)
        ? String(entry.evidence)
        : null,
    treeTip: nonEmptyString(entry.treeTip) ? String(entry.treeTip) : null,
    entry,
  }
}

/**
 * Every evidence record for one mission, newest first within a source:
 * completion checks, then discovery receipts (when the shape accepts them),
 * then caller-supplied close-time checks.
 * @param {EvidenceContract} contract
 * @param {Record<string, any> | null | undefined} mission
 * @param {{ extraChecks?: any[], missionId?: string }} [options]
 * @returns {EvidenceEntry[]}
 */
export function evidenceEntries(contract, mission, { extraChecks = [], missionId = mission?.id } = {}) {
  /** @type {EvidenceEntry[]} */
  const records = []
  if (contract?.completionChecks !== false) {
    const checks = Array.isArray(mission?.completionReport?.checks) ? mission.completionReport.checks : []
    for (let index = checks.length - 1; index >= 0; index -= 1) {
      const record = normalizeEvidence(checks[index], EVIDENCE_SOURCE.COMPLETION)
      if (record) records.push(record)
    }
  }
  if (contract?.testReceipts) {
    const runs = Array.isArray(mission?.testRuns) ? mission.testRuns : []
    for (let index = runs.length - 1; index >= 0; index -= 1) {
      const run = runs[index]
      if (!isPlainObject(run)) continue
      const nested = Array.isArray(run.checks) && run.checks.length > 0
      if (nested) {
        for (let inner = run.checks.length - 1; inner >= 0; inner -= 1) {
          const record = normalizeEvidence(run.checks[inner], EVIDENCE_SOURCE.DISCOVERY)
          if (record) records.push(record)
        }
      } else {
        const record = normalizeEvidence(run, EVIDENCE_SOURCE.DISCOVERY)
        if (record) records.push(record)
      }
    }
  }
  for (let index = extraChecks.length - 1; index >= 0; index -= 1) {
    const entry = extraChecks[index]
    if (!isPlainObject(entry)) continue
    const scope = entry.missionId ?? entry.mission_id
    if (scope !== undefined && scope !== null && String(scope) !== missionId) continue
    const record = normalizeEvidence(entry, EVIDENCE_SOURCE.INPUT)
    if (record) records.push(record)
  }
  return records
}

/**
 * The most authoritative recorded outcome for one check name. Completion
 * checks win over discovery receipts, which win over caller-supplied checks;
 * within a source the newest entry wins.
 * @param {EvidenceContract} contract
 * @param {Record<string, any> | null | undefined} mission
 * @param {string} name
 * @param {{ extraChecks?: any[], missionId?: string }} [options]
 * @returns {EvidenceEntry | null}
 */
export function findEvidence(contract, mission, name, options = {}) {
  for (const record of evidenceEntries(contract, mission, options)) {
    if (!record.names.includes(name)) continue
    if (record.ok === null) continue
    return record
  }
  return null
}

/**
 * The passing discovery receipt bound to `branchTip`, or null. A receipt is
 * evidence only for the tree it ran on, so a receipt recorded at another tip
 * (or no tip) never satisfies the merge gate. #445 lets the caller supply an
 * optional binding predicate (`acceptEntry`) so plan-attempt evidence must also
 * match the exact attempt/revision/digest that examined the tip.
 * @param {EvidenceContract} contract
 * @param {Record<string, any> | null | undefined} mission
 * @param {string | null | undefined} branchTip
 * @param {{ acceptEntry?: (entry: any) => boolean }} [options]
 * @returns {EvidenceEntry | null}
 */
export function passingDiscovery(contract, mission, branchTip, options = {}) {
  if (contract?.testReceipts !== 'tip-bound') return null
  if (!nonEmptyString(branchTip)) return null
  const tip = String(branchTip)
  const acceptEntry = typeof options?.acceptEntry === 'function' ? options.acceptEntry : null
  return (
    evidenceEntries(contract, mission).find(
      (record) => record.source === EVIDENCE_SOURCE.DISCOVERY && record.ok === true && record.treeTip === tip && (acceptEntry === null || acceptEntry(record.entry)),
    ) ?? null
  )
}

/**
 * Whether a mission has any recorded check evidence. `gates.requireChecks`
 * asks this question; a discovery receipt answers it because a receipt is
 * stronger evidence than a hand-written check line.
 * @param {EvidenceContract} contract
 * @param {Record<string, any> | null | undefined} mission
 * @returns {boolean}
 */
export function hasCheckEvidence(contract, mission) {
  return evidenceEntries(contract, mission).length > 0
}

/**
 * Whether the mission has recorded test-discovery receipts. Diagnostics use
 * this instead of reading `mission.testRuns` themselves.
 * @param {Record<string, any> | null | undefined} mission
 * @returns {boolean}
 */
export function hasTestReceipts(mission) {
  return Array.isArray(mission?.testRuns) && mission.testRuns.length > 0
}
