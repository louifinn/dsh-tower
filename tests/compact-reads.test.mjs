import './helpers/ptc-stub.mjs'
// #368: compact read projections for doctor and tower_finding list.
//
// Fixed fixtures: many passing doctor rows with long detail/copy plus a few
// warn/fail/skip/extra-status rows, and many findings carrying long prose
// (summary/details/suggested_fix/notes). The tests pin the exact compact
// shapes, counts, retained non-pass details/actions, unchanged defaults and
// id reads, filters/limit semantics, malformed-report tolerance, pure reads
// and the measured size reduction.
// Run with: node --test tests/compact-reads.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { DOCTOR_CHECK_STATUSES, doctorProjection } from '../domain/read/views.js'
import { readFindingsView } from '../domain/missions/findings.js'

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

/** Recursively prove there are no undefined values or holes in JSON output. */
function assertJsonClean(value, where = '$') {
  if (value === undefined) assert.fail(`${where} is undefined and would be dropped or invalid in JSON`)
  if (typeof value === 'number') assert.ok(Number.isFinite(value), `${where} must be a finite number`)
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertJsonClean(entry, `${where}[${index}]`))
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assert.equal(child !== undefined, true, `${where}.${key} is undefined`)
      assertJsonClean(child, `${where}.${key}`)
    }
  }
  assert.deepEqual(clone(value), value, `${where} must survive a JSON round trip unchanged`)
}

// ---------------------------------------------------------------------------
// Doctor compact summary
// ---------------------------------------------------------------------------

function doctorReport() {
  const passing = Array.from({ length: 60 }, (_, index) => ({
    id: `passing-check-${String(index + 1).padStart(2, '0')}`,
    status: 'pass',
    detail: `check ${index + 1} passed: ${'long-passing-detail '.repeat(6)}`,
    copy: `Passing human copy ${index + 1}`,
    elapsedMs: index + 1,
  }))
  const nonPassing = [
    {
      id: 'warn-row',
      status: 'warn',
      detail: `warning detail that must survive: ${'w'.repeat(60)}`,
      action: 'do the warning remedy',
      copy: 'Warning copy shown to humans',
    },
    { id: 'fail-row', status: 'fail', detail: `failure detail that must survive: ${'f'.repeat(60)}`, action: 'do the failure remedy', elapsedMs: 3 },
    { id: 'skip-row', status: 'skip', detail: 'skipped check detail', action: 'why it was skipped' },
    { id: 'extra-row', status: 'blocked', detail: 'nonstandard status detail is counted and kept' },
  ]
  return {
    ok: false,
    checks: [...passing.slice(0, 30), ...nonPassing, ...passing.slice(30)],
    subsystems: Array.from({ length: 5 }, (_, index) => ({ id: `sub-${index}`, enabled: false })),
    environmentContract: { host: 'fixture', rows: Array.from({ length: 20 }, (_, index) => `env-${index}`) },
    ownership: { owner: 'owner-a', modeStoreStatus: 'present', takeoverAvailable: false },
    stateLock: { held: false },
    archive: { count: 0 },
  }
}

