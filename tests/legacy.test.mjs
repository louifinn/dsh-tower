import './helpers/ptc-stub.mjs'
// Legacy snapshots: DSH state validation, immutable hash-addressed import,
// inside-state/relative/invalid rejection, the removed Tower Codex refusal, and
// audit-only legacy mapping. Offline, temp dirs only.
// Run with: node --test tests/legacy.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { LEGACY_FORMATS, importLegacySnapshot, validateLegacyMap, validateLegacySnapshot } from '../adapters/legacy.js'
import { SCHEMA_VERSION } from '../domain/mission.js'
import { stateShapeError } from '../domain/state/schema.js'

const HASH = 'a'.repeat(64)

// The removed Tower Codex shape (#270): T#### ids and a top-level baseBranch.
// It must be refused as invalid-argument, never imported or partially read.
function codexPayload() {
  return {
    schemaVersion: 1,
    repoRoot: 'D:/legacy/repo',
    baseBranch: 'main',
    revision: 7,
    missions: [
      {
        id: 'T0001',
        title: 'Legacy paused mission',
        kind: 'build',
        status: 'paused',
        scope: ['src/a/**'],
        tasks: [{ text: 'fix a', status: 'done' }],
        deps: [],
        reviews: [],
      },
    ],
    events: [{ type: 'plan' }],
    legacySnapshots: [],
  }
}

function dshSnapshot() {
  return {
    schemaVersion: 1,
    repoRoot: 'D:/dsh/repo',
    commonDir: 'D:/dsh/repo/.git',
    base: 'main',
    revision: 3,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_200_000,
    missions: [
      {
        id: 'M1',
        title: 'DSH paused mission',
        kind: 'build',
        status: 'paused',
        scope: ['lib/**'],
        tasks: [{ text: 'do it', status: 'open' }],
        deps: [],
        reviews: [],
      },
      {
        id: 'M2',
        title: 'DSH completed mission',
        kind: 'build',
        status: 'completed',
        scope: ['tests/**'],
        tasks: [{ text: 'test it', status: 'done' }],
        deps: ['M1'],
        reviews: [],
      },
    ],
    roster: [],
    reviews: [],
    findings: [],
  }
}

