// Pure finding normalization, filtering, transition, and merge-closure policy.
//
// app/findings.js owns loading state, the writer lock, sequence assignment,
// persistence, and the activity entry. app/merge-write.js owns the state write
// that closes declared findings in the same document write as a merge (#343).
// @ts-check
import { TowerToolError } from '../errors.js'
import { FINDING_SEVERITIES, FINDING_STATUSES, FINDING_TRANSITIONS, FINDING_TYPES } from '../mission.js'
import { isReviewerRole } from '../roles.js'
import { countFindings, findingSummary } from '../summary.js'

/** @typedef {import('../../types/index.js').Finding} Finding */
/** @typedef {import('../../types/index.js').Mission} Mission */

/** #343: how many days an open high-severity finding may sit without an update before doctor warns. */
export const FINDING_STALE_DAYS = 14
export const FINDING_STALE_MS = FINDING_STALE_DAYS * 24 * 60 * 60 * 1000
/** #343: the advisory covers these severities only; lower ones are triage work, not alarm. */
export const FINDING_ADVISORY_SEVERITIES = Object.freeze(['high', 'critical'])
/** #343: a declared fix link accepts an abbreviated or full hexadecimal commit sha. */
const FIX_COMMIT_SHA = /^[0-9a-fA-F]{7,40}$/
/** #343: bound on one completion declaration, like the other bounded list inputs. */
export const FINDING_RESOLVES_MAX = 100

/**
 * @param {string} message
 * @param {string} [code]
 * @returns {never}
 */
function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isNonEmpty(value) {
  return value !== undefined && value !== null && value !== ''
}

/**
 * Validate and project the user-supplied fields of a new finding.
 * @param {any} input
 * @param {Mission[]} missions
 * @returns {any}
 */
export function normalizeFindingInput(input, missions) {
  if (!FINDING_TYPES.includes(input.type)) {
    fail(`finding type must be one of ${FINDING_TYPES.join('|')}`)
  }
  const title = String(input.title ?? '').trim()
  if (!title) fail('finding title is required')
  const summary = String(input.summary ?? '').trim()
  if (!summary) fail('finding summary is required')
  const details = String(input.details ?? '').trim()
  if (!details) fail('finding details are required')
  const suggestedFix = String(input.suggested_fix ?? '').trim()
  if (!suggestedFix) fail('finding suggested_fix is required')
  const severity = input.severity ?? null
  if (severity !== null && !FINDING_SEVERITIES.includes(severity)) {
    fail(`finding severity must be one of ${FINDING_SEVERITIES.join('|')}`)
  }
  let mission = null
  if (isNonEmpty(input.missionId)) {
    mission = missions.find((entry) => entry.id === input.missionId) ?? null
    if (!mission) fail(`unknown mission "${input.missionId}"`, 'mission-not-found')
  }
  return {
    type: input.type,
    title,
    severity,
    summary,
    location: typeof input.location === 'string' && input.location.trim() ? input.location.trim() : null,
    details,
    suggested_fix: suggestedFix,
    missionId: mission ? mission.id : null,
    branch: mission && mission.worktree ? mission.worktree.branch : null,
  }
}

/**
 * Project the complete finding record that gets persisted.
 *
 * #343 provenance: `by` is the reporting actor's name, `reportedByRole` its
 * role, and `reportedBy` stays for older readers. The fields are additive and
 * optional: findings written before #343 load unchanged.
 * @param {any} fields
 * @param {{ seq: number, now: number, reportedBy?: unknown, by?: unknown, reportedByRole?: unknown }} params
 * @returns {Finding}
 */
export function newFinding(fields, { seq, now, reportedBy, by, reportedByRole }) {
  const actorName = typeof by === 'string' && by.trim() ? by.trim() : (typeof reportedBy === 'string' && reportedBy.trim() ? reportedBy.trim() : null)
  return {
    id: `F${seq}`,
    seq,
    ...fields,
    reportedBy: reportedBy ?? actorName,
    by: actorName,
    ...(typeof reportedByRole === 'string' && reportedByRole.trim() ? { reportedByRole: reportedByRole.trim() } : {}),
    at: now,
    status: 'open',
  }
}

