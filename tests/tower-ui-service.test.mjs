import './helpers/ptc-stub.mjs'
// #269 / ADR 0022: Host `towerUi` read-only service, Gateway SRC contract and
// lifecycle. Uses a real temporary git repository and the real Tower state
// loader for the read-only invariants, plus a Cordis-like fake ctx and a fake
// Gateway that mirrors the installed 0.4.0-rc.1 SRC discovery/invocation rules
// measured in dsh-api-gateway/src/index.ts, src/access.ts and
// dsh-typert-protocol/src/index.ts (the live Gateway is not loaded here).
// Run with:
//   node --test tests/tower-ui-service.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

// Isolate the mode store before importing the Host entry: apply() reads it.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ui-service-home-'))
process.env.DSH_HOME = home
test.after(() => removeTemp(home))

import { Tower } from '../host/tower.js'
import { loadState as realLoadState } from '../app/read.js'
import { TowerToolError } from '../domain/errors.js'
import {
  TOWER_UI_DENY_RESOURCES,
  TOWER_UI_DENY_RESOURCES_READER,
  TOWER_UI_REMOTE_METHODS,
  TOWER_UI_REMOTE_METHODS_SYMBOL,
  TOWER_UI_SERVICE_KEY,
  TOWER_UI_STATE_CACHE_LIMIT,
  TowerUiService,
  installTowerUiService,
} from '../host/tower-ui-service.js'

const { apply } = await import('./helpers/legacy-registry.mjs')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-ui-service-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.mkdirSync(path.join(repo, 'lib'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  fs.writeFileSync(path.join(repo, 'src', 'a.txt'), 'a\n')
  fs.writeFileSync(path.join(repo, 'lib', 'b.txt'), 'b\n')
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

async function setupRealTower(prefix) {
  const { root, repo } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({})
  const planned = await tower.plan({
    missions: [
      { title: 'Alpha build', scope: ['src/**'], tasks: ['one', 'two', 'three'] },
      { title: 'Beta survey', kind: 'survey', tasks: ['read it'] },
      { title: 'Gamma build', scope: ['lib/**'], tasks: ['a', 'b'] },
    ],
  })
  const ids = planned.missions.map((entry) => entry.id)
  await tower.mission({ id: ids[0], task_start: 'two' })
  await tower.mission({ id: ids[2], task_done: 'a' })
  return { root, repo, tower, ids }
}

function agentFor(sessionId, cwd) {
  return { id: sessionId, ...(cwd !== undefined ? { session: { header: { cwd } } } : {}) }
}

function agentsWith(map) {
  return {
    get(sessionId) {
      if (map instanceof Map) return map.get(sessionId)
      return map(sessionId)
    },
  }
}

function contextWithAgents(agents) {
  return { get(name) { return name === 'agents' ? agents : undefined } }
}

function fingerprintDir(dir) {
  if (!fs.existsSync(dir)) return null
  const out = { '/': { mtimeMs: fs.statSync(dir).mtimeMs } }
  const walk = (current, relative) => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const entry of entries) {
      const full = path.join(current, entry.name)
      const key = relative ? `${relative}/${entry.name}` : entry.name
      const stat = fs.statSync(full)
      if (entry.isDirectory()) {
        out[`${key}/`] = { mtimeMs: stat.mtimeMs }
        walk(full, key)
      } else {
        out[key] = {
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          hash: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        }
      }
    }
  }
  walk(dir, '')
  return out
}

function assertCancelled(error) {
  assert.ok(error instanceof TowerToolError, `expected TowerToolError, got ${error}`)
  assert.equal(error.code, 'cancelled')
  assert.equal(error.details?.cancelled, true)
  return true
}

function assertInvalidArgument(error, pattern) {
  assert.ok(error instanceof TowerToolError, `expected TowerToolError, got ${error}`)
  assert.equal(error.code, 'invalid-argument')
  assert.equal(typeof error.nextAction, 'string')
  if (pattern) assert.match(error.message, pattern)
  return true
}

function makeServiceCtx(agents) {
  const store = new Map()
  const props = {}
  const effects = []
  const ctx = {
    reflect: { props },
    get(name) {
      if (name === 'agents') return agents
      const impl = store.get(name)
      return impl ? impl.value : undefined
    },
    provide(name, value) {
      if (store.has(name)) throw new Error(`service "${name}" has been registered`)
      props[name] = { type: 'service' }
      const impl = { value }
      store.set(name, impl)
      return () => {
        if (store.get(name) === impl) store.delete(name)
      }
    },
    effect(fn) {
      const dispose = fn()
      const wrapped = () => {
        if (typeof dispose === 'function') return dispose()
      }
      effects.push(wrapped)
      return wrapped
    },
  }
  return { ctx, store, props, effects }
}

// ---------------------------------------------------------------------------
// Fake Gateway: mirrors the installed 0.4.0-rc.1 SRC discovery and dispatch
// rules for direct markers. It is deliberately independent of the service
// implementation: it reads only ctx.reflect.props, ctx.get, typertRemote and
// the prototype symbol descriptor. 0.4 reads the binding and marker from the
// original service (`originalOf(receiver)`), validates `service`/`serviceKey`/
// `namespace`, refuses multiple live SRC exporters with
// `gateway/ambiguous-endpoint`, validates JSON wire arguments, and keeps the
// declared-reader resource rules of `access.ts`.
// ---------------------------------------------------------------------------

/** 0.4 SRC reads the original Service; plain fake receivers are their own original. */
function originalOf(receiver) {
  const original = Reflect.get(receiver, Symbol.for('cordis.original'))
  return original && typeof original === 'object' ? original : receiver
}

function gatewayError(code, message) {
  return Object.assign(new Error(message), { code })
}

function remoteMethodsOf(service) {
  const prototype = Object.getPrototypeOf(service)
  const property = Object.getOwnPropertyDescriptor(prototype, TOWER_UI_REMOTE_METHODS_SYMBOL)
  if (property === undefined) return []
  const descriptor = property.value
  assert.equal(descriptor.version, 1)
  return [...descriptor.methods]
}

function parameterNamesOf(service, method) {
  let prototype = Object.getPrototypeOf(service)
  let implementation
  while (prototype !== null) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method)
    if (descriptor !== undefined) {
      if ('value' in descriptor && typeof descriptor.value === 'function') implementation = descriptor.value
      break
    }
    prototype = Object.getPrototypeOf(prototype)
  }
  assert.ok(implementation, `prototype method ${method} exists`)
  const source = Function.prototype.toString.call(implementation)
  const open = source.indexOf('(')
  const close = source.indexOf(')', open + 1)
  if (open < 0 || close < 0) throw gatewayError('gateway/signature-invalid', `SRC method ${JSON.stringify(method)} has no parameter list`)
  const body = source.slice(open + 1, close).trim()
  if (body.length === 0) return []
  const parts = body.split(',').map((part) => part.trim())
  const names = new Set()
  for (const part of parts) {
    if (!/^[$A-Z_a-z][$\w]*$/u.test(part) || names.has(part)) {
      throw gatewayError('gateway/signature-invalid', `SRC method ${JSON.stringify(method)} must use unique identifier parameters without destructuring, defaults, or rest`)
    }
    names.add(part)
  }
  return parts
}

/** JSON-safe plain data as 0.4 validateArguments/assertJsonValue requires for SRC json fields. */
function assertJsonValue(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (Number.isFinite(value)) return
    throw new TypeError('non-finite number is not JSON-safe')
  }
  if (typeof value !== 'object') throw new TypeError(`${typeof value} is not JSON-safe`)
  if (ancestors.has(value)) throw new TypeError('cyclic value is not JSON-safe')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getOwnPropertySymbols(value).length > 0 || Object.keys(value).length !== value.length) throw new TypeError('sparse or decorated array is not JSON-safe')
      for (let index = 0; index < value.length; index += 1) assertJsonValue(value[index], ancestors)
      return
    }
    if (Object.getOwnPropertySymbols(value).length > 0) throw new TypeError('decorated object is not JSON-safe')
    for (const entry of Object.values(value)) assertJsonValue(entry, ancestors)
  } finally {
    ancestors.delete(value)
  }
}

const GLOBAL_RESOURCES = Object.freeze([Object.freeze({ kind: 'global' })])

/**
 * Gateway callResources() for a direct SRC method with no lookup/context
 * parameters and no default typert resource declarations: declared marker
 * readers win; an empty list, a throw or a malformed id makes the whole
 * resource set invalid (`undefined`); no readers yields the GLOBAL resource.
 */