test('#368 doctorProjection compact: counts plus non-passing rows with full detail/action, defaults unchanged', () => {
  const report = deepFreeze(doctorReport())
  const fullBefore = clone(report)
  const passIds = report.checks.filter((row) => row.status === 'pass').map((row) => row.id)
  assert.equal(passIds.length, 60)

  // Default and non-compact routes stay byte-for-byte the full report.
  assert.equal(doctorProjection(report), report, 'the default projection returns the report object untouched')
  assert.deepEqual(doctorProjection(report), fullBefore)
  assert.equal(doctorProjection(report, { checks: false, compact: false }), report)

  // checks:true without compact keeps every row unchanged and drops diagnostics.
  const checksOnly = doctorProjection(report, { checks: true })
  assert.deepEqual(Object.keys(checksOnly).sort(), ['checks', 'ok'])
  assert.equal(checksOnly.ok, false)
  assert.deepEqual(checksOnly.checks, report.checks, 'checks-only keeps every pass and non-pass row exactly as stored')
  assert.equal(checksOnly.checks.length, 64)

  const compact = doctorProjection(report, { compact: true })
  assert.deepEqual(Object.keys(compact).sort(), ['checks', 'counts', 'ok', 'total'])
  assert.equal(compact.ok, false)
  assert.equal(compact.total, 64, 'total is the full check-row count before pass omission')
  assert.deepEqual(compact.counts, { pass: 60, warn: 1, fail: 1, skip: 1, blocked: 1 })
  assert.deepEqual(Object.keys(compact.counts).slice(0, 4), [...DOCTOR_CHECK_STATUSES], 'canonical statuses always present')
  assert.equal(
    Object.values(compact.counts).reduce((sum, value) => sum + value, 0),
    compact.total,
    'every status count is included and they sum to total',
  )
  assert.equal(compact.total - compact.checks.length, compact.counts.pass, 'the omitted rows are exactly counts.pass')
  // Only the non-passing rows are enumerated, in order, with their complete
  // original objects (detail, action, copy and other fields intact).
  assert.deepEqual(compact.checks.map((row) => row.id), ['warn-row', 'fail-row', 'skip-row', 'extra-row'])
  assert.deepEqual(compact.checks, report.checks.filter((row) => row.status !== 'pass'))
  assert.equal(compact.checks[0].detail, report.checks.find((row) => row.id === 'warn-row').detail)
  assert.equal(compact.checks[0].action, 'do the warning remedy')
  assert.equal(compact.checks[1].action, 'do the failure remedy')
  for (const row of compact.checks) assert.notEqual(row.status, 'pass')
  const serialized = JSON.stringify(compact)
  for (const id of passIds) assert.equal(serialized.includes(id), false, `passing row ${id} is not enumerated in compact`)
  assertJsonClean(compact)

  // Compact wins when both flags are set: same summary, never the full rows.
  const both = doctorProjection(report, { checks: true, compact: true })
  assert.deepEqual(both, compact)

  // Size: almost the whole report was passing rows; compact is a tiny fraction.
  const fullBytes = Buffer.byteLength(JSON.stringify(report))
  const compactBytes = Buffer.byteLength(serialized)
  assert.ok(compactBytes * 5 < fullBytes, `compact ${compactBytes} B vs full ${fullBytes} B (expected >5x smaller)`)
  assert.deepEqual(clone(report), fullBefore, 'the pure projection never mutates its report input')
})

test('#368 doctorProjection compact: missing/malformed reports and checks degrade to zero rows without throwing', () => {
  const zero = { ok: false, total: 0, counts: { pass: 0, warn: 0, fail: 0, skip: 0 }, checks: [] }
  for (const report of [null, undefined, 'not a report', 42, [], {}, { ok: false, checks: { 0: 'row' } }]) {
    const compact = doctorProjection(report, { compact: true })
    assert.deepEqual(compact, zero, `${JSON.stringify(report)} degrades to an empty summary`)
    assertJsonClean(compact)
  }
  // A truthy-but-not-true ok never becomes a clean pass; an explicit boolean is preserved.
  assert.equal(doctorProjection({ ok: 'yes', checks: [] }, { compact: true }).ok, false)
  assert.equal(doctorProjection({ ok: true, checks: [] }, { compact: true }).ok, true)
  assert.deepEqual(
    doctorProjection({ ok: true, checks: 'not an array' }, { compact: true }),
    { ok: true, total: 0, counts: { pass: 0, warn: 0, fail: 0, skip: 0 }, checks: [] },
  )
  // checks-only also tolerates a missing/non-array checks list instead of throwing.
  assert.deepEqual(doctorProjection({ ok: true, checks: 'nope' }, { checks: true }), { ok: true, checks: [] })
  assert.deepEqual(doctorProjection(null, { checks: true }), { ok: undefined, checks: [] })
  // The default route still hands back whatever report it was given.
  assert.equal(doctorProjection(null), null)

  // Non-object entries are ignored; an object row with no usable status is
  // counted as unknown and kept (never silently treated as pass).
  const mixed = doctorProjection(
    { ok: true, checks: [null, 7, 'row', [1], { id: 'ok-row', status: 'pass', detail: 'fine' }, { id: 'odd-row', detail: 'no status' }] },
    { compact: true },
  )
  assert.deepEqual(mixed, {
    ok: true,
    total: 2,
    counts: { pass: 1, warn: 0, fail: 0, skip: 0, unknown: 1 },
    checks: [{ id: 'odd-row', detail: 'no status', status: 'unknown' }],
  })
  assertJsonClean(mixed)
})