/**
 * @param {any} actor
 * @returns {{ name: string, role: string }}
 */
export function normalizeFindingActor(actor) {
  const resolved = actor ?? { name: 'tower', role: 'tower' }
  if (typeof resolved.role !== 'string') fail('finding actor role must be a string')
  return resolved
}

/**
 * A finding update is requested by an id plus any field that changes it: a
 * status transition, a note, or the explicit fix link (#343).
 * @param {any} input
 * @returns {boolean}
 */
export function wantsFindingUpdate(input) {
  const hasId = isNonEmpty(input.id)
  return hasId && (input.status !== undefined || input.note !== undefined || input.fixCommit !== undefined || input.resolvedBy !== undefined)
}

/**
 * List projection: every field the historical summary carried plus the #343
 * provenance and fix-link audit fields. Legacy records simply show nulls.
 * @param {Finding} finding
 * @returns {any}
 */
function findingView(finding) {
  const record = /** @type {any} */ (finding)
  return {
    ...findingSummary(finding),
    by: record.by ?? record.reportedBy ?? null,
    reportedByRole: record.reportedByRole ?? null,
    fixedAt: record.fixedAt ?? null,
    fixCommit: record.fixCommit ?? null,
    resolvedBy: record.resolvedBy ?? null,
  }
}

/**
 * #368: compact list projection. A whitelist of identity, locator and status
 * fields for follow-up; long prose (`summary`, `details`, `suggested_fix`,
 * `notes`) and bookkeeping metadata are never copied, so the compact shape
 * cannot leak prose even if the full list row grows one. Absent optional
 * locators are omitted instead of emitted as undefined; the fix-link fields
 * stay explicit nulls and `fixedAt` appears only when the finding is fixed.
 * @param {Finding} finding
 * @returns {any}
 */
function findingCompactView(finding) {
  const record = /** @type {any} */ (finding)
  /** @type {Record<string, any>} */
  const row = {
    id: record.id,
    title: record.title,
    type: record.type,
    severity: record.severity ?? null,
    status: record.status ?? 'open',
  }
  if (isNonEmpty(record.missionId)) row.missionId = record.missionId
  if (isNonEmpty(record.location)) row.location = record.location
  row.fixCommit = record.fixCommit ?? null
  row.resolvedBy = record.resolvedBy ?? null
  if (isNonEmpty(record.fixedAt)) row.fixedAt = record.fixedAt
  return row
}

/**
 * Pure read/list projection. Throws on an unknown id or an invalid filter.
 * Filters by `status`, `type`, `severity`, `missionId`, `resolvedBy` (the
 * mission that fixed it) and `open` are lock-free.
 *
 * #368: `compact:true` projects only list rows to the whitelisted
 * identity/locator/status shape and marks the list reply `compact:true`.
 * `full:true` is the explicit spelling of the unchanged default full rows, so
 * the two booleans contradict each other and are refused. A single-id read is
 * always the complete diagnosis record and ignores `compact`/`full` (except
 * the contradiction above).
 * @param {Finding[]} findings
 * @param {any} input
 * @returns {any}
 */