function readResourceIds(reader, absent) {
  let value
  try {
    value = reader()
  } catch {
    return 'invalid'
  }
  if (value === undefined) return absent
  if (!Array.isArray(value)) return [value]
  return value.length === 0 ? 'invalid' : value
}

function collectResources(resources, kind, ids) {
  if (ids === 'invalid') return false
  for (const id of ids) {
    if (typeof id !== 'string' || id.length === 0) return false
    resources.push({ kind, id })
  }
  return true
}

function callResources(marker, positionalArgs) {
  const resources = []
  for (const [kind, reader] of Object.entries(marker.resources ?? {})) {
    if (!collectResources(resources, kind, readResourceIds(() => reader(...positionalArgs), []))) return undefined
  }
  return resources.length === 0 ? GLOBAL_RESOURCES : resources
}

class FakeGateway {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.policyCalls = []
    this.remoteAccess = options.remoteAccess ?? {
      decide: (request) => {
        this.policyCalls.push(request)
        return { kind: 'allow' }
      },
    }
  }

  collectSrcClaims() {
    const claims = new Set()
    for (const [serviceKey, definition] of Object.entries(this.ctx.reflect.props)) {
      if (definition.type !== 'service') continue
      const receiver = this.ctx.get(serviceKey)
      if (!receiver || typeof receiver !== 'object') continue
      const original = originalOf(receiver)
      const binding = Reflect.get(original, 'typertRemote')
      if (!binding || typeof binding !== 'object' || typeof binding.namespace !== 'string') continue
      for (const candidate of remoteMethodsOf(original)) claims.add(`${binding.namespace}/${candidate.exportName ?? candidate.method}`)
    }
    return claims
  }

  claimsEndpoint(endpoint) {
    const segments = endpoint.split('/')
    if (segments.length !== 2 || segments[0] === '' || segments[1] === '') return false
    return this.collectSrcClaims().has(endpoint)
  }

  resolve(namespace, method) {
    const candidates = []
    for (const [serviceKey, definition] of Object.entries(this.ctx.reflect.props)) {
      if (definition.type !== 'service') continue
      const receiver = this.ctx.get(serviceKey)
      if (!receiver || typeof receiver !== 'object') continue
      const original = originalOf(receiver)
      const binding = Reflect.get(original, 'typertRemote')
      if (binding === undefined) continue
      if (!binding || typeof binding !== 'object' || binding.service !== original || binding.serviceKey !== serviceKey || typeof binding.namespace !== 'string') {
        throw gatewayError('gateway/binding-invalid', `Service ${JSON.stringify(serviceKey)} has an inconsistent typertRemote binding`)
      }
      if (binding.namespace !== namespace) continue
      const marker = remoteMethodsOf(original).find((candidate) => (candidate.exportName ?? candidate.method) === method)
      if (marker === undefined) continue
      candidates.push({ serviceKey, receiver, original, binding, marker })
    }
    if (candidates.length === 0) throw gatewayError('gateway/invocation-unavailable', `no active Remote method exports ${namespace}/${method}`)
    if (candidates.length > 1) throw gatewayError('gateway/ambiguous-endpoint', `multiple active Services export this endpoint: ${candidates.map((candidate) => candidate.serviceKey).sort().join(', ')}`)
    return candidates[0]
  }

  async dispatchRpc(endpoint, payload, signal, peer = { principal: { kind: 'owner' } }) {
    try {
      const segments = endpoint.split('/')
      if (segments.length !== 2 || segments[0] === '' || segments[1] === '') throw gatewayError('gateway/arguments-invalid', `bad endpoint ${endpoint}`)
      const [namespace, method] = segments
      if (!this.claimsEndpoint(endpoint)) throw gatewayError('gateway/invocation-unavailable', `no active Remote method exports ${endpoint}`)
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length !== 1 || !Object.hasOwn(payload, 'args') || !payload.args || typeof payload.args !== 'object' || Array.isArray(payload.args)) {
        throw gatewayError('gateway/arguments-invalid', 'payload must be { args }')
      }
      const resolved = this.resolve(namespace, method)
      const args = payload.args
      const names = parameterNamesOf(resolved.original, resolved.marker.method)
      const signalIndex = names.indexOf('signal')
      if (signalIndex >= 0 && signalIndex !== names.length - 1) throw gatewayError('gateway/signature-invalid', 'SRC cancellation parameter signal must be the final parameter')
      const business = signalIndex >= 0 ? names.slice(0, -1) : names
      const expected = new Set(business)
      const extra = Object.keys(args).filter((key) => !expected.has(key))
      if (extra.length > 0) throw gatewayError('gateway/arguments-invalid', `args fields do not match the descriptor: unexpected ${extra.join(', ')}`)
      // SRC accepts an omitted JSON argument (src-json codec is omissible, as in
      // 0.4 assertExactArguments); a present undefined or non-JSON value fails.
      for (const name of business) {
        if (!Object.hasOwn(args, name)) continue
        const value = args[name]
        try { assertJsonValue(value) } catch (error) {
          throw gatewayError('gateway/input-invalid', `wire field ${JSON.stringify(name)} failed boundary validation: ${error.message}`)
        }
      }
      const callArgs = business.map((name) => args[name])
      if (signalIndex >= 0) callArgs.push(signal)
      if (peer.principal.kind !== 'owner') {
        // Real Gateway order: resource resolution first; undefined resources refuse
        // with resource-invalid before consulting remoteAccess policy.
        const resources = callResources(resolved.marker, callArgs)
        if (resources === undefined) {
          throw Object.assign(new Error('remote access: denied (resource-invalid)'), { code: 'remote-access/denied', details: { action: endpoint, reason: 'resource-invalid' } })
        }
        const decision = this.remoteAccess.decide({ principal: peer.principal, action: endpoint, resources, args })
        if (!decision || decision.kind !== 'allow') {
          const reason = decision && typeof decision.reason === 'string' ? decision.reason : 'denied'
          throw Object.assign(new Error(`remote access: denied (${reason})`), { code: 'remote-access/denied', details: { action: endpoint, reason } })
        }
      }
      const value = await Reflect.apply(resolved.receiver[resolved.marker.method], resolved.receiver, callArgs)
      // JSON round-trip proves the wire value is JSON-safe plain data.
      return { ok: true, value: JSON.parse(JSON.stringify(value)) }
    } catch (error) {
      if (signal && signal.aborted) return { ok: false, error: { code: 'gateway/cancelled', message: 'Remote invocation was aborted' } }
      const preserved = typeof error?.code === 'string' && (error.code.startsWith('gateway/') || error.code.startsWith('remote-access/'))
      return {
        ok: false,
        error: preserved
          ? { code: error.code, message: error.message, ...(error.details ? { details: error.details } : {}) }
          : { code: 'gateway/internal', message: String(error?.message ?? error), details: {} },
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Real repository: read-only invariants, missing state, cache and failure paths
// ---------------------------------------------------------------------------

test('real snapshot/taskDetail: paging, details and byte/mtime invariants with no writes', async () => {
  const { root, repo, tower, ids } = await setupRealTower('dsh-tower-ui-service-readonly-')
  try {
    const stateDir = path.dirname(tower.paths.state)
    const before = fingerprintDir(stateDir)
    const namesBefore = fs.readdirSync(stateDir).sort()
    const statusBefore = git(repo, ['status', '--porcelain'])
    const diskState = JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
    const loads = []
    const agents = agentsWith(new Map([['session-1', agentFor('session-1', repo)]]))
    const service = new TowerUiService({
      ctx: contextWithAgents(agents),
      modeOn: (key) => key === 'session-1',
      loadState: async (instance, options) => {
        loads.push(options)
        return realLoadState(instance, options)
      },
    })

    const snap = await service.snapshot({ sessionId: 'session-1' })
    assert.equal(snap.active, true)
    assert.equal(snap.available, true)
    assert.equal(snap.revision, diskState.revision)
    assert.equal(snap.missions.length, 3)
    assert.equal(snap.nextCursor, null)
    assert.deepEqual(snap.totals, { missions: 3, done: 0, open: 3, inProgress: 1, executing: 1 })
    assert.deepEqual(snap.missions.map((row) => row.id).sort(), [...ids].sort())
    for (let index = 1; index < snap.missions.length; index += 1) {
      const previous = snap.missions[index - 1]
      const current = snap.missions[index]
      const previousTime = previous.updatedAt ?? -Infinity
      const currentTime = current.updatedAt ?? -Infinity
      assert.ok(previousTime > currentTime || (previousTime === currentTime && previous.id < current.id), 'stable updatedAt desc / id asc order')
    }
    const alpha = snap.missions.find((row) => row.id === ids[0])
    assert.deepEqual(alpha.tasks, { total: 3, done: 0, open: 2, dropped: 0, inProgress: 1 })
    assert.equal(alpha.execution, 'executing')
    const gamma = snap.missions.find((row) => row.id === ids[2])
    assert.deepEqual(gamma.tasks, { total: 2, done: 1, open: 1, dropped: 0, inProgress: 0 })
    assert.equal(gamma.execution, 'idle')
    assert.equal(loads.length, 1)
    assert.deepEqual(loads[0], { persist: false })

    // A second snapshot hits the stat-grounded cache: no second parse, fresh copies.
    const snapAgain = await service.snapshot({ sessionId: 'session-1' })
    assert.deepEqual(snapAgain, snap)
    assert.equal(loads.length, 1)
    snapAgain.missions[0].title = 'mutated caller copy'
    snapAgain.totals.missions = 999
    const snapThird = await service.snapshot({ sessionId: 'session-1' })
    assert.equal(snapThird.missions[0].title, snap.missions[0].title)
    assert.equal(snapThird.totals.missions, 3)
    assert.equal(loads.length, 1)

    // Pagination with limit 1 walks all three live missions without duplicates.
    const page1 = await service.snapshot({ sessionId: 'session-1', limit: 1 })
    assert.equal(page1.missions.length, 1)
    assert.equal(typeof page1.nextCursor, 'string')
    const page2 = await service.snapshot({ sessionId: 'session-1', limit: 1, cursor: page1.nextCursor })
    const page3 = await service.snapshot({ sessionId: 'session-1', limit: 1, cursor: page2.nextCursor })
    assert.equal(page2.missions.length, 1)
    assert.equal(page3.missions.length, 1)
    assert.equal(page3.nextCursor, null)
    assert.deepEqual([...page1.missions, ...page2.missions, ...page3.missions].map((row) => row.id).sort(), [...ids].sort())
    assert.equal(loads.length, 1)

    const detail = await service.taskDetail({ sessionId: 'session-1', missionId: ids[0] })
    assert.equal(detail.active, true)
    assert.equal(detail.available, true)
    assert.equal(detail.revision, diskState.revision)
    assert.equal(detail.missionId, ids[0])
    assert.equal(detail.tasksTruncated, false)
    assert.deepEqual(detail.mission.scope, { total: 1, entries: ['src/**'], truncated: false })
    assert.deepEqual(detail.mission.blockers, { total: 0, entries: [], truncated: false })
    assert.deepEqual(detail.mission.tasks, { total: 3, done: 0, open: 2, dropped: 0, inProgress: 1 })
    assert.equal(detail.mission.execution, 'executing')
    assert.equal(typeof detail.mission.updatedAt, 'number')
    assert.deepEqual(detail.tasks, [
      { index: 0, text: 'one', status: 'open', note: null },
      { index: 1, text: 'two', status: 'in_progress', note: null },
      { index: 2, text: 'three', status: 'open', note: null },
    ])
    assert.equal('notes' in detail.mission, false)
    assert.equal('evidence' in detail.mission, false)
    assert.equal('testRuns' in detail.mission, false)

    const single = await service.taskDetail({ sessionId: 'session-1', missionId: ids[0], taskIndex: 1 })
    assert.equal(single.active, true)
    assert.equal(single.taskIndex, 1)
    assert.deepEqual(single.task, { index: 1, text: 'two', status: 'in_progress', note: null })
    assert.equal(single.mission.id, ids[0])
    assert.equal(single.mission.execution, 'executing')
    assert.equal('tasks' in single, false)
    const beyond = await service.taskDetail({ sessionId: 'session-1', missionId: ids[0], taskIndex: 99 })
    assert.equal(beyond.task, null)
    assert.equal(beyond.taskIndex, 99)
    assert.equal(beyond.mission.id, ids[0])
    const missing = await service.taskDetail({ sessionId: 'session-1', missionId: 'M999999' })
    assert.deepEqual(missing, { active: true, available: true, revision: diskState.revision, missionId: 'M999999', mission: null, tasks: null, task: null })

    // An aborted call is cancelled and leaves no cancellation/activity record.
    const aborted = new AbortController()
    aborted.abort(new Error('stop'))
    await assert.rejects(service.snapshot({ sessionId: 'session-1' }, aborted.signal), assertCancelled)
    await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: ids[0] }, aborted.signal), assertCancelled)

    assert.equal(loads.length, 1, 'only the first read parsed state; everything else hit the cache or refused early')
    assert.deepEqual(fingerprintDir(stateDir), before, 'state dir bytes, mtimes and file list are unchanged')
    assert.equal(git(repo, ['status', '--porcelain']), statusBefore)
    assert.deepEqual(fs.readdirSync(stateDir).sort(), namesBefore, 'no lock, temp, activity or state file was added or removed')
    assert.deepEqual(namesBefore.filter((name) => /\.lock$|\.tmp|\.bak$/i.test(name)), [])
  } finally {
    removeTemp(root)
  }
})