function tempRepo(prefix = 'dsh-tower-legacy-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  const commonDir = path.join(repo, '.git')
  fs.mkdirSync(commonDir, { recursive: true })
  return { root, repo, commonDir }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function expectCode(code, pattern) {
  return (error) => {
    assert.equal(error.code, code, error.message)
    if (pattern) assert.match(error.message, pattern)
    return true
  }
}

test('validateLegacySnapshot: DSH state (M#) is accepted as the only legacy format', () => {
  const payload = dshSnapshot()
  const before = JSON.parse(JSON.stringify(payload))
  const result = validateLegacySnapshot(payload)
  assert.equal(result.ok, true)
  assert.equal(result.code, null)
  assert.equal(result.error, null)
  assert.equal(result.format, 'dsh')
  assert.equal(result.schemaVersion, 1)
  assert.equal(result.missionCount, 2)
  assert.deepEqual(result.missionIds, ['M1', 'M2'])
  assert.deepEqual(result.missions, [
    { id: 'M1', status: 'paused', kind: 'build' },
    { id: 'M2', status: 'completed', kind: 'build' },
  ])
  assert.deepEqual(result.paused, ['M1'], 'a paused legacy mission stays paused')
  assert.deepEqual(result.remapped, [], 'the removed status remap never reports anything')
  assert.equal(result.events, null)
  assert.equal(result.legacySnapshots, null)
  assert.equal(result.repoRoot, 'D:/dsh/repo')
  assert.equal(result.baseBranch, 'main')
  assert.deepEqual(payload, before, 'validation must not mutate the payload')
})

test('validateLegacySnapshot: empty mission lists are accepted as DSH', () => {
  const result = validateLegacySnapshot({ schemaVersion: 1, repoRoot: 'D:/x', missions: [] })
  assert.equal(result.ok, true)
  assert.equal(result.format, 'dsh')
  assert.equal(result.missionCount, 0)
})

test('validateLegacySnapshot: an unrecorded kind is reported as an assumption, never invented silently', () => {
  const payload = dshSnapshot()
  delete payload.missions[0].kind
  const result = validateLegacySnapshot(payload)
  assert.equal(result.ok, true)
  assert.deepEqual(result.missions[0], { id: 'M1', status: 'paused', kind: 'build' })
  assert.deepEqual(result.unresolved, [{ missionId: 'M1', field: 'kind', reason: 'legacy mission has no kind; assumed build' }])
})

test('validateLegacySnapshot: the removed Tower Codex shape is refused as invalid-argument', () => {
  const shapes = [
    ['implicit T#### payload', codexPayload()],
    ['declared removed format', { ...codexPayload(), format: 'tower-codex' }],
    ['empty Codex-shaped payload', { schemaVersion: 1, repoRoot: 'D:/x', baseBranch: 'main', missions: [] }],
  ]
  for (const [label, payload] of shapes) {
    const result = validateLegacySnapshot(payload)
    assert.equal(result.ok, false, label)
    assert.equal(result.code, 'invalid-argument', label)
    assert.equal(result.format, null, label)
    assert.deepEqual(result.missions, [], label)
    assert.match(result.error, /Tower Codex import was removed in 2\.9\.11/, label)
    assert.match(result.error, /last supporting release \(<= 2\.9\.10\)/, label)
    assert.match(result.error, /dsh-tower's own legacy DSH state import remains/, label)
  }
})

test('validateLegacySnapshot: unknown formats and ids are refused with the removal note', () => {
  const badFormat = validateLegacySnapshot({ ...dshSnapshot(), format: 'other' })
  assert.equal(badFormat.code, 'invalid-argument')
  assert.match(badFormat.error, /unsupported legacy format "other" \(expected dsh\)/)

  const badId = validateLegacySnapshot({ schemaVersion: 1, repoRoot: 'D:/x', missions: [{ id: 'X1' }] })
  assert.equal(badId.code, 'invalid-argument')
  assert.match(badId.error, /unsupported legacy mission id "X1" \(expected M#\)/)

  const declaredDshWithCodexIds = validateLegacySnapshot({ ...codexPayload(), format: 'dsh' })
  assert.equal(declaredDshWithCodexIds.code, 'invalid-argument')
  assert.match(declaredDshWithCodexIds.error, /Tower Codex import was removed/)
})

test('LEGACY_FORMATS: only the DSH format is declared, with no remap or baseBranch requirement', () => {
  assert.deepEqual(Object.keys(LEGACY_FORMATS), ['dsh'])
  assert.equal(LEGACY_FORMATS.dsh.idHint, 'M#')
  assert.equal(LEGACY_FORMATS.dsh.baseBranchField, 'base')
  assert.equal(LEGACY_FORMATS.dsh.statusRemap, undefined)
  assert.equal(LEGACY_FORMATS.dsh.requiresBaseBranch, undefined)
})

test('validateLegacySnapshot: malformed payloads return {ok:false,error} instead of throwing', () => {
  const cases = [
    { payload: null, error: /JSON object/ },
    { payload: [], error: /JSON object/ },
    { payload: { missions: [] }, error: /no schemaVersion/ },
    { payload: { schemaVersion: 2, missions: [] }, error: /unsupported legacy schemaVersion 2/ },
    { payload: { schemaVersion: 1 }, error: /no missions array/ },
  ]
  for (const entry of cases) {
    const result = validateLegacySnapshot(entry.payload)
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(entry.payload)}`)
    assert.equal(typeof result.error, 'string')
    assert.match(result.error, entry.error)
    assert.deepEqual(result.missions, [])
  }

  const duplicate = dshSnapshot()
  duplicate.missions.push({ ...duplicate.missions[0] })
  assert.match(validateLegacySnapshot(duplicate).error, /duplicate legacy mission id M1/)

  const badStatus = dshSnapshot()
  badStatus.missions[0].status = 'sleeping'
  assert.match(validateLegacySnapshot(badStatus).error, /mission M1 has unknown status "sleeping"/)

  const badScope = dshSnapshot()
  badScope.missions[0].scope = ['/absolute']
  assert.match(validateLegacySnapshot(badScope).error, /scope must be relative/)

  const badDeps = dshSnapshot()
  badDeps.missions[0].deps = [42]
  assert.match(validateLegacySnapshot(badDeps).error, /deps entries must be non-empty mission ids/)

  const badReviews = dshSnapshot()
  badReviews.missions[0].reviews = [null]
  assert.match(validateLegacySnapshot(badReviews).error, /review entries must be objects/)

  const noRepo = dshSnapshot()
  delete noRepo.repoRoot
  assert.match(validateLegacySnapshot(noRepo).error, /no repoRoot string/)

  const badBase = dshSnapshot()
  badBase.base = 42
  assert.match(validateLegacySnapshot(badBase).error, /no baseBranch string/)

  const badEvents = dshSnapshot()
  badEvents.events = {}
  assert.match(validateLegacySnapshot(badEvents).error, /events must be an array/)
})

test('importLegacySnapshot: writes exact bytes to the hash-addressed legacy store and is idempotent', async () => {
  const { root, repo, commonDir } = tempRepo()
  try {
    const source = path.join(root, 'legacy-state.json')
    const raw = Buffer.from(JSON.stringify(dshSnapshot()), 'utf8')
    fs.writeFileSync(source, raw)
    const expectedHash = sha256(raw)

    const first = await importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: source })
    assert.equal(first.summary.format, 'dsh')
    assert.equal(first.summary.sourceHash, expectedHash)
    assert.equal(first.summary.missionCount, 2)
    assert.deepEqual(first.summary.paused, ['M1'])
    assert.equal(first.summary.pausedCount, 1)
    assert.equal(first.summary.events, null)
    assert.equal(first.summary.bytes, raw.length)
    assert.equal(first.summary.idempotent, false)
    const storedPath = path.join(commonDir, 'dsh-tower', 'legacy', `${expectedHash}.json`)
    assert.equal(first.summary.storedPath, storedPath)
    assert.ok(fs.existsSync(storedPath))
    assert.deepEqual(fs.readFileSync(storedPath), raw, 'the full payload is stored byte-for-byte')
    assert.deepEqual(fs.readFileSync(source), raw, 'the source file is never modified')

    assert.deepEqual(first.snapshot, {
      sourceHash: expectedHash,
      sourcePath: source,
      storedPath,
      format: 'dsh',
      schemaVersion: 1,
      repoRoot: 'D:/dsh/repo',
      baseBranch: 'main',
      missionIds: ['M1', 'M2'],
      missionCount: 2,
      pausedMissionIds: ['M1'],
      unresolved: [],
      droppedFields: ['deps', 'reviews', 'scope', 'tasks', 'title'],
      remapped: [],
      bytes: raw.length,
      importedAt: first.snapshot.importedAt,
    })
    assert.ok(Number.isFinite(first.snapshot.importedAt))
    assert.deepEqual(first.summary.dropped.map((entry) => entry.field), first.snapshot.droppedFields)
    assert.match(first.summary.dropped[0].reason, /not carried into the summary/)

    // Importing the same bytes again is idempotent, not a duplicate error.
    const again = await importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: source })
    assert.equal(again.summary.idempotent, true)
    assert.equal(again.summary.sourceHash, expectedHash)
    assert.equal(again.summary.storedPath, storedPath)
    assert.deepEqual(fs.readdirSync(path.join(commonDir, 'dsh-tower', 'legacy')), [`${expectedHash}.json`])
    assert.equal(fs.existsSync(path.join(commonDir, 'dsh-tower', 'state.json')), false, 'import must not create state.json')
  } finally {
    removeTemp(root)
  }
})

test('importLegacySnapshot: paused stays paused and no state.json is adopted or rewritten', async () => {
  const { root, repo, commonDir } = tempRepo()
  try {
    const stateDir = path.join(commonDir, 'dsh-tower')
    fs.mkdirSync(stateDir, { recursive: true })
    const stateFile = path.join(stateDir, 'state.json')
    const stateText = JSON.stringify({ schemaVersion: SCHEMA_VERSION, repoRoot: repo, base: 'main', revision: 9, missions: [] })
    fs.writeFileSync(stateFile, stateText)

    const source = path.join(root, 'legacy-state.json')
    fs.writeFileSync(source, JSON.stringify(dshSnapshot()))
    const { summary } = await importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: source })

    assert.deepEqual(summary.paused, ['M1'])
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateText, 'import must not touch the canonical state')
    const legacyFiles = fs.readdirSync(path.join(stateDir, 'legacy'))
    assert.equal(legacyFiles.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('importLegacySnapshot: a removed Tower Codex payload is refused and writes no snapshot or state', async () => {
  const { root, repo, commonDir } = tempRepo()
  try {
    const stateDir = path.join(commonDir, 'dsh-tower')
    fs.mkdirSync(stateDir, { recursive: true })
    const stateFile = path.join(stateDir, 'state.json')
    // A document written by an older build that recorded a Codex snapshot and a
    // Codex map: no migration runs, so it must keep loading unchanged.
    const oldState = {
      schemaVersion: SCHEMA_VERSION,
      repoRoot: repo,
      base: 'main',
      revision: 4,
      missions: [{ id: 'M1', kind: 'build', status: 'active', tasks: [], deps: [] }],
      legacySnapshots: [{ sourceHash: HASH, format: 'tower-codex', missionIds: ['T0001'], missionCount: 1 }],
      legacyMaps: [{ sourceHash: HASH, oldId: 'T0001', newMissionId: 'M1' }],
    }
    const stateText = JSON.stringify(oldState)
    fs.writeFileSync(stateFile, stateText)
    assert.equal(stateShapeError(oldState), null, 'an old document with a recorded Codex snapshot still loads')

    const source = path.join(root, 'codex-state.json')
    fs.writeFileSync(source, JSON.stringify(codexPayload()))
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: source }),
      expectCode('invalid-argument', /Tower Codex import was removed in 2\.9\.11; import it with the last supporting release \(<= 2\.9\.10\)/),
    )

    assert.equal(fs.existsSync(path.join(stateDir, 'legacy')), false, 'a refused import writes no snapshot directory')
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateText, 'a refused import changes no state')
    assert.deepEqual(validateLegacyMap(oldState, { sourceHash: HASH, oldId: 'T0001', newMissionId: 'M1' }).map, {
      sourceHash: HASH,
      oldId: 'T0001',
      newMissionId: 'M1',
    })
  } finally {
    removeTemp(root)
  }
})

test('importLegacySnapshot: rejects relative, inside-state, non-file, invalid JSON, bad versions and duplicates', async () => {
  const { root, repo, commonDir } = tempRepo()
  try {
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: 'relative.json' }),
      expectCode('invalid-argument', /sourcePath must be an absolute path/),
    )
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: 'relative', commonDir, sourcePath: path.join(root, 'x.json') }),
      expectCode('invalid-argument', /repoRoot must be an absolute path/),
    )
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: path.join(root, 'missing.json') }),
      expectCode('invalid-argument', /does not exist/),
    )
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: root }),
      expectCode('invalid-argument', /not a regular file/),
    )

    // The canonical state dir is off-limits, including its legacy subdirectory.
    const stateDir = path.join(commonDir, 'dsh-tower')
    fs.mkdirSync(path.join(stateDir, 'legacy'), { recursive: true })
    const inside = path.join(stateDir, 'legacy', 'payload.json')
    fs.writeFileSync(inside, JSON.stringify(dshSnapshot()))
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: inside }),
      expectCode('legacy-invalid', /must not be inside the Tower state directory/),
    )

    const invalidJson = path.join(root, 'invalid.json')
    fs.writeFileSync(invalidJson, '{not json')
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: invalidJson }),
      expectCode('legacy-invalid', /invalid legacy JSON/),
    )

    const badVersion = path.join(root, 'version-2.json')
    fs.writeFileSync(badVersion, JSON.stringify({ ...dshSnapshot(), schemaVersion: 2 }))
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: badVersion }),
      expectCode('legacy-invalid', /unsupported legacy schemaVersion 2/),
    )

    const duplicate = path.join(root, 'duplicate.json')
    const payload = dshSnapshot()
    payload.missions.push({ ...payload.missions[0] })
    fs.writeFileSync(duplicate, JSON.stringify(payload))
    await assert.rejects(
      () => importLegacySnapshot({ repoRoot: repo, commonDir, sourcePath: duplicate }),
      expectCode('legacy-invalid', /duplicate legacy mission id M1/),
    )

    assert.deepEqual(
      fs.readdirSync(path.join(commonDir, 'dsh-tower', 'legacy')),
      ['payload.json'],
      'rejections must not write a hash-addressed snapshot',
    )
  } finally {
    removeTemp(root)
  }
})

function mapState({ maps = [], missions = [{ id: 'M1' }], missionIds = ['M0'] } = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    repoRoot: 'D:/dsh/repo',
    base: 'main',
    revision: 1,
    missions,
    legacySnapshots: [{ sourceHash: HASH, format: 'dsh', missionIds, missionCount: missionIds.length }],
    legacyMaps: maps,
  }
}

test('validateLegacyMap: audit-only mapping accepts known ids and never adopts', () => {
  const state = mapState()
  const before = JSON.parse(JSON.stringify(state))
  const mapped = validateLegacyMap(state, { sourceHash: HASH, oldId: 'M0', newMissionId: 'M1' })
  assert.deepEqual(mapped, {
    ok: true,
    duplicate: false,
    map: { sourceHash: HASH, oldId: 'M0', newMissionId: 'M1' },
  })
  assert.deepEqual(state, before, 'mapping validation must not mutate state')

  const auditOnly = validateLegacyMap(state, { sourceHash: HASH, oldId: 'M0' })
  assert.deepEqual(auditOnly.map, { sourceHash: HASH, oldId: 'M0', newMissionId: null })

  // An old id that is also a current mission id is allowed by the contract.
  assert.equal(validateLegacyMap(state, { sourceHash: HASH, oldId: 'M1' }).ok, true)

  const identical = validateLegacyMap(
    mapState({ maps: [{ sourceHash: HASH, oldId: 'M0', newMissionId: 'M1', at: 5 }] }),
    { sourceHash: HASH, oldId: 'M0', newMissionId: 'M1' },
  )
  assert.equal(identical.duplicate, true)
  assert.equal(identical.map.at, 5)
})

test('validateLegacyMap: unknown snapshot/id/target and rewritten duplicates are rejected', () => {
  const state = mapState({ missions: [{ id: 'M1' }, { id: 'M2' }] })

  assert.throws(
    () => validateLegacyMap(state, { sourceHash: 'b'.repeat(64), oldId: 'M0' }),
    expectCode('legacy-invalid', /unknown legacy snapshot/),
  )
  assert.throws(
    () => validateLegacyMap(state, { sourceHash: HASH, oldId: 'M9', newMissionId: 'M1' }),
    expectCode('legacy-invalid', /not in snapshot .* not a known mission/),
  )
  assert.throws(
    () => validateLegacyMap(state, { sourceHash: HASH, oldId: 'M0', newMissionId: 'M9' }),
    expectCode('legacy-invalid', /unknown new mission "M9"/),
  )

  const conflict = mapState({
    missions: [{ id: 'M1' }, { id: 'M2' }],
    maps: [{ sourceHash: HASH, oldId: 'M0', newMissionId: 'M1' }],
  })
  assert.throws(
    () => validateLegacyMap(conflict, { sourceHash: HASH, oldId: 'M0', newMissionId: 'M2' }),
    expectCode('legacy-invalid', /append-only/),
  )

  assert.throws(() => validateLegacyMap(null, { sourceHash: HASH, oldId: 'M0' }), expectCode('invalid-argument', /state is required/))
  assert.throws(() => validateLegacyMap(state, { sourceHash: 'nope', oldId: 'M0' }), expectCode('invalid-argument', /64-character hex/))
  assert.throws(() => validateLegacyMap(state, { sourceHash: HASH }), expectCode('invalid-argument', /oldId is required/))
})