export function readFindingsView(findings, input) {
  const counts = countFindings(findings)
  if (input.compact === true && input.full === true) {
    fail('finding compact:true and full:true cannot both be true; omit one (list rows are full by default)')
  }
  if (isNonEmpty(input.id)) {
    const finding = findings.find((entry) => entry.id === input.id)
    if (!finding) fail(`unknown finding "${input.id}"`, 'finding-not-found')
    return { finding: { ...finding }, counts, total: findings.length, filtered: 1, action: 'read' }
  }
  if (input.status !== undefined && input.status !== 'all') {
    if (!FINDING_STATUSES.includes(input.status)) {
      fail(`finding status must be one of ${FINDING_STATUSES.join('|')}`)
    }
  }
  let visible = findings
  if (input.status !== undefined && input.status !== 'all') {
    visible = visible.filter((finding) => (finding.status ?? 'open') === input.status)
  }
  if (input.type !== undefined) {
    if (!FINDING_TYPES.includes(input.type)) fail(`finding type must be one of ${FINDING_TYPES.join('|')}`)
    visible = visible.filter((finding) => finding.type === input.type)
  }
  if (input.severity !== undefined) {
    if (!FINDING_SEVERITIES.includes(input.severity)) {
      fail(`finding severity must be one of ${FINDING_SEVERITIES.join('|')}`)
    }
    visible = visible.filter((finding) => finding.severity === input.severity)
  }
  if (isNonEmpty(input.missionId)) {
    visible = visible.filter((finding) => finding.missionId === input.missionId)
  }
  if (isNonEmpty(input.resolvedBy)) {
    visible = visible.filter((finding) => /** @type {any} */ (finding).resolvedBy === input.resolvedBy)
  }
  if (input.open === true) {
    visible = visible.filter((finding) => !['fixed', 'wontfix'].includes(finding.status ?? 'open'))
  }
  const limit = Math.max(1, Math.min(200, Number.isInteger(input.limit) ? input.limit : 50))
  const page = visible.slice(-limit).reverse()
  const compact = input.compact === true
  return {
    findings: page.map((finding) => (compact ? findingCompactView(finding) : findingView(finding))),
    counts,
    total: findings.length,
    filtered: visible.length,
    action: 'list',
    ...(compact ? { compact: true } : {}),
  }
}

/**
 * Validate an explicit fix commit reference (#343): 7-40 hexadecimal characters
 * of the commit that carries the fix. Stored lowercase so a short and a full
 * spelling of the same commit compare equal; the merge closure always stamps
 * the full merged commit.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeFixCommit(value) {
  if (typeof value !== 'string' || !FIX_COMMIT_SHA.test(value.trim())) {
    fail('finding fixCommit must be a hexadecimal commit sha of 7-40 characters (e.g. the merged commit)')
  }
  return value.trim().toLowerCase()
}

/**
 * Apply one finding lifecycle transition (and/or note, and/or explicit fix
 * link) to the draft finding. Every value is validated before the draft is
 * mutated, so a refused update leaves the finding untouched.
 *
 * #343 explicit link: `fixCommit` and `resolvedBy` may accompany
 * `status:"fixed"`, or be added later to an already-fixed finding to backfill
 * its audit link. They are refused on a finding that is not fixed. Reopening
 * clears the closure and link fields so a later merge stamps its own evidence.
 * @param {{ finding: Finding, input: any, actor: { name: string, role: string }, now: number, missions?: Mission[] | null }} params
 * @returns {{ noteAdded: boolean, linkAdded: boolean }}
 */