test('real state change invalidates the cache, bumps revision and resets an old cursor', async () => {
  const { root, repo, tower, ids } = await setupRealTower('dsh-tower-ui-service-revision-')
  try {
    const loads = []
    const agents = agentsWith(new Map([['session-1', agentFor('session-1', repo)]]))
    const service = new TowerUiService({
      ctx: contextWithAgents(agents),
      modeOn: () => true,
      loadState: async (instance, options) => {
        loads.push(options)
        return realLoadState(instance, options)
      },
    })
    const first = await service.snapshot({ sessionId: 'session-1', limit: 1 })
    assert.equal(loads.length, 1)
    const oldRevision = first.revision
    assert.equal(typeof first.nextCursor, 'string')

    // A real Tower write (test fixture setup only, never the service) changes the document.
    await tower.mission({ id: ids[0], task_add: ['four'] })
    const afterWrite = fingerprintDir(path.dirname(tower.paths.state))

    const reset = await service.snapshot({ sessionId: 'session-1', limit: 1, cursor: first.nextCursor })
    assert.equal(loads.length, 2, 'changed stat signature reloads the state')
    assert.ok(reset.revision > oldRevision)
    assert.equal(reset.cursorReset, true)
    assert.equal(reset.missions.length, 1)
    assert.notEqual(reset.nextCursor, first.nextCursor)
    assert.deepEqual(reset.totals, { missions: 3, done: 0, open: 3, inProgress: 1, executing: 1 })
    const freshFirst = await service.snapshot({ sessionId: 'session-1', limit: 1 })
    assert.equal(loads.length, 2, 'the reset call reloaded and cached the new revision; freshFirst is a cache hit')
    assert.deepEqual(reset.missions, freshFirst.missions, 'reset page starts at the first row of the new revision')
    assert.equal(reset.nextCursor, freshFirst.nextCursor)
    const continued = await service.snapshot({ sessionId: 'session-1', limit: 1, cursor: reset.nextCursor })
    assert.equal('cursorReset' in continued, false)
    assert.equal(loads.length, 2)
    const detail = await service.taskDetail({ sessionId: 'session-1', missionId: ids[0] })
    assert.equal(detail.revision, reset.revision)
    assert.equal(detail.mission.tasks.total, 4)
    assert.equal(loads.length, 2)
    assert.deepEqual(fingerprintDir(path.dirname(tower.paths.state)), afterWrite, 'the service wrote nothing after the fixture write')
  } finally {
    removeTemp(root)
  }
})

test('missing state projects an active empty snapshot without creating directories, state, locks or activity', async () => {
  const { root, repo } = seedRepo('dsh-tower-ui-service-missing-')
  try {
    const agents = agentsWith(new Map([['session-1', agentFor('session-1', repo)]]))
    const service = new TowerUiService({ ctx: contextWithAgents(agents), modeOn: () => true })
    const snap = await service.snapshot({ sessionId: 'session-1' })
    assert.deepEqual(snap, {
      active: true,
      available: true,
      revision: 0,
      totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 },
      missions: [],
      nextCursor: null,
    })
    const detail = await service.taskDetail({ sessionId: 'session-1', missionId: 'M1' })
    assert.deepEqual(detail, { active: true, available: true, revision: 0, missionId: 'M1', mission: null, tasks: null, task: null })
    const single = await service.taskDetail({ sessionId: 'session-1', missionId: 'M1', taskIndex: 0 })
    assert.deepEqual(single, { active: true, available: true, revision: 0, missionId: 'M1', taskIndex: 0, task: null, mission: null })
    assert.equal(fs.existsSync(path.join(repo, '.git', 'dsh-tower')), false, 'no state dir was created')
    assert.equal(git(repo, ['status', '--porcelain']), '', 'no worktree file, temp file, lock, activity or board was created')
  } finally {
    removeTemp(root)
  }
})

