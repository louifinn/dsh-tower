import './helpers/ptc-stub.mjs'
// #275 pure contract, state schema and durable pending-marker units.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import {
  INIT_AUTHORIZATION_ANSWER,
  INIT_AUTHORIZATION_CHANNEL,
  INIT_AUTHORIZATION_FIELDS,
  INIT_AUTHORIZATION_MARKER_FILE,
  INIT_AUTHORIZATION_METHOD,
  INIT_AUTHORIZATION_OPTION_IDS,
  INIT_AUTHORIZATION_OPTION_LABELS,
  initAuthorizationPolicy,
  initAuthorizationProblem,
  initAuthorizationRecord,
  isInitAuthorizationRecord,
  isInitializeSelection,
  sameInitAuthorization,
} from '../domain/authorization.js'
import {
  createdInitResult,
  existingInitResult,
  existingInitWriteResult,
  initActivityText,
  initAuthorizationActivityText,
  initialState,
} from '../domain/integration/init.js'
import { SCHEMA_VERSION } from '../domain/mission.js'
import { validateState } from '../domain/state.js'
import { StateSchema, stateShapeError } from '../domain/state/schema.js'
import {
  INIT_AUTHORIZATION_MARKER_MODE,
  deleteInitAuthorizationMarker,
  initAuthorizationMarkerPath,
  readInitAuthorizationMarker,
  writeInitAuthorizationMarker,
} from '../adapters/git-init.js'

const HEAD = 'a'.repeat(40)

function validRecord(overrides = {}) {
  return {
    at: 1767225600000,
    method: INIT_AUTHORIZATION_METHOD,
    channel: INIT_AUTHORIZATION_CHANNEL,
    cwd: path.resolve(os.tmpdir(), 'tower-authorized-init-cwd'),
    gitInit: true,
    answer: INIT_AUTHORIZATION_ANSWER,
    sessionId: 'session-1',
    actorId: 'tower-1',
    headCommit: HEAD,
    ...overrides,
  }
}

function validState(overrides = {}) {
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: 0,
    repoRoot: path.resolve(os.tmpdir(), 'tower-authorized-init-cwd'),
    commonDir: path.resolve(os.tmpdir(), 'tower-authorized-init-cwd', '.git'),
    base: 'main',
    missions: [],
    ...overrides,
  }
}

test('#275 domain authorization: contract constants and validation', () => {
  assert.equal(SCHEMA_VERSION, 5)
  assert.deepEqual(INIT_AUTHORIZATION_OPTION_IDS, { initialize: 'initialize', cancel: 'cancel' })
  assert.deepEqual(INIT_AUTHORIZATION_OPTION_LABELS, { initialize: 'Initialize anyway', cancel: 'Cancel' })
  assert.equal(INIT_AUTHORIZATION_ANSWER, 'initialize')
  assert.equal(INIT_AUTHORIZATION_METHOD, 'userQuestions')
  assert.equal(INIT_AUTHORIZATION_CHANNEL, 'userQuestions')
  assert.equal(INIT_AUTHORIZATION_MARKER_FILE, 'init-authorization.json')

  const record = initAuthorizationRecord({
    at: 123,
    cwd: validRecord().cwd,
    sessionId: 'session-1',
    actorId: 'tower-1',
    headCommit: HEAD,
  })
  assert.deepEqual(Object.keys(record), [...INIT_AUTHORIZATION_FIELDS])
  assert.equal(isInitAuthorizationRecord(record), true)
  assert.equal(initAuthorizationProblem(record), null)
  assert.equal(sameInitAuthorization(record, { ...record }), true)
  assert.equal(sameInitAuthorization(record, { ...record, actorId: 'tower-2' }), false)
  assert.equal(sameInitAuthorization(record, null), false)

  const invalid = [
    ['null', null],
    ['array', []],
    ['missing method', { ...record, method: undefined }],
    ['wrong method', { ...record, method: 'prompt' }],
    ['wrong channel', { ...record, channel: 'dialog' }],
    ['wrong answer', { ...record, answer: 'yes' }],
    ['gitInit false', { ...record, gitInit: false }],
    ['relative cwd', { ...record, cwd: 'relative/dir' }],
    ['empty actor', { ...record, actorId: '' }],
    ['empty session', { ...record, sessionId: '' }],
    ['short head', { ...record, headCommit: 'abc123' }],
    ['non-hex head', { ...record, headCommit: 'z'.repeat(40) }],
    ['negative at', { ...record, at: -1 }],
    ['nan at', { ...record, at: Number.NaN }],
    ['extra field', { ...record, note: 'free text' }],
  ]
  for (const [label, value] of invalid) {
    assert.notEqual(initAuthorizationProblem(value), null, label)
    assert.equal(isInitAuthorizationRecord(value), false, label)
  }

  assert.equal(isInitializeSelection({ selected: ['Initialize anyway'] }), true)
  assert.equal(isInitializeSelection({ selected: ['initialize'] }), true)
  assert.equal(isInitializeSelection({ selected: ['Cancel'] }), false)
  assert.equal(isInitializeSelection({ selected: ['cancel'] }), false)
  assert.equal(isInitializeSelection({ selected: [] }), false)
  assert.equal(isInitializeSelection({ selected: ['Initialize anyway', 'Cancel'] }), false)
  assert.equal(isInitializeSelection({ selected: ['Initialize anyway'], custom: 'other' }), false)
  assert.equal(isInitializeSelection({ selected: ['Initialize anyway'], custom: '   ' }), false)
  assert.equal(isInitializeSelection({ selected: ['Initialize anyway'], custom: '' }), true)
  assert.equal(isInitializeSelection(null), false)
  assert.equal(isInitializeSelection('initialize'), false)
})