export function applyFindingUpdate({ finding, input, actor, now, missions }) {
  if (isReviewerRole(actor.role)) {
    fail('reviewers may list and read findings, but only the tower or a worker may change finding status', 'not-authorized')
  }
  // Validate every optional link input before mutating anything.
  const hasLink = input.fixCommit !== undefined || input.resolvedBy !== undefined
  const fixCommit = input.fixCommit !== undefined ? normalizeFixCommit(input.fixCommit) : undefined
  /** @type {string | undefined} */
  let resolvedBy
  if (input.resolvedBy !== undefined) {
    if (typeof input.resolvedBy !== 'string' || input.resolvedBy.trim().length === 0) {
      fail('finding resolvedBy must be a non-empty mission id')
    }
    resolvedBy = input.resolvedBy.trim()
    if (Array.isArray(missions) && !missions.some((mission) => mission?.id === resolvedBy)) {
      fail(`unknown mission "${resolvedBy}" in finding resolvedBy; resolvedBy must name a mission in this repository`, 'mission-not-found')
    }
  }
  const current = finding.status ?? 'open'
  if (input.status !== undefined) {
    if (input.status === 'all') {
      fail('finding status "all" is only a list filter; pass a concrete status when updating')
    }
    if (!FINDING_STATUSES.includes(input.status)) {
      fail(`finding status must be one of ${FINDING_STATUSES.join('|')}`)
    }
    const allowed = FINDING_TRANSITIONS[current] ?? []
    if (!allowed.includes(input.status)) {
      fail(`finding ${finding.id} cannot move from ${current} to ${input.status}`, 'invalid-transition')
    }
  }
  const targetStatus = input.status
  if (hasLink) {
    if (targetStatus !== undefined && targetStatus !== 'fixed') {
      fail(`finding fixCommit/resolvedBy only apply to a fixed finding; cannot combine them with status "${targetStatus}"`)
    }
    if (targetStatus === undefined && current !== 'fixed') {
      fail(`finding ${finding.id} is ${current}; pass status: "fixed" together with fixCommit/resolvedBy`)
    }
  }
  const record = /** @type {any} */ (finding)
  let noteAdded = false
  let linkAdded = false
  if (targetStatus !== undefined) {
    finding.status = targetStatus
    if (targetStatus === 'fixed') {
      finding.closedAt = now
      record.fixedAt = now
      delete record.fixCommit
      delete record.resolvedBy
    } else if (targetStatus === 'wontfix') {
      finding.closedAt = now
      delete record.fixedAt
      delete record.fixCommit
      delete record.resolvedBy
    } else {
      delete finding.closedAt
      delete record.fixedAt
      delete record.fixCommit
      delete record.resolvedBy
    }
  }
  if (fixCommit !== undefined) {
    record.fixCommit = fixCommit
    linkAdded = true
  }
  if (resolvedBy !== undefined) {
    record.resolvedBy = resolvedBy
    linkAdded = true
  }
  if (input.note !== undefined) {
    if (typeof input.note !== 'string' || input.note.trim().length === 0) {
      fail('finding note must be a non-empty string')
    }
    if (!Array.isArray(record.notes)) record.notes = []
    record.notes.push({ by: actor.name, at: now, text: input.note.trim() })
    noteAdded = true
  }
  finding.updatedAt = now
  return { noteAdded, linkAdded }
}

/**
 * @param {Finding} finding
 * @param {Finding[]} all
 * @returns {any}
 */
export function findingUpdateView(finding, all) {
  return { finding: { ...finding }, counts: countFindings(all), total: all.length, filtered: 1, action: 'updated' }
}

/**
 * Validate and classify the findings a mission declares resolved (#343).
 *
 * Called at tower_complete admission (so an unknown id is refused before any
 * write) and again under the completion state lock. The ledger is
 * repository-scoped, so an id from another repository is simply unknown here.
 * Already-closed ids (fixed/wontfix) are tolerated and reported, never refused.
 *
 * @param {unknown} value
 * @param {Finding[]} findings
 * @param {string} [missionId]
 * @returns {{ declared: string[], pending: string[], alreadyClosed: Array<{ id: string, status: string }> }}
 */