test('mode off returns the exact inactive shapes without reading state, even when loaders would throw', async () => {
  let opens = 0
  let loads = 0
  const modeKeys = []
  const agents = agentsWith(new Map([['session-1', agentFor('session-1', '/very/secret/cwd')]]))
  const service = new TowerUiService({
    ctx: contextWithAgents(agents),
    modeOn: (key) => {
      modeKeys.push(key)
      return false
    },
    openTower: async () => {
      opens += 1
      throw new Error('openTower must not be called when mode is off')
    },
    loadState: async () => {
      loads += 1
      throw new Error('loadState must not be called when mode is off')
    },
  })
  const snap = await service.snapshot({ sessionId: 'session-1' })
  assert.deepEqual(snap, {
    active: false,
    available: false,
    reason: 'mode-off',
    revision: null,
    missions: [],
    nextCursor: null,
    totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 },
  })
  assert.equal(JSON.stringify(snap).includes('/very/secret/cwd'), false)
  const detail = await service.taskDetail({ sessionId: 'session-1', missionId: 'M42', taskIndex: 2 })
  assert.deepEqual(detail, { active: false, available: false, reason: 'mode-off', revision: null, missionId: 'M42', mission: null, tasks: null, task: null })
  assert.deepEqual(Object.keys(detail), ['active', 'available', 'reason', 'revision', 'missionId', 'mission', 'tasks', 'task'])
  assert.equal(opens, 0)
  assert.equal(loads, 0)
  assert.deepEqual(modeKeys, ['session-1', 'session-1'])
})

test('session unavailable: no agents service, get throw, missing agent, missing cwd, non-repo cwd and missing sessionId', async () => {
  let opens = 0
  let loads = 0
  const loader = {
    openTower: async () => {
      opens += 1
      throw new Error('must not open')
    },
    loadState: async () => {
      loads += 1
      throw new Error('must not load')
    },
  }
  const cases = [
    { name: 'no agents service', ctx: { get: () => undefined }, agents: null },
    { name: 'agents.get throws', ctx: contextWithAgents({ get() { throw new Error('unreadable') } }), agents: null },
    { name: 'missing agent', ctx: contextWithAgents(agentsWith(new Map())), agents: null },
    { name: 'missing cwd', ctx: contextWithAgents(agentsWith(new Map([['session-1', agentFor('session-1', undefined)]]))), agents: null },
    { name: 'non-string cwd', ctx: contextWithAgents(agentsWith(new Map([['session-1', { id: 'session-1', cwd: 42 }]]))), agents: null },
    { name: 'empty cwd', ctx: contextWithAgents(agentsWith(new Map([['session-1', agentFor('session-1', '   ')]]))), agents: null },
  ]
  for (const entry of cases) {
    const service = new TowerUiService({ ctx: entry.ctx, modeOn: () => true, ...loader })
    const snap = await service.snapshot({ sessionId: 'session-1' })
    assert.deepEqual(snap, {
      active: false,
      available: false,
      reason: 'session-unavailable',
      revision: null,
      missions: [],
      nextCursor: null,
      totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 },
    }, entry.name)
    assert.equal(JSON.stringify(snap).includes('42'), false, `${entry.name}: no cwd leak`)
    const detail = await service.taskDetail({ sessionId: 'session-1', missionId: 'M7' })
    assert.deepEqual(detail, { active: false, available: false, reason: 'session-unavailable', revision: null, missionId: 'M7', mission: null, tasks: null, task: null }, entry.name)
  }
  assert.equal(opens, 0)
  assert.equal(loads, 0)

  // No sessionId / empty sessionId: unavailable without even asking the agents service.
  let agentLookups = 0
  const serviceNoSession = new TowerUiService({
    ctx: contextWithAgents({ get() { agentLookups += 1; return undefined } }),
    modeOn: () => true,
    ...loader,
  })
  for (const request of [{}, { sessionId: '' }, { sessionId: null }]) {
    const snap = await serviceNoSession.snapshot(request)
    assert.equal(snap.reason, 'session-unavailable')
    assert.equal(snap.active, false)
  }
  const detailNoSession = await serviceNoSession.taskDetail({ missionId: 'M7' })
  assert.deepEqual(detailNoSession, { active: false, available: false, reason: 'session-unavailable', revision: null, missionId: 'M7', mission: null, tasks: null, task: null })
  assert.equal(agentLookups, 0)
  assert.equal(opens, 0)
  assert.equal(loads, 0)

  // A real cwd that is not a git repository is unavailable, not an error state, and nothing is created.
  const { root, repo } = seedRepo('dsh-tower-ui-service-nonrepo-')
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ui-service-plain-'))
  try {
    const real = new TowerUiService({
      ctx: contextWithAgents(agentsWith(new Map([['session-1', agentFor('session-1', plain)]]))),
      modeOn: () => true,
    })
    const snap = await real.snapshot({ sessionId: 'session-1' })
    assert.equal(snap.reason, 'session-unavailable')
    assert.equal(JSON.stringify(snap).includes(plain), false)
    const detail = await real.taskDetail({ sessionId: 'session-1', missionId: 'M7' })
    assert.equal(detail.reason, 'session-unavailable')
    assert.equal(detail.missionId, 'M7')
    assert.deepEqual(fs.readdirSync(plain), [], 'no directory or file was created in the non-repo cwd')
    assert.equal(git(repo, ['status', '--porcelain']), '')
  } finally {
    removeTemp(root)
    removeTemp(plain)
  }
})

test('invalid request types reject with invalid-argument before any session or state read', async () => {
  let opens = 0
  let loads = 0
  let lookups = 0
  const service = new TowerUiService({
    ctx: contextWithAgents({ get() { lookups += 1; return undefined } }),
    modeOn: () => true,
    openTower: async () => {
      opens += 1
      throw new Error('must not open')
    },
    loadState: async () => {
      loads += 1
      throw new Error('must not load')
    },
  })
  await assert.rejects(service.snapshot(null), (error) => assertInvalidArgument(error, /request must be an object/))
  await assert.rejects(service.snapshot('session-1'), (error) => assertInvalidArgument(error, /request must be an object/))
  await assert.rejects(service.snapshot([]), (error) => assertInvalidArgument(error, /request must be an object/))
  await assert.rejects(service.snapshot({ sessionId: 42 }), (error) => assertInvalidArgument(error, /sessionId must be a string/))
  await assert.rejects(service.snapshot({ sessionId: 'session-1', limit: 0 }), (error) => assertInvalidArgument(error, /limit must be an integer between 1 and 100/))
  await assert.rejects(service.snapshot({ sessionId: 'session-1', limit: 101 }), (error) => assertInvalidArgument(error, /limit/))
  await assert.rejects(service.snapshot({ sessionId: 'session-1', limit: 1.5 }), (error) => assertInvalidArgument(error, /limit/))
  await assert.rejects(service.snapshot({ sessionId: 'session-1', limit: '5' }), (error) => assertInvalidArgument(error, /limit/))
  await assert.rejects(service.snapshot({ sessionId: 'session-1', cursor: 'garbage' }), (error) => assertInvalidArgument(error, /cursor/))
  await assert.rejects(service.snapshot({ sessionId: 'session-1', cursor: 7 }), (error) => assertInvalidArgument(error, /cursor/))
  await assert.rejects(service.taskDetail(null), (error) => assertInvalidArgument(error, /request must be an object/))
  await assert.rejects(service.taskDetail({ sessionId: 'session-1' }), (error) => assertInvalidArgument(error, /missionId must be a non-empty string/))
  await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: '' }), (error) => assertInvalidArgument(error, /missionId/))
  await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: 'M1', taskIndex: -1 }), (error) => assertInvalidArgument(error, /taskIndex must be a non-negative integer/))
  await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: 'M1', taskIndex: 0.5 }), (error) => assertInvalidArgument(error, /taskIndex/))
  await assert.rejects(service.taskDetail({ sessionId: 7, missionId: 'M1' }), (error) => assertInvalidArgument(error, /sessionId must be a string/))
  assert.equal(lookups, 0)
  assert.equal(opens, 0)
  assert.equal(loads, 0)
})

