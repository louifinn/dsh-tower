// Pure red-proof evidence rules (#342). No I/O: the adapter records the two
// runs and this module decides what they mean, whether a stored receipt is
// admissible, and what preflight says about a red claim or citation.
//
// A red proof is an A/B claim about one named regression test: it fails at the
// mission's base commit and passes at the mission's tip. A receipt exists only
// for a proven red run; a test that also passes at base is `not-red`.
// @ts-check
import { EVIDENCE_SOURCE, evidenceEntries, receiptSource } from './evidence.js'
import { shapeFor } from './shapes/index.js'

const RECORDED_COMMIT = /^[0-9a-f]{40}$/
/** The same single-file rule tools/verify.js enforces before anything runs. */
export const RED_TEST_FILE = /^tests\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\.test\.mjs$/

/** How many proofs one mission keeps; oldest are dropped first. */
export const MAX_RED_PROOFS = 50
/** Bounded failed-name list carried by a baseResult summary receipt. */
export const MAX_FAILED_NAMES = 20
/** Each recorded failing test name is bounded to 200 characters. */
export const MAX_FAILED_NAME_CHARS = 200
/** The recorded base-run summary is one line of at most 240 characters. */
export const MAX_SUMMARY_CHARS = 240
const CLAIM_TEXT_LIMIT = 120

/** Advisory warning codes; neither is a blocker code. */
export const RED_PROOF_WARNING = Object.freeze({
  /** A check claims red in prose but cites no admissible receipt. */
  CLAIM: 'red-proof-unverified',
  /** A cited receipt exists (or is named) but cannot corroborate the claim. */
  INADMISSIBLE: 'red-proof-inadmissible',
})

/** Row states for the red-proof dimension of a completion check. */
export const RED_PROOF_STATE = Object.freeze({
  VERIFIED: 'verified',
  CLAIMED: 'claimed-unverified',
  STALE: 'stale',
  FOREIGN: 'foreign',
  UNKNOWN: 'unknown',
  BASE_MISMATCH: 'base-mismatch',
  INADMISSIBLE: 'inadmissible',
  NOT_RED: 'not-red',
  MALFORMED: 'malformed',
})

/**
 * The precise free-text detection rule for a claimed red proof, applied to a
 * check's `name`, `command` and `evidence` only (never the whole report):
 *   - "red proof", "red-proof", "redproof" (any case)
 *   - "fails at base" / "fails at the base commit" / "fails on base" / "fails at the base"
 *   - "fails without the fix" / "fails without the change" / "fails without the patch"
 *   - "red at base" / "red at the base" / "red -> green" / "red to green" / "red→green"
 * A verified cited receipt is what suppresses the warning; wording alone never does.
 */
export const RED_CLAIM_PATTERN =
  /\b(?:red[\s-]?proof|red\s+at\s+(?:the\s+)?base|red\s*(?:→|->|to)\s*green|fail(?:s|ing)?\s+(?:at\s+|on\s+)(?:the\s+)?base(?:\s+commit)?|fail(?:s|ing)?\s+without\s+(?:the\s+)?(?:fix|change|patch))\b/i

/** @param {unknown} value @returns {boolean} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {unknown} value @returns {string} */
function commitOf(value) {
  if (typeof value !== 'string') return ''
  const sha = value.trim()
  return RECORDED_COMMIT.test(sha) ? sha : ''
}

/** @param {unknown} value @returns {string} */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The mission's base commit: the commit its worktree was provisioned from.
 * Written once at provisioning and never advanced by a rebase, so it is the
 * stable "without the fix" side of the A/B claim. Falls back to the mission's
 * own baseCommit field for records that carry only that copy.
 * @param {any} mission
 * @returns {string}
 */
export function missionBaseCommit(mission) {
  return commitOf(mission?.worktree?.baseCommit) || commitOf(mission?.baseCommit)
}

