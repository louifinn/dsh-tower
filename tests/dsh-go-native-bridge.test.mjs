import './helpers/ptc-stub.mjs'
// ADR 0023 / #360: optional DSH Go bridge registration, lifecycle and plugin
// integration — deterministic through an injected scheduler and a fake bridge
// service. No wall-clock sleeps, no live DSH Go runtime and no writes.
// Run with: node --test tests/dsh-go-native-bridge.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

// Isolate the mode store before importing the Host entry, as plugin.test.mjs does.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-dsh-go-bridge-home-'))
process.env.DSH_HOME = home
test.after(() => removeTemp(home))

const plugin = await import('./helpers/legacy-registry.mjs')
const { apply } = plugin
const {
  DSH_GO_INJECT_DEPENDENCY,
  DSH_GO_OPEN_ACTION_ID,
  DSH_GO_OVERVIEW_PANEL_ID,
  DSH_GO_STRIP_ID,
  installDshGoNative,
  registerDshGoBridge,
} = await import('../host/dsh-go-native.js')
const { buildOverviewView } = await import('../domain/dsh-go-native.js')

const sorted = (object) => Object.keys(object).sort()

async function flush() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve()
}

function mission(id, overrides = {}) {
  return {
    id,
    title: `Mission ${id}`,
    kind: 'build',
    status: 'active',
    execution: 'idle',
    owner: 'worker:ada',
    tasks: { total: 2, done: 1, open: 1, dropped: 0, inProgress: 0 },
    updatedAt: 1000,
    ...overrides,
  }
}

function snapshot(missions, totals = {}) {
  return {
    active: true,
    available: true,
    revision: 1,
    totals: {
      missions: missions.length,
      done: 0,
      open: missions.length,
      inProgress: 0,
      executing: 0,
      ...totals,
    },
    missions,
    nextCursor: null,
  }
}

function createScheduler() {
  let nextId = 1
  const timers = new Map()
  const cleared = []
  const intervals = []
  return {
    timers,
    cleared,
    intervals,
    setInterval(fn, ms) {
      const id = nextId
      nextId += 1
      const handle = {
        id,
        ms,
        fn,
        unrefCount: 0,
        unref() {
          this.unrefCount += 1
        },
      }
      timers.set(id, handle)
      intervals.push(ms)
      return handle
    },
    clearInterval(handle) {
      if (!handle) return
      cleared.push(handle.id)
      timers.delete(handle.id)
    },
    tick() {
      for (const handle of [...timers.values()]) handle.fn()
    },
    get count() {
      return timers.size
    },
  }
}