test('cache is a bounded LRU keyed per state file; stat unavailable reads directly without caching', async () => {
  const stats = new Map([
    ['/fake/a.json', { mtimeMs: 100, size: 10, ctimeMs: 100, ino: 1 }],
    ['/fake/b.json', { mtimeMs: 200, size: 20, ctimeMs: 200, ino: 2 }],
    ['/fake/c.json', { mtimeMs: 300, size: 30, ctimeMs: 300, ino: 3 }],
  ])
  const states = new Map([
    ['/fake/a.json', { revision: 1, missions: [] }],
    ['/fake/b.json', { revision: 2, missions: [] }],
    ['/fake/c.json', { revision: 3, missions: [] }],
  ])
  const loads = []
  const agents = agentsWith((sessionId) => agentFor(sessionId, `/fake/${sessionId}.json`))
  const service = new TowerUiService({
    ctx: contextWithAgents(agents),
    modeOn: () => true,
    cacheLimit: 2,
    openTower: async (cwd) => ({ paths: { state: cwd } }),
    stat: async (file) => stats.get(file),
    loadState: async (tower) => {
      loads.push(tower.paths.state)
      return states.get(tower.paths.state)
    },
  })
  assert.equal(service.cacheLimit, 2)
  assert.equal((await service.snapshot({ sessionId: 'a' })).revision, 1)
  assert.equal((await service.snapshot({ sessionId: 'a' })).revision, 1)
  assert.deepEqual(loads, ['/fake/a.json'])
  assert.equal((await service.snapshot({ sessionId: 'b' })).revision, 2)
  assert.equal((await service.snapshot({ sessionId: 'c' })).revision, 3)
  assert.deepEqual(loads, ['/fake/a.json', '/fake/b.json', '/fake/c.json'])
  assert.equal(service.cache.size, 2)
  assert.deepEqual([...service.cache.keys()].sort(), ['/fake/b.json', '/fake/c.json'], 'oldest a was evicted')
  assert.equal((await service.snapshot({ sessionId: 'a' })).revision, 1)
  assert.deepEqual(loads, ['/fake/a.json', '/fake/b.json', '/fake/c.json', '/fake/a.json'])
  assert.deepEqual([...service.cache.keys()].sort(), ['/fake/a.json', '/fake/c.json'], 'b was evicted after a reloaded')

  const directLoads = []
  const noStat = new TowerUiService({
    ctx: contextWithAgents(agents),
    modeOn: () => true,
    openTower: async (cwd) => ({ paths: { state: cwd } }),
    stat: async () => {
      throw new Error('stat unavailable')
    },
    loadState: async (tower) => {
      directLoads.push(tower.paths.state)
      return states.get(tower.paths.state)
    },
  })
  assert.equal((await noStat.snapshot({ sessionId: 'a' })).revision, 1)
  assert.equal((await noStat.snapshot({ sessionId: 'a' })).revision, 1)
  assert.equal(directLoads.length, 2, 'without a stat signature every call reads directly')
  assert.equal(noStat.cache.size, 0)
  assert.equal(TOWER_UI_STATE_CACHE_LIMIT >= 1, true)

  const zeroIdentity = new TowerUiService({
    ctx: contextWithAgents(agents),
    modeOn: () => true,
    openTower: async (cwd) => ({ paths: { state: cwd } }),
    stat: async () => ({ mtimeMs: 0, size: 0 }),
    loadState: async (tower) => {
      directLoads.push(tower.paths.state)
      return states.get(tower.paths.state)
    },
  })
  await zeroIdentity.snapshot({ sessionId: 'a' })
  await zeroIdentity.snapshot({ sessionId: 'a' })
  assert.equal(directLoads.length, 4, 'a synthetic zero stat identity is not trusted as a cache signature')
  assert.equal(zeroIdentity.cache.size, 0)
})

test('cache is not written when the post-read stat signature differs from the pre-read signature', async () => {
  const signatures = [
    { mtimeMs: 100, size: 10, ctimeMs: 100, ino: 1 },
    { mtimeMs: 200, size: 20, ctimeMs: 200, ino: 2 },
  ]
  let statCalls = 0
  let loads = 0
  const agents = agentsWith(new Map([['session-1', agentFor('session-1', '/fake/race.json')]]))
  const service = new TowerUiService({
    ctx: contextWithAgents(agents),
    modeOn: () => true,
    openTower: async () => ({ paths: { state: '/fake/race.json' } }),
    stat: async () => signatures[statCalls++ % signatures.length],
    loadState: async () => {
      loads += 1
      return { revision: 1, missions: [] }
    },
  })
  const first = await service.snapshot({ sessionId: 'session-1' })
  assert.equal(first.revision, 1)
  assert.equal(statCalls, 2, 'one stat before and one stat after the read')
  assert.equal(loads, 1)
  assert.equal(service.cache.size, 0, 'a pre/post signature mismatch is never cached')
  const second = await service.snapshot({ sessionId: 'session-1' })
  assert.equal(second.revision, 1)
  assert.equal(loads, 2, 'the next call reads directly instead of trusting the raced entry')
  assert.equal(service.cache.size, 0)
  assert.equal(statCalls, 4)
})

test('service cursors are bound to the issuing session and repository and reject cross-scope reuse', async () => {
  const missions = [
    { id: 'M1', title: 'One', kind: 'build', status: 'active', owner: null, updatedAt: 300, scope: ['src/**'], blockers: [], tasks: [] },
    { id: 'M2', title: 'Two', kind: 'build', status: 'active', owner: null, updatedAt: 200, scope: ['lib/**'], blockers: [], tasks: [] },
    { id: 'M3', title: 'Three', kind: 'build', status: 'active', owner: null, updatedAt: 100, scope: ['docs/**'], blockers: [], tasks: [] },
  ]
  const states = new Map([
    ['/repo/a/state.json', { revision: 7, missions }],
    ['/repo/b/state.json', { revision: 7, missions }],
  ])
  const agents = new Map([
    ['session-a', agentFor('session-a', '/repo/a')],
    ['session-b', agentFor('session-b', '/repo/a')],
    ['session-c', agentFor('session-c', '/repo/b')],
  ])
  const service = new TowerUiService({
    ctx: contextWithAgents(agentsWith(agents)),
    modeOn: () => true,
    openTower: async (cwd) => ({ paths: { state: `${cwd}/state.json` } }),
    stat: async () => null,
    loadState: async (tower) => states.get(tower.paths.state),
  })
  const pageA = await service.snapshot({ sessionId: 'session-a', limit: 1 })
  assert.equal(pageA.missions[0].id, 'M1')
  assert.equal(typeof pageA.nextCursor, 'string')
  assert.equal(pageA.nextCursor.includes('session-a'), false, 'raw session id never appears in the opaque cursor')
  assert.equal(pageA.nextCursor.includes('/repo'), false, 'raw repository path never appears in the opaque cursor')
  const pageA2 = await service.snapshot({ sessionId: 'session-a', limit: 1, cursor: pageA.nextCursor })
  assert.equal(pageA2.missions[0].id, 'M2')
  assert.equal('cursorReset' in pageA2, false)
  // Another session on the same repository/revision cannot resume session-a's offset.
  await assert.rejects(
    service.snapshot({ sessionId: 'session-b', limit: 1, cursor: pageA.nextCursor }),
    (error) => assertInvalidArgument(error, /another session or repository/),
  )
  // A different repository (even at the same revision) cannot resume it either.
  await assert.rejects(
    service.snapshot({ sessionId: 'session-c', limit: 1, cursor: pageA.nextCursor }),
    (error) => assertInvalidArgument(error, /another session or repository/),
  )
  // The same session moved to another repository is also a different binding.
  agents.set('session-a', agentFor('session-a', '/repo/b'))
  await assert.rejects(
    service.snapshot({ sessionId: 'session-a', limit: 1, cursor: pageA.nextCursor }),
    (error) => assertInvalidArgument(error, /another session or repository/),
  )
  // A fresh first page in the new scope works and issues its own cursor.
  const pageB = await service.snapshot({ sessionId: 'session-a', limit: 1 })
  assert.equal(pageB.missions[0].id, 'M1')
  assert.notEqual(pageB.nextCursor, pageA.nextCursor)
})