test('#275 decision table policy: config is the master switch, call flag can only narrow', () => {
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: false, callFlag: undefined }), { allowed: false, reason: 'config-disabled' })
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: false, callFlag: true }), { allowed: false, reason: 'config-disabled' })
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: false, callFlag: false }), { allowed: false, reason: 'config-disabled' })
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: 'yes', callFlag: true }), { allowed: false, reason: 'config-disabled' })
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: true, callFlag: false }), { allowed: false, reason: 'call-disabled' })
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: true, callFlag: true }), { allowed: true, reason: null })
  assert.deepEqual(initAuthorizationPolicy({ configEnabled: true, callFlag: undefined }), { allowed: true, reason: null })
})

test('#275 state schema: optional authorization is additive on v5 and validated', () => {
  const legacy = validState()
  assert.equal(stateShapeError(legacy), null)
  assert.equal(validateState(legacy, 'state.json'), legacy)
  assert.equal('authorization' in validateState(legacy), false)

  const record = validRecord()
  const authorized = validState({ authorization: record })
  assert.equal(stateShapeError(authorized), null)
  const valid = validateState(authorized, 'state.json')
  assert.equal(valid, authorized)
  assert.deepEqual(valid.authorization, record)
  assert.equal(StateSchema.properties.authorization.type, 'object')

  const invalid = [
    ['null', null],
    ['array', []],
    ['string', 'initialize'],
    ['missing at', { ...record, at: undefined }],
    ['nan at', { ...record, at: Number.NaN }],
    ['wrong method', { ...record, method: 'prompt' }],
    ['wrong channel', { ...record, channel: 'dialog' }],
    ['relative cwd', { ...record, cwd: 'relative/dir' }],
    ['gitInit false', { ...record, gitInit: false }],
    ['wrong answer', { ...record, answer: 'yes' }],
    ['empty sessionId', { ...record, sessionId: '' }],
    ['empty actorId', { ...record, actorId: '' }],
    ['bad headCommit', { ...record, headCommit: 'abc' }],
    ['extra field', { ...record, note: 'free text' }],
  ]
  for (const [label, authorization] of invalid) {
    const candidate = validState({ authorization })
    assert.throws(
      () => validateState(candidate, 'state.json'),
      (error) => {
        assert.equal(error.code, 'state-corrupt', `${label}: code`)
        assert.match(error.message, /authorization/, `${label}: names authorization: ${error.message}`)
        return true
      },
      label,
    )
  }
})