/**
 * The first claim-bearing field of a completion check, or null when it makes
 * no red-proof claim. Only `name`, `command` and `evidence` are read.
 * @param {any} check
 * @returns {string | null}
 */
export function redClaimText(check) {
  if (!isPlainObject(check)) return null
  for (const field of ['name', 'command', 'evidence']) {
    const value = typeof check[field] === 'string' ? check[field] : ''
    if (value && RED_CLAIM_PATTERN.test(value)) return value.trim().slice(0, CLAIM_TEXT_LIMIT)
  }
  return null
}

/**
 * The failing test names parsed from a base run, excluding the synthetic
 * file-level point Node prints when the whole file crashes while loading (its
 * name is the test path or its basename). A load/import crash is not a failing
 * test assertion, so it can never make a proof red.
 * @param {unknown} tests parsed points { name, ok }
 * @param {string} file repository-relative test path
 * @returns {string[]}
 */
export function failedTestNames(tests, file) {
  const relative = textOf(file).replace(/\\/g, '/').replace(/^\.\//, '')
  const basename = relative.split('/').pop() ?? ''
  const synthetic = new Set([relative, basename, './' + relative, 'tests/' + basename])
  /** @type {string[]} */
  const names = []
  for (const point of Array.isArray(tests) ? tests : []) {
    if (!isPlainObject(point) || point.ok !== false) continue
    const name = textOf(point.name).replace(/\\/g, '/').replace(/^\.\//, '')
    if (!name || synthetic.has(name) || names.includes(name)) continue
    names.push(name.slice(0, MAX_FAILED_NAME_CHARS))
    if (names.length >= MAX_FAILED_NAMES) break
  }
  return names
}

/**
 * The exact red condition. `tip` and `base` are normalized run facts:
 *   { exitCode: number | null, status: string, tests?: {name?, ok?}[] }
 * where status is the tower_verify verdict of that run (passed/failed/
 * inconclusive/timeout/error/cancelled).
 *
 * RED only when the tip run passed (exit 0, at least one test executed, no
 * failing point) AND the base run exited non-zero with at least one named
 * failing test point. A base run that passed is NOT_RED. Anything else — a
 * load/import crash without a named failing test, a zero-test run, a timeout,
 * a tip that is not green — is INCONCLUSIVE (or TIP_FAILED) and never red.
 * @param {{ test: string, tip: any, base: any }} input
 * @returns {{ outcome: 'red' | 'not-red' | 'inconclusive' | 'tip-failed', red: boolean, failed: string[], reason: string }}
 */
export function redProofVerdict({ test, tip, base }) {
  const tipStatus = textOf(tip?.status)
  const baseStatus = textOf(base?.status)
  const tipTests = Array.isArray(tip?.tests) ? tip.tests : []
  const baseTests = Array.isArray(base?.tests) ? base.tests : []
  if (tipStatus !== 'passed' || tip?.exitCode !== 0) {
    const code = tip?.exitCode === null || tip?.exitCode === undefined ? '' : `, exit code ${tip.exitCode}`
    return { outcome: 'tip-failed', red: false, failed: [], reason: `the tip run did not pass (status ${tipStatus || 'unknown'}${code})` }
  }
  if (tipTests.some((point) => isPlainObject(point) && point.ok === false)) {
    return { outcome: 'inconclusive', red: false, failed: [], reason: 'the tip run exited 0 but reported a failing test point' }
  }
  const failed = failedTestNames(baseTests, test)
  if (baseStatus === 'passed' && base?.exitCode === 0) {
    return { outcome: 'not-red', red: false, failed: [], reason: 'the test also passes at the base commit, so it is not a red proof' }
  }
  if (typeof base?.exitCode === 'number' && base.exitCode !== 0 && failed.length > 0 && (baseStatus === 'failed' || baseStatus === 'passed')) {
    return { outcome: 'red', red: true, failed, reason: `base run failed ${failed.length} test(s) and the tip run passed` }
  }
  if (baseStatus === 'failed' || (typeof base?.exitCode === 'number' && base.exitCode !== 0)) {
    return { outcome: 'inconclusive', red: false, failed, reason: 'the base run failed without a named failing test (load/import crash or runner error)' }
  }
  return { outcome: 'inconclusive', red: false, failed, reason: `the base run neither passed nor failed a named test (status ${baseStatus || 'unknown'})` }
}

/**
 * Whether a stored object has the red receipt shape: one test file, full base
 * and tip commits, a non-zero base run naming 1..20 failing tests (each at most
 * 200 characters, with a single-line summary of at most 240 characters), and a
 * passing zero-exit tip run (at least one executed test when counted). The
 * bounds are enforced here, not only by tower_verify, so a stored or tampered
 * receipt outside them is never admissible.
 * @param {unknown} receipt
 * @returns {boolean}
 */
export function isRedProofReceipt(receipt) {
  if (!isPlainObject(receipt)) return false
  const r = /** @type {Record<string, any>} */ (receipt)
  if (!RED_TEST_FILE.test(textOf(r.test))) return false
  if (!commitOf(r.baseCommit) || !commitOf(r.tipCommit)) return false
  if (!isPlainObject(r.baseResult) || !isPlainObject(r.tipResult)) return false
  const base = r.baseResult
  const tip = r.tipResult
  if (!Number.isInteger(base.exitCode) || base.exitCode === 0) return false
  if (!Array.isArray(base.failed) || base.failed.length === 0 || base.failed.length > MAX_FAILED_NAMES) return false
  if (!base.failed.every((name) => typeof name === 'string' && name.trim().length > 0 && name.length <= MAX_FAILED_NAME_CHARS)) return false
  if (typeof base.summary !== 'string' || base.summary.length > MAX_SUMMARY_CHARS || /[\r\n]/.test(base.summary)) return false
  if (!Number.isInteger(tip.exitCode) || tip.exitCode !== 0) return false
  if (tip.passed !== true) return false
  if (tip.count !== undefined && (!Number.isInteger(tip.count) || tip.count < 1)) return false
  return true
}

/** @param {string} state @param {string | null} reason */
function verdictOf(state, reason) {
  return { admissible: state === RED_PROOF_STATE.VERIFIED, state, reason }
}

/**
 * Whether a stored receipt corroborates a red claim for this mission, base and
 * tip. Pure: the caller supplies the current tip (preflight passes the branch
 * tip; without one the receipt is judged at the tip it recorded).
 * @param {unknown} receipt
 * @param {any} mission
 * @param {string | null} [tip]
 * @returns {{ admissible: boolean, state: string, reason: string | null }}
 */
export function redProofAdmissibility(receipt, mission, tip = null) {
  if (!isPlainObject(receipt)) return verdictOf(RED_PROOF_STATE.MALFORMED, 'the receipt is not an object')
  const record = /** @type {Record<string, any>} */ (receipt)
  const id = textOf(record.id)
  if (!id) return verdictOf(RED_PROOF_STATE.MALFORMED, 'the receipt has no id')
  const missionId = textOf(mission?.id)
  if (textOf(record.missionId) !== missionId) {
    return verdictOf(RED_PROOF_STATE.FOREIGN, `receipt ${id} belongs to mission ${textOf(record.missionId) || '(none)'}, not ${missionId}`)
  }
  const source = receiptSource(record, mission, missionId)
  if (!source.admissible) return verdictOf(RED_PROOF_STATE.INADMISSIBLE, source.reason ?? 'the receipt source is not admissible')
  if (!RED_TEST_FILE.test(textOf(record.test))) return verdictOf(RED_PROOF_STATE.MALFORMED, `receipt ${id} does not name one tests/*.test.mjs file`)
  if (!commitOf(record.baseCommit) || !commitOf(record.tipCommit)) {
    return verdictOf(RED_PROOF_STATE.MALFORMED, `receipt ${id} does not carry full base and tip commit shas`)
  }
  if (!isRedProofReceipt(record)) {
    return verdictOf(RED_PROOF_STATE.NOT_RED, `receipt ${id} does not record a red run: the base must fail a named test and the tip must pass`)
  }
  const base = missionBaseCommit(mission)
  if (!base) return verdictOf(RED_PROOF_STATE.BASE_MISMATCH, `mission ${missionId} records no base commit to bind the receipt to`)
  if (record.baseCommit !== base) {
    return verdictOf(RED_PROOF_STATE.BASE_MISMATCH, `receipt ${id} was recorded against base ${record.baseCommit}, but mission ${missionId}'s base is ${base}`)
  }
  const tipCommit = commitOf(tip)
  if (tipCommit && record.tipCommit !== tipCommit) {
    return verdictOf(RED_PROOF_STATE.STALE, `receipt ${id} was recorded at tip ${record.tipCommit}, but the mission tip is now ${tipCommit}`)
  }
  return { admissible: true, state: RED_PROOF_STATE.VERIFIED, reason: null }
}

/**
 * The red-proof resolution for one recorded completion check, or null when the
 * check neither cites a receipt nor claims red in prose.
 * @param {any} check
 * @param {any} mission
 * @param {string | null} [tip]
 * @returns {any | null}
 */
export function redProofResolutionForCheck(check, mission, tip = null) {
  if (!isPlainObject(check)) return null
  const name = textOf(check.name)
  const missionId = textOf(mission?.id)
  const tipCommit = commitOf(tip)
  const rawId = check.redProofId
  const remedy = 're-run the regression test at the base commit and at the tip with tower_verify {kind:"red", files:["tests/<name>.test.mjs"]} and cite the returned redProofId on tower_complete'
  if (rawId !== undefined && rawId !== null) {
    const receiptId = typeof rawId === 'string' ? rawId.trim() : ''
    if (!receiptId) {
      return { state: RED_PROOF_STATE.MALFORMED, code: RED_PROOF_WARNING.INADMISSIBLE, receiptId: null, warning: `check "${name}" has an invalid redProofId (a non-empty receipt id such as "red-1" is required); ${remedy}` }
    }
    const receipts = Array.isArray(mission?.redProofs) ? mission.redProofs : []
    const receipt = receipts.find((entry) => isPlainObject(entry) && textOf(entry.id) === receiptId)
    if (!receipt) {
      return {
        state: RED_PROOF_STATE.UNKNOWN, code: RED_PROOF_WARNING.INADMISSIBLE, receiptId,
        warning: `check "${name}" cites red-proof receipt ${receiptId}, which mission ${missionId} does not record (unknown or foreign receipt)${tipCommit ? ` at ${tipCommit}` : ''}; ${remedy}`,
      }
    }
    const verdict = redProofAdmissibility(receipt, mission, tip)
    const detail = {
      receiptId,
      test: textOf(receipt.test) || null,
      baseCommit: commitOf(receipt.baseCommit) || null,
      tipCommit: commitOf(receipt.tipCommit) || null,
    }
    if (verdict.admissible) return { state: RED_PROOF_STATE.VERIFIED, code: null, warning: null, ...detail }
    return {
      state: verdict.state, code: RED_PROOF_WARNING.INADMISSIBLE, ...detail, reason: verdict.reason,
      warning: `check "${name}" cites red-proof receipt ${receiptId}, which is not admissible: ${verdict.reason}${tipCommit ? ` (read at ${tipCommit})` : ''}; ${remedy}`,
    }
  }
  const claim = redClaimText(check)
  if (!claim) return null
  return {
    state: RED_PROOF_STATE.CLAIMED, code: RED_PROOF_WARNING.CLAIM, receiptId: null, claim,
    warning: `check "${name}" claims a red proof ("${claim}") but cites no admissible red-proof receipt${tipCommit ? ` at ${tipCommit}` : ''}; ${remedy}`,
  }
}

/**
 * Add the red-proof dimension to check-resolution rows (one per recorded
 * completion check, in report order). A check backed only by a verified red
 * receipt resolves as passed; a verified receipt never adds a warning, while a
 * bare claim or an inadmissible citation carries its own warning.
 * @param {any[]} rows from the run/command evidence resolution
 * @param {any} mission
 * @param {string | null} [tip]
 * @returns {any[]}
 */
export function applyRedProofResolutions(rows, mission, tip = null) {
  if (!Array.isArray(rows) || !isPlainObject(mission)) return rows
  const claims = evidenceEntries(shapeFor(mission.kind).evidence, mission)
    .filter((entry) => entry.source === EVIDENCE_SOURCE.COMPLETION)
    .reverse()
  return rows.map((row, index) => {
    const check = claims[index]?.entry ?? {}
    const redProof = redProofResolutionForCheck(check, mission, tip)
    if (!redProof) return row
    const next = { ...row, redProof }
    if (redProof.state === RED_PROOF_STATE.VERIFIED && row.state === 'unclaimed') {
      next.state = 'passed'
      next.resolution = `verified red proof ${redProof.receiptId}: ${redProof.test} fails at base ${String(redProof.baseCommit).slice(0, 12)} and passes at ${redProof.tipCommit}`
      next.commit = redProof.tipCommit
      next.redProofId = redProof.receiptId
    }
    return next
  })
}

/**
 * Validate a cited redProofId at tower_complete admission. Unknown and
 * foreign-mission ids are refused; a receipt recorded on this mission with a
 * non-matching base or shape is refused as inadmissible. A stale tip is not
 * refused here — it is recorded and warned about by preflight/completion.
 * @param {string} id trimmed red-proof id
 * @param {any} mission
 * @param {any[]} [missions]
 * @returns {string | null} the refusal reason, or null when the citation is valid
 */
export function redProofCitationProblem(id, mission, missions = []) {
  const missionId = textOf(mission?.id)
  const receipts = Array.isArray(mission?.redProofs) ? mission.redProofs : []
  const found = receipts.find((entry) => isPlainObject(entry) && textOf(entry.id) === id)
  if (found) {
    const verdict = redProofAdmissibility(found, mission, null)
    if (!verdict.admissible) return `redProofId "${id}" is not admissible: ${verdict.reason}`
    return null
  }
  for (const other of Array.isArray(missions) ? missions : []) {
    if (!other || other.id === missionId) continue
    const foreign = Array.isArray(other.redProofs) ? other.redProofs : []
    if (foreign.some((entry) => isPlainObject(entry) && textOf(entry.id) === id)) {
      return `redProofId "${id}" belongs to mission ${other.id}, not ${missionId}`
    }
  }
  return `redProofId "${id}" is not a recorded red-proof receipt of mission ${missionId}; run tower_verify {kind:"red", files:["tests/<name>.test.mjs"]} first and cite the returned redProofId`
}

/**
 * The object returned by tower_verify for a red check: both run results,
 * regardless of whether a receipt was recorded.
 * @param {{ outcome: string, reason?: string | null, test: string, baseCommit?: string | null, tipCommit?: string | null, base?: any, tip?: any, receipt?: any }} input
 */
export function redProofReport({ outcome, reason = null, test, baseCommit = null, tipCommit = null, base = null, tip = null, receipt = null }) {
  return {
    outcome,
    recorded: receipt !== null && receipt !== undefined,
    test,
    baseCommit,
    tipCommit,
    baseResult: base
      ? { exitCode: base.exitCode ?? null, status: base.status ?? 'unknown', summary: base.summary ?? '', failed: Array.isArray(base.failed) ? base.failed : [] }
      : null,
    tipResult: tip
      ? { exitCode: tip.exitCode ?? null, passed: tip.passed === true, ...(Number.isInteger(tip.count) ? { count: tip.count } : {}), status: tip.status ?? 'unknown', summary: tip.summary ?? '' }
      : null,
    ...(reason ? { reason } : {}),
    ...(receipt ? { receipt } : {}),
  }
}