// ---------------------------------------------------------------------------
// tower_finding list compact projection
// ---------------------------------------------------------------------------

const TYPES = ['bug', 'improve', 'vuln', 'idea']
const SEVERITIES = [null, 'low', 'medium', 'high', 'critical']

function storedFindings(count = 60) {
  return Array.from({ length: count }, (_, index) => {
    const n = index + 1
    const type = TYPES[index % 4]
    const status = n % 10 === 0 ? 'fixed' : n % 10 === 5 ? 'wontfix' : n % 7 === 0 ? 'triaged' : 'open'
    const missionId = n % 3 === 0 ? null : n % 2 === 0 ? 'M2' : 'M1'
    const location = n % 4 === 0 ? null : `src/module-${n}.js`
    const at = 1700000000000 + n * 1000
    const updatedAt = 1700000005000 + n * 1000
    const base = {
      id: `F${n}`,
      seq: n,
      type,
      title: `Finding ${n}: ${type} in module ${n % 6}`,
      severity: SEVERITIES[index % 5],
      status,
      missionId,
      branch: missionId ? `tower/m${n}` : null,
      reportedBy: n % 2 ? 'reviewer-1' : 'worker-2',
      by: n % 2 ? 'reviewer-1' : 'worker-2',
      reportedByRole: n % 2 ? 'reviewer' : 'worker',
      at,
      updatedAt,
      closedAt: null,
      fixedAt: null,
      fixCommit: null,
      resolvedBy: null,
      summary: `SUMMARY-PROSE-${n} ${'s'.repeat(1200)}`,
      location,
      details: `DETAILS-PROSE-${n} ${'d'.repeat(2000)}`,
      suggested_fix: `FIX-PROSE-${n} ${'f'.repeat(2000)}`,
      notes: [{ by: 'tower', at, text: `NOTES-PROSE-${n} ${'n'.repeat(2000)}` }],
    }
    if (status === 'fixed') {
      base.fixedAt = updatedAt
      base.closedAt = updatedAt
      base.fixCommit = `dead${n.toString(16).padStart(3, '0')}`
      base.resolvedBy = 'M9'
    }
    if (status === 'wontfix') base.closedAt = updatedAt
    return base
  })
}

function expectedCompactKeys(finding) {
  const keys = ['id', 'title', 'type', 'severity', 'status']
  if (finding.missionId) keys.push('missionId')
  if (finding.location) keys.push('location')
  keys.push('fixCommit', 'resolvedBy')
  if (finding.fixedAt) keys.push('fixedAt')
  return keys.sort()
}

const PROSE_KEYS = ['details', 'suggested_fix', 'suggestedFix', 'notes', 'summary']
const METADATA_KEYS = ['seq', 'branch', 'reportedBy', 'by', 'reportedByRole', 'at', 'updatedAt', 'closedAt']