test('#275 init projections record authorization only when supplied', () => {
  const record = validRecord()
  const state = initialState({
    repoRoot: validRecord().cwd,
    commonDir: path.join(validRecord().cwd, '.git'),
    base: 'main',
    dirty: false,
    authorization: record,
    now: 5,
  })
  assert.deepEqual(state.authorization, record)
  assert.equal('authorization' in initialState({ repoRoot: '/r', commonDir: '/r/.git', base: 'main', dirty: false, now: 1 }), false)
  const summary = initAuthorizationActivityText(record)
  assert.match(summary, /authorized git init via userQuestions by tower-1 at /)
  assert.match(summary, /answer initialize, head aaaaaaaaaaaa/)
  assert.match(initActivityText({ base: 'main', authorization: record }), /base main; authorized git init via userQuestions/)
  assert.equal(initActivityText({ base: 'main' }), 'base main')

  const created = createdInitResult({
    repoRoot: validRecord().cwd,
    commonDir: path.join(validRecord().cwd, '.git'),
    statePath: '/state',
    base: 'main',
    dirty: false,
    snapshotCommit: null,
    snapshotRef: null,
    authorization: record,
  })
  assert.deepEqual(created.authorization, record)
  assert.equal('authorization' in createdInitResult({ repoRoot: '/r', commonDir: '/r/.git', statePath: '/s', base: 'main', dirty: false, snapshotCommit: null, snapshotRef: null }), false)

  const existing = existingInitResult({ state: { ...state, missions: [] }, statePath: '/state', dirty: false })
  assert.deepEqual(existing.authorization, record)
  assert.equal('authorization' in existingInitResult({ state: validState(), statePath: '/state', dirty: false }), false)
  const folded = existingInitWriteResult({ state: { ...state, revision: 2 }, statePath: '/state', dirty: false, reanchored: false, authorization: record })
  assert.equal(folded.revision, 2)
  assert.deepEqual(folded.authorization, record)
})

test('#275 pending marker: atomic owner-only write, overwrite, failure keeps previous bytes, delete', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-marker-'))
  const commonDir = path.join(root, 'repo', '.git')
  try {
    const file = initAuthorizationMarkerPath(commonDir)
    assert.equal(file, path.join(commonDir, 'dsh-tower', 'init-authorization.json'))
    assert.equal(INIT_AUTHORIZATION_MARKER_MODE, 0o600)
    assert.deepEqual(await readInitAuthorizationMarker(commonDir), { exists: false, path: file, value: null, error: null })

    const record = validRecord({ cwd: path.join(root, 'repo') })
    let beforeRename = null
    await writeInitAuthorizationMarker(commonDir, record, {
      onBeforeRename(files) {
        beforeRename = {
          ...files,
          finalPresent: fs.existsSync(files.file),
          tmpPresent: fs.existsSync(files.tmp),
          tmpMode: fs.statSync(files.tmp).mode & 0o777,
          tmpDir: path.dirname(files.tmp),
        }
      },
    })
    assert.ok(beforeRename)
    assert.equal(beforeRename.finalPresent, false, 'the final marker path is replaced by one atomic rename')
    assert.equal(beforeRename.tmpPresent, true)
    assert.equal(beforeRename.tmpDir, path.dirname(file), 'temp file lives in the same directory for an atomic rename')
    if (process.platform !== 'win32') assert.equal(beforeRename.tmpMode, 0o600, 'temp marker is created 0600')
    assert.equal(fs.existsSync(file), true)
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'marker mode is 0600 on POSIX')
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['init-authorization.json'], 'no temp file remains after rename')
    const read = await readInitAuthorizationMarker(commonDir)
    assert.equal(read.exists, true)
    assert.equal(read.error, null)
    assert.deepEqual(read.value, record)

    // A second write replaces the marker atomically; while the temp file is
    // prepared the previous marker bytes remain the only final content.
    const next = { ...record, at: record.at + 1, headCommit: 'b'.repeat(40) }
    await writeInitAuthorizationMarker(commonDir, next, {
      onBeforeRename(files) {
        assert.deepEqual(JSON.parse(fs.readFileSync(files.file, 'utf8')), record)
        assert.deepEqual(JSON.parse(fs.readFileSync(files.tmp, 'utf8')), next)
      },
    })
    assert.deepEqual((await readInitAuthorizationMarker(commonDir)).value, next)

    // A failure before rename removes the temp file and leaves the previous marker intact.
    const failing = { ...record, at: record.at + 2, headCommit: 'c'.repeat(40) }
    await assert.rejects(
      () => writeInitAuthorizationMarker(commonDir, failing, { onBeforeRename() { throw new Error('crash before rename') } }),
      /crash before rename/,
    )
    assert.deepEqual((await readInitAuthorizationMarker(commonDir)).value, next)
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['init-authorization.json'], 'failed write leaves no temp file')

    // Corrupt bytes are reported as untrusted, never parsed as an authorization.
    fs.writeFileSync(file, '{not json')
    const corrupt = await readInitAuthorizationMarker(commonDir)
    assert.equal(corrupt.exists, true)
    assert.equal(corrupt.value, null)
    assert.ok(corrupt.error)
    assert.equal(await deleteInitAuthorizationMarker(commonDir), true)
    assert.equal(await deleteInitAuthorizationMarker(commonDir), false)
    assert.equal(fs.existsSync(file), false)
  } finally {
    removeTemp(root)
  }
})