test('a corrupt or half-written state rejects explicitly, drops the cached entry and never serves stale data or writes', async () => {
  const { root, repo, tower, ids } = await setupRealTower('dsh-tower-ui-service-corrupt-')
  try {
    const stateDir = path.dirname(tower.paths.state)
    const agents = agentsWith(new Map([['session-1', agentFor('session-1', repo)]]))
    const service = new TowerUiService({ ctx: contextWithAgents(agents), modeOn: () => true })
    const good = await service.snapshot({ sessionId: 'session-1' })
    assert.equal(good.missions.length, 3)
    assert.equal(service.cache.size, 1)
    const statePath = tower.paths.state
    const original = fs.readFileSync(statePath)
    // Simulate a torn/partial JSON document written by another process (test setup only).
    fs.writeFileSync(statePath, original.subarray(0, Math.max(10, Math.floor(original.length / 2))))
    const torn = fingerprintDir(stateDir)
    await assert.rejects(service.snapshot({ sessionId: 'session-1' }), (error) => {
      assert.ok(error instanceof Error)
      assert.equal(typeof error.code, 'string')
      return true
    })
    assert.equal(service.cache.size, 0, 'the old good snapshot is not kept as a stale cache entry')
    await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: ids[0] }), (error) => error instanceof Error)
    assert.deepEqual(fingerprintDir(stateDir), torn, 'failed reads wrote nothing')
    // A valid state with a changed signature loads again normally.
    fs.writeFileSync(statePath, original)
    fs.utimesSync(statePath, new Date(), new Date(Date.now() + 2000))
    const restored = await service.snapshot({ sessionId: 'session-1' })
    assert.equal(restored.revision, good.revision)
    assert.equal(restored.missions.length, 3)
  } finally {
    removeTemp(root)
  }
})

// ---------------------------------------------------------------------------
// Cancellation and lifecycle
// ---------------------------------------------------------------------------

test('pre-aborted signals are cancelled before session, open or load work and write no record', async () => {
  let lookups = 0
  let opens = 0
  let loads = 0
  const service = new TowerUiService({
    ctx: contextWithAgents({ get() { lookups += 1; return agentFor('session-1', '/tmp/never') } }),
    modeOn: () => true,
    openTower: async () => {
      opens += 1
      return { paths: { state: '/tmp/never.json' } }
    },
    loadState: async () => {
      loads += 1
      return { revision: 1, missions: [] }
    },
  })
  const controller = new AbortController()
  controller.abort(new Error('caller went away'))
  await assert.rejects(service.snapshot({ sessionId: 'session-1' }, controller.signal), assertCancelled)
  await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: 'M1' }, controller.signal), assertCancelled)
  assert.equal(lookups, 0)
  assert.equal(opens, 0)
  assert.equal(loads, 0)

  // An abort arriving while loadState is pending rejects after the await as cancelled.
  let releaseLoad
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const gate = new Promise((resolve) => { releaseLoad = resolve })
  const pendingService = new TowerUiService({
    ctx: contextWithAgents(agentsWith(new Map([['session-1', agentFor('session-1', '/tmp/pending')]]))),
    modeOn: () => true,
    openTower: async () => ({ paths: { state: '/tmp/pending.json' } }),
    stat: async () => {
      throw new Error('no stat')
    },
    loadState: async () => {
      markStarted()
      return gate
    },
  })
  const pending = pendingService.snapshot({ sessionId: 'session-1' }, controller2Signal())
  await started
  pendingController.abort(new Error('mid-flight'))
  releaseLoad({ revision: 9, missions: [] })
  await assert.rejects(pending, assertCancelled)
  assert.equal(pendingService.cache.size, 0)

  function controller2Signal() {
    return pendingController.signal
  }
})

const pendingController = new AbortController()

test('dispose cancels in-flight reads, clears the cache and makes the service unusable; idempotent', async () => {
  let releaseLoad
  let markStarted
  const started = new Promise((resolve) => { markStarted = resolve })
  const gate = new Promise((resolve) => { releaseLoad = resolve })
  let opens = 0
  let loads = 0
  const service = new TowerUiService({
    ctx: contextWithAgents(agentsWith(new Map([['session-1', agentFor('session-1', '/tmp/dispose')]]))),
    modeOn: () => true,
    openTower: async () => {
      opens += 1
      return { paths: { state: '/tmp/dispose.json' } }
    },
    stat: async () => {
      throw new Error('no stat')
    },
    loadState: async () => {
      loads += 1
      markStarted()
      return gate
    },
  })
  const pending = service.snapshot({ sessionId: 'session-1' })
  await started
  service.dispose()
  assert.equal(service.disposed, true)
  assert.equal(service.cache.size, 0)
  releaseLoad({ revision: 1, missions: [] })
  await assert.rejects(pending, assertCancelled)
  await assert.rejects(service.snapshot({ sessionId: 'session-1' }), assertCancelled)
  await assert.rejects(service.taskDetail({ sessionId: 'session-1', missionId: 'M1' }), assertCancelled)
  assert.equal(opens, 1, 'no new open after dispose')
  assert.equal(loads, 1, 'no new load after dispose')
  service.dispose()
  service.dispose()
  assert.equal(service.disposed, true)
})

// ---------------------------------------------------------------------------
// Cordis-style installation, Gateway SRC contract, HMR/unload and degradation
// ---------------------------------------------------------------------------

test('install provides the frozen typertRemote binding and exact SRC prototype descriptor', async () => {
  const { ctx, props } = makeServiceCtx(agentsWith(new Map([['session-1', agentFor('session-1', '/virtual/repo')]])))
  const dispose = installTowerUiService(ctx, {
    modeOn: () => true,
    openTower: async () => ({ paths: { state: '/virtual/state.json' } }),
    stat: async () => null,
    loadState: async () => ({ revision: 4, missions: [] }),
  })
  try {
    assert.deepEqual(props, { towerUi: { type: 'service' } })
    const service = ctx.get(TOWER_UI_SERVICE_KEY)
    assert.ok(service instanceof TowerUiService)
    const binding = service.typertRemote
    assert.equal(Object.isFrozen(binding), true)
    assert.deepEqual(Object.keys(binding), ['service', 'serviceKey', 'namespace'])
    assert.equal(binding.service, service)
    assert.equal(binding.serviceKey, 'towerUi')
    assert.equal(binding.namespace, 'towerUi')
    assert.equal(TOWER_UI_SERVICE_KEY, 'towerUi')

    const prototype = Object.getPrototypeOf(service)
    const own = Object.getOwnPropertyDescriptor(prototype, TOWER_UI_REMOTE_METHODS_SYMBOL)
    assert.ok(own, 'symbol descriptor is an own prototype property')
    assert.equal(own.enumerable, false)
    assert.equal(own.writable, false)
    assert.equal(own.value, TOWER_UI_REMOTE_METHODS)
    assert.equal(own.value.version, 1)
    assert.equal(own.value.methods.length, 2)
    // Exact serializable marker layout: both methods declare the frozen resource reader map.
    assert.deepEqual(own.value.methods.map((marker) => ({
      method: marker.method,
      invocation: marker.invocation,
      markerKeys: Object.keys(marker).sort(),
      resourcesKeys: Object.keys(marker.resources),
      resourceReaderTypes: Object.keys(marker.resources).map((kind) => [kind, typeof marker.resources[kind]]),
      exportName: marker.exportName,
      mode: marker.mode,
    })), [
      {
        method: 'snapshot',
        invocation: { kind: 'direct' },
        markerKeys: ['invocation', 'method', 'resources'],
        resourcesKeys: ['towerUi'],
        resourceReaderTypes: [['towerUi', 'function']],
        exportName: undefined,
        mode: undefined,
      },
      {
        method: 'taskDetail',
        invocation: { kind: 'direct' },
        markerKeys: ['invocation', 'method', 'resources'],
        resourcesKeys: ['towerUi'],
        resourceReaderTypes: [['towerUi', 'function']],
        exportName: undefined,
        mode: undefined,
      },
    ])
    assert.equal(Object.isFrozen(own.value), true)
    assert.equal(Object.isFrozen(own.value.methods), true)
    assert.equal(Object.isFrozen(TOWER_UI_DENY_RESOURCES), true)
    assert.equal(Object.isFrozen(TOWER_UI_DENY_RESOURCES_READER), true)
    assert.equal(typeof TOWER_UI_DENY_RESOURCES_READER, 'function')
    assert.equal(TOWER_UI_DENY_RESOURCES_READER, TOWER_UI_DENY_RESOURCES.towerUi)
    assert.deepEqual(TOWER_UI_DENY_RESOURCES_READER(), [])
    assert.deepEqual(TOWER_UI_DENY_RESOURCES_READER({ sessionId: 'session-1' }, new AbortController().signal), [])
    for (const marker of own.value.methods) {
      assert.equal(Object.isFrozen(marker), true)
      assert.equal(Object.isFrozen(marker.invocation), true)
      assert.equal(marker.resources, TOWER_UI_DENY_RESOURCES, 'both markers share the frozen reader map')
      assert.equal(Object.isFrozen(marker.resources), true)
      assert.equal(Object.isFrozen(marker.resources.towerUi), true)
      assert.equal(typeof marker.resources.towerUi, 'function')
      assert.deepEqual(marker.resources.towerUi({ sessionId: 'x' }, new AbortController().signal), [], 'the reader deliberately returns an empty (invalid) resource list')
    }
    assert.equal(Object.getOwnPropertySymbols(service).includes(Symbol.for(TOWER_UI_REMOTE_METHODS_SYMBOL)), false)

    assert.deepEqual(remoteMethodsOf(service), own.value.methods)
    assert.deepEqual(parameterNamesOf(service, 'snapshot'), ['request', 'signal'])
    assert.deepEqual(parameterNamesOf(service, 'taskDetail'), ['request', 'signal'])
    assert.equal(typeof service.snapshot, 'function')
    assert.equal(typeof service.taskDetail, 'function')
    assert.deepEqual(Object.getOwnPropertyNames(prototype).filter((name) => name !== 'constructor').sort(), [
      TOWER_UI_REMOTE_METHODS_SYMBOL, 'assertLive', 'dispose', 'openForSession', 'readState', 'remember', 'resolveSession', 'snapshot', 'statSignature', 'taskDetail',
    ])
  } finally {
    dispose()
  }
})