test('#368 finding list compact: whitelisted identity/locator/status rows, full default and id read unchanged', () => {
  const findings = deepFreeze(storedFindings(60))
  const snapshot = clone(findings)
  const proseMarkers = ['DETAILS-PROSE-', 'FIX-PROSE-', 'NOTES-PROSE-', 'SUMMARY-PROSE-']

  // Default list is exactly today's full-row shape; compact:false/full:true are the same.
  const full = readFindingsView(findings, {})
  const explicitFull = readFindingsView(findings, { full: true })
  const compactFalse = readFindingsView(findings, { compact: false })
  assert.deepEqual(explicitFull, full, 'full:true keeps today\'s rows')
  assert.deepEqual(compactFalse, full, 'compact:false keeps today\'s rows')
  assert.equal('compact' in full, false, 'the default list envelope has no compact marker')
  assert.deepEqual(Object.keys(full).sort(), ['action', 'counts', 'filtered', 'findings', 'total'])
  assert.equal(full.action, 'list')
  assert.equal(full.total, 60)
  assert.equal(full.filtered, 60)
  assert.equal(full.findings.length, 50, 'the unchanged default limit bounds an unfiltered list at 50')
  assert.deepEqual(full.findings[0], {
    id: 'F60',
    seq: 60,
    type: 'idea',
    title: 'Finding 60: idea in module 0',
    severity: 'critical',
    status: 'fixed',
    missionId: null,
    branch: null,
    reportedBy: 'worker-2',
    at: 1700000060000,
    updatedAt: 1700000065000,
    closedAt: 1700000065000,
    by: 'worker-2',
    reportedByRole: 'worker',
    fixedAt: 1700000065000,
    fixCommit: 'dead03c',
    resolvedBy: 'M9',
  }, 'the default row keeps every historical summary/audit field in order')
  assert.deepEqual(Object.keys(full.findings[0]), Object.keys(readFindingsView(findings, { limit: 1 }).findings[0]))
  for (const row of full.findings) {
    for (const key of [...PROSE_KEYS, 'location']) assert.equal(Object.prototype.hasOwnProperty.call(row, key), false, `full list row keeps no ${key}`)
  }

  // Compact list keeps identity/locator/status and counts, omits metadata and all prose.
  const compact = readFindingsView(findings, { compact: true })
  assert.deepEqual(Object.keys(compact).sort(), ['action', 'compact', 'counts', 'filtered', 'findings', 'total'])
  assert.equal(compact.compact, true)
  assert.equal(compact.action, 'list')
  assert.equal(compact.total, full.total)
  assert.equal(compact.filtered, full.filtered)
  assert.deepEqual(compact.counts, full.counts)
  assert.deepEqual(compact.findings.map((row) => row.id), full.findings.map((row) => row.id), 'the same newest-first page under the same limit')
  assert.equal(compact.findings.length, 50)
  assertJsonClean(compact)
  const serializedRows = JSON.stringify(compact)
  for (const row of compact.findings) {
    const stored = findings.find((entry) => entry.id === row.id)
    assert.deepEqual(Object.keys(row).sort(), expectedCompactKeys(stored), `${row.id} keeps exactly the compact whitelist`)
    assert.equal(row.id, stored.id)
    assert.equal(row.title, stored.title)
    assert.equal(row.type, stored.type)
    assert.equal(row.severity, stored.severity)
    assert.equal(row.status, stored.status)
    assert.equal(row.fixCommit, stored.fixCommit ?? null)
    assert.equal(row.resolvedBy, stored.resolvedBy ?? null)
    if (stored.missionId) assert.equal(row.missionId, stored.missionId)
    else assert.equal('missionId' in row, false, 'an absent missionId is omitted, never undefined')
    if (stored.location) assert.equal(row.location, stored.location)
    else assert.equal('location' in row, false, 'an absent location is omitted, never undefined')
    if (stored.fixedAt) assert.equal(row.fixedAt, stored.fixedAt)
    else assert.equal('fixedAt' in row, false, 'fixedAt appears only on fixed findings')
    for (const key of [...PROSE_KEYS, ...METADATA_KEYS]) {
      assert.equal(Object.prototype.hasOwnProperty.call(row, key), false, `${row.id} omits ${key}`)
    }
  }
  for (const marker of proseMarkers) assert.equal(serializedRows.includes(marker), false, `compact rows never carry ${marker}`)
  // The fixture really does store long prose; the compact list reads only the whitelist.
  assert.ok(findings[0].details.length > 2000 && findings[0].suggested_fix.length > 2000 && findings[0].notes[0].text.length > 2000)

  // A fixed finding carries its concise fix link plus fixedAt; an open one keeps nulls.
  const fixedRow = compact.findings.find((row) => row.id === 'F60')
  assert.equal(fixedRow.fixCommit, 'dead03c')
  assert.equal(fixedRow.resolvedBy, 'M9')
  assert.equal(typeof fixedRow.fixedAt, 'number')
  const openRow = compact.findings.find((row) => row.id === 'F59')
  assert.equal(openRow.fixCommit, null)
  assert.equal(openRow.resolvedBy, null)

  // Single-id read is always the complete stored record (prose included), compact or not.
  const read = readFindingsView(findings, { id: 'F1' })
  const readCompact = readFindingsView(findings, { id: 'F1', compact: true })
  const readFull = readFindingsView(findings, { id: 'F1', full: true })
  assert.deepEqual(read, { finding: { ...findings[0] }, counts: full.counts, total: 60, filtered: 1, action: 'read' })
  assert.deepEqual(readCompact, read, 'compact does not project a single-id diagnosis read')
  assert.deepEqual(readFull, read)
  assert.equal(readCompact.finding.details, findings[0].details)
  assert.equal(readCompact.finding.suggested_fix, findings[0].suggested_fix)
  assert.equal(readCompact.finding.notes.length, 1)
  assert.equal('compact' in readCompact, false)
  assertJsonClean(read)

  // Declared byte reduction on many findings.
  const fullBytes = Buffer.byteLength(JSON.stringify(full))
  const compactBytes = Buffer.byteLength(JSON.stringify(compact))
  assert.ok(
    compactBytes * 4 < fullBytes * 3,
    `compact ${compactBytes} B is at least 25% smaller than the default full rows ${fullBytes} B`,
  )
  assert.deepEqual(clone(findings), snapshot, 'read/list projections never mutate the finding ledger')
  assert.equal(readFindingsView(findings, {}).findings.length, 50)
})