export function normalizeResolves(value, findings, missionId = '') {
  if (value === undefined || value === null) return { declared: [], pending: [], alreadyClosed: [] }
  if (!Array.isArray(value)) {
    fail('resolves must be an array of finding ids such as ["F188"]')
  }
  if (value.length > FINDING_RESOLVES_MAX) {
    fail(`resolves supports at most ${FINDING_RESOLVES_MAX} finding ids`)
  }
  /** @type {string[]} */
  const declared = []
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim().length === 0) {
      fail('resolves entries must be non-empty finding ids such as "F188"')
    }
    const id = entry.trim()
    if (!declared.includes(id)) declared.push(id)
  }
  const ledger = Array.isArray(findings) ? findings : []
  const unknown = declared.filter((id) => !ledger.some((finding) => finding?.id === id))
  if (unknown.length > 0) {
    const label = unknown.length === 1 ? 'id' : 'ids'
    fail(
      `unknown finding ${label} ${unknown.map((id) => `"${id}"`).join(', ')} in resolves${missionId ? ` for ${missionId}` : ''}; declare ids from this repository's finding ledger (tower_finding list)`,
      'finding-not-found',
    )
  }
  /** @type {string[]} */
  const pending = []
  /** @type {Array<{ id: string, status: string }>} */
  const alreadyClosed = []
  for (const id of declared) {
    const finding = ledger.find((entry) => entry?.id === id)
    const status = finding?.status ?? 'open'
    if (status === 'fixed' || status === 'wontfix') alreadyClosed.push({ id, status })
    else pending.push(id)
  }
  return { declared, pending, alreadyClosed }
}

/**
 * The finding ids a mission declared resolved, read from its completion report
 * (the durable #343 location) with a mission-level fallback for forward
 * compatibility. Deduplicated and trimmed; unknown shapes are ignored.
 * @param {any} mission
 * @returns {string[]}
 */
export function declaredFindingIds(mission) {
  const raw = mission?.completionReport?.resolves ?? mission?.resolves
  if (!Array.isArray(raw)) return []
  /** @type {string[]} */
  const ids = []
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const id = entry.trim()
    if (id.length > 0 && !ids.includes(id)) ids.push(id)
  }
  return ids
}

/**
 * Close every still-open finding a merged mission declared resolved, in the
 * caller's state draft (#343). The caller persists this same draft, so the
 * mission's merged record and the findings it closes land in one state write.
 *
 * A finding declared by a mission that never merged is never touched: only a
 * mission with `status === 'merged'` and a merged commit qualifies. Findings
 * that were already fixed/wontfix are reported as `alreadyClosed` and left
 * exactly as they were. The mission records a `resolvedFindings` receipt so a
 * later finding reopen is never silently undone by another unrelated write.
 *
 * Returns null when nothing applies (not merged, already applied, no declared
 * ids, or no merged commit).
 * @param {{ state: any, mission: Mission, mergedCommit: string, now: number }} params
 * @returns {{ missionId: string, mergedCommit: string, at: number, declared: string[], closed: Array<{ id: string, status: string, resolvedBy: string, fixCommit: string, fixedAt: number }>, alreadyClosed: Array<{ id: string, status: string }>, unknown?: string[] } | null}
 */
export function applyMergeFindingClosures({ state, mission, mergedCommit, now }) {
  if (!mission || mission.status !== 'merged') return null
  const record = /** @type {any} */ (mission)
  if (record.resolvedFindings !== undefined) return null
  const ids = declaredFindingIds(mission)
  if (ids.length === 0) return null
  const commit = typeof mergedCommit === 'string' && mergedCommit.length > 0 ? mergedCommit : ''
  if (!commit) return null
  const ledger = Array.isArray(state?.findings) ? state.findings : []
  /** @type {Array<{ id: string, status: string, resolvedBy: string, fixCommit: string, fixedAt: number }>} */
  const closed = []
  /** @type {Array<{ id: string, status: string }>} */
  const alreadyClosed = []
  /** @type {string[]} */
  const unknown = []
  for (const id of ids) {
    const finding = /** @type {any} */ (ledger.find((entry) => entry?.id === id))
    if (!finding) {
      unknown.push(id)
      continue
    }
    const status = finding.status ?? 'open'
    if (status === 'fixed' || status === 'wontfix') {
      alreadyClosed.push({ id, status })
      continue
    }
    finding.status = 'fixed'
    finding.resolvedBy = mission.id
    finding.fixCommit = commit
    finding.fixedAt = now
    finding.closedAt = now
    finding.updatedAt = now
    closed.push({ id, status: 'fixed', resolvedBy: mission.id, fixCommit: commit, fixedAt: now })
  }
  record.resolvedFindings = {
    at: now,
    commit,
    closed: closed.map((entry) => entry.id),
    alreadyClosed: alreadyClosed.map((entry) => ({ ...entry })),
    ...(unknown.length > 0 ? { unknown: [...unknown] } : {}),
  }
  return {
    missionId: mission.id,
    mergedCommit: commit,
    at: now,
    declared: [...ids],
    closed,
    alreadyClosed,
    ...(unknown.length > 0 ? { unknown } : {}),
  }
}