test('fake Gateway SRC discovery and /api dispatch: exact endpoints, args:{request}, final signal, owner-only', async () => {
  const { ctx } = makeServiceCtx(agentsWith(new Map([['session-1', agentFor('session-1', '/virtual/repo')]])))
  let loads = 0
  const virtualState = {
    revision: 11,
    missions: [
      { id: 'M1', title: 'One', kind: 'build', status: 'active', owner: 'tower', updatedAt: 200, scope: ['src/**'], blockers: [], tasks: [{ text: 'first', status: 'in_progress' }, { text: 'second', status: 'open' }] },
      { id: 'M2', title: 'Two', kind: 'survey', status: 'completed', owner: null, updatedAt: 100, scope: [], blockers: [], tasks: [] },
    ],
  }
  const dispose = installTowerUiService(ctx, {
    modeOn: () => true,
    openTower: async () => ({ paths: { state: '/virtual/state.json' } }),
    stat: async () => null,
    loadState: async () => {
      loads += 1
      return virtualState
    },
  })
  try {
    // The fake mirrors the real Gateway order with a permissive remoteAccess policy.
    const policyCalls = []
    const gateway = new FakeGateway(ctx, {
      remoteAccess: {
        decide: (request) => {
          policyCalls.push(request)
          return { kind: 'allow' }
        },
      },
    })
    assert.equal(callResources({ resources: { towerUi: () => [] } }, []), undefined, 'empty reader list is invalid resources')
    assert.equal(callResources({ resources: { towerUi: () => { throw new Error('boom') } } }, []), undefined, 'a throwing reader is invalid resources')
    assert.equal(callResources({ resources: { towerUi: () => [''] } }, []), undefined, 'an empty id is invalid resources')
    assert.deepEqual(callResources({ resources: { towerUi: () => 'repo-1' } }, []), [{ kind: 'towerUi', id: 'repo-1' }])
    assert.deepEqual(callResources({}, []), GLOBAL_RESOURCES, 'without readers the Gateway falls back to GLOBAL and asks policy')
    assert.deepEqual([...gateway.collectSrcClaims()].sort(), ['towerUi/snapshot', 'towerUi/taskDetail'])
    assert.equal(gateway.claimsEndpoint('towerUi/snapshot'), true)
    assert.equal(gateway.claimsEndpoint('towerUi/taskDetail'), true)
    assert.equal(gateway.claimsEndpoint('towerUi/other'), false)
    assert.equal(gateway.claimsEndpoint('tower/status'), false)

    const signal = new AbortController().signal
    const snapshotRpc = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1', limit: 1 } } }, signal)
    assert.equal(snapshotRpc.ok, true)
    assert.deepEqual(Object.keys(snapshotRpc.value), ['active', 'available', 'revision', 'totals', 'missions', 'nextCursor'])
    assert.equal(snapshotRpc.value.revision, 11)
    assert.equal(snapshotRpc.value.missions.length, 1)
    assert.equal(snapshotRpc.value.missions[0].id, 'M1')
    assert.equal(snapshotRpc.value.missions[0].execution, 'executing')
    assert.deepEqual(snapshotRpc.value.totals, { missions: 2, done: 1, open: 1, inProgress: 1, executing: 1 })
    assert.equal(typeof snapshotRpc.value.nextCursor, 'string')
    const secondPage = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1', limit: 1, cursor: snapshotRpc.value.nextCursor } } }, signal)
    assert.equal(secondPage.ok, true)
    assert.equal(secondPage.value.missions[0].id, 'M2')
    assert.equal(secondPage.value.nextCursor, null)

    const detailRpc = await gateway.dispatchRpc('towerUi/taskDetail', { args: { request: { sessionId: 'session-1', missionId: 'M1' } } }, signal)
    assert.equal(detailRpc.ok, true)
    assert.equal(detailRpc.value.mission.id, 'M1')
    assert.deepEqual(detailRpc.value.tasks.map((task) => [task.index, task.text, task.status]), [[0, 'first', 'in_progress'], [1, 'second', 'open']])
    const taskRpc = await gateway.dispatchRpc('towerUi/taskDetail', { args: { request: { sessionId: 'session-1', missionId: 'M1', taskIndex: 1 } } }, signal)
    assert.equal(taskRpc.ok, true)
    assert.equal(taskRpc.value.task.text, 'second')
    assert.equal(policyCalls.length, 0, 'owner Peers skip remoteAccess policy entirely')

    // `signal` is injected by the Gateway, never a wire field: an extra signal arg is rejected.
    const signalAsArg = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1' }, signal: null } }, signal)
    assert.equal(signalAsArg.ok, false)
    assert.equal(signalAsArg.error.code, 'gateway/arguments-invalid')
    const wrongPayload = await gateway.dispatchRpc('towerUi/snapshot', { request: { sessionId: 'session-1' } }, signal)
    assert.equal(wrongPayload.ok, false)
    assert.equal(wrongPayload.error.code, 'gateway/arguments-invalid')
    const unknownEndpoint = await gateway.dispatchRpc('towerUi/follow', { args: { request: {} } }, signal)
    assert.equal(unknownEndpoint.ok, false)
    assert.equal(unknownEndpoint.error.code, 'gateway/invocation-unavailable')

    // A malformed request reaches the method and fails as an RPC error envelope, never as a live success.
    const missingRequest = await gateway.dispatchRpc('towerUi/snapshot', { args: {} }, signal)
    assert.equal(missingRequest.ok, false)
    assert.equal(missingRequest.error.code, 'gateway/internal')
    assert.match(missingRequest.error.message, /invalid-argument/)
    const badLimit = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1', limit: 0 } } }, signal)
    assert.equal(badLimit.ok, false)
    assert.match(badLimit.error.message, /limit must be an integer between 1 and 100/)

    // Cancellation through the Gateway is gateway/cancelled and does not reach the loader.
    const aborted = new AbortController()
    aborted.abort(new Error('gone'))
    const loadsBeforeAbort = loads
    const cancelledRpc = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1' } } }, aborted.signal)
    assert.equal(cancelledRpc.ok, false)
    assert.equal(cancelledRpc.error.code, 'gateway/cancelled')
    assert.equal(loads, loadsBeforeAbort)

    // Non-owner peers are denied with resource-invalid before policy, method or state read,
    // even though the stub remoteAccess policy would allow every request it receives.
    const loadsBeforeNonOwner = loads
    const denied = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1' } } }, signal, { principal: { kind: 'guest' } })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'remote-access/denied')
    assert.equal(denied.error.details.reason, 'resource-invalid')
    const deniedDetail = await gateway.dispatchRpc('towerUi/taskDetail', { args: { request: { sessionId: 'session-1', missionId: 'M1' } } }, signal, { principal: { kind: 'guest' } })
    assert.equal(deniedDetail.ok, false)
    assert.equal(deniedDetail.error.code, 'remote-access/denied')
    assert.equal(deniedDetail.error.details.reason, 'resource-invalid')
    assert.equal(policyCalls.length, 0, 'invalid resources deny before remoteAccess.decide for both methods')
    assert.equal(loads, loadsBeforeNonOwner, 'the denied non-owner calls never reached the loader')
  } finally {
    dispose()
  }
})