test('#368 finding compact/full conflict and filter/limit semantics are explicit and unchanged', () => {
  const findings = deepFreeze(storedFindings(60))
  const snapshot = clone(findings)
  const full = readFindingsView(findings, {})
  const compact = readFindingsView(findings, { compact: true })
  const conflict = (input) => {
    assert.throws(
      () => readFindingsView(findings, input),
      (error) => error?.code === 'invalid-argument' && /compact:true and full:true cannot both be true/.test(error.message),
    )
  }
  conflict({ compact: true, full: true })
  conflict({ compact: true, full: true, limit: 1 })
  conflict({ id: 'F1', compact: true, full: true })

  // bounds stay at default 50 / min 1 / max 200 for both projections.
  assert.equal(readFindingsView(findings, { limit: 200 }).findings.length, 60)
  assert.equal(readFindingsView(findings, { limit: 200, compact: true }).findings.length, 60)
  assert.deepEqual(readFindingsView(findings, { limit: 1, compact: true }).findings.map((row) => row.id), ['F60'])
  assert.deepEqual(readFindingsView(findings, { limit: 3, compact: true }).findings.map((row) => row.id), ['F60', 'F59', 'F58'])
  assert.deepEqual(readFindingsView(findings, { compact: true, full: false }).findings.map((row) => row.id), full.findings.map((row) => row.id))

  // Every filter returns the same rows/counts/totals in both projections.
  const filters = [
    { status: 'open' },
    { status: 'fixed' },
    { status: 'all' },
    { type: 'bug' },
    { severity: 'high' },
    { missionId: 'M2' },
    { resolvedBy: 'M9' },
    { open: true },
    { open: true, type: 'bug', limit: 2 },
  ]
  for (const filter of filters) {
    const fullPage = readFindingsView(findings, filter)
    const compactPage = readFindingsView(findings, { ...filter, compact: true })
    assert.deepEqual(compactPage.findings.map((row) => row.id), fullPage.findings.map((row) => row.id), JSON.stringify(filter))
    assert.equal(compactPage.total, fullPage.total, JSON.stringify(filter))
    assert.equal(compactPage.filtered, fullPage.filtered, JSON.stringify(filter))
    assert.deepEqual(compactPage.counts, fullPage.counts, JSON.stringify(filter))
    assert.equal(compactPage.action, 'list')
    assert.equal(compactPage.compact, true)
    assert.equal('compact' in fullPage, false)
    assert.ok(fullPage.findings.length > 0, `${JSON.stringify(filter)} matched fixture rows`)
    for (const row of compactPage.findings) {
      assert.deepEqual(Object.keys(row).sort(), expectedCompactKeys(findings.find((entry) => entry.id === row.id)))
    }
  }
  const resolved = readFindingsView(findings, { resolvedBy: 'M9', compact: true })
  assert.equal(resolved.filtered, 6)
  assert.ok(resolved.findings.every((row) => row.status === 'fixed' && row.resolvedBy === 'M9' && row.fixCommit !== null))

  // Invalid filters and unknown ids still fail identically in compact mode.
  assert.throws(() => readFindingsView(findings, { status: 'closed', compact: true }), /status must be one of/)
  assert.throws(() => readFindingsView(findings, { type: 'nit', compact: true, full: true }), /cannot both be true/)
  assert.throws(() => readFindingsView(findings, { type: 'nit', compact: true }), /type must be one of/)
  assert.throws(() => readFindingsView(findings, { severity: 'urgent', compact: true }), /severity must be one of/)
  assert.throws(
    () => readFindingsView(findings, { id: 'F404', compact: true }),
    (error) => error?.code === 'finding-not-found',
  )
  assert.deepEqual(clone(findings), snapshot, 'refused and filtered reads never mutate the ledger')
})