function createBridge(options = {}) {
  const panels = new Map()
  const strips = new Map()
  const onCalls = []
  return {
    panels,
    strips,
    onCalls,
    panel(id, spec) {
      if (options.failPanel) throw new Error('panel registration failed')
      panels.set(id, spec)
      return () => {
        panels.delete(id)
      }
    },
    strip(id, dataFn) {
      if (options.failStrip) throw new Error('strip registration failed')
      strips.set(id, dataFn)
      return () => {
        strips.delete(id)
      }
    },
    on(id, handler) {
      onCalls.push(id)
      return () => {
        onCalls.pop()
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Bridge registration
// ---------------------------------------------------------------------------

test('registerDshGoBridge: registers only the declared read-only panel and strip, never on()', async () => {
  const scheduler = createScheduler()
  const bridge = createBridge()
  const sourceCalls = []
  const source = {
    snapshot(request) {
      sourceCalls.push(request)
      return snapshot([mission('M1'), mission('M2', { status: 'completed' })], {
        missions: 2,
        open: 1,
        done: 1,
        inProgress: 1,
        executing: 1,
      })
    },
  }
  const inner = {
    dshGo: bridge,
    get(name) {
      return name === 'towerUi' ? source : undefined
    },
  }
  const dispose = registerDshGoBridge(inner, { scheduler })
  assert.deepEqual([...bridge.panels.keys()], [DSH_GO_OVERVIEW_PANEL_ID])
  assert.deepEqual([...bridge.strips.keys()], [DSH_GO_STRIP_ID])
  assert.deepEqual(bridge.onCalls, [])
  assert.equal(DSH_GO_OPEN_ACTION_ID, 'tower-open')

  const panelSpec = bridge.panels.get('tower-overview')
  assert.deepEqual(sorted(panelSpec), ['data', 'view'])
  assert.equal('actions' in panelSpec, false)
  assert.equal(typeof panelSpec.view, 'function')
  assert.deepEqual(panelSpec.view({ sessionId: 'x' }, { protocol: 1, locale: 'zh-CN' }), buildOverviewView({ locale: 'zh-CN' }))
  assert.deepEqual(panelSpec.view({}, { protocol: 1, locale: 'fr' }), buildOverviewView({ locale: 'fr' }))
  const stripFn = bridge.strips.get('tower-strip')
  assert.equal(typeof stripFn, 'function')

  const panelEmitsA = []
  const panelEmitsB = []
  const stripEmits = []
  const cancelA = panelSpec.data({ sessionId: 'sess-A' }, (data) => panelEmitsA.push(data), { protocol: 1, locale: 'zh' })
  const cancelB = panelSpec.data({ sessionId: 'sess-B' }, (data) => panelEmitsB.push(data), { protocol: 1, locale: 'en' })
  const cancelStrip = stripFn({ sessionId: 'sess-C' }, (data) => stripEmits.push(data), { protocol: 1, locale: 'en' })
  assert.equal(scheduler.count, 3)
  await flush()
  assert.deepEqual(sourceCalls.map((request) => request.sessionId), ['sess-A', 'sess-B', 'sess-C'])
  assert.deepEqual(sourceCalls.map((request) => request.limit), [20, 20, 20])
  assert.equal(panelEmitsA.length, 1)
  assert.equal(panelEmitsB.length, 1)
  assert.equal(stripEmits.length, 1)
  assert.equal(panelEmitsA[0].locale, 'zh')
  assert.equal(panelEmitsB[0].locale, 'en')
  assert.deepEqual(stripEmits[0], { text: 'Tower on \u00b7 2 missions', icon: 'tool', tone: 'good' })

  cancelA()
  assert.equal(scheduler.count, 2)
  scheduler.tick()
  await flush()
  assert.equal(sourceCalls.length, 5, 'only the two remaining subscriptions re-read')
  assert.deepEqual(sourceCalls.slice(3).map((request) => request.sessionId), ['sess-B', 'sess-C'])
  assert.equal(panelEmitsA.length, 1)
  assert.equal(panelEmitsB.length, 1, 'unchanged snapshots do not re-emit')
  assert.equal(stripEmits.length, 1, 'unchanged strip snapshots do not re-emit')

  dispose()
  assert.equal(scheduler.count, 0)
  assert.equal(bridge.panels.size, 0)
  assert.equal(bridge.strips.size, 0)
  dispose()
  cancelB()
  cancelStrip()
  scheduler.tick()
  await flush()
  assert.equal(sourceCalls.length, 5)
  assert.deepEqual(bridge.onCalls, [])
})

test('registerDshGoBridge: registration failures are contained and reported; get() fallback and partial bridges work', () => {
  for (const [options, label] of [
    [{ failPanel: true }, 'panel'],
    [{ failStrip: true }, 'strip'],
  ]) {
    const bridge = createBridge(options)
    const warns = []
    const dispose = registerDshGoBridge(
      { dshGo: bridge, get() {} },
      { warn: (message) => warns.push(message) },
    )
    assert.equal(warns.length, 1, label)
    assert.match(warns[0], /^\[dsh-tower\] dshGo native registration skipped: /)
    assert.equal(bridge.panels.size, 0)
    assert.equal(bridge.strips.size, 0)
    assert.doesNotThrow(() => dispose())
  }

  for (const inner of [null, undefined, {}, { dshGo: {} }, { dshGo: null }]) {
    const warns = []
    const dispose = registerDshGoBridge(inner, { warn: (message) => warns.push(message) })
    assert.equal(typeof dispose, 'function')
    assert.equal(warns.length, 0)
    assert.doesNotThrow(() => dispose())
  }
  const getWarns = []
  const disposeGetThrow = registerDshGoBridge(
    {
      get() {
        throw new Error('get failed')
      },
    },
    { warn: (message) => getWarns.push(message) },
  )
  assert.equal(getWarns.length, 1)
  assert.match(getWarns[0], /get failed/)
  assert.doesNotThrow(() => disposeGetThrow())

  const partial = {
    strips: new Map(),
    strip(id, fn) {
      this.strips.set(id, fn)
      return () => this.strips.delete(id)
    },
  }
  const partialWarns = []
  const disposePartial = registerDshGoBridge({ dshGo: partial }, { warn: (message) => partialWarns.push(message) })
  assert.deepEqual([...partial.strips.keys()], [DSH_GO_STRIP_ID])
  assert.equal(partialWarns.length, 0)
  disposePartial()
  assert.equal(partial.strips.size, 0)

  const bridge = createBridge()
  const disposeViaGet = registerDshGoBridge({
    get(name) {
      return name === 'dshGo' ? bridge : undefined
    },
  })
  assert.equal(bridge.panels.size, 1)
  assert.equal(bridge.strips.size, 1)
  disposeViaGet()
  assert.equal(bridge.panels.size, 0)
  assert.equal(bridge.strips.size, 0)
})

test('installDshGoNative: exact optional [dshGo] inject, no callback without bridge, teardown and reload idempotence', async () => {
  assert.deepEqual(DSH_GO_INJECT_DEPENDENCY, ['dshGo'])
  assert.doesNotThrow(() => installDshGoNative({})())
  assert.doesNotThrow(() => installDshGoNative(null)())

  const calls = []
  const stopNoBridge = installDshGoNative({
    inject(deps, callback) {
      calls.push({ deps, callback })
      return () => {}
    },
    get() {
      return undefined
    },
  })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].deps, ['dshGo'])
  assert.equal(typeof calls[0].callback, 'function')
  assert.doesNotThrow(() => stopNoBridge())

  const noBridgeWarns = []
  const stopNoRegistration = installDshGoNative(
    {
      inject(deps, callback) {
        assert.deepEqual(deps, ['dshGo'])
        callback({ get() { return undefined } })
      },
    },
    { warn: (message) => noBridgeWarns.push(message) },
  )
  assert.equal(noBridgeWarns.length, 0)
  stopNoRegistration()

  const scheduler = createScheduler()
  const bridge = createBridge()
  const source = { snapshot: () => snapshot([mission('M1')], { missions: 1 }) }
  const innerDisposers = []
  let injectedCallback = null
  const outer = {
    get(name) {
      return name === 'towerUi' ? source : undefined
    },
    inject(deps, callback) {
      injectedCallback = callback
    },
  }
  const stop = installDshGoNative(outer, { scheduler })
  assert.equal(typeof injectedCallback, 'function')
  const inner = {
    dshGo: bridge,
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') innerDisposers.push(dispose)
      return () => {}
    },
    get(name) {
      return name === 'towerUi' ? source : undefined
    },
  }
  injectedCallback(inner)
  assert.equal(bridge.panels.size, 1)
  assert.equal(bridge.strips.size, 1)
  assert.equal(innerDisposers.length, 1)
  const panelEmits = []
  const cancelOld = bridge.panels.get('tower-overview').data({ sessionId: 'sess' }, (data) => panelEmits.push(data), { locale: 'en' })
  await flush()
  assert.equal(panelEmits.length, 1)
  assert.equal(scheduler.count, 1)

  const reloaded = createBridge()
  injectedCallback({ dshGo: reloaded, effect: inner.effect, get: inner.get })
  assert.equal(scheduler.count, 0, 'reload cancels the previous active feed')
  assert.equal(bridge.panels.size, 0)
  assert.equal(bridge.strips.size, 0)
  assert.equal(reloaded.panels.size, 1)
  assert.equal(reloaded.strips.size, 1)
  assert.equal(innerDisposers.length, 2)

  const reloadedEmits = []
  reloaded.panels.get('tower-overview').data({ sessionId: 'sess' }, (data) => reloadedEmits.push(data), { locale: 'en' })
  await flush()
  assert.equal(reloadedEmits.length, 1)
  assert.equal(scheduler.count, 1)

  stop()
  assert.equal(scheduler.count, 0)
  assert.equal(reloaded.panels.size, 0)
  assert.equal(reloaded.strips.size, 0)
  assert.doesNotThrow(() => stop())
  for (const dispose of innerDisposers) assert.doesNotThrow(() => dispose())
  injectedCallback(inner)
  assert.equal(bridge.panels.size, 0)
  assert.equal(reloaded.panels.size, 0)
  cancelOld()
})

test('installDshGoNative: inject and registration failures are contained; bridge get() fallback works', () => {
  const warns = []
  const stop = installDshGoNative(
    {
      inject(deps, callback) {
        assert.deepEqual(deps, ['dshGo'])
        callback({ dshGo: createBridge({ failPanel: true }), get() { return undefined } })
      },
    },
    { warn: (message) => warns.push(message) },
  )
  assert.equal(warns.length, 1)
  assert.doesNotThrow(() => stop())

  const injectWarns = []
  const stopInject = installDshGoNative(
    {
      inject() {
        throw new Error('inject unavailable')
      },
    },
    { warn: (message) => injectWarns.push(message) },
  )
  assert.equal(injectWarns.length, 1)
  assert.match(injectWarns[0], /inject unavailable/)
  assert.doesNotThrow(() => stopInject())

  const getWarns = []
  const stopGet = installDshGoNative(
    {
      inject(deps, callback) {
        callback({
          get(name) {
            if (name === 'dshGo') throw new Error('bridge get failed')
            return undefined
          },
        })
      },
    },
    { warn: (message) => getWarns.push(message) },
  )
  assert.equal(getWarns.length, 1)
  assert.doesNotThrow(() => stopGet())
})

// ---------------------------------------------------------------------------
// Plugin integration
// ---------------------------------------------------------------------------

function makePluginCtx({ bridge, towerUi } = {}) {
  const tools = new Map()
  const sections = []
  const injections = []
  const effects = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    get(name) {
      if (name === 'towerUi') return towerUi
      return undefined
    },
    inject(deps, callback) {
      injections.push(deps)
      if (deps.length === 1 && deps[0] === 'dshGo') {
        if (!bridge) return () => {}
        return callback({
          dshGo: bridge,
          get(name) {
            return name === 'towerUi' ? towerUi : undefined
          },
          effect(fn) {
            const dispose = fn()
            if (typeof dispose === 'function') effects.push(dispose)
            return () => {}
          },
        })
      }
      callback(ctx)
      return () => {}
    },
    on() {
      return () => {}
    },
    tools: {
      register(definition) {
        if (definition && typeof definition.name === 'string') tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
      restrict() {
        return () => {}
      },
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
      },
    },
    commands: {
      register() {
        return () => {}
      },
    },
    skills: {
      registerProvider() {
        return () => {}
      },
    },
  }
  return {
    ctx,
    tools,
    sections,
    injections,
    effects,
    dispose() {
      for (const dispose of effects.reverse()) {
        try {
          dispose()
        } catch {
          // Test teardown keeps releasing the remaining effects.
        }
      }
    },
  }
}