/**
 * Apply the merge-closure invariant to every merged mission in a state draft
 * that has not recorded its `resolvedFindings` receipt yet (#343). This is the
 * persistence gateway's one hook: every merge path (the normal commit, the
 * landed reconciliation and the tower-authored `record` path) ends in
 * `tower.writeState`, so each one closes its declared findings in that same
 * write. Idempotent: a mission with a receipt contributes nothing.
 * @param {any} state
 * @returns {Array<NonNullable<ReturnType<typeof applyMergeFindingClosures>>>}
 */
export function applyPendingFindingClosures(state) {
  /** @type {Array<NonNullable<ReturnType<typeof applyMergeFindingClosures>>>} */
  const reports = []
  if (!state || !Array.isArray(state.missions)) return reports
  for (const mission of state.missions) {
    if (!mission || mission.status !== 'merged' || /** @type {any} */ (mission).resolvedFindings !== undefined) continue
    if (typeof mission.mergedCommit !== 'string' || mission.mergedCommit.length === 0) continue
    if (declaredFindingIds(mission).length === 0) continue
    const now = Number.isFinite(mission.mergedAt) ? Number(mission.mergedAt) : (Number.isFinite(state.updatedAt) ? Number(state.updatedAt) : Date.now())
    const report = applyMergeFindingClosures({ state, mission, mergedCommit: mission.mergedCommit, now })
    if (report) reports.push(report)
  }
  return reports
}

/**
 * Pure advisory facts for doctor (#343): high-severity findings that are still
 * open/triaged and either claimed fixed by a merged mission's `resolves` list
 * (legacy inconsistent data) or stale — no update for more than
 * FINDING_STALE_DAYS (measured from updatedAt, falling back to at). Advisory
 * only; nothing here blocks a merge or changes health.
 * @param {any} state
 * @param {number} now
 * @returns {{ total: number, claimed: Array<any>, stale: Array<any>, items: Array<any> }}
 */
export function findingAdvisory(state, now) {
  const findings = Array.isArray(state?.findings) ? state.findings : []
  const missions = Array.isArray(state?.missions) ? state.missions : []
  const claimedBy = new Map()
  for (const mission of missions) {
    if (!mission || mission.status !== 'merged') continue
    for (const id of declaredFindingIds(mission)) {
      if (!claimedBy.has(id)) claimedBy.set(id, mission.id)
    }
  }
  const items = []
  for (const finding of findings) {
    if (!finding || !FINDING_ADVISORY_SEVERITIES.includes(finding.severity)) continue
    const status = finding.status ?? 'open'
    if (status !== 'open' && status !== 'triaged') continue
    const mergedMissionId = claimedBy.get(finding.id)
    if (mergedMissionId) {
      items.push({ id: finding.id, severity: finding.severity, status, reason: 'claimed', missionId: mergedMissionId })
      continue
    }
    const stamp = Number.isFinite(finding.updatedAt) ? finding.updatedAt : (Number.isFinite(finding.at) ? finding.at : null)
    if (stamp !== null && now - stamp > FINDING_STALE_MS) {
      items.push({ id: finding.id, severity: finding.severity, status, reason: 'stale', ageDays: Math.floor((now - stamp) / (24 * 60 * 60 * 1000)) })
    }
  }
  return {
    total: items.length,
    claimed: items.filter((entry) => entry.reason === 'claimed'),
    stale: items.filter((entry) => entry.reason === 'stale'),
    items,
  }
}