test('fake Gateway mirrors DSH 0.4 SRC rules: binding validation, ambiguous exporters, signature and JSON argument errors', async () => {
  class Twin {
    constructor(serviceKey, namespace, brokenBinding = false) {
      this.typertRemote = Object.freeze(brokenBinding ? { service: { notThis: true }, serviceKey, namespace } : { service: this, serviceKey, namespace })
    }
    snapshot(request, signal) { return { twin: request?.sessionId ?? null, hasSignal: signal instanceof AbortSignal } }
    weird({ a }) { return a }
  }
  Object.defineProperty(Twin.prototype, TOWER_UI_REMOTE_METHODS_SYMBOL, {
    configurable: false,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([
        Object.freeze({ method: 'snapshot', invocation: Object.freeze({ kind: 'direct' }) }),
        Object.freeze({ method: 'weird', invocation: Object.freeze({ kind: 'direct' }) }),
      ]),
    }),
  })
  const props = {}
  const services = new Map()
  const ctx = { reflect: { props }, get: (name) => services.get(name)?.value }
  const add = (key, value) => { services.set(key, { value }); props[key] = { type: 'service' } }
  const gateway = new FakeGateway(ctx)
  const signal = new AbortController().signal

  // 0.4 still claims only exact two-segment endpoints from original SRC markers.
  add('towerA', new Twin('towerA', 'towerUi'))
  assert.equal(gateway.claimsEndpoint('towerUi/snapshot'), true)
  for (const bad of ['towerUi', 'towerUi/', '/snapshot', 'towerUi/snapshot/extra']) assert.equal(gateway.claimsEndpoint(bad), false, bad)
  // Omitted SRC JSON arguments are accepted; the signal is the final positional argument.
  const plain = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'twin-1' } } }, signal)
  assert.deepEqual(plain, { ok: true, value: { twin: 'twin-1', hasSignal: true } })
  const omitted = await gateway.dispatchRpc('towerUi/snapshot', { args: {} }, signal)
  assert.deepEqual(omitted, { ok: true, value: { twin: null, hasSignal: true } })
  // Present arguments must be JSON-safe plain data under the SRC codec.
  const nonJson = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'twin-1', bad: Number.NaN } } }, signal)
  assert.equal(nonJson.ok, false)
  assert.equal(nonJson.error.code, 'gateway/input-invalid')
  assert.match(nonJson.error.message, /failed boundary validation/)
  const undefinedArg = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: undefined } }, signal)
  assert.equal(undefinedArg.error.code, 'gateway/input-invalid')
  // SRC parameter names must be unique simple identifiers without destructuring.
  const badSignature = await gateway.dispatchRpc('towerUi/weird', { args: { a: 'x' } }, signal)
  assert.equal(badSignature.ok, false)
  assert.equal(badSignature.error.code, 'gateway/signature-invalid')
  assert.match(badSignature.error.message, /unique identifier parameters/)

  // Two live services exporting the same endpoint: 0.4 refuses as ambiguous, never picks one.
  add('towerB', new Twin('towerB', 'towerUi'))
  assert.deepEqual([...gateway.collectSrcClaims()].sort(), ['towerUi/snapshot', 'towerUi/weird'])
  const ambiguous = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'twin-1' } } }, signal)
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.error.code, 'gateway/ambiguous-endpoint')
  assert.match(ambiguous.error.message, /towerA, towerB/)
  delete props.towerB
  services.delete('towerB')
  assert.equal((await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'twin-1' } } }, signal)).ok, true)

  // An inconsistent binding (service is not the original) is refused, never trusted.
  delete props.towerA
  services.delete('towerA')
  add('towerBroken', new Twin('towerBroken', 'towerUi', true))
  const broken = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'twin-1' } } }, signal)
  assert.equal(broken.ok, false)
  assert.equal(broken.error.code, 'gateway/binding-invalid')
  assert.match(broken.error.message, /inconsistent typertRemote binding/)
})

test('HMR/unload withdraws service and claims without re-register conflict; old service rejects; conflict degrades safely', async () => {
  const { ctx, store, props } = makeServiceCtx(agentsWith(new Map([['session-1', agentFor('session-1', '/virtual/repo')]])))
  const options = {
    modeOn: () => true,
    openTower: async () => ({ paths: { state: '/virtual/state.json' } }),
    stat: async () => null,
    loadState: async () => ({ revision: 1, missions: [] }),
  }
  const gateway = new FakeGateway(ctx)
  const dispose1 = installTowerUiService(ctx, options)
  const first = ctx.get('towerUi')
  assert.ok(first)
  assert.equal(gateway.claimsEndpoint('towerUi/snapshot'), true)
  dispose1()
  assert.equal(ctx.get('towerUi'), undefined)
  assert.equal(store.has('towerUi'), false)
  assert.equal(gateway.collectSrcClaims().size, 0)
  assert.equal(first.disposed, true)
  await assert.rejects(first.snapshot({ sessionId: 'session-1' }), assertCancelled)
  dispose1()
  assert.deepEqual(props, { towerUi: { type: 'service' } })

  // Reinstall after unload must not conflict and must answer again.
  const dispose2 = installTowerUiService(ctx, options)
  const second = ctx.get('towerUi')
  assert.ok(second)
  assert.notEqual(second, first)
  assert.equal(gateway.claimsEndpoint('towerUi/snapshot'), true)
  const rpc = await gateway.dispatchRpc('towerUi/snapshot', { args: { request: { sessionId: 'session-1' } } }, new AbortController().signal)
  assert.equal(rpc.ok, true)
  assert.equal(rpc.value.revision, 1)

  // A conflicting provision (another towerUi already registered) is reported and skipped, not thrown.
  const conflict = makeServiceCtx(agentsWith(new Map()))
  const existing = { marker: 'existing' }
  conflict.ctx.provide('towerUi', existing)
  const warnings = []
  const noop = installTowerUiService(conflict.ctx, { ...options, warn: (message) => warnings.push(message) })
  assert.equal(typeof noop, 'function')
  assert.equal(conflict.ctx.get('towerUi'), existing)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /towerUi read-only projection is unavailable/)
  noop()

  // A Host without ctx.provide skips the projection silently.
  const oldHost = { get: () => undefined }
  const oldDispose = installTowerUiService(oldHost, options)
  assert.equal(typeof oldDispose, 'function')
  oldDispose()
  dispose2()
  assert.equal(ctx.get('towerUi'), undefined)
})

test('Host apply installs towerUi inside its effect, keeps tools intact and degrades on an old Host without provide', async () => {
  const makeApplyCtx = (withProvide) => {
    const tools = new Map()
    const provided = new Map()
    const effects = []
    const ctx = {
      effect(fn) {
        const dispose = fn()
        const wrapped = () => {
          if (typeof dispose === 'function') return dispose()
        }
        effects.push(wrapped)
        return wrapped
      },
      get(name) {
        if (name === 'agents' || name === 'goals' || name === 'agentPresets' || name === 'subagents' || name === 'userQuestions' || name === 'planMode') return undefined
        return provided.get(name)
      },
      inject(_deps, callback) {
        callback(ctx)
      },
      tools: {
        register(definition) {
          tools.set(definition.name, definition)
          return () => {}
        },
        guard() {
          return () => {}
        },
      },
      systemPrompt: { section() {} },
      commands: { register() {} },
      skills: { registerProvider() { return () => {} } },
    }
    if (withProvide) {
      ctx.provide = (name, value) => {
        if (provided.has(name)) throw new Error(`service "${name}" has been registered`)
        provided.set(name, value)
        const dispose = () => {
          if (provided.get(name) === value) provided.delete(name)
        }
        effects.push(dispose)
        return dispose
      }
    }
    return { ctx, tools, provided, effects }
  }

  const normal = makeApplyCtx(true)
  apply(normal.ctx, {})
  withRepoRootCwd(normal.tools)
  const service = normal.provided.get('towerUi')
  assert.ok(service instanceof TowerUiService)
  assert.equal(service.typertRemote.namespace, 'towerUi')
  assert.equal(service.typertRemote.service, service)
  assert.ok(normal.tools.has('tower_mode'))
  assert.ok(normal.tools.size >= 18, `expected the normal tool surface, saw ${normal.tools.size}`)
  // Withdraw the plugin's effects in reverse (HMR/unload): towerUi and its claims disappear.
  for (const dispose of [...normal.effects].reverse()) {
    try {
      dispose()
    } catch {
      // Other effects are outside this test's contract; the towerUi effect must not throw.
    }
  }
  assert.equal(normal.provided.has('towerUi'), false)
  assert.equal(service.disposed, true)
  await assert.rejects(service.snapshot({ sessionId: 'missing' }), assertCancelled)

  const old = makeApplyCtx(false)
  assert.doesNotThrow(() => apply(old.ctx, {}))
  assert.equal(old.provided.has('towerUi'), false)
  assert.ok(old.tools.has('tower_mode'))
  assert.ok(old.tools.size >= 18)
})