test('plugin apply: top-level inject is unchanged; no bridge registers nothing; a bridge registers only the two readers', async () => {
  assert.deepEqual(plugin.inject, ['tools', 'systemPrompt'])
  assert.equal(plugin.inject.includes('dshGo'), false)

  // A host without the bridge never runs the injected callback. Core tool
  // registration still applies and no native surface or timer exists.
  const plain = makePluginCtx()
  assert.doesNotThrow(() => apply(plain.ctx, {}))
  assert.ok(plain.tools.has('tower_mode'))
  assert.ok(plain.injections.some((deps) => deps.length === 1 && deps[0] === 'dshGo'))
  plain.dispose()

  // A synchronous test stub that invokes every inject callback immediately with
  // a context that has no dshGo likewise registers nothing and does not throw.
  const syncStub = makePluginCtx()
  syncStub.ctx.inject = (deps, callback) => {
    syncStub.injections.push(deps)
    callback(syncStub.ctx)
    return () => {}
  }
  assert.doesNotThrow(() => apply(syncStub.ctx, {}))
  assert.ok(syncStub.tools.has('tower_mode'))
  syncStub.dispose()

  // With a bridge service and an injected towerUi read-only source, apply
  // registers exactly the declared panel and strip, with no `on` handlers.
  const bridge = createBridge()
  const snapshotCalls = []
  const towerUi = new Proxy(
    {
      snapshot(request, signal) {
        snapshotCalls.push({ request, signal })
        return snapshot([mission('M1', { status: 'active', execution: 'executing' })], {
          missions: 1,
          open: 1,
          inProgress: 1,
          executing: 1,
        })
      },
    },
    {
      get(target, property) {
        if (property === 'snapshot') return target.snapshot
        throw new Error(`unexpected towerUi access: ${String(property)}`)
      },
    },
  )
  const native = makePluginCtx({ bridge, towerUi })
  assert.doesNotThrow(() => apply(native.ctx, {}))
  assert.ok(native.tools.has('tower_mode'))
  assert.equal(bridge.panels.size, 1)
  assert.equal(bridge.strips.size, 1)
  assert.deepEqual([...bridge.panels.keys()], ['tower-overview'])
  assert.deepEqual([...bridge.strips.keys()], ['tower-strip'])
  assert.deepEqual(bridge.onCalls, [])

  const panelSpec = bridge.panels.get('tower-overview')
  assert.deepEqual(sorted(panelSpec), ['data', 'view'])
  assert.equal('actions' in panelSpec, false)
  assert.deepEqual(panelSpec.view({ sessionId: 'sess-plugin' }, { protocol: 1, locale: 'zh-CN' }), buildOverviewView({ locale: 'zh-CN' }))
  const emits = []
  const cancel = panelSpec.data({ sessionId: 'sess-plugin' }, (data) => emits.push(data), { protocol: 1, locale: 'zh-CN' })
  await flush()
  assert.equal(emits.length, 1)
  assert.equal(emits[0].state, 'on')
  assert.equal(emits[0].missions.length, 1)
  assert.equal(snapshotCalls.length, 1)
  assert.deepEqual(snapshotCalls[0].request, { sessionId: 'sess-plugin', limit: 20 })
  assert.ok(snapshotCalls[0].signal instanceof AbortSignal)
  cancel()

  // Plugin teardown withdraws bridge registrations through the effect cleanup.
  native.dispose()
  assert.equal(bridge.panels.size, 0)
  assert.equal(bridge.strips.size, 0)
  assert.deepEqual(bridge.onCalls, [])
})
