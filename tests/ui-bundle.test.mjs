import './helpers/ptc-stub.mjs'
// Offline contract test for the root dsh-tower Web Client entry and its
// internal UI chunks.
//
// No browser, no Harness install: the test loads root client.js through a fake
// `window.__ModuleLoader__`, supplies a fake `react` module, runs `apply(ctx)`
// against a recording Cordis-like context, then renders the registered
// components directly with fake hooks. This checks the shipped slot ids/keys,
// the loader format, locale dictionary parity, theme-token discipline, the
// `ui.enabled` switch, legacy duplicate suppression, and the defensive
// component behaviour.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
// #276: the single client entry is root client.js and its internal chunks sit
// beside it (DSH package-local chunks resolve from dirname(exports["./client"])).
const CLIENT_DIR = ROOT
const CLIENT_PATH = path.join(ROOT, 'client.js')
const PACKAGE_PATH = path.join(ROOT, 'package.json')
const README_PATH = path.join(ROOT, 'ui-bundle', 'README.md')
const LOCALES_PATH = path.join(ROOT, 'client.locales.js')
const SOURCE = fs.readFileSync(CLIENT_PATH, 'utf8')
// The bundle is split into an entry plus package-local chunks (#71); the
// loader-format, theme-token and no-DOM checks cover every client source file.
const CLIENT_FILES = fs
  .readdirSync(CLIENT_DIR)
  .filter((name) => /^client(\.[A-Za-z0-9._-]+)?\.js$/.test(name))
  .sort()
const ALL_SOURCE = CLIENT_FILES.map((name) => fs.readFileSync(path.join(CLIENT_DIR, name), 'utf8')).join('\n')

// #163 Phase 3: the read-only views (status, roster, diff, preflight, findings,
// doctor) are one tower_inspect toolview; #406 adds the seventh read-only view
// cleanup to the same tool without adding a new tool card or badge.
const TOOL_NAMES = [
  'tower_inspect',
  'tower_spawn',
  'tower_mission',
  'tower_complete',
  'tower_review',
  'tower_merge',
  'tower_teardown',
  'tower_interrupt',
  'tower_batch',
].sort()

// ---------------------------------------------------------------------------
// Fakes: module loader, React, Cordis context.
// ---------------------------------------------------------------------------
function createFakeReact() {
  const hookSlots = []
  let cursor = 0
  return {
    Fragment: 'tower-fragment',
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children }
    },
    useEffect(fn) {
      fn()
    },
    useRef(initial) {
      const index = cursor
      cursor += 1
      if (hookSlots[index] === undefined) hookSlots[index] = { current: initial }
      return hookSlots[index]
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useMemo(fn) {
      return fn()
    },
    resetHooks() {
      cursor = 0
    },
  }
}

function loadBundle(react, options = {}) {
  let loaded = null
  const chunkDefinitions = new Map()
  const window = {
    __ModuleLoader__: {
      load(definition) {
        // A package-local split chunk registers with { id, chunk, factory },
        // exactly like the compiled DSH sibling chunks; the entry has no chunk.
        if (definition && typeof definition.chunk === 'string') {
          chunkDefinitions.set(definition.chunk, definition)
          return
        }
        loaded = definition
      },
    },
  }
  // eslint-disable-next-line no-new-func -- the bundle is a plain browser script
  new Function('window', SOURCE)(window)
  assert.ok(loaded, 'client.js must call window.__ModuleLoader__.load')
  // The Web shell's static module table also seeds the UI-primitives namespace.
  // The fake mirrors the slice the bundle uses: a DisclosureRow that renders
  // `open && children` and keeps the collapsed summary while open, plus the
  // icon family.
  const clipboardWrites = []
  const primitives = {
    DisclosureRow(props) {
      const children = []
      if (props.icon !== undefined) children.push(props.icon)
      children.push(react.createElement('span', { key: 'title', 'data-primitives-title': '' }, props.title))
      if (props.keepContentWhenOpen === true || props.open !== true) children.push(props.collapsedContent)
      if (props.open === true) children.push(props.children)
      return react.createElement(
        'div',
        {
          'data-primitives-disclosure': '',
          'data-primitives-running': props.running === true ? 'true' : 'false',
          'data-open': props.open === true ? 'true' : 'false',
          'data-expandable': props.expandable === true ? 'true' : 'false',
          role: props.expandable === true ? 'button' : undefined,
          tabIndex: props.expandable === true ? 0 : undefined,
          'aria-expanded': props.expandable === true ? props.open === true : undefined,
          onClick: props.expandable === true && props.expandOnRowClick === true ? props.onToggle : undefined,
          onKeyDown: props.expandable === true && props.expandOnRowClick === true ? props.onToggle : undefined,
        },
        children,
      )
    },
    IconChecklistOutlineRegular(props) {
      return react.createElement('svg', { 'data-primitives-icon': '', width: props.size })
    },
    IconInspectOutlineRegular(props) {
      return react.createElement('svg', { 'data-primitives-icon': 'inspect', width: props.size })
    },
    // #256 native interaction primitives: the fake records the props the dock
    // passes (Tooltip side/portal/delay/pin modes), renders the Modal only while
    // open, and exposes its close control so tests can drive open/close/focus.
    Tooltip(props) {
      // The native Tooltip clones its single anchor child (adding handlers/ref)
      // and renders the bubble beside it. The fake keeps the anchor as the root
      // and records the contract it was asked for on the clone's props.
      const child = props.children
      const marker = {
        'data-primitives-tooltip': '',
        'data-tooltip-label': typeof props.label === 'string' ? props.label : '',
        'data-tooltip-side': props.side,
        'data-tooltip-portal': props.portal === true ? 'true' : 'false',
        'data-tooltip-delay': String(props.delayMs),
        'data-tooltip-open-on-click': props.openOnClick === true ? 'true' : 'false',
        'data-tooltip-only-when-clipped': props.onlyWhenClipped === true ? 'true' : 'false',
        'data-tooltip-disabled': props.disabled === true ? 'true' : 'false',
      }
      return Object.assign({}, child, { props: Object.assign({}, child.props, marker) })
    },
    Modal(props) {
      if (props.open !== true) return null
      return react.createElement(
        'div',
        { 'data-primitives-modal': '', role: 'presentation' },
        react.createElement(
          'div',
          { 'data-primitives-dialog': '', role: 'dialog', 'aria-modal': 'true', 'aria-label': props.title },
          react.createElement('h2', { 'data-primitives-modal-title': '' }, props.title),
          react.createElement('button', { type: 'button', 'data-primitives-modal-close': '', 'aria-label': props.closeLabel, onClick: props.onClose }, props.closeLabel),
          props.children,
          props.footer,
        ),
      )
    },
    Button(props) {
      // forward data-* / aria / handlers like the native Button's ...rest
      const { variant, size, children, ...rest } = props
      return react.createElement('button', Object.assign({ type: 'button', 'data-primitives-button': '' }, rest), children)
    },
    writeClipboard(text) {
      clipboardWrites.push(text)
      return Promise.resolve(options.clipboardOk !== false)
    },
  }
  const required = []
  const asyncRequired = []
  const fakeRequire = (id) => {
    // A missing module-table id is not recorded as an observed edge (mirrors
    // DSH ClientModuleLoader.makeRequire: resolve first, record after success).
    if (id === 'dsh-tower-ui') {
      if (options.legacyUi === true) {
        required.push(id)
        return options.legacyUiModule ?? { name: 'dsh-tower-ui', legacy: true }
      }
      throw new Error('client-modules: require("dsh-tower-ui") missed the module table')
    }
    required.push(id)
    if (id === 'react') return react
    if (id === '@deepseek-ai/dsh-client-ui-primitives') {
      if (options.missingPrimitives === true) {
        throw new Error(
          'client-modules: require("@deepseek-ai/dsh-client-ui-primitives") missed the module table — not a platform seed word',
        )
      }
      return primitives
    }
    throw new Error(
      `unexpected require("${id}") — plugin bundles may only require react and the declared UI-primitives static-table word`,
    )
  }
  const materialized = new Map()
  // A test may load one mutated chunk source (the #195 negative proofs load a
  // copy with the affordance wiring deleted) without touching the shipped file.
  const chunkSources = options.chunkSources || {}
  // Real DSH `require.async("./client.<name>.js")` fetches and registers the
  // sibling chunk script, then materializes its factory once.
  fakeRequire.async = async (spec) => {
    asyncRequired.push(spec)
    assert.match(spec, /^\.\/client\.[A-Za-z0-9][A-Za-z0-9._-]*\.js$/, `invalid chunk request ${spec}`)
    const file = spec.slice(2)
    if (!chunkDefinitions.has(file)) {
      // eslint-disable-next-line no-new-func -- the chunk is a plain browser script
      const source = typeof chunkSources[file] === 'string' ? chunkSources[file] : fs.readFileSync(path.join(CLIENT_DIR, file), 'utf8')
      new Function('window', source)(window)
    }
    const definition = chunkDefinitions.get(file)
    assert.ok(definition, `${file} must register through window.__ModuleLoader__.load`)
    assert.equal(definition.id, 'dsh-tower', `${file} must register for the root bundle id`)
    assert.equal(definition.chunk, file)
    if (!materialized.has(file)) materialized.set(file, definition.factory(fakeRequire))
    return materialized.get(file)
  }
  const plugin = loaded.factory(fakeRequire)
  return { loaded, plugin, window, required, asyncRequired, chunkDefinitions, materialized, clipboardWrites, primitives }
}

function createFakeContext(options = {}) {
  const injections = []
  const registrations = []
  const effects = []
  const localeRegistrations = []
  let activeOwner = null
  const ctx = {
    effect(fn, label) {
      const cleanup = fn()
      effects.push({ label, cleanup })
      return () => {
        if (typeof cleanup === 'function') cleanup()
      }
    },
    locale: {
      register(namespace, dictionaries) {
        const entry = { namespace, dictionaries }
        localeRegistrations.push(entry)
        return () => {
          const index = localeRegistrations.indexOf(entry)
          if (index >= 0) localeRegistrations.splice(index, 1)
        }
      },
      // Mirror the locale service's namespace-bound seat: the bound function
      // reads the registered dictionary at call time (English here), so a
      // registration's `label: () => t(key)` thunk resolves real copy.
      bind(namespace) {
        return (key, params) => {
          const entry = localeRegistrations.find((item) => item.namespace === namespace)
          const dictionary = entry && entry.dictionaries ? entry.dictionaries.en : null
          const template = dictionary && typeof dictionary[key] === 'string' ? dictionary[key] : key
          if (!params) return template
          return template.replace(/\{(\w+)\}/g, (match, name) =>
            params[name] !== undefined ? String(params[name]) : match,
          )
        }
      },
    },
    slots: {
      inject(owner, callback) {
        const injection = { owner, callback, result: null, disposed: false, executed: false }
        injections.push(injection)
        return () => {
          injection.disposed = true
          const dispose = injection.result
          injection.result = null
          if (typeof dispose === 'function') dispose()
        }
      },
      register(options, component) {
        const entry = { owner: activeOwner, options, component }
        registrations.push(entry)
        return () => {
          const index = registrations.indexOf(entry)
          if (index >= 0) registrations.splice(index, 1)
        }
      },
    },
    get(name) {
      return name === 'connection' ? options.connection : undefined
    },
  }
  function runInjections() {
    for (const injection of injections) {
      if (injection.disposed === true || injection.executed === true) continue
      injection.executed = true
      activeOwner = injection.owner
      const result = injection.callback()
      if (result && typeof result === 'object' && typeof result.next === 'function') {
        let step = result.next()
        while (step.done !== true) step = result.next()
      } else {
        injection.result = typeof result === 'function' ? result : null
      }
      activeOwner = null
    }
  }
  return { ctx, injections, registrations, effects, localeRegistrations, runInjections }
}

function expand(react, element) {
  if (element === null || element === undefined || typeof element !== 'object') return element
  if (Array.isArray(element)) return element.map((child) => expand(react, child))
  if (typeof element.tag === 'function') {
    react.resetHooks()
    // Real React exposes JSX children on props.children; the fake createElement
    // keeps them in the third argument, so hand them to the component the same way.
    const props = Array.isArray(element.children) && element.children.length > 0
      ? Object.assign({}, element.props, { children: element.children.length === 1 ? element.children[0] : element.children })
      : element.props
    return expand(react, element.tag(props))
  }
  if (Array.isArray(element.children)) {
    return Object.assign({}, element, { children: element.children.map((child) => expand(react, child)) })
  }
  return element
}

function render(react, Component, props) {
  react.resetHooks()
  return expand(react, Component(props))
}

// ---------------------------------------------------------------------------
// #256: stateful hook fake for the interaction tests. The plain fake above
// re-runs each component with fresh hooks (enough for static render checks);
// this one keeps hook slots per component identity across rerenders so a click
// can toggle the dialog open/closed and focus return can be observed.
// ---------------------------------------------------------------------------
function createStatefulReact() {
  const instances = new Map()
  let active = null
  let idSeq = 0
  const react = {
    Fragment: 'tower-fragment',
    createElement(tag, props, ...children) {
      return { tag, props: props || {}, children }
    },
    useState(initial) {
      const inst = active
      const index = inst.cursor++
      if (index >= inst.hooks.length) inst.hooks.push(typeof initial === 'function' ? initial() : initial)
      const set = (next) => {
        const value = typeof next === 'function' ? next(inst.hooks[index]) : next
        if (!Object.is(value, inst.hooks[index])) inst.hooks[index] = value
      }
      return [inst.hooks[index], set]
    },
    useRef(initial) {
      const inst = active
      const index = inst.cursor++
      if (index >= inst.hooks.length) inst.hooks.push({ current: initial })
      return inst.hooks[index]
    },
    useEffect(fn, deps) {
      const inst = active
      const index = inst.cursor++
      const prev = inst.hooks[index]
      const nextDeps = Array.isArray(deps) ? deps.slice() : null
      const changed = !prev || nextDeps === null || prev.deps === null
        || nextDeps.length !== prev.deps.length || nextDeps.some((dep, at) => !Object.is(dep, prev.deps[at]))
      if (!changed) return
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const entry = { deps: nextDeps, cleanup: null }
      inst.hooks[index] = entry
      inst.pending.push(() => { entry.cleanup = fn() })
    },
    useLayoutEffect(fn, deps) { react.useEffect(fn, deps) },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useId() { idSeq += 1; return 'tower-test-' + idSeq },
    resetHooks() {},
  }
  function expandNode(node) {
    if (node === null || node === undefined || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expandNode)
    if (typeof node.tag === 'function') {
      const tag = node.tag
      let inst = instances.get(tag)
      if (inst === undefined) { inst = { hooks: [], cursor: 0, pending: [] }; instances.set(tag, inst) }
      inst.cursor = 0
      inst.pending = []
      const props = Array.isArray(node.children) && node.children.length > 0
        ? Object.assign({}, node.props, { children: node.children.length === 1 ? node.children[0] : node.children })
        : node.props
      const previous = active
      active = inst
      let output
      try { output = tag(props) } finally { active = previous }
      const expanded = expandNode(output)
      for (const effect of inst.pending) effect()
      inst.pending = []
      return expanded
    }
    return Object.assign({}, node, { children: (node.children || []).map(expandNode) })
  }
  react.rerender = (Component, props) => expandNode(react.createElement(Component, props))
  // Simulate unmounting one component instance: run its effect cleanups and
  // drop its hook slots, so polling/abort cleanup can be observed offline.
  react.unmount = (Component) => {
    const inst = instances.get(Component)
    if (inst === undefined) return false
    for (const hook of inst.hooks) {
      if (hook && typeof hook === 'object' && Object.prototype.hasOwnProperty.call(hook, 'cleanup')) {
        const cleanup = hook.cleanup
        hook.cleanup = null
        if (typeof cleanup === 'function') cleanup()
      }
    }
    instances.delete(Component)
    return true
  }
  return react
}
function collectText(node, out) {
  if (node === null || node === undefined || node === false || node === true) return out
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return out
  }
  if (typeof node === 'object' && Array.isArray(node.children)) {
    for (const child of node.children) collectText(child, out)
  }
  return out
}

function textOf(node) {
  return collectText(node, []).join(' ')
}

function findNode(node, predicate) {
  if (node === null || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate)
      if (found) return found
    }
    return null
  }
  if (node.props && predicate(node)) return node
  let found = null
  for (const child of node.children || []) {
    found = findNode(child, predicate)
    if (found) return found
  }
  return found
}

function findAll(node, predicate, out = []) {
  if (node === null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (node.props && predicate(node)) out.push(node)
  for (const child of node.children || []) findAll(child, predicate, out)
  return out
}

function freeTimer(fakeCtx) {
  for (const effect of fakeCtx.effects) {
    if (typeof effect.cleanup === 'function') effect.cleanup()
  }
}

// Every bundle instance owns one auto-dismiss timer effect; dispose them after
// the suite so the test process does not wait for the 4.5 s notice timeout.
const CLEANUPS = []
after(() => {
  for (const fakeCtx of CLEANUPS) freeTimer(fakeCtx)
})

// ---------------------------------------------------------------------------
// 1. Loader + manifest contract.
// ---------------------------------------------------------------------------
test('client chunks are plain-JS __ModuleLoader__ modules and syntax-check', () => {
  assert.ok(CLIENT_FILES.length > 1, 'the entry must be split into package-local chunks')
  for (const name of CLIENT_FILES) {
    const text = fs.readFileSync(path.join(CLIENT_DIR, name), 'utf8')
    assert.match(text, /window\.__ModuleLoader__\.load\(/, `${name} must register through the loader`)
    assert.match(text, /id:\s*'dsh-tower'/, `${name} must register for the root bundle id`)
    assert.doesNotMatch(text, /id:\s*'dsh-tower-ui'|VERSION\s*=\s*'0\.3\.0'|0\.3\.0 —/, `${name} must not carry a separate UI bundle identity or version`)
    assert.doesNotMatch(text, /^\s*(import|export)\s/m, `${name}: plain browser artifact, not an ES module`)
    const check = spawnSync(process.execPath, ['--check', path.join(CLIENT_DIR, name)], { encoding: 'utf8' })
    assert.equal(check.status, 0, `node --check failed for ${name}: ${check.stderr}`)
    assert.doesNotThrow(() => new Function('window', text))
  }
  assert.match(SOURCE, /window\.__ModuleLoader__\.load\(/)
  assert.doesNotMatch(SOURCE, /\bchunk:/, 'the entry is not a package-local chunk')

  const { loaded, plugin, required } = loadBundle(createFakeReact())
  assert.equal(loaded.id, 'dsh-tower')
  assert.deepEqual(required, ['react'], 'the entry factory may only require react')
  assert.ok(Array.isArray(plugin.inject))
  assert.deepEqual(plugin.inject, ['slots', 'locale'])
  assert.equal(typeof plugin.apply, 'function')
})

test('the entry resolves the declared UI-primitives static-table word exactly once', async () => {
  const { required } = await registerAll()
  assert.deepEqual(
    required,
    ['react', '@deepseek-ai/dsh-client-ui-primitives'],
    'the entry may only resolve react plus the declared UI-primitives static-table word',
  )
})

test('a shell without the UI-primitives word leaves the host native tool rows alone', async () => {
  const react = createFakeReact()
  const bundle = loadBundle(react, { missingPrimitives: true })
  const fakeCtx = createFakeContext()
  CLEANUPS.push(fakeCtx)
  await bundle.plugin.apply(fakeCtx.ctx)
  fakeCtx.runInjections()
  const toolviews = fakeCtx.registrations.filter((entry) => entry.options.name === 'tool.call.toolview')
  assert.deepEqual(toolviews, [], 'without the native row component no keyed card may replace the host row')
  assert.equal(
    fakeCtx.registrations.filter((entry) => entry.options.name === 'conversation.composer.dock').length,
    1,
    'the other surfaces still register',
  )
  const diagnostics = bundle.window.__TOWER_UI_DIAG__
  assert.ok(
    diagnostics.errors.some((error) => error.where === 'primitives'),
    'the missing static-table word must be recorded, not thrown',
  )
  assert.ok(diagnostics.errors.every((error) => /DisclosureRow|primitives/i.test(error.message) || error.where === 'primitives'))

  // A Tower-mode history would normally add the dynamic deny rows; without the
  // native DisclosureRow they must stay unregistered too, so the host keeps
  // its own rows instead of receiving a hand-built lookalike.
  const dockEntry = fakeCtx.registrations.find((entry) => entry.options.name === 'conversation.composer.dock')
  assert.ok(dockEntry)
  render(react, dockEntry.component, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  assert.deepEqual(
    fakeCtx.registrations.filter((entry) => entry.options.name === 'tool.call.toolview'),
    [],
    'a shell without the native row component must not register deny lookalikes',
  )
})

test('client logic stays within the #71 budget and every UI chunk at most 400 lines', () => {
  // #71: the pre-split client.js was 1,980 lines. #F67: the ratchet covers
  // client *logic*; client.locales.js is the bilingual translation catalogue,
  // whose copy must grow with the surface, so it is excluded from the sum and
  // measured by the data guards below. Every file, the catalogue included,
  // still has to stay under the 400-line split target.
  // #195: the native-affordance work (file links, inspect accessory, image
  // preview, scroll region instead of a 6-row slice) is logic, so ADR 0011's
  // 2026-11-19 amendment moves the ceiling from 2,178 to 2,420; the 1,782
  // floor and the 400-line per-file target are unchanged.
  // #254/#255: the two interactive rule sets moved out of the inline table into
  // the injected tool-card stylesheet. That is a net extraction (the removed
  // declarations outweigh the CSS and helper), so the 2,420 ceiling stands; the
  // 2026-11-28 amendment records the measured total (2,398) and the layer split.
  // #326: structured review findings add a compact branch to client.cards.js;
  // compacting the status pushes makes room under the unchanged 400-line cap,
  // so the 2,420 ceiling stands; the 2026-12-14 amendment records the measured
  // logic total (2,399) and client.cards.js at 400 lines.
  // #256: the native dock/overlay interaction shapes (Tooltip, Modal dialog,
  // toast actions, clipboard helper) are logic. Mode persistence and its
  // tooltip moved to client.mode.js so every file stayed under the unchanged
  // 400-line cap; the 2026-12-15 amendment moves the ceiling to 2,600 and
  // records the measured logic total. R349 stays under that ceiling: the
  // sheet-owned resting surfaces and in-dialog feedback measure 2,578
  // (client.dock.js 390, client.styles.js 303).
  // #269: ADR 0011's 2026-12-18 owner-approved amendment moved the ceiling to
  // 3,300 and added client.section.js for the native session-panel Tower
  // section.
  // #276 (3.0.0): the separate dsh-tower-ui entry is merged into root
  // client.js. The logic ratchet now sums root client.js plus the nine internal
  // surface chunks (client.locales.js stays excluded data); ADR 0011's
  // 2026-12-21 amendment records the measured total and the merged-entry
  // ceiling. The 1,782 floor, the 400-line cap on every internal UI chunk and
  // the locale data guards are unchanged.
  const FLOOR = 1782
  const CEILING = 3600
  const CATALOGUE = 'client.locales.js'
  const files = fs
    .readdirSync(CLIENT_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^client(\.[A-Za-z0-9._-]+)?\.js$/.test(entry.name))
    .map((entry) => entry.name)
  const sizes = files.map((name) => ({
    name,
    lines: fs.readFileSync(path.join(CLIENT_DIR, name), 'utf8').split('\n').length,
  }))
  for (const file of sizes) {
    if (file.name === 'client.js') {
      assert.ok(file.lines <= 800, `root client.js is ${file.lines} lines (architecture cap: <= 800)`)
    } else {
      assert.ok(file.lines <= 400, `${file.name} is ${file.lines} lines (split target: <= 400)`)
    }
  }
  assert.ok(
    sizes.some((file) => file.name === CATALOGUE),
    `${CATALOGUE} must be one of the declared client files`,
  )
  const total = sizes.reduce((sum, file) => sum + (file.name === CATALOGUE ? 0 : file.lines), 0)
  assert.ok(
    total >= FLOOR,
    `client logic total ${total} lines fell below the ${FLOOR}-line #71 floor (excluding ${CATALOGUE} translation data)`,
  )
  assert.ok(
    total <= CEILING,
    `client logic total ${total} lines exceeds the ${CEILING}-line ceiling from ADR 0011's 2026-12-21 amendment (excluding ${CATALOGUE} translation data)`,
  )
  // The chunk list is the shipped surface list; every client.<surface>.js file
  // is a real chunk the root entry loads exactly once.
  const chunks = CLIENT_FILES.filter((name) => name !== 'client.js')
  assert.deepEqual(chunks, [
    'client.cards.js',
    'client.denied.js',
    'client.dock.js',
    'client.helpers.js',
    'client.locales.js',
    'client.mode.js',
    'client.overlay.js',
    'client.section.js',
    'client.styles.js',
    'client.toolview.js',
  ])
  for (const name of chunks) {
    assert.ok(SOURCE.includes(`'./${name}'`), `${name} must be loaded by the root entry`)
  }
})

// The catalogue is a plain browser chunk: load it the way the Web client (and
// scripts/check-components.mjs) does — `window.__ModuleLoader__.load` then
// `factory()` — so the guards read the rendered dictionaries instead of
// scraping string literals out of the source.
function loadClientCatalog() {
  const source = fs.readFileSync(LOCALES_PATH, 'utf8')
  let definition = null
  const window = {
    __ModuleLoader__: {
      load(value) {
        definition = value
      },
    },
  }
  // eslint-disable-next-line no-new-func -- the chunk is a plain browser script
  new Function('window', source)(window)
  assert.ok(definition && typeof definition.factory === 'function', 'client.locales.js must register a factory')
  assert.equal(definition.id, 'dsh-tower')
  assert.equal(definition.chunk, 'client.locales.js')
  const catalog = definition.factory()
  assert.ok(
    catalog && typeof catalog.EN === 'object' && typeof catalog.ZH === 'object',
    'the catalogue factory must return { EN, ZH }',
  )
  return { source, EN: catalog.EN, ZH: catalog.ZH }
}

test('the client locale catalogue is bounded data, not a logic escape hatch (#F67)', () => {
  const { source, EN, ZH } = loadClientCatalog()
  const enKeys = Object.keys(EN).sort()
  const zhKeys = Object.keys(ZH).sort()
  // 211 entries today (#326 added eight finding keys; #269 adds the
  // session-panel section copy and task status labels): one [English, Chinese]
  // pair per key. The floor keeps a copy collapse from passing as a "smaller
  // budget"; the ceiling lets the surface grow without turning the catalogue
  // into a second product.
  const KEY_FLOOR = 133
  const KEY_CEILING = 260
  // Today's longest value is 162 characters; 240 leaves ~48% headroom for a
  // normal sentence while a pasted paragraph still trips the guard.
  const VALUE_MAX = 240
  assert.deepEqual(
    {
      missingInZh: enKeys.filter((key) => !(key in ZH)),
      missingInEn: zhKeys.filter((key) => !(key in EN)),
    },
    { missingInZh: [], missingInEn: [] },
    'en/zh key sets must match',
  )
  assert.ok(enKeys.length >= KEY_FLOOR, `client catalogue has ${enKeys.length} keys (floor ${KEY_FLOOR})`)
  assert.ok(enKeys.length <= KEY_CEILING, `client catalogue has ${enKeys.length} keys (ceiling ${KEY_CEILING})`)
  for (const [lang, dictionary] of [
    ['en', EN],
    ['zh', ZH],
  ]) {
    for (const [key, value] of Object.entries(dictionary)) {
      assert.equal(typeof value, 'string', `${lang} "${key}" must be a string`)
      assert.ok(value.trim() !== '', `${lang} "${key}" must not be empty`)
      assert.ok(value.length <= VALUE_MAX, `${lang} "${key}" is ${value.length} characters (cap ${VALUE_MAX})`)
    }
  }
  // The exemption is for data: the catalogue region (the loader registration,
  // the [English, Chinese] pairs and the enum table) may carry no executable
  // construct, and the chunk may not require or import. Its fixed
  // translation-helper tail (fill/translate/seatT/toolLabel) is support code
  // outside the catalogue, not a place the ratchet exempted.
  const helperTail = source.indexOf('    function fill(')
  assert.ok(helperTail > 0, 'client.locales.js must keep its translation-helper tail')
  assert.doesNotMatch(
    source.slice(0, helperTail),
    /\bfunction\b|=>|\brequire\s*\(|\bimport\b/,
    'the client catalogue must stay data: no function, arrow, require or import',
  )
  assert.doesNotMatch(source, /\brequire\s*\(|^\s*import\s/m, 'client.locales.js must not require or import modules')
})

test('root manifest owns the single dsh-tower client entry and merges UI metadata', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'))
  assert.equal(pkg.name, 'dsh-tower')
  assert.notEqual(pkg.version, '0.3.0', 'the UI has no independent version')
  assert.equal(pkg.exports['./client'], './client.js')
  assert.ok(pkg.files.includes('client.js'))
  assert.ok(pkg.files.includes('client.*.js'), 'the internal split chunks must ship with the root bundle')
  assert.ok(pkg.files.includes('ui-bundle/README.md'))
  assert.equal(pkg.files.includes('ui-bundle/'), false, 'stale ui-bundle config files must not be published')
  assert.ok(pkg.files.includes('cordis.patch.yml'))
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.equal(pkg.dsh.client.immediately, true)
  assert.deepEqual(
    pkg.dsh.client.external,
    ['@deepseek-ai/dsh-client-ui-primitives'],
    'the native row component is a static module-table word, not an installed package',
  )
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'))
  assert.ok(
    pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-tool'),
    'tool.call.toolview is declared by ui-tool; activation order must include it',
  )
  assert.ok(pkg.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-layout'))
  assert.equal(JSON.stringify(pkg).includes('dsh-tower-ui'), false, 'no separate UI package identity remains')
  for (const file of ['ui-bundle/package.json', 'ui-bundle/cordis.patch.yml', 'ui-bundle/index.js', 'ui-bundle/locale/en.json']) {
    assert.equal(fs.existsSync(path.join(ROOT, file)), false, `${file} is retired`)
  }
})

test('the internal chunks are not separate package identities or exported entries', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_PATH, 'utf8'))
  for (const name of CLIENT_FILES.filter((file) => file !== 'client.js')) {
    assert.equal(Object.hasOwn(pkg.exports, `./${name}`), false, `${name} is an internal chunk, not an export`)
    assert.equal(Object.hasOwn(pkg.exports, `./${name.replace(/\.js$/, '')}`), false)
  }
  assert.equal(Object.hasOwn(pkg.exports, './ui-bundle'), false)
  assert.equal(Object.hasOwn(pkg.exports, './ui-bundle/client'), false)
})

// The expanded io-card reproduces the host `ToolRow.module.css` verbatim, and
// that native surface uses non-alias design tokens for the card's corner
// radius and type scale. #196/#197 add the native toast radius/shadow and the
// native StatsPills pill radius; #254/#255 add the native focus-ring pair. The
// focus tokens are shell-wide surface tokens, not aliases — the same values the
// native `.path:focus-visible` rule consumes.
const NATIVE_NON_ALIAS_TOKENS = new Set([
  '--dsw-radius-lg',
  '--dsw-radius-sm',
  '--dsw-font-markdown-code-block-small',
  '--dsw-shadow-lv3',
  '--dsw-focus-ring-width',
  '--dsw-focus-ring-color',
])

test('theme references are limited to --dsw-alias-* plus the native io-card radius/font tokens', () => {
  const tokens = ALL_SOURCE.match(/--dsw-[a-z0-9-]+/g) || []
  assert.ok(tokens.length > 0, 'the cards must use DSH theme tokens')
  for (const token of tokens) {
    assert.ok(
      token.startsWith('--dsw-alias-') || NATIVE_NON_ALIAS_TOKENS.has(token),
      `non-native theme token: ${token}`,
    )
  }
})

test('client code touches the DOM only through the sanctioned style-tag injection', () => {
  // #196: the motion stylesheet needs @keyframes/@media, which inline styles
  // cannot carry. The native static bundles inject their module CSS from the
  // chunk factory as a tagged <style> at materialization; this is the only
  // DOM write in the client half, and it never reads or mutates app markup.
  assert.match(
    ALL_SOURCE,
    /typeof document (?:===|!==) 'undefined'/,
    'the style-tag injection must be document-guarded',
  )
  assert.match(ALL_SOURCE, /document\.head\.appendChild\(tag\)/, 'the injected stylesheet must be the tagged <style>')
  const withoutStyleTag = ALL_SOURCE.replace(
    /function injectStyle\(id, css\) \{[\s\S]*?\n    \}/,
    '',
  )
  assert.doesNotMatch(withoutStyleTag, /\bdocument\./, 'no DOM access outside the sanctioned style-tag injection')
  assert.doesNotMatch(ALL_SOURCE, /\bhost\.call\b/)
  assert.doesNotMatch(ALL_SOURCE, /<iframe|createElement\(\s*'iframe'/i)
  assert.doesNotMatch(
    ALL_SOURCE,
    /require\(\s*'@deepseek-ai\/(?!dsh-client-ui-primitives')/,
    'only the declared UI-primitives static-table word may be required from @deepseek-ai/',
  )
  assert.match(
    SOURCE,
    /require\('@deepseek-ai\/dsh-client-ui-primitives'\)/,
    'the native row chrome must come from the UI-primitives static-table word',
  )
  assert.doesNotMatch(ALL_SOURCE, /from\s*'@deepseek-ai\//)
  assert.match(SOURCE, /ctx\.locale\.register/)
  assert.match(SOURCE, /ctx\.effect/)
})

// ---------------------------------------------------------------------------
// 2. Slot registrations and locale dictionaries.
// ---------------------------------------------------------------------------
async function registerAll(options = {}) {
  const react = createFakeReact()
  const bundle = loadBundle(react, options)
  const fakeCtx = createFakeContext()
  CLEANUPS.push(fakeCtx)
  // The root client loads its internal UI chunks before registering the UI
  // surfaces, so apply settles as a promise in the real loader as well.
  await bundle.plugin.apply(fakeCtx.ctx, options.config)
  fakeCtx.runInjections()
  return { react, ...bundle, ...fakeCtx }
}

test('registers the nine keyed tool.call.toolview entries', async () => {
  const { registrations } = await registerAll()
  const toolviews = registrations.filter((entry) => entry.options.name === 'tool.call.toolview')
  assert.equal(toolviews.length, TOOL_NAMES.length)
  assert.deepEqual(toolviews.map((entry) => entry.options.key).sort(), TOOL_NAMES)
  for (const entry of toolviews) {
    assert.equal(entry.options.locale, 'dsh-tower')
    assert.equal(typeof entry.component, 'function')
  }
  assert.ok(registrations.some((entry) => entry.options.key === 'tower_inspect'))
  assert.ok(registrations.some((entry) => entry.options.key === 'tower_batch'))
})

// #F85: the live check used to keep a second, hand-maintained toolview table
// that fell behind the bundle when #163 merged the read-only tools into
// tower_inspect. The live script now derives its expectation from the bundle's
// own TOOL_NAMES literal; these tests own that derivation and prove that a
// bundle/expectation drift reddens the live comparison.
const liveRequire = createRequire(import.meta.url)
function requireLiveUiSlots() {
  // Requiring the live script must not run its browser flow: main() is guarded
  // by `require.main === module`, so the offline test only gets the derivation.
  return liveRequire('./live/ui-slots.cjs')
}

async function registeredToolviews() {
  const { registrations } = await registerAll()
  return registrations
    .filter((entry) => entry.options.name === 'tool.call.toolview')
    .map((entry) => entry.options.key)
    .sort()
}

test('the live ui check derives its toolview keys from the bundle TOOL_NAMES (#F85)', async () => {
  const live = requireLiveUiSlots()
  const registered = await registeredToolviews()

  // One source of truth: the derived expectation, the nine-key contract and
  // the keys the loaded client registers must be the same list.
  assert.deepEqual(live.EXPECTED_TOOLVIEWS, TOOL_NAMES, 'the derived expectation must be the nine-key contract')
  assert.deepEqual(live.EXPECTED_TOOLVIEWS, registered, 'the live check must expect exactly what the client registers')
  assert.equal(live.EXPECTED_TOOLVIEWS.length, 9)

  // Guard against reintroducing a second table: the live script reads the
  // bundle source, keeps no EXPECTED_TOOLVIEWS literal, and names no retired
  // read-only tool from before #163.
  const source = fs.readFileSync(path.join(HERE, 'live', 'ui-slots.cjs'), 'utf8')
  assert.match(source, /client\.helpers\.js/, 'the live check must read the bundle key table')
  assert.doesNotMatch(source, /EXPECTED_TOOLVIEWS\s*=\s*\[/, 'the live check must not hardcode a key table')
  for (const retired of ['tower_status', 'tower_roster', 'tower_preflight', 'tower_doctor']) {
    assert.ok(!source.includes(`'${retired}'`), `the live check must not re-add the retired key ${retired}`)
  }

  // The README count and the table row are part of the same contract.
  const readme = fs.readFileSync(README_PATH, 'utf8')
  assert.match(readme, /`TOOL_NAMES`/, 'the README must name the bundle key table as the source')
  assert.doesNotMatch(readme, /\b(?:12|twelve)\s+(?:toolview\s+)?(?:entries|keys)\b/i, 'the README must not repeat the retired count')
  const entryClaims = [...readme.matchAll(/(\d+)\s+entries\b/g)].map((match) => Number(match[1]))
  const keyClaims = [...readme.matchAll(/(\d+)\s+(?:`TOOL_NAMES`\s+)?(?:toolview\s+)?keys\b/g)].map((match) => Number(match[1]))
  assert.ok(entryClaims.length >= 1, 'the registration table must state its entry count')
  assert.ok(keyClaims.length >= 2, 'the coverage paragraphs must state the key count')
  for (const claim of entryClaims.concat(keyClaims)) assert.equal(claim, TOOL_NAMES.length)
  const row = readme.split(/\r?\n/).find((line) => line.startsWith('| Tower tool cards |'))
  assert.ok(row, 'the registration table must keep its Tower tool cards row')
  const rowKeys = [...new Set([...row.matchAll(/`(tower_[a-z0-9_]+)`/g)].map((match) => match[1]))].sort()
  assert.deepEqual(rowKeys, TOOL_NAMES, 'the README row must list every key and no retired one')
})

test('the live toolview derivation reddens when the bundle key table drifts (#F85 negative proof)', async () => {
  const live = requireLiveUiSlots()
  const registered = await registeredToolviews()
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ui-toolnames-'))
  try {
    const source = fs.readFileSync(path.join(CLIENT_DIR, 'client.helpers.js'), 'utf8')
    const helpersPath = path.join(tmp, 'client.helpers.js')

    // +1 key: a tenth name added to (a copy of) the bundle must make the live
    // expectation differ from the nine keys the client actually registered.
    fs.writeFileSync(helpersPath, source.replace('const TOOL_NAMES = [\n', "const TOOL_NAMES = [\n      'tower_extra',\n"))
    const added = live.readBundleToolNames(tmp)
    assert.equal(added.length, 10)
    assert.ok(added.includes('tower_extra'))
    const addedFailure = live.toolviewMismatch(added, registered)
    assert.ok(addedFailure, 'a tenth key must not match the registered nine')
    assert.match(addedFailure, /mismatch/)
    assert.match(addedFailure, /tower_extra/)

    // -1 key: removing one name must redden with the missing key named.
    fs.writeFileSync(helpersPath, source.replace("      'tower_batch',\n", ''))
    const removed = live.readBundleToolNames(tmp)
    assert.equal(removed.length, 8)
    assert.ok(!removed.includes('tower_batch'))
    const removedFailure = live.toolviewMismatch(removed, registered)
    assert.ok(removedFailure, 'an eighth key must not match the registered nine')
    assert.match(removedFailure, /mismatch/)
    assert.match(removedFailure, /tower_batch/)

    // Positive control after the mutations: the shipped bundle still derives
    // exactly the registered list (the negative proof never touches it).
    assert.deepEqual(live.readBundleToolNames(), registered)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('registers the composer dock hint/summary entry', async () => {
  const { registrations } = await registerAll()
  const dock = registrations.filter((entry) => entry.options.name === 'conversation.composer.dock')
  assert.equal(dock.length, 1)
  assert.equal(dock[0].options.id, 'tower-hint')
  assert.equal(dock[0].options.order, 6)
  assert.equal(dock[0].options.locale, 'dsh-tower')
  assert.equal(typeof dock[0].component, 'function')
})

test('registers the shell.overlay status strip with an injected notice hook', async () => {
  const { registrations } = await registerAll()
  const overlay = registrations.filter((entry) => entry.options.name === 'shell.overlay')
  assert.equal(overlay.length, 1)
  assert.equal(overlay[0].options.id, 'tower-status-strip')
  assert.equal(overlay[0].options.order, 20)
  assert.equal(overlay[0].options.locale, 'dsh-tower')
  assert.equal(typeof overlay[0].options.inject, 'function')
  const injected = overlay[0].options.inject()
  assert.equal(typeof injected.hooks.towerNotice.getSnapshot, 'function')
  assert.equal(typeof injected.hooks.towerNotice.subscribe, 'function')
  assert.equal(injected.hooks.towerNotice.getSnapshot(), null)
})

test('locale dictionaries registered for dsh-tower are complete in en/zh', async () => {
  const { localeRegistrations } = await registerAll()
  assert.equal(localeRegistrations.length, 1)
  const { namespace, dictionaries } = localeRegistrations[0]
  assert.equal(namespace, 'dsh-tower')
  assert.equal(typeof dictionaries.en['config.title'], 'string', 'review-policy settings copy shares the root namespace')
  assert.equal(typeof dictionaries.zh['config.title'], 'string')
  const en = dictionaries.en
  const zh = dictionaries.zh
  assert.ok(en && zh)
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort(), 'en/zh key sets must match')
  for (const key of ['card.title', 'card.blockers', 'card.tasks', 'card.checks', 'tool.inspect', 'dock.running', 'strip.started']) {
    assert.equal(typeof en[key], 'string')
    assert.equal(typeof zh[key], 'string')
  }
  for (const tool of TOOL_NAMES) {
    assert.equal(typeof en[`tool.${tool.replace('tower_', '')}`], 'string', `missing label for ${tool}`)
  }
})

test('client locale copy uses the glossary terms and localizes known enums', async () => {
  const { localeRegistrations } = await registerAll()
  const { en, zh } = localeRegistrations[0].dictionaries
  const canonical = {
    'tool.mission': ['Mission', '任务线'],
    'tool.review': ['Review', '审查'],
    'tool.batch': ['Batch', '批次'],
    'tool.inspect': ['Inspect', '查看'],
    'card.batchLine': ['batch {status}', '批次 {status}'],
    'dock.batch': ['batch {status}', '批次 {status}'],
    'card.reviewLine': ['review {status} · merge verdict {merge} · round {round}', '审查 {status} · 合并结论 {merge} · 第 {round} 轮'],
    'card.reviewPolicy': ['review policy: {policy}', '审查策略：{policy}'],
    'card.missionLine': ['mission {id} {status}', '任务线 {id} {status}'],
    'enum.mergeVerdict.fix-then-merge': ['fix first, then merge', '先修复再合并'],
    'enum.reviewStatus.p1': ['{count} blocking problem(s)', '{count} 个阻塞性问题'],
    'enum.reviewPolicy.required-clean': ['clean review expected', '需要干净审查'],
    'enum.role.worker': ['worker', '执行代理'],
    'enum.role.reviewer': ['reviewer', '审查代理'],
  }
  for (const [key, [english, chinese]] of Object.entries(canonical)) {
    assert.equal(en[key], english, `en ${key}`)
    assert.equal(zh[key], chinese, `zh ${key}`)
  }
  for (const [key, value] of Object.entries(en)) {
    if (key.startsWith('enum.reviewStatus.')) assert.doesNotMatch(value, /^p[12]-\d+items$/)
    if (key.startsWith('enum.mergeVerdict.')) assert.doesNotMatch(value, /^[a-z]+-[a-z-]+$/)
  }
})

test('rendered client copy avoids internal ids and names the composer command (#F22)', async () => {
  const { localeRegistrations } = await registerAll()
  const { en, zh } = localeRegistrations[0].dictionaries
  const configKey = /\b(?:gates|review|spawn|tests|docs|mode|merge|git|worktrees|archive|leases|dev)\.[A-Za-z]/
  for (const [key, value] of [...Object.entries(en), ...Object.entries(zh)]) {
    assert.doesNotMatch(value, /\btower_[a-z][a-z0-9_]*/, `${key} names a tool id`)
    assert.doesNotMatch(value, configKey, `${key} names a config key`)
  }
  // The dock chip/tooltips may quote the composer command the user runs (the
  // copy gate keeps that in its command-key allowlist), but they must never
  // surface the host-side tool name.
  for (const key of ['dock.mode.tooltip', 'dock.mode.lastKnown', 'dock.mode.unknownTooltip']) {
    assert.match(en[key], /\/tower/, `en ${key} must name the composer command`)
    assert.match(zh[key], /\/tower/, `zh ${key} must name the composer command`)
    assert.doesNotMatch(en[key], /tower_mode/, `en ${key} must not name the internal tool id`)
    assert.doesNotMatch(zh[key], /tower_mode/, `zh ${key} must not name the internal tool id`)
  }
})

test('diagnostics record every registration and no guarded failure', async () => {
  const { window } = await registerAll()
  const diagnostics = window.__TOWER_UI_DIAG__
  assert.ok(diagnostics && typeof diagnostics === 'object')
  assert.equal(diagnostics.plugin, 'dsh-tower')
  assert.equal(diagnostics.namespace, 'dsh-tower')
  assert.equal('version' in diagnostics, false, 'the UI has no independent version')
  assert.equal(diagnostics.applied, true)
  assert.equal(diagnostics.errors.length, 0, JSON.stringify(diagnostics.errors))
  assert.deepEqual(diagnostics.toolviews.slice().sort(), TOOL_NAMES)
  const slots = diagnostics.slots.map((entry) => entry.slot)
  assert.ok(slots.includes('tool.call.toolview'))
  assert.ok(slots.includes('conversation.composer.dock'))
  assert.ok(slots.includes('shell.overlay'))
})

test('the entry loads every split chunk through the module system exactly once', async () => {
  const { asyncRequired, chunkDefinitions } = await registerAll()
  assert.deepEqual(asyncRequired.slice().sort(), CLIENT_FILES.filter((name) => name !== 'client.js').map((name) => './' + name))
  assert.deepEqual(
    [...chunkDefinitions.keys()].sort(),
    CLIENT_FILES.filter((name) => name !== 'client.js'),
  )
  for (const definition of chunkDefinitions.values()) {
    assert.equal(definition.id, 'dsh-tower')
    assert.equal(typeof definition.factory, 'function')
  }
})

// #276: UI switch, default and legacy duplicate suppression.
async function settleUi() {
  for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setImmediate(resolve))
}
function uiConfig(enabled = true) {
  let snapshot = { enabled }
  const listeners = new Set()
  return {
    config: {
      ui: {
        get: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      },
    },
    set(next) {
      snapshot = { enabled: next }
      for (const listener of [...listeners]) listener()
    },
    listenerCount: () => listeners.size,
  }
}
const UI_SLOT_NAMES = ['tool.call.toolview', 'conversation.composer.dock', 'shell.overlay', 'conversation.session.panel.section', 'conversation.session.panel.section.actions']

test('#276 ui.enabled:false registers no rendered UI surface while the review-policy form remains', async () => {
  const control = uiConfig(false)
  const mounted = await registerAll({ config: control.config })
  assert.equal(mounted.registrations.length, 1, 'only the core settings form registers')
  const settings = mounted.registrations[0]
  assert.equal(settings.options.name, 'plugins.bundle.config')
  assert.equal(settings.options.key, 'dsh-tower')
  assert.equal(mounted.registrations.some((entry) => UI_SLOT_NAMES.includes(entry.options.name)), false)
  assert.deepEqual(mounted.asyncRequired, [], 'no UI chunk is even requested while disabled')
  assert.equal(mounted.required.includes('@deepseek-ai/dsh-client-ui-primitives'), false)
  assert.equal(mounted.window.__TOWER_UI_DIAG__.uiEnabled, false)
  assert.equal(mounted.window.__TOWER_UI_DIAG__.legacyUi, false)
  assert.equal(mounted.window.__TOWER_UI_DIAG__.errors.length, 0)
  // The settings dictionary is still present, and carries no UI strings.
  assert.equal(mounted.localeRegistrations.length, 1)
  const { namespace, dictionaries } = mounted.localeRegistrations[0]
  assert.equal(namespace, 'dsh-tower')
  for (const lang of ['en', 'zh']) {
    assert.equal(typeof dictionaries[lang]['config.title'], 'string')
    assert.equal('card.title' in dictionaries[lang], false)
    assert.equal('dock.hint.title' in dictionaries[lang], false)
    assert.equal('section.title' in dictionaries[lang], false)
  }
  // The settings form renders normally for the off value.
  const form = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: { review: { mode: 'off' }, ui: { enabled: false } } }),
    subscribe: () => () => {},
    mutate: () => Promise.resolve(true),
  }
  const tree = render(mounted.react, settings.component, { form })
  assert.match(textOf(tree), /Review policy/)
  assert.match(textOf(tree), /Current choice: Off/)
})

test('#276 ui.enabled is synced live: false disposes every surface and true restores them without reloading chunks', async () => {
  const control = uiConfig(true)
  const mounted = await registerAll({ config: control.config })
  const before = mounted.registrations.length
  assert.ok(before > 1, 'default true mounts the UI surfaces')
  assert.ok(mounted.registrations.some((entry) => entry.options.name === 'conversation.composer.dock'))
  assert.ok(mounted.registrations.some((entry) => entry.options.name === 'shell.overlay'))
  assert.ok(mounted.registrations.some((entry) => entry.options.name === 'conversation.session.panel.section'))
  assert.equal(mounted.localeRegistrations.length, 1)
  assert.ok('card.title' in mounted.localeRegistrations[0].dictionaries.en)
  const loadedBefore = mounted.asyncRequired.length

  control.set(false)
  await settleUi()
  assert.equal(mounted.registrations.length, 1, 'only plugins.bundle.config remains after disabling')
  assert.equal(mounted.registrations[0].options.name, 'plugins.bundle.config')
  assert.equal(mounted.localeRegistrations.length, 1)
  assert.equal('card.title' in mounted.localeRegistrations[0].dictionaries.en, false)
  assert.equal(typeof mounted.localeRegistrations[0].dictionaries.en['config.title'], 'string')
  assert.equal(mounted.window.__TOWER_UI_DIAG__.uiEnabled, false)
  assert.equal(mounted.window.__TOWER_UI_DIAG__.errors.length, 0)

  control.set(true)
  await settleUi()
  mounted.runInjections()
  await settleUi()
  assert.equal(mounted.registrations.length, before, 'all UI surfaces return after enabling')
  for (const name of UI_SLOT_NAMES) {
    assert.ok(mounted.registrations.some((entry) => entry.options.name === name), `${name} returns`)
  }
  assert.ok(mounted.registrations.some((entry) => entry.options.name === 'tool.call.toolview' && entry.options.key === 'tower_inspect'))
  assert.equal(mounted.window.__TOWER_UI_DIAG__.uiEnabled, true)
  assert.equal(mounted.localeRegistrations.length, 1)
  assert.ok('card.title' in mounted.localeRegistrations[0].dictionaries.en)
  assert.equal(mounted.asyncRequired.length, loadedBefore, 'chunks are cached, not re-requested on re-enable')
})

test('#276 a registered legacy dsh-tower-ui module suppresses duplicate root UI registration', async () => {
  const mounted = await registerAll({ legacyUi: true })
  assert.equal(mounted.window.__TOWER_UI_DIAG__.legacyUi, true)
  assert.equal(mounted.window.__TOWER_UI_DIAG__.uiEnabled, false)
  assert.equal(mounted.required.includes('dsh-tower-ui'), true)
  assert.equal(mounted.registrations.length, 1, 'root registers only its settings form; the legacy UI keeps the surfaces')
  assert.equal(mounted.registrations[0].options.name, 'plugins.bundle.config')
  assert.deepEqual(mounted.asyncRequired, [])
  assert.equal(mounted.localeRegistrations.length, 1)
  assert.equal('card.title' in mounted.localeRegistrations[0].dictionaries.en, false)
  // An already-applied legacy diagnostics object is detected the same way.
  const react = createFakeReact()
  const bundle = loadBundle(react)
  bundle.window.__TOWER_UI_DIAG__ = { plugin: 'dsh-tower-ui', applied: true }
  const fakeCtx = createFakeContext()
  CLEANUPS.push(fakeCtx)
  await bundle.plugin.apply(fakeCtx.ctx)
  fakeCtx.runInjections()
  assert.equal(bundle.window.__TOWER_UI_DIAG__.legacyUi, true)
  assert.equal(fakeCtx.registrations.length, 1)
  assert.equal(fakeCtx.registrations[0].options.name, 'plugins.bundle.config')
})

test('#276 default ui.enabled true still exposes the same UI registration count', async () => {
  for (const options of [{}, { config: uiConfig(true).config }]) {
    const mounted = await registerAll(options)
    assert.ok(mounted.registrations.length > 1)
    assert.equal(mounted.localeRegistrations.length, 1)
    assert.ok('dock.hint.title' in mounted.localeRegistrations[0].dictionaries.en)
    assert.equal(mounted.window.__TOWER_UI_DIAG__.uiEnabled, true)
  }
})

// ---------------------------------------------------------------------------
// 3. Component behaviour (fake hooks, no browser).
// ---------------------------------------------------------------------------
async function components() {
  return componentsFrom({})
}

// Load one bundle instance with test options (mutated chunk source or a missing
// primitives word); the full registration path is the same as `components()`.
async function componentsFrom(options) {
  const react = createFakeReact()
  const bundle = loadBundle(react, options)
  const fakeCtx = createFakeContext()
  CLEANUPS.push(fakeCtx)
  await bundle.plugin.apply(fakeCtx.ctx)
  fakeCtx.runInjections()
  const toolviews = new Map()
  for (const entry of fakeCtx.registrations) {
    if (entry.options.name === 'tool.call.toolview') toolviews.set(entry.options.key, entry.component)
  }
  const dock = fakeCtx.registrations.find((entry) => entry.options.name === 'conversation.composer.dock').component
  const overlayEntry = fakeCtx.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const overlay = overlayEntry.component
  const noticeSource = overlayEntry.options.inject().hooks.towerNotice
  return { react, ...bundle, ...fakeCtx, toolviews, dock, overlay, noticeSource }
}

// #256: the same registration path as componentsFrom, with the stateful React
// fake so interaction handlers can open/close/rerender.
async function interactiveComponentsFrom(options = {}) {
  const react = createStatefulReact()
  const bundle = loadBundle(react, options)
  const fakeCtx = createFakeContext()
  CLEANUPS.push(fakeCtx)
  await bundle.plugin.apply(fakeCtx.ctx)
  fakeCtx.runInjections()
  const toolviews = new Map()
  for (const entry of fakeCtx.registrations) {
    if (entry.options.name === 'tool.call.toolview') toolviews.set(entry.options.key, entry.component)
  }
  const dock = fakeCtx.registrations.find((entry) => entry.options.name === 'conversation.composer.dock').component
  const overlayEntry = fakeCtx.registrations.find((entry) => entry.options.name === 'shell.overlay')
  const overlay = overlayEntry.component
  const noticeSource = overlayEntry.options.inject().hooks.towerNotice
  return { react, ...bundle, ...fakeCtx, toolviews, dock, overlay, noticeSource }
}
function t(key, params) {
  if (!params) return key
  return key + ':' + Object.keys(params).sort().map((name) => `${name}=${params[name]}`).join(',')
}

// A real dictionary seat: replaces {placeholders} from the bundled en/zh table.
function dictionaryT(dictionary) {
  return (key, params) =>
    String(dictionary[key] ?? key).replace(/\{(\w+)\}/g, (match, name) =>
      params && params[name] !== undefined ? String(params[name]) : match,
    )
}

// The native row contract: the outer element carries only the two data
// attributes, and every piece of chrome is the primitives DisclosureRow. The
// fake DisclosureRow renders `open && children`, so these assertions also prove
// the curated detail body does not exist while the row is collapsed.
function disclosureRow(layout) {
  return findNode(
    layout,
    (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-primitives-disclosure'),
  )
}

function disclosureSeat(expanded, toggle) {
  return () => ({ expanded, toggle })
}

test('toolview renders the native DisclosureRow and publishes start/result notices', async () => {
  const { react, toolviews, noticeSource } = await components()
  const Card = toolviews.get('tower_inspect')
  let toggles = 0
  const collapsedSeat = disclosureSeat(false, () => {
    toggles += 1
  })

  const startElement = render(react, Card, {
    toolName: 'tower_inspect',
    phase: 'start',
    callId: 'call-1',
    block: { callId: 'call-1', name: 'tower_inspect' },
    t,
    useDisclosure: collapsedSeat,
  })
  assert.deepEqual(Object.keys(startElement.props).sort(), ['data-tower-phase', 'data-tower-toolview'])
  assert.equal(startElement.props['data-tower-toolview'], 'tower_inspect')
  assert.equal(startElement.props['data-tower-phase'], 'start')
  const startRow = disclosureRow(startElement)
  assert.ok(startRow, 'the card must render the primitives DisclosureRow')
  assert.equal(startRow.props['data-open'], 'false')
  assert.equal(startRow.props['data-primitives-running'], 'true', 'a non-result phase must render the native running row')
  assert.equal(startRow.props['data-expandable'], 'false', 'a running row is not expandable')
  assert.equal(startRow.props.role, undefined)
  assert.equal(startRow.props['aria-expanded'], undefined)
  assert.match(textOf(startElement), /tool\.inspect/, 'the title is the localized tool label')
  assert.match(textOf(startElement), /card\.running/)
  assert.ok(
    findNode(startElement, (node) => node.props && node.props['data-primitives-icon'] !== undefined),
    'the icon comes from the primitives icon family, not an asset',
  )
  assert.equal(noticeSource.getSnapshot().tool, 'tower_inspect')
  assert.equal(noticeSource.getSnapshot().running, true)
  assert.equal(toggles, 0)

  const block = {
    kind: 'tool/result',
    callId: 'call-1',
    call: { name: 'tower_inspect' },
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          view: 'status',
          counts: { planned: 0, active: 1, completed: 0 },
          openTasks: 2,
          roster: 1,
          findings: 0,
          revision: 3,
          missions: [{ id: 'M1', status: 'active', tasks: { total: 3, done: 1, open: 2 } }],
        }),
      },
    ],
  }
  const collapsedElement = render(react, Card, {
    toolName: 'tower_inspect',
    phase: 'result',
    callId: 'call-1',
    block,
    t,
    useDisclosure: collapsedSeat,
  })
  assert.equal(collapsedElement.props['data-tower-phase'], 'result')
  const collapsedRow = disclosureRow(collapsedElement)
  assert.equal(collapsedRow.props['data-open'], 'false')
  assert.equal(collapsedRow.props['data-primitives-running'], 'false', 'a settled result clears the native running row')
  assert.equal(collapsedRow.props['data-expandable'], 'true')
  assert.equal(collapsedRow.props.role, 'button', 'expandOnRowClick makes the settled row a button')
  assert.equal(collapsedRow.props['aria-expanded'], false)
  // The collapsed headline is styled with the live appearance font-size
  // variables the native row uses, so it scales with the text-size setting
  // instead of pinning the default 13px/24px.
  const collapsedSummary = findNode(collapsedElement, (node) => node.props && node.props.key === 'headline')
  assert.ok(collapsedSummary, 'the collapsed row must render its one-line summary')
  assert.equal(collapsedSummary.props.style.fontSize, 'var(--dsh-content-font-size-secondary, 13px)')
  assert.equal(collapsedSummary.props.style.lineHeight, 'calc(24px + var(--dsh-content-font-delta, 0px))')
  const collapsedText = textOf(collapsedElement)
  assert.match(collapsedText, /card\.statusHeadline/)
  assert.doesNotMatch(collapsedText, /card\.openTasks/, 'the curated body must not exist while collapsed')
  assert.equal(
    findNode(collapsedElement, (node) => node.props && node.props['data-tower-tone'] !== undefined),
    null,
    'curated rows belong to the expanded body only',
  )
  collapsedRow.props.onClick()
  assert.equal(toggles, 1, 'the row must route its click through the host DisclosureRow seat')

  const openElement = render(react, Card, {
    toolName: 'tower_inspect',
    phase: 'result',
    callId: 'call-1',
    block,
    t,
    useDisclosure: disclosureSeat(true, () => {}),
  })
  const openRow = disclosureRow(openElement)
  assert.equal(openRow.props['data-open'], 'true')
  assert.equal(openRow.props['aria-expanded'], true)
  const openText = textOf(openElement)
  assert.match(openText, /card\.statusHeadline/)
  assert.match(openText, /card\.openTasks/)
  assert.ok(
    findNode(openElement, (node) => node.props && node.props['data-tower-tone'] === 'warn'),
    'the expanded body keeps the curated tone rows',
  )
  const notice = noticeSource.getSnapshot()
  assert.equal(notice.tool, 'tower_inspect')
  assert.equal(notice.running, false)
  assert.equal(notice.ok, true)
})

// M117: the expanded body must be the native generic tool-result surface, not
// a local lookalike. These are the exact `ToolRow.module.css` rules the host
// renders for a generic result (`ioCard`/`ioSection`/`ioLabel`/`ioText`/
// `ioDivider`), in CSS-in-JS form.
const NATIVE_IO = {
  bodyWrap: { display: 'flex', flexDirection: 'column' },
  // #195: the expanded body is a native-like scroll region, not a truncated
  // list; the cap is the host's `bodyScroll` height.
  bodyScroll: { maxHeight: '260px', overflowY: 'auto' },
  card: {
    border: '.5px solid var(--dsw-alias-border-l1)',
    borderRadius: 'var(--dsw-radius-lg)',
    background: 'var(--dsw-alias-markdown-code-block)',
    font: 'var(--dsw-font-markdown-code-block-small)',
    flexDirection: 'column',
    margin: '4px 0 4px 4px',
    display: 'flex',
  },
  section: {
    gridTemplateColumns: 'max-content 1fr',
    alignItems: 'baseline',
    columnGap: '14px',
    maxHeight: '150px',
    padding: '12px 16px',
    display: 'grid',
    overflowY: 'auto',
  },
  label: { color: 'var(--dsw-alias-label-caption)', alignSelf: 'start', position: 'sticky', top: 0 },
  text: {
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    // #195: an unbroken path must wrap inside the scroll region, never widen it.
    overflowWrap: 'anywhere',
    minWidth: 0,
    color: 'var(--dsw-alias-label-secondary)',
  },
  textError: {
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    overflowWrap: 'anywhere',
    minWidth: 0,
    color: 'var(--dsw-alias-state-error-primary)',
  },
  divider: { background: 'var(--dsw-alias-border-l2)', flex: 'none', height: '.5px' },
}

function isIoCard(node) {
  return Boolean(node.props && node.props.style && node.props.style.borderRadius === 'var(--dsw-radius-lg)')
}
function isIoSection(node) {
  return Boolean(node.props && node.props.style && node.props.style.gridTemplateColumns === 'max-content 1fr')
}
function isIoDivider(node) {
  return Boolean(node.props && node.props.style && node.props.style.height === '.5px')
}

// #195/#254/#255: the native ToolRow affordances. A file value is the native
// fileLink (dotted underline, inherited type, no local chrome); inspect is the
// native pill; an image is the native image block. The interactive declarations
// live in the injected tool-card stylesheet because hover/:focus-visible/media
// queries cannot be expressed inline; these helpers read the shipped CSS text
// (comments stripped) so a comment cannot satisfy a clause.
const TOOL_CARD_INSPECT_SELECTOR = '[data-tower-toolview] [data-tower-inspect]'
const TOOL_CARD_HOVER_SELECTOR = '[data-tower-toolview]:hover [data-tower-inspect]'
const TOOL_CARD_FILE_SELECTOR = '[data-tower-toolview] [data-tower-file]'

function stripCssComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

function ruleBody(css, selector) {
  const start = css.indexOf(selector + '{')
  assert.ok(start >= 0, `the injected tool-card stylesheet declares ${selector}`)
  const end = css.indexOf('}', start)
  assert.ok(end > start, `the ${selector} rule is closed`)
  return css.slice(start + selector.length + 1, end)
}

function assertDeclarations(rule, who, declarations) {
  for (const declaration of declarations) {
    assert.ok(rule.includes(declaration), `${who} must declare ${declaration}`)
  }
}

function assertInspectRuleSet(css) {
  const text = stripCssComments(css)
  const base = ruleBody(text, TOOL_CARD_INSPECT_SELECTOR)
  assertDeclarations(base, 'the inspect pill', [
    'display:inline-flex',
    'align-self:flex-start',
    'align-items:center',
    'gap:4px',
    'margin:4px 0 2px 4px',
    'padding:2px 8px',
    'border:0.5px solid var(--dsw-alias-border-l3)',
    'border-radius:999px',
    'background:var(--dsw-alias-bg-base)',
    'color:var(--dsw-alias-label-secondary)',
    'font-size:11px',
    'line-height:16px',
    'cursor:pointer',
    'opacity:0',
    'transition:opacity 100ms ease',
  ])
  assert.ok(
    text.includes(`${TOOL_CARD_INSPECT_SELECTOR}:focus-visible{opacity:1}`),
    'the inspect pill has a focus-visible reveal',
  )
  assert.ok(
    text.includes(`@media (hover: hover){${TOOL_CARD_HOVER_SELECTOR}{opacity:1}}`),
    'the inspect pill has a root-scoped hover reveal',
  )
  assert.ok(
    text.includes(`@media (hover: none){${TOOL_CARD_INSPECT_SELECTOR}{opacity:1}}`),
    'the inspect pill is permanently visible when the pointer cannot hover',
  )
  assert.ok(
    text.includes(
      `@media (hover: hover){${TOOL_CARD_INSPECT_SELECTOR}:hover{background:var(--dsw-alias-interactive-bg-hover-solid);color:var(--dsw-alias-label-primary)}}`,
    ),
    'the inspect pill has the native hover fill',
  )
  assert.ok(
    !/(^|\n)\s*\[data-tower-inspect\]\{/.test(text),
    'the pill base rule is scoped to the tool view, never global',
  )
}

function assertFileTargetRuleSet(css) {
  const text = stripCssComments(css)
  const base = ruleBody(text, TOOL_CARD_FILE_SELECTOR)
  assertDeclarations(base, 'the file target', [
    'padding:0',
    'border:none',
    'background:none',
    'font:inherit',
    'text-align:left',
    'color:var(--dsw-alias-label-secondary)',
    'cursor:pointer',
    'min-width:0',
    'white-space:pre-wrap',
    'overflow-wrap:anywhere',
    'text-decoration:underline dotted',
    'text-decoration-color:currentColor',
    'text-decoration-thickness:1px',
  ])
  assert.ok(
    base.includes('text-underline-offset:3px'),
    'the file target keeps the 3px underline offset (the drifted 2px is a regression)',
  )
  assert.ok(!base.includes('text-underline-offset:2px'), 'the drifted 2px underline offset is corrected')
  assert.ok(
    text.includes(
      `@media (hover: hover){${TOOL_CARD_FILE_SELECTOR}:hover{color:var(--dsw-alias-label-primary);text-decoration:underline}}`,
    ),
    'the file target has a hover colour change and underline',
  )
  assert.ok(
    text.includes(
      `${TOOL_CARD_FILE_SELECTOR}:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));outline-offset:3px}`,
    ),
    'the file target keeps the native focus ring',
  )
  assert.ok(text.includes('outline-offset:3px'), 'the file target keeps the 3px focus offset')
  assert.ok(
    !/(^|\n)\s*\[data-tower-file\]\{/.test(text),
    'the file base rule is scoped to the tool view, never global',
  )
}
const NATIVE_IMAGE = { maxWidth: '100%', maxHeight: '240px', display: 'block', objectFit: 'contain' }
const NATIVE_IMAGE_META = { color: 'var(--dsw-alias-label-tertiary)', overflowWrap: 'anywhere' }

function isFileButton(node) {
  return node.tag === 'button' && Boolean(node.props) && node.props['data-tower-file'] !== undefined
}
function isInspectButton(node) {
  return node.tag === 'button' && Boolean(node.props) && node.props['data-tower-inspect'] === 'true'
}
function isImageNode(node) {
  return node.tag === 'img'
}

// The settled-result props `ToolCall` hands the toolview owner.
function resultProps(toolName, payload, extra) {
  const callId = 'call-' + toolName
  return Object.assign(
    {
      toolName,
      phase: 'result',
      callId,
      block: {
        kind: 'tool/result',
        callId,
        call: { name: toolName },
        content: [{ type: 'text', text: JSON.stringify(payload) }],
      },
      t,
      useDisclosure: disclosureSeat(true, () => {}),
    },
    extra,
  )
}

// Named assertions shared by the positive tests and the mutated-chunk negative
// proof: deleting the wiring must make these exact messages fail.
function assertEveryRow(open, count) {
  assert.equal(findAll(open, isIoSection).length, count, 'every curated row renders — no six-row cut')
}
function assertFileLinks(open, expected) {
  const buttons = findAll(open, isFileButton)
  assert.equal(buttons.length, expected.length, 'every path with an owner openFile is a native file button')
  buttons.forEach((button, index) => {
    assert.equal(button.props.type, 'button', 'a file link is a button, not a span with an onClick')
    assert.equal(
      button.props.style,
      undefined,
      'the interactive file-target declarations come from the injected stylesheet, not inline',
    )
    assert.equal(button.props['data-tower-file'], expected[index].path, 'the button names the repo-relative path')
    assert.equal(button.props.title, expected[index].path, 'the native title is the path')
    assert.equal(button.props['aria-label'], 'card.openFile:path=' + expected[index].path, 'the accessible name is localized')
    assert.equal(textOf(button), expected[index].text, 'the visible value is the payload text, not a rewritten path')
  })
}
function assertInspectAccessory(open) {
  const button = findNode(open, isInspectButton)
  assert.ok(button, 'an owner-supplied inspect callback renders the native inspect accessory')
  assert.equal(button.props.type, 'button')
  assert.equal(button.props['aria-label'], 'card.inspectPayload', 'the inspect button has a localized accessible name')
  assert.equal(button.props.title, 'card.inspectPayload', 'the inspect button has a localized tooltip')
  assert.equal(
    button.props.style,
    undefined,
    'the interactive inspect pill declarations come from the injected stylesheet, not inline',
  )
  assert.match(textOf(button), /tool\.inspect/, 'the visible label is the localized Inspect word')
}
function assertImagePreview(open, name) {
  const image = findNode(open, isImageNode)
  assert.ok(image, 'a declared image result renders through loadImage')
  assert.equal(image.props.alt, name, 'the image carries the declared name as alt text')
}

test('expanded toolview body is the native io-card surface, token for token', async () => {
  const { react, toolviews } = await components()
  const payload = {
    view: 'status',
    counts: { planned: 0, active: 1, completed: 0 },
    openTasks: 2,
    roster: 1,
    findings: 0,
    revision: 3,
    missions: [{ id: 'M1', status: 'active', tasks: { total: 3, done: 1, open: 2 } }],
  }
  const props = {
    toolName: 'tower_inspect',
    phase: 'result',
    callId: 'call-io',
    block: {
      kind: 'tool/result',
      callId: 'call-io',
      call: { name: 'tower_inspect' },
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    },
    t,
    useDisclosure: disclosureSeat(true, () => {}),
  }
  const open = render(react, toolviews.get('tower_inspect'), props)

  // bodyWrap > ioCard, with the native border, code-block background and the
  // `font` shorthand that carries the native type scale.
  const card = findNode(open, isIoCard)
  assert.ok(card, 'the open body must render the native ioCard')
  assert.deepEqual(card.props.style, NATIVE_IO.card, 'ioCard must be the native token set — no local border, background or type')
  const bodyWrap = findNode(open, (node) => {
    if (!node.props || !node.props.style) return false
    const style = node.props.style
    return style.display === 'flex' && style.flexDirection === 'column' && Object.keys(style).length === 2
  })
  assert.ok(bodyWrap, 'the ioCard must sit in the native bodyWrap flex column')
  assert.deepEqual(bodyWrap.props.style, NATIVE_IO.bodyWrap)

  // One ioSection per curated row; each section is exactly the ioLabel caption
  // plus the ioText value, both on their native token sets.
  const sections = findAll(open, isIoSection)
  assert.equal(sections.length, 3, 'one ioSection per curated row')
  assert.deepEqual(sections.map((section) => section.props['data-tower-tone']), ['warn', undefined, undefined])
  for (const section of sections) {
    assert.deepEqual(section.props.style, NATIVE_IO.section, 'ioSection must keep the native grid, gap, padding and scroll box')
    const spans = section.children.filter((child) => child && child.tag === 'span')
    assert.equal(spans.length, 2, 'an ioSection is the ioLabel + ioText pair')
    assert.deepEqual(spans[0].props.style, NATIVE_IO.label, 'the caption takes the ioLabel tokens')
    assert.deepEqual(spans[1].props.style, NATIVE_IO.text, 'the value takes the ioText tokens')
    assert.equal(spans[1].props['data-error'], undefined, 'only error rows are marked')
  }
  assert.match(textOf(sections[0]), /card\.tone\.warn/, 'a toned row is captioned with its localized tone word')
  assert.match(textOf(sections[1]), /card\.detail/, 'a toneless row is captioned with the neutral Details label')

  // Adjacent sections are separated by the native ioDivider, and the card's
  // immediate children alternate section / divider / section.
  const dividers = findAll(open, isIoDivider)
  assert.equal(dividers.length, sections.length - 1, 'adjacent sections are separated by an ioDivider')
  for (const divider of dividers) {
    assert.deepEqual(divider.props.style, NATIVE_IO.divider, 'the divider takes the border-l2 token and native height')
    assert.equal(divider.props['aria-hidden'], true)
  }
  const cardChildren = []
  for (const child of card.children) {
    if (Array.isArray(child)) cardChildren.push(...child)
    else cardChildren.push(child)
  }
  assert.equal(cardChildren.length, sections.length + dividers.length)
  cardChildren.forEach((child, index) => {
    if (index % 2 === 0) assert.ok(isIoSection(child), `card child ${index} must be an ioSection`)
    else assert.ok(isIoDivider(child), `card child ${index} must be an ioDivider`)
  })

  // No hardcoded px type or hex/rgb colour anywhere in the expanded surface:
  // those would ignore the appearance text-size setting and the light/dark
  // theme. Type comes from the ioCard `font` token; colour from --dsw-alias-*.
  const expandedStyles = [bodyWrap.props.style, card.props.style]
  for (const section of sections) {
    expandedStyles.push(section.props.style)
    for (const child of section.children) {
      if (child && child.props && child.props.style) expandedStyles.push(child.props.style)
    }
  }
  for (const divider of dividers) expandedStyles.push(divider.props.style)
  for (const style of expandedStyles) {
    for (const [prop, value] of Object.entries(style)) {
      assert.doesNotMatch(String(value), /#[0-9a-f]{3,8}\b/i, `expanded style ${prop} must not hardcode a hex colour`)
      assert.doesNotMatch(String(value), /^rgba?\(/i, `expanded style ${prop} must not hardcode an rgb colour`)
      if (prop === 'fontSize') {
        assert.doesNotMatch(String(value), /^\d+(\.\d+)?px$/, 'expanded type must come from the native font token, not a px size')
      }
    }
  }

  // An error row marks its value with data-error, so the native
  // `ioText[data-error]` error colour applies.
  const blocked = {
    mission: {
      id: 'M1',
      status: 'blocked',
      tasks: [{ status: 'done' }, { status: 'open' }],
      blockers: ['waiting on base'],
      reviewPolicy: 'required-clean',
    },
  }
  const errorCard = render(react, toolviews.get('tower_mission'), {
    toolName: 'tower_mission',
    phase: 'result',
    callId: 'call-err',
    block: {
      kind: 'tool/result',
      callId: 'call-err',
      call: { name: 'tower_mission' },
      content: [{ type: 'text', text: JSON.stringify(blocked) }],
    },
    t,
    useDisclosure: disclosureSeat(true, () => {}),
  })
  const errorSections = findAll(errorCard, isIoSection)
  const errorSection = errorSections.find((section) => section.props['data-tower-tone'] === 'error')
  assert.ok(errorSection, 'a blocker row must render as an error ioSection')
  const errorSpans = errorSection.children.filter((child) => child && child.tag === 'span')
  assert.deepEqual(errorSpans[0].props.style, NATIVE_IO.label)
  assert.equal(errorSpans[1].props['data-error'], true, 'error rows carry data-error, like the native ioText')
  assert.deepEqual(errorSpans[1].props.style, NATIVE_IO.textError, 'data-error takes the native error colour token')
  assert.match(textOf(errorSection), /card\.tone\.error/)
  assert.equal(findAll(errorCard, isIoCard).length, 1)

  // Collapsed: the fake DisclosureRow renders `open && children`, so the card
  // and every section/divider must be absent.
  const collapsed = render(
    react,
    toolviews.get('tower_inspect'),
    Object.assign({}, props, { useDisclosure: disclosureSeat(false, () => {}) }),
  )
  assert.equal(findAll(collapsed, isIoCard).length, 0, 'the expanded ioCard must not exist while collapsed')
  assert.equal(findAll(collapsed, isIoSection).length, 0, 'no curated section may exist while collapsed')
  assert.equal(findAll(collapsed, isIoDivider).length, 0, 'no divider may exist while collapsed')
})

test('expanded cards render every curated row in the native scroll region, not six (#195)', async () => {
  const { react, toolviews } = await components()
  const files = Array.from({ length: 12 }, (_, index) => 'src/changed-' + index + '.js')
  const open = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps('tower_inspect', { view: 'preflight', ok: true, changedFiles: files }),
  )
  // One changed-files count row plus all twelve paths: thirteen curated rows,
  // so the twelfth path is reachable (the old `slice(0, 6)` hid seven of them).
  assertEveryRow(open, 13)
  const scroll = findNode(
    open,
    (node) => Boolean(node.props && node.props.style && node.props.style.maxHeight === '260px' && node.props.style.overflowY === 'auto'),
  )
  assert.ok(scroll, 'the ioCard sits in the native bodyScroll region')
  assert.deepEqual(scroll.props.style, NATIVE_IO.bodyScroll, 'the scroll cap is the native 260px bodyScroll box')
  assert.ok(findNode(scroll, isIoCard), 'the native ioCard is inside the scroll region, not beside it')
  for (const file of files) assert.ok(textOf(open).includes(file), 'every changed path stays reachable: ' + file)

  let toggled = 0
  const collapsed = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps(
      'tower_inspect',
      { view: 'preflight', ok: true, changedFiles: files },
      { useDisclosure: disclosureSeat(false, () => { toggled += 1 }) },
    ),
  )
  assert.equal(findAll(collapsed, isIoSection).length, 0, 'collapsed rows keep no detail body')
  assert.equal(findAll(collapsed, isIoCard).length, 0, 'collapsed rows keep no ioCard')
  const row = disclosureRow(collapsed)
  assert.ok(row)
  assert.equal(row.props['data-open'], 'false')
  assert.equal(row.props['aria-expanded'], false, 'the primitives row owns aria-expanded while collapsed')
  row.props.onClick()
  assert.equal(toggled, 1, 'the native row click still routes to the disclosure toggle')
})

test('file-like values are native file links only when the owner supplies openFile (#195)', async () => {
  const { react, toolviews } = await components()
  const files = [
    { text: 'src/a.js', path: 'src/a.js' },
    { text: 'src/b.js:12', path: 'src/b.js' },
    { text: 'README.md', path: 'README.md' },
  ]
  const calls = []
  const open = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps(
      'tower_inspect',
      { view: 'preflight', ok: true, changedFiles: files.map((file) => file.text) },
      { openFile: (filePath, options) => calls.push([filePath, options]) },
    ),
  )
  assertFileLinks(open, files)
  const buttons = findAll(open, isFileButton)
  let stopped = 0
  buttons[1].props.onClick({
    stopPropagation() {
      stopped += 1
    },
  })
  assert.equal(stopped, 1, 'opening a file must not also toggle the disclosure row')
  assert.deepEqual(calls, [['src/b.js', { line: 12 }]], 'the native argument shape is (path, { line }?)')
  buttons[0].props.onClick({ stopPropagation() {} })
  assert.deepEqual(calls[1], ['src/a.js', undefined], 'a path without a line passes undefined, like the native row')

  // No owner handler: the same payload stays plain text (no dead affordance).
  const plain = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps('tower_inspect', { view: 'preflight', ok: true, changedFiles: ['src/a.js'] }),
  )
  assert.equal(findAll(plain, isFileButton).length, 0, 'without openFile a path stays plain text')
  const plainValue = findAll(plain, isIoSection)[1].children.filter((child) => child && child.tag === 'span')[1]
  assert.deepEqual(plainValue.props.style, NATIVE_IO.text, 'the plain value keeps the ioText tokens')
  assert.ok(textOf(plain).includes('src/a.js'))

  // The native ToolRow spells the prop `onOpenFile`; the native name is a
  // defensive alias for the slot's documented `openFile`.
  const aliasCalls = []
  const alias = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps(
      'tower_inspect',
      { view: 'preflight', ok: true, changedFiles: ['src/a.js'] },
      { onOpenFile: (filePath) => aliasCalls.push(filePath) },
    ),
  )
  assertFileLinks(alias, [{ path: 'src/a.js', text: 'src/a.js' }])
  findNode(alias, isFileButton).props.onClick({ stopPropagation() {} })
  assert.deepEqual(aliasCalls, ['src/a.js'], 'the native onOpenFile name is accepted as an alias')
})

test('the native inspect accessory is reachable only through the owner callback (#195)', async () => {
  const { react, toolviews } = await components()
  const payload = { view: 'status', counts: { planned: 0, active: 1, completed: 0 }, openTasks: 1, missions: [] }
  let inspected = 0
  const open = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps('tower_inspect', payload, { inspect: () => { inspected += 1 } }),
  )
  assertInspectAccessory(open)
  findNode(open, isInspectButton).props.onClick()
  assert.equal(inspected, 1, 'the accessory calls the owner inspect callback')
  const icon = findNode(
    findNode(open, isInspectButton),
    (node) => node.tag === 'svg' && Boolean(node.props) && node.props['data-primitives-icon'] === 'inspect',
  )
  assert.ok(icon, 'when the primitives namespace exposes the inspect icon the pill uses it')

  const without = render(react, toolviews.get('tower_inspect'), resultProps('tower_inspect', payload))
  assert.equal(findNode(without, isInspectButton), null, 'without inspect no button is rendered (no dead affordance)')

  // A text result has no curated rows, but the owner callback is still a real
  // affordance: the open body is the accessory alone, not an empty card.
  const inspectOnly = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps('tower_inspect', { text: 'plain result' }, { inspect: () => { inspected += 1 } }),
  )
  assertInspectAccessory(inspectOnly)
  assert.equal(findAll(inspectOnly, isIoCard).length, 0, 'inspect alone does not fabricate an ioCard')
  assert.equal(findAll(inspectOnly, isIoSection).length, 0)
})

test('the #254 inspect pill is the native hover/focus-revealed rule set, injected not inline', async () => {
  const bundle = await components()
  const styles = bundle.materialized.get('client.styles.js')
  assertInspectRuleSet(styles.TOOL_CARD_CSS)
  assert.equal(styles.ST.inspectButton, undefined, 'the inline table no longer carries the pill')
  const open = render(
    bundle.react,
    bundle.toolviews.get('tower_inspect'),
    resultProps(
      'tower_inspect',
      { view: 'status', counts: { total: 1, active: 0 }, openTasks: 1 },
      { inspect: () => {} },
    ),
  )
  assertInspectAccessory(open)
  const wrapper = findNode(
    open,
    (node) => Boolean(node.props && node.props['data-tower-toolview'] === 'tower_inspect'),
  )
  assert.ok(wrapper, 'the rendered card root carries the attribute the stylesheet scopes the reveal to')
  const button = findNode(open, isInspectButton)
  assert.equal(
    button.props.style,
    undefined,
    'the pill is styled by the injected rule set, so hover/:focus-visible/media can win',
  )
})

test('the #255 file target carries the native dotted link with the corrected 1px/3px metrics', async () => {
  const bundle = await components()
  const styles = bundle.materialized.get('client.styles.js')
  assertFileTargetRuleSet(styles.TOOL_CARD_CSS)
  assert.equal(styles.ST.fileLink, undefined, 'the inline table no longer carries the file link')
  const open = render(
    bundle.react,
    bundle.toolviews.get('tower_inspect'),
    resultProps(
      'tower_inspect',
      { view: 'preflight', ok: true, changedFiles: ['src/a.js:12'] },
      { openFile: () => {} },
    ),
  )
  const button = findNode(open, isFileButton)
  assert.ok(button, 'the path renders as the native file button')
  assert.equal(
    button.props.style,
    undefined,
    'CSS owns the interactive declarations; the plain ioText metrics are for non-interactive values',
  )
  assert.equal(button.props['data-tower-file'], 'src/a.js', 'the button names the parsed repo-relative path')
})

test('image results preview through the owner loadImage and degrade to text (#195)', async () => {
  const { react, toolviews } = await components()
  const attachment = { attachmentId: 'att-1', mediaType: 'image/png', name: 'shot.png', width: 640, height: 480, bytes: 2048 }
  const block = {
    kind: 'tool/result',
    callId: 'call-image',
    call: { name: 'tower_inspect' },
    content: [
      { type: 'text', text: JSON.stringify({ view: 'status', counts: { total: 1, active: 0 }, missions: [] }) },
      { type: 'image', attachment },
    ],
  }
  const imageProps = {
    toolName: 'tower_inspect',
    phase: 'result',
    callId: 'call-image',
    block,
    t,
    useDisclosure: disclosureSeat(true, () => {}),
  }
  let peekedCalls = 0
  const peekedLoader = (value) => {
    peekedCalls += 1
    return Promise.resolve('blob:async')
  }
  peekedLoader.peek = () => 'blob:peek'
  const open = render(react, toolviews.get('tower_inspect'), Object.assign({}, imageProps, { loadImage: peekedLoader }))
  assertImagePreview(open, 'shot.png')
  const image = findNode(open, isImageNode)
  assert.equal(image.props.src, 'blob:peek', 'a peeked URL paints on the first render, like the native message image')
  assert.deepEqual(image.props.style, NATIVE_IMAGE, 'the preview keeps the native image sizing')
  const meta = findNode(
    open,
    (node) =>
      Boolean(node.props && node.props.style) &&
      node.props.style.color === 'var(--dsw-alias-label-tertiary)' &&
      node.props.style.overflowWrap === 'anywhere',
  )
  assert.ok(meta, 'the image block carries the native meta line')
  assert.deepEqual(meta.props.style, NATIVE_IMAGE_META)
  assert.ok(textOf(open).includes('card.imageMeta:height=480,name=shot.png,width=640'))
  assert.equal(
    findNode(open, (node) => Boolean(node.props && node.props['data-tower-images'] !== undefined)).props['data-tower-images'],
    '1',
  )
  assert.equal(peekedCalls, 0, 'a peeked URL does not await the loader again')
  assert.doesNotMatch(textOf(open), /att-1/, 'the attachment id is never dumped as body text')

  // No peek: the loader is consulted once; while it settles the native meta
  // line carries the localized loading word (never the payload bytes).
  const pendingCalls = []
  const pending = render(
    react,
    toolviews.get('tower_inspect'),
    Object.assign({}, imageProps, {
      loadImage: (value) => {
        pendingCalls.push(value)
        return Promise.resolve('blob:async')
      },
    }),
  )
  assert.equal(pendingCalls.length, 1, 'the loader is called once for a declared image')
  assert.equal(pendingCalls[0], attachment, 'the loader receives the declared attachment, not a URL or base64')
  assert.ok(textOf(pending).includes('card.imageLoading'))
  assert.equal(findAll(pending, isImageNode).length, 0, 'no image element until a URL is available')

  // No loader: a localized warning row instead of an empty hole.
  const degraded = render(react, toolviews.get('tower_inspect'), Object.assign({}, imageProps, { loadImage: undefined }))
  const degradedSections = findAll(degraded, isIoSection)
  assert.equal(degradedSections.length, 1, 'the unavailable-image warning is a curated row')
  assert.ok(textOf(degradedSections[0]).includes('card.imageUnavailable'))
  assert.ok(textOf(degradedSections[0]).includes('card.tone.warn'))
  assert.equal(findAll(degraded, isImageNode).length, 0)

  // A result with no image part never touches the loader.
  let nonImageCalls = 0
  const nonImage = render(
    react,
    toolviews.get('tower_inspect'),
    resultProps(
      'tower_inspect',
      { view: 'status', counts: { total: 1, active: 0 }, openTasks: 1 },
      { loadImage: () => { nonImageCalls += 1; return Promise.resolve('blob:x') } },
    ),
  )
  assert.equal(nonImageCalls, 0, 'the loader is never called for a result that declares no image')
  assert.equal(findNode(nonImage, (node) => Boolean(node.props && node.props['data-tower-images'] !== undefined)), null)
})

test('the #195 affordance wiring is load-bearing (mutated-chunk negative proof)', async () => {
  const files = Array.from({ length: 12 }, (_, index) => 'src/changed-' + index + '.js')
  const attachment = { attachmentId: 'att-2', mediaType: 'image/png', name: 'proof.png', width: 10, height: 10 }
  const imageBlock = {
    kind: 'tool/result',
    callId: 'call-image',
    call: { name: 'tower_inspect' },
    content: [
      { type: 'text', text: JSON.stringify({ view: 'status', counts: { total: 1, active: 0 }, openTasks: 1 }) },
      { type: 'image', attachment },
    ],
  }
  const mutations = [
    {
      chunk: 'client.toolview.js',
      from: 'const rows = showBody ? model.rows.slice() : []',
      to: 'const rows = showBody ? model.rows.slice(0, 6) : []',
      props: resultProps('tower_inspect', { view: 'preflight', ok: true, changedFiles: files }),
      check: (open) => assertEveryRow(open, 13),
      failure: /no six-row cut/,
    },
    {
      chunk: 'client.cards.js',
      from: 'const target = fileTargetOf(row, openFile)',
      to: 'const target = null',
      props: resultProps('tower_inspect', { view: 'preflight', ok: true, changedFiles: ['src/a.js'] }, { openFile: () => {} }),
      check: (open) => assertFileLinks(open, [{ path: 'src/a.js', text: 'src/a.js' }]),
      failure: /native file button/,
    },
    {
      chunk: 'client.toolview.js',
      from: "const inspect = props && typeof props.inspect === 'function' ? props.inspect : null",
      to: 'const inspect = null',
      props: resultProps('tower_inspect', { view: 'status', counts: { total: 1, active: 0 }, openTasks: 1 }, { inspect: () => {} }),
      check: assertInspectAccessory,
      failure: /native inspect accessory/,
    },
    {
      chunk: 'client.toolview.js',
      from: 'const images = running ? [] : imagesOfBlock(props ? props.block : undefined)',
      to: 'const images = []',
      props: {
        toolName: 'tower_inspect',
        phase: 'result',
        callId: 'call-image',
        block: imageBlock,
        t,
        useDisclosure: disclosureSeat(true, () => {}),
        loadImage: Object.assign((value) => Promise.resolve('blob:x'), { peek: () => 'blob:peek' }),
      },
      check: (open) => assertImagePreview(open, 'proof.png'),
      failure: /declared image result renders/,
    },
  ]
  for (const mutation of mutations) {
    const source = fs.readFileSync(path.join(CLIENT_DIR, mutation.chunk), 'utf8')
    assert.ok(source.includes(mutation.from), 'the negative proof anchors on ' + mutation.chunk)
    const { react, toolviews } = await componentsFrom({
      chunkSources: { [mutation.chunk]: source.replace(mutation.from, mutation.to) },
    })
    const open = render(react, toolviews.get('tower_inspect'), mutation.props)
    assert.throws(
      () => mutation.check(open),
      mutation.failure,
      'deleting the ' + mutation.chunk + ' wiring must redden the named assertion',
    )
  }
})

test('toolview cards render review, preflight, merge, roster, complete and blocker shapes', async () => {
  const { react, toolviews } = await components()
  const cases = [
    ['tower_review', { review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings: [{ id: 'F1-1', severity: 'p1', requirement: 'two problems', status: 'open' }], decision: 'fix first', checks: ['tests'] }, round: 2, branchTip: 'abcdef1234567' }],
    ['tower_inspect', { view: 'preflight', ok: false, blockers: [{ code: 'no-review', detail: 'review missing' }], changedFiles: ['a.js'] }],
    ['tower_merge', { ok: true, mergedCommit: 'abcdef1234567', baseTip: '1234567abcdef', warnings: ['slow hook'] }],
    ['tower_inspect', { view: 'roster', roster: [{ name: 'worker-m1', role: 'worker', missionId: 'M1', activity: 'running' }, { name: 'worker-m2', role: 'worker', missionId: 'M2', activity: 'missing', stale: true }], parentStatus: { s1: 'ok' } }],
    ['tower_complete', { mission: { id: 'M1', completionReport: { report: 'done', checks: [{ name: 'npm test', exitCode: 0 }, { name: 'lint', exitCode: 1 }] } }, commits: 2, unread: 0 }],
    ['tower_mission', { mission: { id: 'M1', status: 'blocked', tasks: [{ status: 'done' }, { status: 'open' }], blockers: ['waiting on base'], reviewPolicy: 'required-clean' } }],
    ['tower_spawn', { name: 'worker-m1', role: 'worker', missionId: 'M1', agentId: 'agent-123', worktree: { branch: 'tower/m1' }, created: true }, /card\.spawnLine/],
    ['tower_teardown', { ok: true, dryRun: false, removed: ['M1'], decisions: [{ missionId: 'M1', action: 'remove' }, { missionId: 'M2', action: 'keep', reason: 'live agent' }] }, /card\.teardownLine/],
    ['tower_interrupt', { ok: true, interrupted: true, previousActivity: 'running', entry: { name: 'worker-m1' } }, /card\.interruptYes/],
    ['tower_inspect', { view: 'doctor', ok: false, checks: [{ id: 'git', status: 'pass', detail: 'git version' }, { id: 'hmr', status: 'warn', detail: 'not mounted' }, { id: 'state', status: 'fail', detail: 'missing', action: 'init' }], environmentContract: {} }, /card\.doctorChecks/],
    ['tower_batch', { ok: true, action: 'status', batches: [], summary: { batchId: 'B1', status: 'open', members: [{ id: 'M1' }], checks: [{ missionId: 'M1', name: 'check', ok: true, outcome: 'passed' }], pendingChecks: [], failedChecks: [] } }, /card\.batchLine/],
  ]
  for (const [tool, payload, expectedKey] of cases) {
    const element = render(react, toolviews.get(tool), {
      toolName: tool,
      phase: 'result',
      callId: 'call-' + tool,
      block: { kind: 'tool/result', callId: 'call-' + tool, call: { name: tool }, content: [{ type: 'text', text: JSON.stringify(payload) }] },
      t,
      useDisclosure: disclosureSeat(true, () => {}),
    })
    assert.equal(element.props['data-tower-toolview'], tool)
    assert.deepEqual(Object.keys(element.props).sort(), ['data-tower-phase', 'data-tower-toolview'])
    const row = disclosureRow(element)
    assert.ok(row, `${tool} must render the primitives DisclosureRow`)
    assert.equal(row.props['data-open'], 'true')
    assert.equal(row.props['data-expandable'], 'true')
    assert.ok(textOf(element).length > 0)
    if (expectedKey) assert.match(textOf(element), expectedKey)
  }
})

test('tool cards and the dock expose labelled, localized status instead of raw enums', async () => {
  const { react, toolviews, dock, localeRegistrations } = await components()
  const { en, zh } = localeRegistrations[0].dictionaries
  const dictionaryT = (dictionary) => (key, params) =>
    String(dictionary[key] ?? key).replace(/\{(\w+)\}/g, (match, name) =>
      params && params[name] !== undefined ? String(params[name]) : match,
    )
  const zhT = dictionaryT(zh)
  const reviewPayload = {
    // Legacy record: the card's toned finding row is the pre-#282 prose branch,
    // which is what the assertion below covers; structured rows are tested below.
    review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings: 'p1: two problems' },
    round: 2,
    branchTip: 'abcdef1234567',
  }
  const card = render(react, toolviews.get('tower_review'), {
    toolName: 'tower_review',
    phase: 'result',
    callId: 'call-review',
    block: {
      kind: 'tool/result',
      callId: 'call-review',
      call: { name: 'tower_review' },
      content: [{ type: 'text', text: JSON.stringify(reviewPayload) }],
    },
    t: zhT,
    useDisclosure: disclosureSeat(true, () => {}),
  })
  const text = textOf(card)
  assert.match(text, /2 个阻塞性问题/)
  assert.match(text, /先修复再合并/)
  assert.match(text, /审查/)
  assert.doesNotMatch(text, /p1-2items|fix-then-merge/)
  const toned = findNode(card, (node) => node.props && node.props['data-tower-tone'] === 'warn')
  assert.ok(toned, 'a review finding row must carry its tone as data, not only colour')
  assert.equal(toned.props.style.gridTemplateColumns, 'max-content 1fr', 'the row is a native ioSection')
  assert.match(textOf(toned), /警告/, 'the caption is the localized tone word')
  assert.equal(en['enum.reviewStatus.p1'], '{count} blocking problem(s)')
  assert.equal(en['card.reviewLine'], 'review {status} · merge verdict {merge} · round {round}')

  // An explicit off command lets the dock summary (rather than the chip) show.
  let rawSelector = null
  const useChatSummary = (selector) => {
    rawSelector = selector(chatSnapshot([commandNode('off'), toolResultNode('tower_review', reviewPayload)]))
    return rawSelector
  }
  const summary = render(react, dock, { t: zhT, useChat: useChatSummary })
  assert.equal(summary.props['data-tower-ui'], 'dock', String(rawSelector))
  assert.equal(summary.tag, 'button')
  assert.equal(summary.props.type, 'button')
  assert.equal(summary.props.title, undefined, 'the UA title attribute is gone')
  assert.equal(summary.props['aria-label'], summary.props['data-tooltip-label'])
  assert.match(summary.props['aria-label'], /审查/)
  assert.match(summary.props['aria-label'], /2 个阻塞性问题/)
})

test('structured review findings render one row each with localized labels and open-row warning tone (#326)', async () => {
  const { react, toolviews, localeRegistrations } = await components()
  const { en, zh } = localeRegistrations[0].dictionaries
  const payload = {
    review: {
      status: 'p1-2items',
      mergeVerdict: 'fix-then-merge',
      round: 3,
      findings: [
        { id: 'F7-1', severity: 'p1', file: 'tools/wait.js', line: 146, requirement: 'a first not-initialized read is terminal', status: 'open' },
        { id: 'F7-2', severity: 'p2', file: 'domain/gate.js', requirement: 'the gate names the ids it blocks', status: 'fixed' },
        { id: 'F7-3', severity: 'p3', file: 'docs/adr/0014-structured-review-findings.md', line: 77, requirement: 'the ADR records the rendering', status: 'wontfix', note: 'historical record stays as written' },
        { id: 'F7-4', severity: 'p2', requirement: 'a finding without a file still renders', status: 'open' },
      ],
      checks: ['tests pass'],
      decision: 'fix the open p1',
    },
    round: 3,
    branchTip: 'abcdef1234567',
  }
  const renderReview = (tSeat) =>
    render(react, toolviews.get('tower_review'), {
      toolName: 'tower_review',
      phase: 'result',
      callId: 'call-review',
      block: { kind: 'tool/result', callId: 'call-review', call: { name: 'tower_review' }, content: [{ type: 'text', text: JSON.stringify(payload) }] },
      t: tSeat,
      useDisclosure: disclosureSeat(true, () => {}),
    })
  const findingRowNodes = (card) =>
    findAll(
      card,
      (node) =>
        node.props &&
        Object.prototype.hasOwnProperty.call(node.props, 'data-tower-tone') &&
        /F7-\d/.test(textOf(node)),
    )
  const rows = findingRowNodes(renderReview(dictionaryT(en)))
  assert.equal(rows.length, 4, 'one row per finding, none dropped and none duplicated')
  const [openP1, fixed, wontfix, noFile] = rows
  assert.equal(textOf(openP1), 'warning F7-1 [p1/open] tools/wait.js:146 — a first not-initialized read is terminal')
  assert.equal(openP1.props['data-tower-tone'], 'warn')
  assert.equal(textOf(fixed), 'Details F7-2 [p2/fixed] domain/gate.js — the gate names the ids it blocks')
  assert.equal(fixed.props['data-tower-tone'], undefined, 'fixed findings are ordinary rows, not warnings')
  assert.equal(textOf(wontfix), 'Details F7-3 [p3/wontfix] docs/adr/0014-structured-review-findings.md:77 — the ADR records the rendering · note: historical record stays as written')
  assert.equal(wontfix.props['data-tower-tone'], undefined, 'wontfix findings are ordinary rows, not warnings')
  assert.match(textOf(wontfix), /historical record stays as written/)
  assert.equal(textOf(noFile), 'warning F7-4 [p2/open] a finding without a file still renders')
  assert.equal(noFile.props['data-tower-tone'], 'warn')
  // Each row carries its id, severity, status, location and requirement verbatim.
  rows.forEach((row, index) => {
    const finding = payload.review.findings[index]
    const text = textOf(row)
    assert.ok(text.includes(finding.id), 'row names ' + finding.id)
    assert.ok(text.includes(finding.requirement), 'row carries the requirement for ' + finding.id)
    assert.ok(text.includes('[' + finding.severity + '/' + finding.status + ']'), 'row shows severity/status for ' + finding.id)
    if (finding.file !== undefined) assert.ok(text.includes(finding.file + (finding.line !== undefined ? ':' + finding.line : '')), 'row shows the location for ' + finding.id)
    if (finding.file === undefined) assert.ok(!text.includes(' — '), 'a missing location leaves no dangling separator')
  })
  // Chinese seat: labels go through translate(t, key); payload data stays verbatim.
  const zhRows = findingRowNodes(renderReview(dictionaryT(zh)))
  assert.equal(textOf(zhRows[0]), '警告 F7-1 [p1/待修复] tools/wait.js:146 — a first not-initialized read is terminal')
  assert.equal(textOf(zhRows[1]), '详情 F7-2 [p2/已修复] domain/gate.js — the gate names the ids it blocks')
  assert.equal(textOf(zhRows[2]), '详情 F7-3 [p3/不修复] docs/adr/0014-structured-review-findings.md:77 — the ADR records the rendering · 备注：historical record stays as written')
  assert.equal(textOf(zhRows[3]), '警告 F7-4 [p2/待修复] a finding without a file still renders')
  assert.equal(zhRows[0].props['data-tower-tone'], 'warn')
  assert.equal(zhRows[1].props['data-tower-tone'], undefined)
  assert.equal(en['card.findingRow'], '{id} [{severity}/{status}] {location}{requirement}{note}')
  assert.equal(en['card.findingNote'], ' · note: {note}')
  assert.equal(zh['card.findingNote'], ' · 备注：{note}')
  assert.equal(en['enum.findingStatus.wontfix'], 'wontfix')
  assert.equal(zh['enum.findingStatus.wontfix'], '不修复')
})

test('legacy prose review findings keep the first-line warning row and the none/empty skip (#326)', async () => {
  const { react, toolviews, localeRegistrations } = await components()
  const { zh } = localeRegistrations[0].dictionaries
  const renderFindings = (findings) =>
    render(react, toolviews.get('tower_review'), {
      toolName: 'tower_review',
      phase: 'result',
      callId: 'call-review',
      block: {
        kind: 'tool/result',
        callId: 'call-review',
        call: { name: 'tower_review' },
        content: [{ type: 'text', text: JSON.stringify({ review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings }, round: 2 }) }],
      },
      t: dictionaryT(zh),
      useDisclosure: disclosureSeat(true, () => {}),
    })
  const toneRows = (card) =>
    findAll(card, (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-tower-tone'))
  const legacy = toneRows(renderFindings('p1: two problems\nsecond line must stay hidden'))
  assert.equal(legacy.length, 1, 'legacy prose renders one finding row as before')
  assert.equal(legacy[0].props['data-tower-tone'], 'warn')
  assert.match(textOf(legacy[0]), /警告/)
  assert.ok(textOf(legacy[0]).includes('p1: two problems'))
  assert.ok(!textOf(renderFindings('p1: two problems\nsecond line must stay hidden')).includes('second line must stay hidden'), 'legacy prose still renders only its first line')
  for (const quiet of ['none', ' None ', '', '   \t ']) {
    const card = renderFindings(quiet)
    assert.equal(toneRows(card).length, 0, JSON.stringify(quiet) + ' renders no findings row')
    assert.ok(!textOf(card).toLowerCase().includes('none'), JSON.stringify(quiet) + ' is skipped, never shown')
  }
})

test('malformed or non-array review findings never throw and degrade safely (#326)', async () => {
  const { react, toolviews, localeRegistrations } = await components()
  const { en } = localeRegistrations[0].dictionaries
  const renderFindings = (findings) =>
    render(react, toolviews.get('tower_review'), {
      toolName: 'tower_review',
      phase: 'result',
      callId: 'call-review',
      block: {
        kind: 'tool/result',
        callId: 'call-review',
        call: { name: 'tower_review' },
        content: [{ type: 'text', text: JSON.stringify({ review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings }, round: 2 }) }],
      },
      t: dictionaryT(en),
      useDisclosure: disclosureSeat(true, () => {}),
    })
  const toneRows = (card) =>
    findAll(card, (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-tower-tone'))
  const junk = [null, 42, 'plain prose is not structured', ['F7-1'], true]
  const malformed = [
    junk,
    [{}],
    [{ id: 9, severity: {}, status: null, file: 7, line: '3', requirement: ['x'], note: 4 }],
    [{ id: 'F7-8' }],
    [{ requirement: 'a requirement without an id still degrades visibly' }],
    [{ id: 'F7-9', severity: 'p2', status: 'open', requirement: 'kept despite malformed siblings', file: '', line: 0, note: '   ' }],
  ]
  for (const findings of malformed) {
    assert.doesNotThrow(() => renderFindings(findings), 'findings ' + JSON.stringify(findings) + ' must not throw')
  }
  const kept = renderFindings(malformed[5])
  const keptRows = toneRows(kept).filter((node) => /F7-\d/.test(textOf(node)))
  assert.equal(keptRows.length, 1)
  assert.equal(textOf(keptRows[0]), 'warning F7-9 [p2/open] kept despite malformed siblings')
  assert.equal(keptRows[0].props['data-tower-tone'], 'warn')
  assert.doesNotMatch(textOf(kept), /undefined|NaN|\[object Object\]/, 'malformed fields never leak as text')
  // Degraded objects keep their usable parts with placeholders, never throwing.
  const partial = toneRows(renderFindings(malformed[3].concat(malformed[4]))).map((node) => textOf(node))
  assert.deepEqual(partial, ['Details F7-8 [?/?] ?', 'Details ? [?/?] a requirement without an id still degrades visibly'])
  // Mixed junk plus a valid sibling still renders the valid finding.
  const mixed = toneRows(renderFindings(junk.concat(malformed[5]))).filter((node) => /F7-\d/.test(textOf(node)))
  assert.equal(mixed.length, 1)
  assert.ok(textOf(mixed[0]).includes('F7-9 [p2/open] kept despite malformed siblings'))
  // Non-array shapes are ignored by the structured branch (no crash, no row).
  for (const value of [null, undefined, 7, true, { id: 'F7-3' }]) {
    let card
    assert.doesNotThrow(() => {
      card = renderFindings(value)
    })
    assert.equal(toneRows(card).length, 0, 'non-array findings ' + String(value) + ' render no row')
  }
})

test('toolview stays defensive for errors, plain text, and partial/absent blocks', async () => {
  const { react, toolviews } = await components()
  for (const tool of TOOL_NAMES) {
    const Card = toolviews.get(tool)
    for (const props of [
      { toolName: tool, phase: 'preparing', callId: 'c', block: undefined, t },
      { toolName: tool, phase: 'start', callId: 'c', block: { callId: 'c', name: tool }, t },
      { toolName: tool, phase: 'result', callId: 'c', block: { kind: 'tool/result', callId: 'c', content: [{ type: 'text', text: 'plain text result' }] }, t },
      { toolName: tool, phase: 'result', callId: 'c', block: { kind: 'tool/result', isError: true, error: { name: 'TowerToolError', code: 'invalid-argument' }, content: [] }, t },
      { toolName: tool, phase: 'result', callId: 'c', block: { kind: 'tool/result', callId: 'c', call: { name: tool }, content: [] }, t },
    ]) {
      assert.doesNotThrow(() => render(react, Card, props))
    }
  }
})

test('composer dock keeps the static hint without tower results and marks unknown history explicitly', async () => {
  const { react, dock } = await components()

  const noHook = render(react, dock, { t })
  assert.equal(findNode(noHook, (node) => node.props['data-tower-ui'] === 'dock-hint') !== null, true)
  assert.match(textOf(noHook), /\/tower/)

  const useChatEmpty = (selector) => selector({ legacy: { nodes: [], runningCalls: [] } })
  const empty = render(react, dock, { t, useChat: useChatEmpty })
  assert.match(textOf(empty), /\/tower/)

  const statusPayload = {
    counts: { planned: 1, active: 2, completed: 0 },
    openTasks: 4,
    roster: 2,
    findings: 1,
    revision: 7,
    missions: [],
  }
  const useChatStatus = (selector) =>
    selector({
      legacy: {
        nodes: [
          {
            kind: 'tool/result',
            call: { name: 'tower_inspect' },
            content: [{ type: 'text', text: JSON.stringify(statusPayload) }],
          },
        ],
        runningCalls: [],
      },
    })
  const summary = render(react, dock, { t, useChat: useChatStatus })
  assert.equal(summary.props['data-tower-ui'], 'dock-mode')
  assert.equal(summary.props['data-tower-mode'], 'unknown')
  assert.match(textOf(summary), /dock\.mode\.unknownLabel/)

  const useChatRunning = (selector) => selector({ legacy: { nodes: [], runningCalls: [{ name: 'tower_spawn' }] } })
  const running = render(react, dock, { t, useChat: useChatRunning })
  assert.match(textOf(running), /dock\.running/)
})

test('dock persists last-known mode per session when the history window loses it', async () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  }
  try {
    const first = await components()
    const on = render(first.react, first.dock, {
      t,
      sessionId: 'session-persist',
      useChat: chatUse(chatSnapshot([commandNode('on')])),
    })
    assert.equal(on.props['data-tower-mode'], 'on')

    const second = await components()
    const restored = render(second.react, second.dock, {
      t,
      sessionId: 'session-persist',
      useChat: chatUse(chatSnapshot([])),
    })
    assert.equal(restored.props['data-tower-ui'], 'dock-mode')
    assert.equal(restored.props['data-tower-mode'], 'on')
    assert.match(restored.props['aria-label'], /dock\.mode\.lastKnown/)
    assert.equal(restored.props['data-tooltip-label'], restored.props['aria-label'])
  } finally {
    delete globalThis.localStorage
  }
})

test('dock discards corrupt, foreign and oversized stored snapshots without throwing', async () => {
  const store = new Map()
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value),
    removeItem: (key) => store.delete(key),
  }
  const key = 'dsh-tower:mode:session-corrupt'
  const base = { on: true, denied: null, repo: null, lock: null, lastBy: 'user', lastReason: null, at: Date.now() }
  const cases = [
    ['invalid json', '{not-json'],
    ['scalar json', '42'],
    ['null json', 'null'],
    ['array json', JSON.stringify([base])],
    ['on is not boolean', JSON.stringify({ ...base, on: 'true' })],
    ['at is not a number', JSON.stringify({ ...base, at: 'now' })],
    ['at is negative', JSON.stringify({ ...base, at: -1 })],
    ['at is too far in the future', JSON.stringify({ ...base, at: Date.now() + 60 * 60 * 1000 })],
    ['expired', JSON.stringify({ ...base, at: Date.now() - 8 * 24 * 60 * 60 * 1000 })],
    ['foreign key', JSON.stringify({ ...base, unexpected: true })],
    ['missing key', JSON.stringify({ on: true, at: Date.now() })],
    ['denied is not an array', JSON.stringify({ ...base, denied: 'todo_write' })],
    ['denied holds a non-string', JSON.stringify({ ...base, denied: ['todo_write', 7] })],
    ['denied is too long', JSON.stringify({ ...base, denied: Array.from({ length: 65 }, (_, index) => 'tool-' + index) })],
    ['lock has the wrong shape', JSON.stringify({ ...base, lock: { enabled: true, held: 'yes' } })],
    ['repo is empty', JSON.stringify({ ...base, repo: '' })],
    ['oversized raw value', 'x'.repeat(4097)],
  ]
  try {
    for (const [name, raw] of cases) {
      store.set(key, raw)
      const bundle = await components()
      const element = render(bundle.react, bundle.dock, {
        t,
        sessionId: 'session-corrupt',
        useChat: chatUse(chatSnapshot([])),
      })
      assert.equal(element.props['data-tower-ui'], 'dock-hint', name)
    }

    // A fully valid snapshot with the exact expected fields still restores.
    store.set(key, JSON.stringify({ ...base, denied: ['todo_write'], repo: 'demo', lock: { enabled: true, held: true }, lastReason: 'release' }))
    const bundle = await components()
    const restored = render(bundle.react, bundle.dock, {
      t,
      sessionId: 'session-corrupt',
      useChat: chatUse(chatSnapshot([])),
    })
    assert.equal(restored.props['data-tower-mode'], 'on')
    assert.match(restored.props['aria-label'], /dock\.mode\.repo:repo=demo/)
    assert.match(restored.props['aria-label'], /dock\.mode\.lockHeld/)

    // Oversized snapshots are not written in the first place.
    store.clear()
    const huge = render(bundle.react, bundle.dock, {
      t,
      sessionId: 'session-corrupt',
      useChat: chatUse(chatSnapshot([toolResultNode('tower_mode', { mode: 'on', lastChange: { by: 'user', reason: 'x'.repeat(5000) } })])),
    })
    assert.equal(huge.props['data-tower-mode'], 'on')
    assert.equal(store.size, 0)
  } finally {
    delete globalThis.localStorage
  }
})

test('dock rendering survives localStorage failures', async () => {
  globalThis.localStorage = {
    getItem() {
      throw new Error('storage blocked')
    },
    setItem() {
      throw new Error('storage blocked')
    },
    removeItem() {
      throw new Error('storage blocked')
    },
  }
  try {
    const bundle = await components()
    const on = render(bundle.react, bundle.dock, {
      t,
      sessionId: 'session-throws',
      useChat: chatUse(chatSnapshot([commandNode('on')])),
    })
    assert.equal(on.props['data-tower-mode'], 'on')
    const hint = render(bundle.react, bundle.dock, {
      t,
      sessionId: 'session-throws',
      useChat: chatUse(chatSnapshot([])),
    })
    assert.equal(hint.props['data-tower-ui'], 'dock-hint')
  } finally {
    delete globalThis.localStorage
  }
})

test('overlay strip renders the notice with native toast actions, and auto-dismiss is owned by ctx.effect', async () => {
  const { react, overlay, noticeSource, effects, toolviews } = await components()
  const useTowerNotice = (selector) => selector(noticeSource.getSnapshot())

  const empty = render(react, overlay, { t, useTowerNotice })
  assert.equal(empty, null)

  // A chat-driven toolview start publishes the transient notice the root-scoped
  // overlay injects (the overlay slot itself receives no chat hooks).
  const Card = toolviews.get('tower_spawn')
  render(react, Card, { toolName: 'tower_spawn', phase: 'start', callId: 'call-spawn', block: { callId: 'call-spawn', name: 'tower_spawn' }, t })

  const strip = render(react, overlay, { t, useTowerNotice })
  assert.equal(strip.props['data-tower-ui'], 'status-strip')
  assert.equal(strip.props.role, 'status')
  assert.equal(strip.props['aria-live'], 'polite')
  assert.equal(strip.props['aria-atomic'], 'true')
  assert.equal(strip.props['aria-label'], 'strip.started:tool=tool.spawn')
  assert.equal(strip.props.style.pointerEvents, 'none')
  assert.match(textOf(strip), /strip\.started/)
  const actions = findAll(strip, (node) => Boolean(node.props && node.props['data-tower-action']))
  assert.deepEqual(actions.map((node) => node.props['data-tower-action']), ['copy', 'dismiss'])
  for (const action of actions) {
    assert.equal(action.tag, 'button', 'toast actions are real buttons')
    assert.equal(action.props.type, 'button')
    assert.equal(action.props.style.pointerEvents, 'auto', 'only the action text takes the pointer')
    assert.ok(action.props['aria-label'])
  }
  const card = findNode(strip, (node) => Boolean(node.props && node.props.style && node.props.style.boxShadow !== undefined))
  assert.equal(card.props.style.pointerEvents, 'none', 'the banner surface stays click-through')

  // The auto-dismiss timer lives in the plugin body and its cleanup is
  // registered with ctx.effect; freeing effects must be safe and idempotent.
  assert.ok(effects.some((effect) => effect.label === 'dsh-tower: status strip timer'))
  assert.doesNotThrow(() => freeTimer({ effects }))
})

// ---------------------------------------------------------------------------
// 3b. #196/#197: native toast + StatsPills chrome contracts.
// ---------------------------------------------------------------------------
// The installed shell's Toast.module.css, in CSS-in-JS form: fixed top-center
// at 40px, toast tokens, 14px/22px type, the lv3 shadow, and the native width
// cap. The overlay layer (z-index 20 in the shell layout) owns stacking, so the
// strip itself carries no z-index.
const NATIVE_TOAST_WRAP = {
  position: 'fixed',
  top: '40px',
  left: '50%',
  transform: 'translateX(-50%)',
  width: 'max-content',
  maxWidth: 'min(640px, calc(100vw - 48px))',
  pointerEvents: 'none',
}
const NATIVE_TOAST_CARD = {
  pointerEvents: 'none',
  display: 'flex',
  alignItems: 'center',
  gap: '10px',
  maxWidth: '100%',
  minWidth: 0,
  padding: '12px 16px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-lg)',
  background: 'var(--dsw-alias-toast-bg)',
  color: 'var(--dsw-alias-toast-label)',
  fontSize: '14px',
  lineHeight: '22px',
  boxShadow: 'var(--dsw-shadow-lv3)',
  overflow: 'hidden',
}
// The installed shell's StatsPills.module.css pill + anchor, merged: a
// borderless, transparent inline-flex pill at the appearance caption scale.
const NATIVE_DOCK_PILL = {
  boxSizing: 'border-box',
  display: 'inline-flex',
  alignItems: 'center',
  gap: '6px',
  maxWidth: '100%',
  minWidth: 0,
  padding: '1px 8px',
  border: 'none',
  borderRadius: 'var(--dsw-radius-sm)',
  background: 'transparent',
  color: 'var(--dsw-alias-label-tertiary)',
  font: 'inherit',
  fontVariantNumeric: 'tabular-nums',
  fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)',
  lineHeight: 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))',
  whiteSpace: 'nowrap',
}

function assertNoStackingLevel(style) {
  assert.equal(style.zIndex, undefined, 'the overlay layer owns stacking: no literal z-index')
}

function assertToastGeometry(strip) {
  assertNoStackingLevel(strip.props.style)
  assert.deepEqual(
    strip.props.style,
    NATIVE_TOAST_WRAP,
    'the strip is the native toast geometry: top-center, never over the composer',
  )
  assert.equal(strip.props.style.bottom, undefined, 'the strip must not anchor to the composer')
  const card = findNode(strip, (node) => Boolean(node.props && node.props.style && node.props.style.boxShadow !== undefined))
  assert.ok(card, 'the strip renders the native toast card')
  assertNoStackingLevel(card.props.style)
  assert.deepEqual(card.props.style, NATIVE_TOAST_CARD, 'the card takes the native toast tokens, shadow and 14px/22px type')
}

function assertToastTokens(strip) {
  const card = findNode(
    strip,
    (node) => Boolean(node.props && node.props.style && node.props.style.borderRadius === 'var(--dsw-radius-lg)'),
  )
  assert.ok(card, 'the native toast card exists')
  assert.equal(card.props.style.background, 'var(--dsw-alias-toast-bg)', 'the native toast background token')
  assert.equal(card.props.style.color, 'var(--dsw-alias-toast-label)', 'the native toast label token')
  assert.equal(card.props.style.boxShadow, 'var(--dsw-shadow-lv3)', 'the native toast shadow token')
  assert.equal(card.props.style.fontSize, '14px', 'the native toast type size')
  assert.equal(card.props.style.lineHeight, '22px', 'the native toast line box')
}

// #256 R349: a small CSS cascade model for the injected dock-pill sheet. The
// repo has no DOM/CSS engine dependency, so the tests parse the shipped CSS
// rules, match them against the rendered elements' data attributes and states,
// and apply the normal author cascade: a non-important inline declaration
// out-ranks every stylesheet rule. This is what catches state rules shadowed
// by inline styles and :focus-visible gated on only one member of a comma list.
function splitTopLevelCss(text, delimiter) {
  const parts = []
  let depth = 0
  let quote = null
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote !== null) {
      if (ch === '\\') i += 1
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '(' || ch === '[') depth += 1
    else if (ch === ')' || ch === ']') depth -= 1
    else if (ch === delimiter && depth === 0) {
      parts.push(text.slice(start, i).trim())
      start = i + 1
    }
  }
  parts.push(text.slice(start).trim())
  return parts
}

function splitSelectorParts(selector) {
  const parts = []
  let depth = 0
  let quote = null
  let current = ''
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i]
    if (quote !== null) {
      current += ch
      if (ch === '\\') { current += selector[i + 1] || ''; i += 1 }
      else if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue }
    if (ch === '(' || ch === '[') depth += 1
    else if (ch === ')' || ch === ']') depth -= 1
    if (depth === 0 && /\s/.test(ch)) {
      if (current !== '') { parts.push(current); current = '' }
      continue
    }
    current += ch
  }
  if (current !== '') parts.push(current)
  return parts
}

function parsePillSheet(css) {
  const text = stripCssComments(css)
  const rules = []
  function parse(source, media) {
    let i = 0
    while (i < source.length) {
      while (i < source.length && /\s/.test(source[i])) i += 1
      if (i >= source.length) break
      const start = i
      let depth = 0
      let quote = null
      while (i < source.length) {
        const ch = source[i]
        if (quote !== null) {
          if (ch === '\\') i += 1
          else if (ch === quote) quote = null
        } else if (ch === '"' || ch === "'") quote = ch
        else if (ch === '(' || ch === '[') depth += 1
        else if (ch === ')' || ch === ']') depth -= 1
        else if (ch === '{' && depth === 0) break
        i += 1
      }
      if (i >= source.length) break
      const prelude = source.slice(start, i).trim()
      let level = 1
      let j = i + 1
      while (j < source.length && level > 0) {
        if (source[j] === '{') level += 1
        else if (source[j] === '}') level -= 1
        if (level === 0) break
        j += 1
      }
      const body = source.slice(i + 1, j)
      i = j + 1
      if (prelude.startsWith('@media')) {
        const hoverMedia = /^@media\s*\(\s*hover\s*:\s*hover\s*\)$/.test(prelude)
        parse(body, hoverMedia ? 'hover' : prelude)
      } else if (!prelude.startsWith('@')) {
        const decls = {}
        for (const part of splitTopLevelCss(body, ';')) {
          const colon = part.indexOf(':')
          if (colon > 0) decls[part.slice(0, colon).trim()] = part.slice(colon + 1).trim()
        }
        for (const selector of splitTopLevelCss(prelude, ',')) rules.push({ selector, decls, media })
      }
    }
  }
  parse(text, null)
  return rules
}

function compoundMatches(compound, element, env) {
  const attrs = element.attrs || {}
  let i = 0
  while (i < compound.length) {
    const ch = compound[i]
    if (ch === '*') { i += 1; continue }
    if (ch === '[') {
      let j = i + 1
      let quote = null
      while (j < compound.length) {
        if (quote !== null) {
          if (compound[j] === '\\') j += 1
          else if (compound[j] === quote) quote = null
        } else if (compound[j] === '"' || compound[j] === "'") quote = compound[j]
        else if (compound[j] === ']') break
        j += 1
      }
      const inner = compound.slice(i + 1, j).trim()
      const eq = inner.indexOf('=')
      if (eq === -1) {
        if (!(inner in attrs)) return false
      } else {
        const name = inner.slice(0, eq).trim()
        let value = inner.slice(eq + 1).trim()
        if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value[value.length - 1] === value[0]) value = value.slice(1, -1)
        if (attrs[name] !== value) return false
      }
      i = j + 1
      continue
    }
    if (ch === ':') {
      let j = i + 1
      while (j < compound.length && /[a-zA-Z0-9_-]/.test(compound[j])) j += 1
      const name = compound.slice(i + 1, j)
      if (name === 'is') {
        const open = compound.indexOf('(', j)
        let depth = 0
        let quote = null
        let k = open
        for (; k < compound.length; k += 1) {
          const c = compound[k]
          if (quote !== null) {
            if (c === '\\') k += 1
            else if (c === quote) quote = null
          } else if (c === '"' || c === "'") quote = c
          else if (c === '(') depth += 1
          else if (c === ')') { depth -= 1; if (depth === 0) break }
        }
        const alts = splitTopLevelCss(compound.slice(open + 1, k), ',')
        if (!alts.some((alt) => selectorMatches(alt, element, env))) return false
        i = k + 1
        continue
      }
      if (name === 'hover') {
        if (env.hover === false || !(element.states || []).includes('hover')) return false
        i = j
        continue
      }
      if (name === 'focus-visible') {
        if (!(element.states || []).includes('focus-visible')) return false
        i = j
        continue
      }
      return false
    }
    if (/[a-zA-Z]/.test(ch)) {
      let j = i
      while (j < compound.length && /[a-zA-Z0-9_-]/.test(compound[j])) j += 1
      if (element.tag !== compound.slice(i, j)) return false
      i = j
      continue
    }
    return false
  }
  return true
}

function selectorMatches(selector, element, env) {
  const parts = splitSelectorParts(selector.trim())
  if (parts.length === 0) return false
  if (!compoundMatches(parts[parts.length - 1], element, env)) return false
  let need = parts.length - 2
  const ancestors = element.ancestors || []
  for (let a = ancestors.length - 1; a >= 0 && need >= 0; a -= 1) {
    if (compoundMatches(parts[need], ancestors[a], env)) need -= 1
  }
  return need < 0
}

function addSpecificity(a, b) { return [a[0] + b[0], a[1] + b[1], a[2] + b[2]] }
function compareSpecificity(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] - b[i]
  return 0
}
function selectorSpecificity(selector) {
  let total = [0, 0, 0]
  for (const compound of splitSelectorParts(selector.trim())) {
    let i = 0
    while (i < compound.length) {
      const ch = compound[i]
      if (ch === '[') {
        let j = i + 1
        while (j < compound.length && compound[j] !== ']') j += 1
        total = addSpecificity(total, [0, 1, 0])
        i = j + 1
        continue
      }
      if (ch === ':') {
        let j = i + 1
        while (j < compound.length && /[a-zA-Z0-9_-]/.test(compound[j])) j += 1
        const name = compound.slice(i + 1, j)
        if (name === 'is') {
          const open = compound.indexOf('(', j)
          let depth = 0
          let k = open
          for (; k < compound.length; k += 1) {
            if (compound[k] === '(') depth += 1
            else if (compound[k] === ')') { depth -= 1; if (depth === 0) break }
          }
          let max = [0, 0, 0]
          for (const alt of splitTopLevelCss(compound.slice(open + 1, k), ',')) {
            const spec = selectorSpecificity(alt)
            if (compareSpecificity(spec, max) > 0) max = spec
          }
          total = addSpecificity(total, max)
          i = k + 1
          continue
        }
        total = addSpecificity(total, [0, 1, 0])
        i = j
        continue
      }
      if (/[a-zA-Z]/.test(ch)) {
        let j = i
        while (j < compound.length && /[a-zA-Z0-9_-]/.test(compound[j])) j += 1
        total = addSpecificity(total, [0, 0, 1])
        i = j
        continue
      }
      i += 1
    }
  }
  return total
}

function inlineCssDeclarations(style) {
  const decls = {}
  if (!style || typeof style !== 'object') return decls
  for (const key of Object.keys(style)) {
    if (style[key] === undefined || style[key] === null) continue
    const prop = key.replace(/[A-Z]/g, (letter) => '-' + letter.toLowerCase())
    decls[prop] = String(style[key]).trim()
  }
  return decls
}

function computePillStyle(rules, element, env) {
  const inline = inlineCssDeclarations(element.style)
  const computed = {}
  for (const prop of Object.keys(inline)) computed[prop] = { value: inline[prop], inline: true, spec: [1, 0, 0], order: Infinity }
  rules.forEach((rule, order) => {
    if (rule.media === 'hover' && env.hover === false) return
    if (rule.media !== null && rule.media !== 'hover') return
    if (!selectorMatches(rule.selector, element, env)) return
    const spec = selectorSpecificity(rule.selector)
    for (const prop of Object.keys(rule.decls)) {
      const prev = computed[prop]
      if (prev && prev.inline) continue
      if (prev === undefined || compareSpecificity(spec, prev.spec) > 0 || (compareSpecificity(spec, prev.spec) === 0 && order > prev.order)) {
        computed[prop] = { value: rule.decls[prop], inline: false, spec, order }
      }
    }
  })
  const out = {}
  for (const prop of Object.keys(computed)) out[prop] = computed[prop].value
  return out
}

function assertDockPill(style, what, options = {}) {
  // #256: the interactive controls keep the #197 StatsPills geometry/tokens.
  // With the dock-pill sheet injected the resting background/color are owned by
  // the stylesheet, never inline (R349); without a document the inline table is
  // the fallback so the pill still looks right where the sheet is inert.
  const base = Object.assign({}, style)
  delete base.userSelect
  if (options.sheetOwned === true) {
    assert.equal(style.background, undefined, what + ' leaves resting background to the injected sheet')
    assert.equal(style.color, undefined, what + ' leaves resting color to the injected sheet')
    assert.equal(style.outline, undefined, what + ' leaves the focus ring to the injected sheet')
    const expected = Object.assign({}, NATIVE_DOCK_PILL)
    delete expected.background
    delete expected.color
    assert.deepEqual(base, expected, what + ' takes the native StatsPills pill geometry, token for token')
  } else {
    assert.deepEqual(base, NATIVE_DOCK_PILL, what + ' takes the native StatsPills pill geometry, token for token')
  }
  assert.equal(style.border, 'none', what + ' has no border at rest')
  assert.equal(style.borderRadius, 'var(--dsw-radius-sm)', what + ' uses the native pill radius')
  assert.equal(style.fontSize, 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)')
  assert.equal(style.lineHeight, 'calc(20px + var(--dsh-content-font-delta-secondary, 0px))')
}

function assertPillRuleSet(css) {
  const rules = parsePillSheet(css)
  const ring = 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))'
  const findRule = (selector, media) => rules.find((rule) => rule.selector === selector && rule.media === media)
  const expectRule = (selector, media, declarations, what) => {
    const rule = findRule(selector, media)
    assert.ok(rule, what + ': the sheet declares ' + selector + (media ? ' under ' + media : ''))
    for (const prop of Object.keys(declarations)) {
      assert.equal(rule.decls[prop], declarations[prop], what + ' (' + prop + ')')
    }
    return rule
  }
  const pills = ':is([data-tower-ui="dock-hint"],[data-tower-ui="dock"],[data-tower-ui="dock-mode"])'
  expectRule(pills, null, { cursor: 'pointer', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)' }, 'the three dock pills are interactive and carry the native StatsPills resting surface')
  expectRule('[data-tower-ui="dock-hint"]:hover', 'hover', { background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)' }, 'button.pill hover fill matches the native StatsPills rule')
  expectRule('[data-tower-ui="dock"]:hover', 'hover', { background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)' }, 'button.pill hover fill matches the native StatsPills rule')
  expectRule('[data-tower-ui="dock"][aria-expanded="true"]', null, { background: 'var(--dsw-alias-interactive-bg-hover)', color: 'var(--dsw-alias-label-secondary)' }, 'an expanded dialog pill keeps the native fill')
  expectRule('[data-tower-ui="dock-mode"]:hover', 'hover', { background: 'color-mix(in srgb,var(--dsw-alias-state-business-tertiary),var(--dsw-alias-state-business-primary) 6%)', color: 'var(--dsw-alias-label-secondary)' }, 'the mode chip takes the native PlanChip hover tint')
  const toastActions = '[data-tower-ui="status-strip"] [data-tower-action]'
  expectRule(toastActions, null, { cursor: 'pointer', background: 'none', color: 'var(--dsw-alias-toast-action)' }, 'toast actions are pointer controls with the native Toast resting surface')
  expectRule(toastActions + ':hover', 'hover', { opacity: '.8' }, 'toast actions take the native hover treatment')
  // Every rule that paints an outline must itself be focus-gated. A top-level
  // comma list with a trailing :focus-visible outlines all but the last member.
  const ringRules = rules.filter((rule) => rule.decls.outline !== undefined)
  assert.ok(ringRules.length >= 2, 'the sheet gates the dock-pill and action focus rings separately')
  for (const rule of ringRules) {
    assert.ok(rule.selector.endsWith(':focus-visible'), 'a ring selector must carry :focus-visible itself, not as a top-level list tail: ' + rule.selector)
    assert.equal(rule.decls.outline, ring, 'every ring rule uses the native focus ring')
    assert.equal(rule.decls['outline-offset'], '2px', 'focus ring offset is 2px')
  }
  const withStates = (element, states) => Object.assign({}, element, { states })
  const pillElements = [
    ['the dock hint', { attrs: { 'data-tower-ui': 'dock-hint' } }],
    ['the summary pill', { attrs: { 'data-tower-ui': 'dock', 'aria-expanded': 'false' } }],
    ['the mode chip', { attrs: { 'data-tower-ui': 'dock-mode', 'data-tower-mode': 'on' } }],
    ['the unknown-mode chip', { attrs: { 'data-tower-ui': 'dock-mode', 'data-tower-mode': 'unknown' } }],
  ]
  for (const [what, element] of pillElements) {
    const rest = computePillStyle(rules, withStates(element, []), { hover: true })
    assert.equal(rest.outline, undefined, what + ' is not outlined at rest')
    assert.equal(rest['outline-offset'], undefined, what + ' has no resting outline offset')
    const focused = computePillStyle(rules, withStates(element, ['focus-visible']), { hover: true })
    assert.equal(focused.outline, ring, what + ' has the native focus ring')
    assert.equal(focused['outline-offset'], '2px', what + ' focus ring offset is 2px')
  }
  const actionElements = [
    ['the toast Copy action', { attrs: { 'data-tower-action': 'copy' }, ancestors: [{ attrs: { 'data-tower-ui': 'status-strip' } }] }],
    ['the toast Dismiss action', { attrs: { 'data-tower-action': 'dismiss' }, ancestors: [{ attrs: { 'data-tower-ui': 'status-strip' } }] }],
    ['the dialog action', { attrs: { 'data-tower-dialog-action': 'copy-summary' } }],
  ]
  for (const [what, element] of actionElements) {
    const rest = computePillStyle(rules, withStates(element, []), { hover: true })
    assert.equal(rest.outline, undefined, what + ' is not outlined at rest')
    assert.equal(rest['border-radius'], undefined, what + ' has no resting focus radius')
    const focused = computePillStyle(rules, withStates(element, ['focus-visible']), { hover: true })
    assert.equal(focused.outline, ring, what + ' has the native focus ring')
    assert.equal(focused['outline-offset'], '2px', what + ' focus ring offset is 2px')
    assert.equal(focused['border-radius'], 'var(--dsw-radius-sm)', what + ' takes the native focus radius')
  }
  const glyphRule = (selector, media, display, failure) => {
    const rule = findRule(selector, media)
    assert.ok(rule, failure + ': the sheet declares ' + selector)
    assert.equal(rule.decls.display, display, failure)
  }
  glyphRule('[data-tower-ui="dock-mode"] [data-tower-glyph="active"]', null, 'none', 'the action glyph is hidden at rest')
  glyphRule('[data-tower-ui="dock-mode"]:focus-visible [data-tower-glyph="rest"]', null, 'none', 'keyboard focus swaps the rest glyph')
  glyphRule('[data-tower-ui="dock-mode"]:focus-visible [data-tower-glyph="active"]', null, 'inline-flex', 'keyboard focus shows the action glyph')
  glyphRule('[data-tower-ui="dock-mode"]:hover [data-tower-glyph="rest"]', 'hover', 'none', 'hover swaps the rest glyph')
  glyphRule('[data-tower-ui="dock-mode"]:hover [data-tower-glyph="active"]', 'hover', 'inline-flex', 'hover shows the action glyph')
}

async function withSheetDocument(fn) {
  const tags = []
  const previous = globalThis.document
  globalThis.document = {
    querySelector(selector) {
      return tags.find((tag) => selector.includes(JSON.stringify(tag.dataset.pluginCss))) || null
    },
    createElement(tagName) {
      assert.equal(tagName, 'style', 'the only created element is the module stylesheet')
      return { dataset: {}, textContent: '' }
    },
    head: {
      appendChild(node) { tags.push(node) },
    },
  }
  try {
    return await fn(tags)
  } finally {
    if (previous === undefined) delete globalThis.document
    else globalThis.document = previous
  }
}

// #256 R349: render the real controls with the dock-pill sheet injected and
// compute their resting/hover/expanded/focus declarations through the model
// above, using each rendered button's actual inline style. A reintroduced
// inline background/color (or a misgrouped focus selector) reddens this.
function assertPillCascade(bundle, tags) {
  const { react, dock, overlay, toolviews, noticeSource } = bundle
  const styles = bundle.materialized.get('client.styles.js')
  const pillTag = tags.find((tag) => tag.dataset.pluginCss === styles.PILL_CSS_ID)
  assert.ok(pillTag, 'the dock-pill sheet was injected into the document')
  assert.equal(pillTag.textContent, styles.PILL_CSS, 'the injected tag carries the shipped dock-pill sheet')
  assertPillRuleSet(pillTag.textContent)
  const rules = parsePillSheet(pillTag.textContent)

  const hint = react.rerender(dock, { t })
  const chip = react.rerender(dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  const unknown = react.rerender(dock, { t, useChat: chatUse(chatSnapshot([toolResultNode('tower_inspect', { ok: true, repoRoot: 'C:/repo' })])) })
  const summaryProps = { t, useChat: chatUse(summarySnapshot()) }
  let tree = react.rerender(dock, summaryProps)
  const summaryClosed = summaryButtonUi(tree)
  summaryClosed.props.onClick()
  tree = react.rerender(dock, summaryProps)
  const summaryOpen = summaryButtonUi(tree)
  const dialog = modalNode(tree)
  assert.ok(dialog, 'the summary dialog opens over the injected sheet')
  const dialogAction = findNode(dialog, (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary'))
  assert.ok(dialogAction, 'the dialog offers its native Copy summary action')
  react.rerender(toolviews.get('tower_spawn'), { toolName: 'tower_spawn', phase: 'start', callId: 'call-spawn', block: { callId: 'call-spawn', name: 'tower_spawn' }, t })
  const strip = react.rerender(overlay, { t, useTowerNotice: (selector) => selector(noticeSource.getSnapshot()) })
  const toastCopy = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'copy'))
  const toastDismiss = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'dismiss'))
  assert.ok(toastCopy && toastDismiss, 'the strip renders both native-toast actions')

  // Inline styles must not declare the colors when the sheet is injected: a
  // non-important inline declaration out-ranks every normal author rule.
  for (const [what, node] of [['dock hint', hint], ['mode chip', chip], ['unknown chip', unknown], ['summary pill', summaryClosed], ['open summary pill', summaryOpen]]) {
    assertDockPill(node.props.style, what, { sheetOwned: true })
  }
  for (const [what, node] of [['toast Copy', toastCopy], ['toast Dismiss', toastDismiss]]) {
    assert.equal(node.props.style.background, undefined, what + ' carries no inline background to shadow its resting/hover states')
    assert.equal(node.props.style.color, undefined, what + ' carries no inline color to shadow its resting/hover states')
    assert.equal(node.props.style.outline, undefined, what + ' carries no inline outline to shadow its focus ring')
  }
  assert.equal(dialogAction.props.style, undefined, 'the dialog Copy button is the native Button with no inline style override')

  const attrsOf = (node) => {
    const attrs = {}
    for (const name of ['data-tower-ui', 'data-tower-mode', 'data-tower-action', 'data-tower-dialog-action', 'aria-expanded']) {
      if (node.props[name] !== undefined) attrs[name] = String(node.props[name])
    }
    return attrs
  }
  const stripAncestor = { attrs: { 'data-tower-ui': 'status-strip' } }
  const elements = {
    hint: { attrs: attrsOf(hint), style: hint.props.style },
    mode: { attrs: attrsOf(chip), style: chip.props.style },
    unknown: { attrs: attrsOf(unknown), style: unknown.props.style },
    summary: { attrs: attrsOf(summaryClosed), style: summaryClosed.props.style },
    toastCopy: { attrs: attrsOf(toastCopy), ancestors: [stripAncestor], style: toastCopy.props.style },
    toastDismiss: { attrs: attrsOf(toastDismiss), ancestors: [stripAncestor], style: toastDismiss.props.style },
    dialogCopy: { attrs: attrsOf(dialogAction), style: dialogAction.props.style },
  }
  assert.equal(elements.mode.attrs['data-tower-ui'], 'dock-mode')
  assert.equal(elements.unknown.attrs['data-tower-mode'], 'unknown')
  assert.equal(elements.summary.attrs['aria-expanded'], 'false')
  assert.equal(summaryOpen.props['aria-expanded'], true)
  const computed = (name, states, overrides) => computePillStyle(rules, Object.assign({}, elements[name], overrides || {}, { states }), { hover: true })
  const restFill = 'transparent'
  const restLabel = 'var(--dsw-alias-label-tertiary)'
  const hoverFill = 'var(--dsw-alias-interactive-bg-hover)'
  const secondary = 'var(--dsw-alias-label-secondary)'
  for (const name of ['hint', 'mode', 'unknown', 'summary']) {
    const style = computed(name, [])
    assert.equal(style.background, restFill, name + ' rests on the stylesheet-owned transparent pill fill (inline must not win)')
    assert.equal(style.color, restLabel, name + ' rests on the native tertiary label (inline must not win)')
    assert.equal(style.outline, undefined, name + ' has no resting focus outline')
  }
  for (const name of ['hint', 'summary']) {
    const hovered = computed(name, ['hover'])
    assert.equal(hovered.background, hoverFill, name + ' hover takes the native StatsPills hover fill')
    assert.equal(hovered.color, secondary, name + ' hover steps to the secondary label')
    assert.equal(hovered.outline, undefined, name + ' hover alone never paints the focus ring')
  }
  const tint = 'color-mix(in srgb,var(--dsw-alias-state-business-tertiary),var(--dsw-alias-state-business-primary) 6%)'
  for (const name of ['mode', 'unknown']) {
    const hovered = computed(name, ['hover'])
    assert.equal(hovered.background, tint, name + ' hover takes the native PlanChip tint')
    assert.equal(hovered.color, secondary, name + ' hover steps to the secondary label')
    assert.equal(hovered.outline, undefined, name + ' hover alone never paints the focus ring')
  }
  const expanded = computed('summary', [], { attrs: Object.assign({}, elements.summary.attrs, { 'aria-expanded': 'true' }) })
  assert.equal(expanded.background, hoverFill, 'an expanded summary pill keeps the native expanded fill')
  assert.equal(expanded.color, secondary, 'an expanded summary pill keeps the secondary label')
  assert.equal(expanded.outline, undefined, 'an expanded summary pill is not outlined without keyboard focus')
  const ring = 'var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary))'
  for (const name of ['hint', 'mode', 'unknown', 'summary']) {
    const focused = computed(name, ['focus-visible'])
    assert.equal(focused.outline, ring, name + ' shows the native ring only with :focus-visible')
    assert.equal(focused['outline-offset'], '2px', name + ' focus ring offset is 2px')
  }
  for (const name of ['toastCopy', 'toastDismiss']) {
    const rest = computed(name, [])
    assert.equal(rest.background, 'none', name + ' rests on the native Toast action transparent background')
    assert.equal(rest.color, 'var(--dsw-alias-toast-action)', name + ' rests on the native Toast action color')
    assert.equal(rest.outline, undefined, name + ' has no permanent resting outline')
    assert.equal(rest['border-radius'], undefined, name + ' has no permanent resting focus radius')
    const hovered = computed(name, ['hover'])
    assert.equal(hovered.opacity, '.8', name + ' takes the native hover opacity')
    assert.equal(hovered.outline, undefined, name + ' hover alone never paints the focus ring')
    assert.equal(hovered.background, 'none', name + ' hover keeps its Toast action background')
  }
  const dialogRest = computed('dialogCopy', [])
  assert.equal(dialogRest.outline, undefined, 'the dialog action is not outlined at rest')
  assert.equal(dialogRest['border-radius'], undefined, 'the dialog action has no resting focus radius')
  for (const name of ['toastCopy', 'toastDismiss', 'dialogCopy']) {
    const focused = computed(name, ['focus-visible'])
    assert.equal(focused.outline, ring, name + ' shows the native ring only with :focus-visible')
    assert.equal(focused['outline-offset'], '2px', name + ' focus ring offset is 2px')
    assert.equal(focused['border-radius'], 'var(--dsw-radius-sm)', name + ' takes the native focus radius')
  }
}

function assertStripMotion(css) {
  assert.match(css, /@keyframes dsh-tower-strip-in/, 'the native entry keyframes exist')
  assert.match(css, /\.16s ease-out/, 'the native 160ms entry')
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/, 'the reduced-motion branch exists')
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
  assert.doesNotMatch(reduced, /dsh-tower-strip-in/, 'reduced motion drops the entry animation')
  assert.match(reduced, /dsh-tower-strip-fade/, 'reduced motion keeps only the opacity fade')
}

function publishAndRenderStrip(bundle) {
  const useTowerNotice = (selector) => selector(bundle.noticeSource.getSnapshot())
  const Card = bundle.toolviews.get('tower_spawn')
  render(bundle.react, Card, {
    toolName: 'tower_spawn',
    phase: 'start',
    callId: 'call-spawn',
    block: { callId: 'call-spawn', name: 'tower_spawn' },
    t,
  })
  return render(bundle.react, bundle.overlay, { t, useTowerNotice })
}

test('overlay strip is the native toast surface: top-center, toast tokens, no z-index (#196)', async () => {
  const bundle = await components()
  const strip = publishAndRenderStrip(bundle)
  assert.equal(strip.props['data-tower-ui'], 'status-strip')
  assert.equal(
    strip.props.className,
    bundle.materialized.get('client.styles.js').STRIP_CLASS,
    'the strip opts into the injected motion class',
  )
  assertToastGeometry(strip)
  assertToastTokens(strip)
  assert.equal(strip.props.role, 'status')
  assert.equal(strip.props['aria-live'], 'polite')
  assert.match(textOf(strip), /strip\.started/)
  const overlaySource = fs.readFileSync(path.join(CLIENT_DIR, 'client.overlay.js'), 'utf8')
  const stylesSource = fs.readFileSync(path.join(CLIENT_DIR, 'client.styles.js'), 'utf8')
  assert.doesNotMatch(overlaySource, /zIndex/, 'the overlay chunk declares no stacking level')
  assert.doesNotMatch(stylesSource, /zIndex/, 'the overlay styles declare no literal z-index')
})

test('the strip stylesheet carries the native 160ms entry, fade and reduced-motion branch (#196)', async () => {
  const bundle = await components()
  const styles = bundle.materialized.get('client.styles.js')
  assertStripMotion(styles.STRIP_CSS)
  assert.match(
    styles.STRIP_CSS,
    /dsh-tower-strip-fade 1s ease var\(--dsh-toast-hold, 3s\) forwards/,
    'the native hold-then-fade exit',
  )
  assert.ok(styles.STRIP_CSS.includes('.' + styles.STRIP_CLASS + '{'), 'the rendered class is the animated class')
})

test('all three module stylesheets are injected once and only once per page (#196/#254/#255/#256)', async () => {
  const appended = []
  const tags = []
  globalThis.document = {
    querySelector(selector) {
      return tags.find((tag) => selector.includes(JSON.stringify(tag.dataset.pluginCss))) || null
    },
    createElement(tagName) {
      assert.equal(tagName, 'style', 'the only created element is the module stylesheet')
      return { dataset: {}, textContent: '' }
    },
    head: {
      appendChild(node) {
        appended.push(node)
        tags.push(node)
      },
    },
  }
  try {
    const first = await components()
    const styles = first.materialized.get('client.styles.js')
    assert.equal(appended.length, 3, 'the factory injects exactly one tag per module stylesheet')
    const stripTag = appended[0]
    const cardTag = appended[1]
    const pillTag = appended[2]
    assert.equal(stripTag.dataset.plugin, 'dsh-tower', 'the tag is owned by the root bundle for unload cleanup')
    assert.equal(stripTag.dataset.pluginCss, 'dsh-tower/status-strip.css')
    assert.equal(stripTag.textContent, styles.STRIP_CSS)
    assertStripMotion(stripTag.textContent)
    assert.equal(cardTag.dataset.plugin, 'dsh-tower')
    assert.equal(cardTag.dataset.pluginCss, styles.TOOL_CARD_CSS_ID)
    assert.equal(cardTag.textContent, styles.TOOL_CARD_CSS)
    assertInspectRuleSet(cardTag.textContent)
    assertFileTargetRuleSet(cardTag.textContent)
    assert.equal(pillTag.dataset.plugin, 'dsh-tower')
    assert.equal(pillTag.dataset.pluginCss, styles.PILL_CSS_ID)
    assert.equal(pillTag.dataset.pluginCss, 'dsh-tower/dock-pill.css')
    assert.equal(pillTag.textContent, styles.PILL_CSS)
    assertPillRuleSet(pillTag.textContent)
    await components()
    assert.equal(appended.length, 3, 'the injection is idempotent by data-plugin-css')
  } finally {
    delete globalThis.document
  }
})

test('composer dock states are native StatsPills buttons with Tooltip, dialog and copy wiring (#197/#256)', async () => {
  const bundle = await components()
  const { react, dock, materialized } = bundle
  const styles = materialized.get('client.styles.js')

  const hint = render(react, dock, { t })
  assert.equal(hint.props['data-tower-ui'], 'dock-hint')
  assert.equal(hint.tag, 'button', 'the hint is a real button, keyboard focusable')
  assert.equal(hint.props.type, 'button')
  assert.equal(typeof hint.props.onClick, 'function', 'the hint has an action')
  assert.equal(hint.props.title, undefined, 'no UA title attribute')
  assertDockPill(hint.props.style, 'the hint')
  assert.equal(hint.props['data-primitives-tooltip'], '')
  assert.equal(hint.props['data-tooltip-label'], 'dock.hint.title')
  assert.equal(hint.props['data-tooltip-side'], 'top')
  assert.equal(hint.props['data-tooltip-portal'], 'true')
  assert.equal(hint.props['data-tooltip-delay'], '200')
  assert.equal(hint.props['data-tooltip-open-on-click'], 'true', 'click/tap pins the actionable hint')
  assert.equal(hint.props['data-tooltip-only-when-clipped'], 'false', 'the hint is actionable copy, always shown')
  assert.equal(hint.props['data-tooltip-disabled'], 'false')

  const chip = render(react, dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  assert.equal(chip.props['data-tower-ui'], 'dock-mode')
  assert.equal(chip.tag, 'button', 'the mode chip is a PlanChip-style button')
  assert.equal(chip.props.type, 'button')
  assert.equal(typeof chip.props.onClick, 'function')
  assert.equal(chip.props.title, undefined)
  assertDockPill(chip.props.style, 'the mode chip')
  assert.match(chip.props['data-tooltip-label'], /^dock\.mode\.tooltip/)
  assert.equal(chip.props['data-tooltip-portal'], 'true')
  assert.equal(chip.props['data-tooltip-delay'], '200')
  assert.equal(chip.props['data-tooltip-open-on-click'], 'true')
  const dot = findNode(chip, (node) => Boolean(node.props && node.props['data-tower-glyph'] === 'rest'))
  assert.ok(dot, 'the resting glyph stays the #197 tone dot')
  assert.equal(dot.props.style.width, '6px')
  assert.equal(dot.props.style.borderRadius, '999px')
  assert.equal(textOf(findNode(chip, (node) => Boolean(node.props && node.props['data-tower-glyph'] === 'active'))), '×', 'hover/focus swaps the rest dot for the action glyph')

  const review = {
    review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings: [{ id: 'F1-1', severity: 'p1', requirement: 'two problems', status: 'open' }] },
    round: 2,
    branchTip: 'abcdef1234567',
  }
  const summary = render(react, dock, {
    t,
    useChat: chatUse(chatSnapshot([commandNode('off'), toolResultNode('tower_review', review)])),
  })
  assert.equal(summary.props['data-tower-ui'], 'dock')
  assert.equal(summary.tag, 'button', 'the summary is the DialogPill button')
  assert.equal(summary.props.type, 'button')
  assert.equal(typeof summary.props.onClick, 'function')
  assert.equal(summary.props.title, undefined)
  assert.equal(summary.props['aria-haspopup'], 'dialog')
  assert.equal(summary.props['aria-expanded'], false)
  assertDockPill(summary.props.style, 'the latest-result summary')
  assert.equal(summary.props['data-tooltip-label'], summary.props['aria-label'])
  assert.equal(summary.props['data-tooltip-portal'], 'true')
  assert.equal(summary.props['data-tooltip-delay'], '200')
  assert.equal(summary.props['data-tooltip-only-when-clipped'], 'true', 'the reading tooltip shows only while the pill is clipped')
  assert.equal(summary.props['data-tooltip-open-on-click'], 'false', 'click opens the dialog instead of pinning')
  assert.equal(styles.ST.dockTool.color, 'var(--dsw-alias-label-secondary)')
  assert.equal(styles.ST.dockText.textOverflow, 'ellipsis')
  assert.equal(styles.ST.dockText.minWidth, 0)
})
test('a narrow composer width keeps the dock row on one line (#197)', async () => {
  const bundle = await components()
  const { react, dock, materialized } = bundle
  const styles = materialized.get('client.styles.js')
  const long = 'p1 '.repeat(200)
  const review = {
    review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings: [{ id: 'F1-1', severity: 'p1', requirement: long, status: 'open' }] },
    round: 2,
    branchTip: 'abcdef1234567',
  }
  const summary = render(react, dock, {
    t,
    useChat: chatUse(chatSnapshot([commandNode('off'), toolResultNode('tower_review', review)])),
  })
  assert.equal(summary.props['data-tower-ui'], 'dock')
  // The pill caps at its slot and the only shrinkable child ellipsizes, so the
  // row never wraps or widens the composer.
  assert.equal(summary.props.style.maxWidth, '100%')
  assert.equal(summary.props.style.minWidth, 0)
  assert.equal(summary.props.style.whiteSpace, 'nowrap')
  const text = findAll(summary, (node) => Boolean(node.props && node.props.style === styles.ST.dockText))
  assert.equal(text.length, 1, 'the summary text is the single shrinkable child')
  assert.equal(text[0].props.style.overflow, 'hidden')
  assert.equal(text[0].props.style.textOverflow, 'ellipsis')
  assert.equal(text[0].props.style.minWidth, 0)
  assert.equal(findAll(summary, (node) => node.tag === 'br').length, 0, 'no line break is rendered')
})

test('the #196/#197/#254/#255 native-chrome contract is load-bearing (mutated-chunk negative proof)', async () => {
  const mutations = [
    {
      label: 'toast background token reverted',
      from: "background: 'var(--dsw-alias-toast-bg)',",
      to: "background: 'var(--dsw-alias-bg-overlay)',",
      failure: /native toast background token/,
      check: (strip) => assertToastTokens(strip),
    },
    {
      label: 'literal z-index re-added',
      from: "        pointerEvents: 'none',\n      },\n      stripCard:",
      to: "        pointerEvents: 'none',\n        zIndex: 9100,\n      },\n      stripCard:",
      failure: /no literal z-index/,
      check: (strip) => assertNoStackingLevel(strip.props.style),
    },
    {
      label: 'dock radius reverted to the 999px chip',
      from: "borderRadius: 'var(--dsw-radius-sm)',",
      to: "borderRadius: '999px',",
      failure: /StatsPills pill geometry/,
      check: (strip, bundle) =>
        assertDockPill(
          render(bundle.react, bundle.dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) }).props.style,
          'the mode chip',
        ),
    },
    {
      label: 'native 160ms entry removed',
      from: '{animation:dsh-tower-strip-in .16s ease-out,',
      to: '{animation:dsh-tower-strip-in .2s ease-out,',
      failure: /native 160ms entry/,
      check: (strip, bundle) => assertStripMotion(bundle.materialized.get('client.styles.js').STRIP_CSS),
    },
    {
      label: 'inspect hover reveal selector renamed',
      from: "const TOOL_CARD_HOVER = '[data-tower-toolview]:hover [data-tower-inspect]'",
      to: "const TOOL_CARD_HOVER = '[data-tower-toolview-x]:hover [data-tower-inspect]'",
      failure: /root-scoped hover reveal/,
      check: (strip, bundle) => assertInspectRuleSet(bundle.materialized.get('client.styles.js').TOOL_CARD_CSS),
    },
    {
      label: 'inspect reveal transition slowed',
      from: 'transition:opacity 100ms ease',
      to: 'transition:opacity 250ms ease',
      failure: /transition:opacity 100ms ease/,
      check: (strip, bundle) => assertInspectRuleSet(bundle.materialized.get('client.styles.js').TOOL_CARD_CSS),
    },
    {
      label: 'file underline offset reverted to the drifted 2px',
      from: 'text-underline-offset:3px',
      to: 'text-underline-offset:2px',
      failure: /3px underline offset/,
      check: (strip, bundle) => assertFileTargetRuleSet(bundle.materialized.get('client.styles.js').TOOL_CARD_CSS),
    },
  ]
  const source = fs.readFileSync(path.join(CLIENT_DIR, 'client.styles.js'), 'utf8')
  for (const mutation of mutations) {
    assert.ok(source.includes(mutation.from), 'the negative proof anchors on client.styles.js: ' + mutation.label)
    const bundle = await componentsFrom({
      chunkSources: { 'client.styles.js': source.replace(mutation.from, mutation.to) },
    })
    const strip = publishAndRenderStrip(bundle)
    assert.throws(
      () => mutation.check(strip, bundle),
      mutation.failure,
      'mutating ' + mutation.label + ' must redden the named assertion',
    )
  }
})

// ---------------------------------------------------------------------------
// 3c. #256: native interaction shapes for the dock, mode chip and strip.
// ---------------------------------------------------------------------------
function reviewFixture() {
  return {
    review: { status: 'p1-2items', mergeVerdict: 'fix-then-merge', round: 2, findings: [{ id: 'F1-1', severity: 'p1', requirement: 'two problems', status: 'open' }] },
    round: 2,
    branchTip: 'abcdef1234567',
  }
}
function summarySnapshot() {
  return chatSnapshot([commandNode('off'), toolResultNode('tower_review', reviewFixture())])
}
function modalNode(tree) {
  return findNode(tree, (node) => Boolean(node.props && node.props['data-primitives-dialog'] !== undefined))
}
function summaryButtonUi(tree) {
  return findNode(tree, (node) => Boolean(node.props && node.props['data-tower-ui'] === 'dock'))
}

test('#256 dock hint is a keyboard-reachable button: native Tooltip contract, click copies /tower and announces via toast', async () => {
  const bundle = await components()
  const { react, dock, overlay, noticeSource, clipboardWrites } = bundle
  const hint = render(react, dock, { t })
  assert.equal(hint.tag, 'button', 'the hint is a native button, reachable by Tab and Enter/Space')
  assert.equal(hint.props.type, 'button')
  assert.equal(typeof hint.props.onClick, 'function')
  assert.equal(hint.props.title, undefined, 'no UA title tooltip')
  assert.equal(hint.props['data-primitives-tooltip'], '', 'the reading is the primitives Tooltip')
  assert.equal(hint.props['data-tooltip-side'], 'top')
  assert.equal(hint.props['data-tooltip-portal'], 'true')
  assert.equal(hint.props['data-tooltip-delay'], '200')
  assert.equal(hint.props['data-tooltip-open-on-click'], 'true', 'touch tap / click pins the hint')
  assert.equal(hint.props['data-tooltip-only-when-clipped'], 'false')
  assert.equal(hint.props['data-tooltip-label'], hint.props['aria-label'])

  const copied = await hint.props.onClick()
  assert.equal(copied, true)
  assert.deepEqual(clipboardWrites, ['/tower'], 'the hint action copies the composer command')
  const notice = noticeSource.getSnapshot()
  assert.equal(notice.ok, true)
  assert.equal(notice.textKey, 'strip.copiedCommand')
  assert.deepEqual(notice.params, { command: '/tower' })
  const useTowerNotice = (selector) => selector(noticeSource.getSnapshot())
  const strip = render(react, overlay, { t, useTowerNotice })
  assert.match(textOf(strip), /strip\.copiedCommand/)
  assert.match(textOf(strip), /\/tower/)
})

test('#256 mode chip is a PlanChip-style button: copy /tower off (or /tower when unknown) and report failure honestly', async () => {
  const bundle = await components()
  const { react, dock, overlay, noticeSource, clipboardWrites } = bundle
  const chip = render(react, dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  assert.equal(chip.tag, 'button')
  assert.equal(chip.props.type, 'button')
  assert.equal(typeof chip.props.onClick, 'function')
  assert.equal(chip.props['data-tower-mode'], 'on')
  assert.ok(findNode(chip, (node) => Boolean(node.props && node.props['data-tower-glyph'] === 'rest')), 'rest glyph is the dot')
  assert.equal(textOf(findNode(chip, (node) => Boolean(node.props && node.props['data-tower-glyph'] === 'active'))), '×', 'the pending action glyph is a close mark')
  const copied = await chip.props.onClick()
  assert.equal(copied, true)
  assert.deepEqual(clipboardWrites, ['/tower off'], 'the mode chip copies the leave command, it does not submit or fake an exit')
  assert.equal(noticeSource.getSnapshot().textKey, 'strip.copiedCommand')
  assert.deepEqual(noticeSource.getSnapshot().params, { command: '/tower off' })
  const useTowerNotice = (selector) => selector(noticeSource.getSnapshot())
  const strip = render(react, overlay, { t, useTowerNotice })
  assert.match(textOf(strip), /strip\.copiedCommand/)
  assert.match(textOf(strip), /\/tower off/)

  const unknown = render(react, dock, { t, useChat: chatUse(chatSnapshot([toolResultNode('tower_inspect', { ok: true, repoRoot: 'C:/repo' })])) })
  assert.equal(unknown.tag, 'button')
  assert.equal(unknown.props['data-tower-mode'], 'unknown')
  assert.equal(unknown.props.title, undefined)
  // R349/F280-4: only the on-state chip swaps its glyph; the unknown state keeps
  // the resting idle dot, with the injected hover tint and focus ring but no ×.
  assert.equal(findNode(unknown, (node) => Boolean(node.props && node.props['data-tower-glyph'] !== undefined)), null, 'the unknown state keeps its resting idle dot with no action-glyph slot')
  assert.equal(textOf(unknown).includes('×'), false, 'the unknown state never renders the × action glyph')
  assert.equal(await unknown.props.onClick(), true)
  assert.deepEqual(clipboardWrites, ['/tower off', '/tower'], 'the unknown state copies the check command')
  assert.deepEqual(noticeSource.getSnapshot().params, { command: '/tower' })

  const denied = await componentsFrom({ clipboardOk: false })
  const deniedHint = render(denied.react, denied.dock, { t })
  assert.equal(await deniedHint.props.onClick(), false, 'a refused clipboard write reports failure')
  assert.equal(denied.noticeSource.getSnapshot().ok, false)
  assert.equal(denied.noticeSource.getSnapshot().textKey, 'strip.copyFailed')
  assert.equal(denied.clipboardWrites.length, 1, 'the native clipboard writer was still attempted once')
})

test('#256 summary is a DialogPill-style button: opens the native Modal dialog, copies details, closes and returns focus', async () => {
  const bundle = await interactiveComponentsFrom()
  const { react, dock, overlay, noticeSource, clipboardWrites } = bundle
  const props = { t, useChat: chatUse(summarySnapshot()) }
  let tree = react.rerender(dock, props)
  let button = summaryButtonUi(tree)
  assert.equal(button.tag, 'button')
  assert.equal(button.props['aria-haspopup'], 'dialog')
  assert.equal(button.props['aria-expanded'], false)
  assert.match(button.props['aria-label'], /^tool\.reviewcard\.sepdock\.review:/)
  assert.equal(button.props['data-tooltip-only-when-clipped'], 'true')
  assert.equal(button.props['data-tooltip-open-on-click'], 'false')
  assert.equal(modalNode(tree), null, 'the dialog is closed initially')
  const trigger = { focusCalls: 0, focus() { this.focusCalls += 1 } }
  button.props.ref.current = trigger

  button.props.onClick({ preventDefault() {}, stopPropagation() {} })
  tree = react.rerender(dock, props)
  button = summaryButtonUi(tree)
  assert.equal(button.props['aria-expanded'], true, 'clicking the pill expands it')
  assert.equal(button.props['data-tooltip-disabled'], 'true', 'the open dialog already shows every figure')
  const dialog = modalNode(tree)
  assert.ok(dialog, 'the native Modal renders a dialog only while open')
  assert.equal(dialog.props.role, 'dialog')
  assert.equal(dialog.props['aria-modal'], 'true')
  assert.equal(dialog.props['aria-label'], 'dock.dialog.title')
  const dialogText = textOf(dialog)
  assert.match(dialogText, /dock\.dialog\.title/)
  assert.match(dialogText, /dock\.dialog\.tool/)
  assert.match(dialogText, /tool\.review/)
  assert.match(dialogText, /dock\.dialog\.outcome/)
  assert.match(dialogText, /card\.tone\.error/, 'the review verdict outcome is shown with its localized tone')
  assert.match(dialogText, /dock\.dialog\.summary/)
  assert.match(dialogText, /dock\.review/)
  const copy = findNode(dialog, (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary'))
  assert.ok(copy, 'the dialog offers a real action')
  assert.equal(copy.tag, 'button')
  assert.equal(copy.props['data-primitives-button'], '')
  assert.equal(textOf(copy), 'dock.dialog.copy')
  const copied = await copy.props.onClick()
  assert.equal(copied, true)
  assert.deepEqual(clipboardWrites, [button.props['aria-label']], 'the action copies the full summary reading')
  // R349: feedback must stay readable above the Modal mask. The strip sits in
  // the shell overlay layer (z-index 20) under the native Modal (z-index 1000),
  // so the dialog itself announces the outcome while it remains open.
  assert.equal(noticeSource.getSnapshot(), null, 'no strip toast is published underneath the open Modal')
  tree = react.rerender(dock, props)
  let openDialog = modalNode(tree)
  assert.ok(openDialog, 'the dialog stays open so the copy feedback is readable above its mask')
  let note = findNode(openDialog, (node) => Boolean(node.props && node.props['data-tower-dialog-note'] === 'ok'))
  assert.ok(note, 'successful Copy announces an in-dialog confirmation')
  assert.equal(note.tag, 'p')
  assert.equal(note.props.role, 'status')
  assert.equal(note.props['aria-live'], 'polite')
  assert.equal(note.props['aria-atomic'], 'true')
  assert.equal(textOf(note), 'strip.copiedDetails')
  assert.equal(note.props.style, bundle.materialized.get('client.styles.js').ST.dialogNote)
  assert.equal(note.props.style.color, 'var(--dsw-alias-label-secondary)')

  // Native Modal routes Escape, outside-pointer and its close button to onClose.
  const close = findNode(dialog, (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined))
  assert.ok(close)
  assert.equal(close.props['aria-label'], 'dock.dialog.close')
  assert.equal(typeof close.props.onClick, 'function')
  close.props.onClick()
  tree = react.rerender(dock, props)
  button = summaryButtonUi(tree)
  assert.equal(button.props['aria-expanded'], false, 'closing collapses the trigger')
  assert.equal(modalNode(tree), null, 'the dialog unmounts when closed')
  assert.equal(trigger.focusCalls, 1, 'focus returns to the pill trigger after close')

  // A second open/close cycle still restores focus and resets state.
  button.props.onClick()
  tree = react.rerender(dock, props)
  openDialog = modalNode(tree)
  assert.ok(openDialog)
  assert.equal(findNode(openDialog, (node) => Boolean(node.props && node.props['data-tower-dialog-note'] !== undefined)), null, 'reopening the dialog starts without stale copy feedback')
  findNode(tree, (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined)).props.onClick()
  tree = react.rerender(dock, props)
  assert.equal(modalNode(tree), null)
  assert.equal(summaryButtonUi(tree).props['aria-expanded'], false)
  assert.equal(trigger.focusCalls, 2)
})
test('#256 dialog Copy failure stays readable inside the open dialog with error tone and clears on reopen (R349)', async () => {
  const bundle = await interactiveComponentsFrom({ clipboardOk: false })
  const { react, dock, noticeSource, clipboardWrites } = bundle
  const props = { t, useChat: chatUse(summarySnapshot()) }
  let tree = react.rerender(dock, props)
  const trigger = summaryButtonUi(tree)
  trigger.props.onClick()
  tree = react.rerender(dock, props)
  const copy = findNode(modalNode(tree), (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary'))
  assert.ok(copy, 'the dialog Copy action exists')
  const copied = await copy.props.onClick()
  assert.equal(copied, false, 'a refused clipboard write reports failure')
  assert.deepEqual(clipboardWrites, [trigger.props['aria-label']], 'the native clipboard writer was still attempted once')
  assert.equal(noticeSource.getSnapshot(), null, 'the failure is not published to the strip hidden beneath the Modal')
  tree = react.rerender(dock, props)
  const openDialog = modalNode(tree)
  assert.ok(openDialog, 'the dialog stays open on copy failure so the error is readable')
  const note = findNode(openDialog, (node) => Boolean(node.props && node.props['data-tower-dialog-note'] === 'fail'))
  assert.ok(note, 'failed Copy announces an in-dialog error')
  assert.equal(note.tag, 'p')
  assert.equal(note.props.role, 'status')
  assert.equal(note.props['aria-live'], 'polite')
  assert.equal(textOf(note), 'strip.copyFailed')
  assert.equal(note.props.style.color, 'var(--dsw-alias-state-error-primary)', 'the failure feedback uses the error tone')
  // Close clears the error; reopening starts clean instead of showing stale feedback.
  findNode(openDialog, (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined)).props.onClick()
  tree = react.rerender(dock, props)
  assert.equal(modalNode(tree), null)
  summaryButtonUi(tree).props.onClick()
  tree = react.rerender(dock, props)
  const reopened = modalNode(tree)
  assert.ok(reopened)
  assert.equal(findNode(reopened, (node) => Boolean(node.props && node.props['data-tower-dialog-note'] !== undefined)), null, 'reopening clears the failed copy feedback')
})


test('#256 status strip actions fire: Copy republishes a localized confirmation, Dismiss clears the notice, failure is reported', async () => {
  const bundle = await interactiveComponentsFrom()
  const { react, overlay, noticeSource, clipboardWrites } = bundle
  const startProps = { toolName: 'tower_spawn', phase: 'start', callId: 'call-spawn', block: { callId: 'call-spawn', name: 'tower_spawn' }, t }
  react.rerender(bundle.toolviews.get('tower_spawn'), startProps)
  const useTowerNotice = (selector) => selector(noticeSource.getSnapshot())
  let strip = react.rerender(overlay, { t, useTowerNotice })
  assert.ok(strip)
  const copy = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'copy'))
  assert.ok(copy)
  const copied = await copy.props.onClick()
  assert.equal(copied, true)
  assert.deepEqual(clipboardWrites, ['strip.started:tool=tool.spawn'], 'Copy puts the rendered notice text on the clipboard')
  assert.equal(noticeSource.getSnapshot().ok, true)
  assert.equal(noticeSource.getSnapshot().textKey, 'strip.copiedNotice')
  strip = react.rerender(overlay, { t, useTowerNotice })
  assert.match(textOf(strip), /strip\.copiedNotice/)
  assert.doesNotMatch(textOf(strip), /strip\.started/)
  const dismiss = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'dismiss'))
  assert.ok(dismiss)
  dismiss.props.onClick()
  strip = react.rerender(overlay, { t, useTowerNotice })
  assert.equal(strip, null, 'Dismiss clears the notice immediately instead of waiting for the timer')
  assert.equal(noticeSource.getSnapshot(), null)

  const denied = await interactiveComponentsFrom({ clipboardOk: false })
  denied.react.rerender(denied.toolviews.get('tower_spawn'), startProps)
  const deniedStrip = denied.react.rerender(denied.overlay, { t, useTowerNotice: (selector) => selector(denied.noticeSource.getSnapshot()) })
  const deniedCopy = findNode(deniedStrip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'copy'))
  assert.equal(await deniedCopy.props.onClick(), false)
  assert.equal(denied.noticeSource.getSnapshot().ok, false)
  assert.equal(denied.noticeSource.getSnapshot().textKey, 'strip.copyFailed')
  const failedStrip = denied.react.rerender(denied.overlay, { t, useTowerNotice: (selector) => selector(denied.noticeSource.getSnapshot()) })
  assert.match(textOf(failedStrip), /strip\.copyFailed/)
  const dot = findNode(failedStrip, (node) => Boolean(node.props && node.props.style && node.props.style.borderRadius === '999px'))
  assert.equal(dot.props.style.background, 'var(--dsw-alias-state-error-primary)', 'a failed copy is announced with the error tone')
})

test('#256 the new interaction copy is localized through the locale dictionaries in en and zh', async () => {
  for (const lang of ['en', 'zh']) {
    const bundle = await interactiveComponentsFrom()
    const { en, zh } = bundle.localeRegistrations[0].dictionaries
    const dictionary = lang === 'en' ? en : zh
    const seat = dictionaryT(dictionary)
    const { react, dock, overlay, noticeSource } = bundle
    for (const key of ['dock.hint.title', 'dock.mode.tooltip', 'dock.mode.unknownTooltip', 'dock.dialog.title', 'dock.dialog.tool', 'dock.dialog.outcome', 'dock.dialog.summary', 'dock.dialog.copy', 'dock.dialog.close', 'strip.copy', 'strip.dismiss', 'strip.copiedCommand', 'strip.copiedDetails', 'strip.copiedNotice', 'strip.copyFailed']) {
      assert.equal(typeof dictionary[key], 'string', `${lang} must carry ${key}`)
      assert.ok(dictionary[key].trim() !== '', `${lang} ${key} must not be empty`)
    }
    const hint = react.rerender(dock, { t: seat })
    assert.equal(hint.props['aria-label'], dictionary['dock.hint.title'], `${lang} hint accessible name`)
    assert.equal(hint.props['data-tooltip-label'], dictionary['dock.hint.title'], `${lang} hint tooltip copy`)
    const chip = react.rerender(dock, { t: seat, useChat: chatUse(chatSnapshot([commandNode('on')])) })
    assert.ok(chip.props['aria-label'].startsWith(dictionary['dock.mode.tooltip']), `${lang} mode tooltip is localized`)
    assert.ok(textOf(chip).includes(dictionary['dock.mode.onLabel']), `${lang} mode label is localized`)
    const props = { t: seat, useChat: chatUse(summarySnapshot()) }
    let tree = react.rerender(dock, props)
    summaryButtonUi(tree).props.onClick()
    tree = react.rerender(dock, props)
    const dialog = modalNode(tree)
    assert.ok(dialog, `${lang} dialog opens`)
    assert.equal(dialog.props['aria-label'], dictionary['dock.dialog.title'])
    const dialogText = textOf(dialog)
    assert.ok(dialogText.includes(dictionary['dock.dialog.tool']), `${lang} tool row label`)
    assert.ok(dialogText.includes(dictionary['dock.dialog.outcome']), `${lang} outcome row label`)
    assert.ok(dialogText.includes(dictionary['dock.dialog.summary']), `${lang} summary row label`)
    assert.ok(dialogText.includes(dictionary['tool.review']), `${lang} localized tool label`)
    assert.ok(dialogText.includes(dictionary['card.tone.error']), `${lang} localized outcome`)
    const copyButton = findNode(dialog, (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary'))
    assert.equal(textOf(copyButton), dictionary['dock.dialog.copy'], `${lang} dialog action label`)
    const close = findNode(dialog, (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined))
    assert.equal(close.props['aria-label'], dictionary['dock.dialog.close'], `${lang} dialog close label`)
    const copied = await copyButton.props.onClick()
    assert.equal(copied, true)
    // R349: the copied confirmation is announced inside the open dialog.
    tree = react.rerender(dock, props)
    const note = findNode(modalNode(tree), (node) => Boolean(node.props && node.props['data-tower-dialog-note'] === 'ok'))
    assert.ok(note, `${lang} dialog shows the copied confirmation while open`)
    assert.ok(textOf(note).includes(dictionary['strip.copiedDetails']), `${lang} copied confirmation is localized`)
    // Publish a real toast for the overlay actions (the dialog keeps its own feedback).
    await hint.props.onClick()
    const useTowerNotice = (selector) => selector(noticeSource.getSnapshot())
    let strip = react.rerender(overlay, { t: seat, useTowerNotice })
    assert.ok(strip, `${lang} toast renders after the hint copies its command`)
    assert.ok(textOf(strip).includes('/tower'), `${lang} command-copied toast is localized`)
    const copyAction = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'copy'))
    const dismissAction = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'dismiss'))
    assert.equal(textOf(copyAction), dictionary['strip.copy'], `${lang} toast copy action label`)
    assert.equal(textOf(dismissAction), dictionary['strip.dismiss'], `${lang} toast dismiss action label`)
    await copyAction.props.onClick()
    strip = react.rerender(overlay, { t: seat, useTowerNotice })
    assert.ok(textOf(strip).includes(dictionary['strip.copiedNotice']), `${lang} notice-copied confirmation is localized`)
    findNode(modalNode(tree), (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined)).props.onClick()
    tree = react.rerender(dock, props)
    assert.equal(modalNode(tree), null)
  }
})
test('#256 the interaction wiring is load-bearing (mutated-chunk negative proof)', async () => {
  const sources = {
    'client.dock.js': fs.readFileSync(path.join(CLIENT_DIR, 'client.dock.js'), 'utf8'),
    'client.overlay.js': fs.readFileSync(path.join(CLIENT_DIR, 'client.overlay.js'), 'utf8'),
    'client.styles.js': fs.readFileSync(path.join(CLIENT_DIR, 'client.styles.js'), 'utf8'),
  }
  async function publishStart(bundle) {
    bundle.react.rerender(bundle.toolviews.get('tower_spawn'), {
      toolName: 'tower_spawn', phase: 'start', callId: 'call-spawn', block: { callId: 'call-spawn', name: 'tower_spawn' }, t,
    })
  }
  const useTowerNoticeOf = (bundle) => (selector) => selector(bundle.noticeSource.getSnapshot())
  const closeControl = (tree) => findNode(tree, (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined))
  const mutations = [
    {
      chunk: 'client.dock.js', label: 'hint click action removed',
      from: "onClick: function () { return copyCommand('/tower') }", to: 'onClick: undefined',
      failure: /hint action/,
      check: async ({ react, dock }) => {
        const hint = react.rerender(dock, { t })
        assert.equal(typeof hint.props.onClick, 'function', 'the hint action must be a click handler')
      },
    },
    {
      chunk: 'client.dock.js', label: 'hint Tooltip openOnClick pin removed',
      from: 'return withTooltip(label, button, { openOnClick: true })', to: 'return withTooltip(label, button, { openOnClick: false })',
      failure: /pin the hint/,
      check: async ({ react, dock }) => {
        const hint = react.rerender(dock, { t })
        assert.equal(hint.props['data-tooltip-open-on-click'], 'true', 'touch tap / click must pin the hint')
      },
    },
    {
      chunk: 'client.dock.js', label: 'Tooltip body portal removed',
      from: "const TOOLTIP_BASE = { side: 'top', portal: true, delayMs: 200 }", to: "const TOOLTIP_BASE = { side: 'top', portal: false, delayMs: 200 }",
      failure: /body-portal/,
      check: async ({ react, dock }) => {
        const hint = react.rerender(dock, { t })
        assert.equal(hint.props['data-tooltip-portal'], 'true', 'the native reading tooltip must body-portal')
      },
    },
    {
      chunk: 'client.dock.js', label: 'mode chip click handler stubbed',
      from: 'return copyCommand(config.command)', to: 'return undefined',
      failure: /copy the leave command/,
      check: async ({ react, dock, clipboardWrites }) => {
        const chip = react.rerender(dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
        const result = await chip.props.onClick()
        assert.equal(result, true, 'the mode chip must copy the leave command')
        assert.deepEqual(clipboardWrites, ['/tower off'])
      },
    },
    {
      chunk: 'client.dock.js', label: 'summary aria-haspopup removed',
      from: "'aria-haspopup': Modal === null ? undefined : 'dialog',", to: "'aria-haspopup': undefined,",
      failure: /announces its dialog/,
      check: async ({ react, dock }) => {
        const tree = react.rerender(dock, { t, useChat: chatUse(summarySnapshot()) })
        assert.equal(summaryButtonUi(tree).props['aria-haspopup'], 'dialog', 'the summary pill announces its dialog')
      },
    },
    {
      chunk: 'client.dock.js', label: 'summary aria-expanded removed',
      from: "'aria-expanded': Modal === null ? undefined : open,", to: "'aria-expanded': undefined,",
      failure: /exposes aria-expanded/,
      check: async ({ react, dock }) => {
        const tree = react.rerender(dock, { t, useChat: chatUse(summarySnapshot()) })
        assert.equal(summaryButtonUi(tree).props['aria-expanded'], false, 'the summary pill exposes aria-expanded')
      },
    },
    {
      chunk: 'client.dock.js', label: 'summary open handler neutered',
      from: 'setOpen(!open)', to: 'setOpen(false)',
      failure: /clicking the summary pill must open its dialog/,
      check: async ({ react, dock }) => {
        const props = { t, useChat: chatUse(summarySnapshot()) }
        let tree = react.rerender(dock, props)
        summaryButtonUi(tree).props.onClick()
        tree = react.rerender(dock, props)
        assert.ok(modalNode(tree), 'clicking the summary pill must open its dialog')
      },
    },
    {
      chunk: 'client.dock.js', label: 'dialog close focus return removed',
      from: "if (trigger && typeof trigger.focus === 'function') trigger.focus()", to: '/* focus return removed */',
      failure: /return focus to the trigger/,
      check: async ({ react, dock }) => {
        const props = { t, useChat: chatUse(summarySnapshot()) }
        let tree = react.rerender(dock, props)
        const button = summaryButtonUi(tree)
        const trigger = { focusCalls: 0, focus() { this.focusCalls += 1 } }
        button.props.ref.current = trigger
        button.props.onClick()
        tree = react.rerender(dock, props)
        closeControl(tree).props.onClick()
        tree = react.rerender(dock, props)
        assert.equal(trigger.focusCalls, 1, 'closing the dialog must return focus to the trigger')
      },
    },
    {
      chunk: 'client.dock.js', label: 'dialog copy in-dialog feedback removed',
      from: "setNote(ok === true ? 'ok' : 'fail')", to: 'void 0',
      failure: /in-dialog copy confirmation/,
      check: async ({ react, dock }) => {
        const props = { t, useChat: chatUse(summarySnapshot()) }
        let tree = react.rerender(dock, props)
        summaryButtonUi(tree).props.onClick()
        tree = react.rerender(dock, props)
        await findNode(tree, (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary')).props.onClick()
        tree = react.rerender(dock, props)
        const dialog = modalNode(tree)
        assert.ok(dialog, 'the dialog remains open with feedback')
        assert.ok(findNode(dialog, (node) => Boolean(node.props && node.props['data-tower-dialog-note'] === 'ok')), 'the copy action must show an in-dialog copy confirmation')
      },
    },
    {
      chunk: 'client.dock.js', label: 'dialog copy failure error tone removed',
      from: "style: note === 'fail' ? ST.dialogNoteError : ST.dialogNote }", to: 'style: ST.dialogNote }',
      options: { clipboardOk: false },
      failure: /error tone/,
      check: async ({ react, dock }) => {
        const props = { t, useChat: chatUse(summarySnapshot()) }
        let tree = react.rerender(dock, props)
        summaryButtonUi(tree).props.onClick()
        tree = react.rerender(dock, props)
        await findNode(tree, (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary')).props.onClick()
        tree = react.rerender(dock, props)
        const note = findNode(modalNode(tree), (node) => Boolean(node.props && node.props['data-tower-dialog-note'] === 'fail'))
        assert.ok(note, 'the failed copy shows an in-dialog error')
        assert.equal(note.props.style.color, 'var(--dsw-alias-state-error-primary)', 'failure feedback must keep the error tone')
      },
    },
    {
      chunk: 'client.dock.js', label: 'dialog close does not reset copy feedback',
      from: "          setOpen(false)\n          setNote(null)\n          const trigger = triggerRef.current", to: "          setOpen(false)\n          const trigger = triggerRef.current",
      failure: /stale copy feedback/,
      check: async ({ react, dock }) => {
        const props = { t, useChat: chatUse(summarySnapshot()) }
        let tree = react.rerender(dock, props)
        summaryButtonUi(tree).props.onClick()
        tree = react.rerender(dock, props)
        await findNode(tree, (node) => Boolean(node.props && node.props['data-tower-dialog-action'] === 'copy-summary')).props.onClick()
        tree = react.rerender(dock, props)
        findNode(tree, (node) => Boolean(node.props && node.props['data-primitives-modal-close'] !== undefined)).props.onClick()
        tree = react.rerender(dock, props)
        summaryButtonUi(tree).props.onClick()
        tree = react.rerender(dock, props)
        const reopened = modalNode(tree)
        assert.ok(reopened, 'the dialog reopens')
        assert.equal(findNode(reopened, (node) => Boolean(node.props && node.props['data-tower-dialog-note'] !== undefined)), null, 'reopening the dialog must not show stale copy feedback')
      },
    },
    {
      chunk: 'client.overlay.js', label: 'toast Dismiss handler neutered',
      from: "action('dismiss', translate(t, 'strip.dismiss'), function () { setNotice(null) })", to: "action('dismiss', translate(t, 'strip.dismiss'), function () {})",
      failure: /Dismiss clears the notice/,
      check: async (bundle) => {
        await publishStart(bundle)
        let strip = bundle.react.rerender(bundle.overlay, { t, useTowerNotice: useTowerNoticeOf(bundle) })
        findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'dismiss')).props.onClick()
        strip = bundle.react.rerender(bundle.overlay, { t, useTowerNotice: useTowerNoticeOf(bundle) })
        assert.equal(strip, null, 'Dismiss clears the notice immediately')
      },
    },
    {
      chunk: 'client.overlay.js', label: 'toast Copy handler neutered',
      from: "action('copy', translate(t, 'strip.copy'), copyNotice)", to: "action('copy', translate(t, 'strip.copy'), function () {})",
      failure: /Copy puts the notice/,
      check: async (bundle) => {
        await publishStart(bundle)
        const strip = bundle.react.rerender(bundle.overlay, { t, useTowerNotice: useTowerNoticeOf(bundle) })
        const copy = findNode(strip, (node) => Boolean(node.props && node.props['data-tower-action'] === 'copy'))
        const result = await copy.props.onClick()
        assert.equal(result, true, 'Copy puts the notice text on the clipboard and reports success')
        assert.deepEqual(bundle.clipboardWrites, ['strip.started:tool=tool.spawn'])
      },
    },
    {
      chunk: 'client.overlay.js', label: 'toast localized textKey branch removed',
      from: "const text = typeof notice.textKey === 'string'", to: "const text = false && typeof notice.textKey === 'string'",
      failure: /localized textKey/,
      check: async (bundle) => {
        const hint = bundle.react.rerender(bundle.dock, { t })
        await hint.props.onClick()
        const strip = bundle.react.rerender(bundle.overlay, { t, useTowerNotice: useTowerNoticeOf(bundle) })
        assert.match(textOf(strip), /strip\.copiedCommand/, 'the toast renders the localized textKey notice')
      },
    },
    {
      chunk: 'client.styles.js', label: 'StatsPills button hover fill reverted',
      from: "{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}}", to: "{background:transparent;color:var(--dsw-alias-label-secondary)}}",
      failure: /StatsPills rule/,
      check: async (bundle) => assertPillRuleSet(bundle.materialized.get('client.styles.js').PILL_CSS),
    },
    {
      chunk: 'client.styles.js', label: 'PlanChip hover tint removed',
      from: "'@media (hover: hover){[data-tower-ui=\"dock-mode\"]:hover{background:color-mix(in srgb,var(--dsw-alias-state-business-tertiary),var(--dsw-alias-state-business-primary) 6%);color:var(--dsw-alias-label-secondary)}}',", to: "'',",
      failure: /PlanChip hover tint/,
      check: async (bundle) => assertPillRuleSet(bundle.materialized.get('client.styles.js').PILL_CSS),
    },
    {
      chunk: 'client.styles.js', label: 'focus ring offset reverted',
      from: "outline-offset:2px'", to: "outline-offset:0px'",
      failure: /focus ring/,
      check: async (bundle) => assertPillRuleSet(bundle.materialized.get('client.styles.js').PILL_CSS),
    },
    {
      chunk: 'client.styles.js', label: 'mode chip hover glyph swap removed',
      from: "'@media (hover: hover){[data-tower-ui=\"dock-mode\"]:hover [data-tower-glyph=\"active\"]{display:inline-flex}}',", to: "'',",
      failure: /hover shows the action glyph/,
      check: async (bundle) => assertPillRuleSet(bundle.materialized.get('client.styles.js').PILL_CSS),
    },
    {
      chunk: 'client.styles.js', label: 'mode chip focus glyph swap removed',
      from: "'[data-tower-ui=\"dock-mode\"]:focus-visible [data-tower-glyph=\"active\"]{display:inline-flex}',", to: "'',",
      failure: /keyboard focus shows the action glyph/,
      check: async (bundle) => assertPillRuleSet(bundle.materialized.get('client.styles.js').PILL_CSS),
    },
  ]
  for (const mutation of mutations) {
    const source = sources[mutation.chunk]
    assert.ok(source.includes(mutation.from), 'the negative proof anchors on ' + mutation.chunk + ': ' + mutation.label)
    const bundle = await interactiveComponentsFrom(Object.assign({}, mutation.options || {}, {
      chunkSources: { [mutation.chunk]: source.replace(mutation.from, mutation.to) },
    }))
    await assert.rejects(async () => mutation.check(bundle), mutation.failure, 'mutating ' + mutation.label + ' must redden the named assertion')
  }
})
test('#256 R349 the injected dock-pill sheet owns resting and hover/expanded/focus fills over inline styles', async () => {
  await withSheetDocument(async (tags) => {
    const bundle = await interactiveComponentsFrom()
    assert.equal(tags.length, 3, 'all three module sheets are injected once')
    assertPillCascade(bundle, tags)
  })
  // Without a document the sheet is inert: the inline table stays the fallback,
  // so the pill and toast actions still carry their native resting surface.
  const fallback = await interactiveComponentsFrom()
  const fallbackStyles = fallback.materialized.get('client.styles.js')
  const fallbackHint = fallback.react.rerender(fallback.dock, { t })
  assertDockPill(fallbackHint.props.style, 'the hint without a document')
  assert.equal(fallbackStyles.ST.stripAction.background, 'none', 'without the sheet the toast action keeps its inline resting background')
  assert.equal(fallbackStyles.ST.stripAction.color, 'var(--dsw-alias-toast-action)', 'without the sheet the toast action keeps its inline resting color')
})

test('#256 R349 the cascade, resting surfaces and focus-only rings are load-bearing (mutated-chunk negative proof)', async () => {
  const stylesSource = fs.readFileSync(path.join(CLIENT_DIR, 'client.styles.js'), 'utf8')
  const mutations = [
    {
      label: 'inline pill and toast resting colors applied even with the sheet injected',
      from: 'if (!PILL_SHEET) {', to: 'if (true) {',
      failure: /leaves resting background to the injected sheet/,
    },
    {
      label: 'resting dock-pill rule removed',
      from: "PILL_SELECTOR + '{cursor:pointer;background:transparent;color:var(--dsw-alias-label-tertiary)}',",
      to: "PILL_SELECTOR + '{cursor:pointer}',",
      failure: /resting surface|transparent pill fill/,
    },
    {
      label: 'pill :focus-visible ungated on a top-level comma list',
      from: "      PILL_SELECTOR + ':focus-visible{' + PILL_FOCUS + '}',",
      to: "      '[data-tower-ui=\"dock-hint\"],[data-tower-ui=\"dock\"],[data-tower-ui=\"dock-mode\"]:focus-visible{' + PILL_FOCUS + '}',",
      failure: /focus-visible/,
    },
    {
      label: 'action :focus-visible ungated on a top-level comma list',
      from: "const ACTION_SELECTORS = ':is(' + TOAST_ACTIONS + ',[data-tower-dialog-action])'",
      to: "const ACTION_SELECTORS = TOAST_ACTIONS + ',[data-tower-dialog-action]'",
      failure: /focus-visible|resting outline/,
    },
    {
      label: 'toast action resting background/color removed from the sheet',
      from: "TOAST_ACTIONS + '{cursor:pointer;background:none;color:var(--dsw-alias-toast-action)}',",
      to: "TOAST_ACTIONS + '{cursor:pointer}',",
      failure: /resting surface|native Toast action transparent background/,
    },
  ]
  for (const mutation of mutations) {
    assert.ok(stylesSource.includes(mutation.from), 'the negative proof anchors on client.styles.js: ' + mutation.label)
    const mutated = stylesSource.replace(mutation.from, mutation.to)
    await assert.rejects(async () => {
      await withSheetDocument(async (tags) => {
        const bundle = await interactiveComponentsFrom({ chunkSources: { 'client.styles.js': mutated } })
        assertPillCascade(bundle, tags)
      })
    }, mutation.failure, 'mutating ' + mutation.label + ' must redden the cascade assertion')
  }
})
// ---------------------------------------------------------------------------
// 4. Tower-mode indicator (#11) and mode-aware denied rows (#12).
// ---------------------------------------------------------------------------
function chatSnapshot(nodes, runningCalls = []) {
  return { legacy: { nodes, runningCalls } }
}
function chatUse(snapshot) {
  return (selector) => selector(snapshot)
}
function commandNode(args, outcomeKind = 'success') {
  return {
    kind: 'command',
    name: 'tower',
    args,
    outcome: { kind: outcomeKind, text: outcomeKind === 'error' ? 'error' : 'ok' },
  }
}
function toolResultNode(name, payload) {
  return {
    kind: 'tool/result',
    call: { name },
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  }
}
function toolErrorNode(name, message) {
  return {
    kind: 'tool/result',
    isError: true,
    call: { name },
    error: { message },
    content: [{ type: 'text', text: 'Error: ' + message }],
  }
}
function deniedRegistrations(registrations) {
  return registrations.filter(
    (entry) => entry.options.name === 'tool.call.toolview' && entry.options.priority === -10,
  )
}

test('dock shows a persistent Tower-mode chip derived from durable command history', async () => {
  const nodes = [commandNode('on')]

  const first = await components()
  const chip = render(first.react, first.dock, { t, useChat: chatUse(chatSnapshot(nodes)) })
  assert.equal(chip.props['data-tower-ui'], 'dock-mode')
  assert.equal(chip.props['data-tower-mode'], 'on')
  assert.equal(chip.props.role, undefined, 'a native button keeps its implicit button role')
  assert.equal(chip.props['aria-live'], 'polite')
  assert.equal(chip.props['aria-atomic'], 'true')
  assert.equal(chip.props['aria-label'], chip.props['data-tooltip-label'])
  assert.match(chip.props['aria-label'], /dock\.mode\.tooltip/)
  assert.equal(chip.tag, 'button')
  assert.equal(chip.props.type, 'button')
  assert.equal(typeof chip.props.onClick, 'function')
  assert.equal(chip.props.title, undefined)
  assert.match(textOf(chip), /dock\.mode\.onLabel/)
  assert.match(chip.props['aria-label'], /dock\.mode\.tooltip/)

  // A page refresh re-derives the same stance from the same history.
  const refreshed = await components()
  const again = render(refreshed.react, refreshed.dock, { t, useChat: chatUse(chatSnapshot(nodes)) })
  assert.equal(again.props['data-tower-ui'], 'dock-mode')
  assert.equal(again.props['data-tower-mode'], 'on')
})

test('dock surfaces mode unknown when history has Tower activity but no mode event', async () => {
  const bundle = await components()
  const dock = render(bundle.react, bundle.dock, {
    t,
    useChat: chatUse(chatSnapshot([toolResultNode('tower_inspect', { ok: true, repoRoot: 'C:/repo' })])),
  })
  assert.equal(dock.props['data-tower-ui'], 'dock-mode')
  assert.equal(dock.props['data-tower-mode'], 'unknown')
  assert.equal(dock.props.role, undefined)
  assert.equal(dock.tag, 'button')
  assert.equal(typeof dock.props.onClick, 'function')
  assert.equal(dock.props.title, undefined)
  assert.equal(dock.props['aria-label'], dock.props['data-tooltip-label'])
  assert.match(textOf(dock), /dock\.mode\.unknownLabel/)
  assert.match(dock.props['aria-label'], /dock\.mode\.unknownTooltip/)
})

test('dock mode inference follows /tower commands and tower_mode reads/writes', async () => {
  const cases = [
    ['on command', [commandNode('on')], 'dock-mode'],
    ['bare command means on', [commandNode('')], 'dock-mode'],
    ['free text means on', [commandNode('plan the release')], 'dock-mode'],
    ['off after on', [commandNode('on'), commandNode('off')], 'dock-hint'],
    ['reload leaves stance', [commandNode('on'), commandNode('reload')], 'dock-mode'],
    ['base leaves stance', [commandNode('on'), commandNode('base main')], 'dock-mode'],
    ['ack leaves stance', [commandNode('on'), commandNode('ack')], 'dock-mode'],
    ['ack without a prior mode does not enter it', [commandNode('ack')], 'dock-hint'],
    ['takeover leaves stance', [commandNode('on'), commandNode('takeover worker is stuck')], 'dock-mode'],
    ['takeover without a reason leaves stance', [commandNode('on'), commandNode('takeover')], 'dock-mode'],
    ['base without a token is a message', [commandNode('base')], 'dock-mode'],
    ['failed mode command is ignored', [commandNode('on'), commandNode('off', 'error')], 'dock-mode'],
    ['tower_mode off', [toolResultNode('tower_mode', { mode: 'off' })], 'dock-hint'],
    ['tower_mode unknown is not on', [toolResultNode('tower_mode', { mode: 'unknown' })], 'dock-hint'],
    ['tower_mode on', [toolResultNode('tower_mode', { mode: 'on' })], 'dock-mode'],
    ['tower_mode enter', [toolResultNode('tower_mode', { ok: true, action: 'enter', mode: 'on', changedBy: 'agent', reason: 'x' })], 'dock-mode'],
    [
      'tower_mode exit',
      [toolResultNode('tower_mode', { ok: true, action: 'enter', mode: 'on' }), toolResultNode('tower_mode', { ok: true, action: 'exit', mode: 'off' })],
      'dock-hint',
    ],
    ['failed tower_mode write is ignored', [commandNode('on'), toolResultNode('tower_mode', { ok: false, error: 'nope' })], 'dock-mode'],
  ]
  for (const [name, nodes, expected] of cases) {
    const bundle = await components()
    const element = render(bundle.react, bundle.dock, { t, useChat: chatUse(chatSnapshot(nodes)) })
    assert.equal(element.props['data-tower-ui'], expected, name)
  }
})

test('towerCommandAction treats acknowledgement and takeover as non-transitions', async () => {
  const { materialized } = await registerAll()
  const { towerCommandAction } = materialized.get('client.mode.js')
  const cases = [
    ['on', 'on'],
    ['off', 'off'],
    ['on ship it', 'on'],
    ['off after this', 'off'],
    [' ON ', 'on'],
    ['', 'on'],
    ['ship the release', 'on'],
    ['ack', null],
    ['ack please', 'on'],
    ['takeover', null],
    ['takeover worker is stuck', null],
    ['reload', null],
    ['reload now', 'on'],
    ['base main', null],
    ['base', 'on'],
    ['base main extra', 'on'],
  ]
  for (const [args, expected] of cases) {
    assert.equal(towerCommandAction(args), expected, JSON.stringify(args))
  }
})

test('Tower mode dynamically registers the denied toolviews and disposes them off-mode', async () => {
  const bundle = await components()
  const { react, dock, registrations } = bundle
  const modeNode = toolResultNode('tower_mode', {
    mode: 'on',
    deniedWhileActive: ['todo_write', 'custom_tool'],
    workspaceLock: { enabled: true, held: true, commonDir: 'D:/projects/demo/.git' },
    lastChange: { by: 'user', reason: 'release work' },
  })
  const chip = render(react, dock, { t, useChat: chatUse(chatSnapshot([modeNode])) })
  assert.equal(chip.props['data-tower-ui'], 'dock-mode')
  assert.match(chip.props['aria-label'], /dock\.mode\.repo:repo=demo/)
  assert.match(chip.props['aria-label'], /dock\.mode\.lockHeld/)
  assert.match(chip.props['aria-label'], /dock\.mode\.lastBy:by=user/)

  // Configured denyTools replace the default list; update_goal is always in.
  const registered = deniedRegistrations(registrations)
  assert.deepEqual(
    registered.map((entry) => entry.options.key).sort(),
    ['custom_tool', 'todo_write', 'update_goal'],
  )
  for (const entry of registered) {
    assert.equal(entry.options.locale, 'dsh-tower')
    assert.equal(entry.options.priority, -10)
    assert.equal(typeof entry.component, 'function')
  }
  const diagnostics = bundle.window.__TOWER_UI_DIAG__
  assert.equal(diagnostics.denied.active, true)
  assert.deepEqual(diagnostics.denied.keys.slice().sort(), ['custom_tool', 'todo_write', 'update_goal'])

  // `/tower off` disposes every dynamic registration, so native views return.
  const hint = render(react, dock, {
    t,
    useChat: chatUse(chatSnapshot([modeNode, commandNode('off')])),
  })
  assert.equal(hint.props['data-tower-ui'], 'dock-hint')
  assert.equal(deniedRegistrations(registrations).length, 0)
  assert.equal(diagnostics.denied.active, false)
  assert.deepEqual(diagnostics.denied.keys, [])
})

test('mode on without tower_mode uses the default deny list plus update_goal', async () => {
  const bundle = await components()
  render(bundle.react, bundle.dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  const keys = deniedRegistrations(bundle.registrations).map((entry) => entry.options.key).sort()
  // #161: the fallback list mirrors the host's deny-by-owner default, so the
  // expectation is derived from the same source instead of a second copy.
  const { DEFAULT_DENY_TOOLS } = await import('../domain/deny-owners.js')
  const expected = [...new Set([...DEFAULT_DENY_TOOLS, 'update_goal'])].sort()
  assert.deepEqual(keys, expected)

  // An empty deniedWhileActive list also falls back to the defaults.
  const emptyList = await components()
  render(emptyList.react, emptyList.dock, {
    t,
    useChat: chatUse(chatSnapshot([toolResultNode('tower_mode', { mode: 'on', deniedWhileActive: [] })])),
  })
  assert.deepEqual(
    deniedRegistrations(emptyList.registrations)
      .map((entry) => entry.options.key)
      .sort(),
    expected,
  )
})

function dictionaryTranslator(bundle, lang) {
  const dictionary = bundle.localeRegistrations[0].dictionaries[lang]
  return (key, params) =>
    String(dictionary[key] ?? key).replace(/\{(\w+)\}/g, (match, name) =>
      params && params[name] !== undefined ? String(params[name]) : match,
    )
}

test('denied rows are the native DisclosureRow with the io-card body only while open', async () => {
  const bundle = await components()
  const { react, dock, registrations } = bundle
  render(react, dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  const en = bundle.localeRegistrations[0].dictionaries.en
  const enT = dictionaryTranslator(bundle, 'en')
  const wait = deniedRegistrations(registrations).find((entry) => entry.options.key === 'wait_agent')
  const todo = deniedRegistrations(registrations).find((entry) => entry.options.key === 'todo_write')
  assert.ok(wait && todo)

  const denialMessage = 'tower mode: wait_agent is disabled while Tower mode is active; use the Tower tools or /tower off'
  const base = {
    toolName: 'wait_agent',
    phase: 'result',
    callId: 'call-denied',
    block: toolErrorNode('wait_agent', denialMessage),
    t: enT,
  }
  let toggles = 0
  const collapsed = render(
    react,
    wait.component,
    Object.assign({}, base, { useDisclosure: disclosureSeat(false, () => (toggles += 1)) }),
  )
  assert.equal(collapsed.props['data-tower-toolview'], 'wait_agent')
  assert.equal(collapsed.props['data-tower-denied-view'], 'denied')
  assert.equal(collapsed.props.style, undefined, 'the row wrapper carries no self-drawn card style')
  const collapsedRow = disclosureRow(collapsed)
  assert.ok(collapsedRow, 'the blocked row must be the native row, not a self-drawn card')
  assert.equal(collapsedRow.props['data-primitives-running'], 'false')
  assert.equal(collapsedRow.props['data-expandable'], 'true', 'a settled denial is expandable')
  assert.equal(collapsedRow.props['data-open'], 'false')
  assert.equal(collapsedRow.props.role, 'button', 'expandOnRowClick makes the settled row a button')
  assert.equal(collapsedRow.props['aria-expanded'], false)
  const icon = findNode(collapsed, (node) => node.props && node.props['data-primitives-icon'] !== undefined)
  assert.ok(icon, 'the leading icon comes from the primitives icon family')
  assert.equal(icon.props.width, 14)
  const sep = findNode(collapsed, (node) => node.props && node.props.key === 'sep')
  assert.ok(sep, 'the collapsed row carries the native 2px caption dot')
  assert.equal(sep.props.style.width, '2px')
  assert.equal(sep.props['aria-hidden'], true)
  const summary = findNode(collapsed, (node) => node.props && node.props.key === 'summary')
  assert.equal(summary.props.style.color, 'var(--dsw-alias-state-warn-label)', 'the blocked summary takes the native warn text token')
  const collapsedText = textOf(collapsed)
  assert.match(collapsedText, /Wait for agent/, 'the title is the friendly localized name')
  assert.match(collapsedText, /Unavailable in Tower mode/)
  assert.doesNotMatch(collapsedText, /wait_agent/, 'a mapped tool never leaks its wire id into visible copy')
  assert.doesNotMatch(collapsedText, /tower mode:/i, 'the raw host denial sentence is never visible')
  assert.doesNotMatch(collapsedText, /is disabled while Tower mode is active/)
  assert.equal(findAll(collapsed, isIoCard).length, 0, 'the io-card body exists only while open')
  assert.equal(findAll(collapsed, isIoSection).length, 0)
  collapsedRow.props.onClick()
  assert.equal(toggles, 1, 'the row routes its click through the host DisclosureRow seat')

  // Expanded: bodyWrap > ioCard with exactly two ioSections and one ioDivider,
  // both on the M117 native tokens, carrying only the localized explanation.
  const open = render(
    react,
    wait.component,
    Object.assign({}, base, { useDisclosure: disclosureSeat(true, () => {}) }),
  )
  const openRow = disclosureRow(open)
  assert.equal(openRow.props['data-open'], 'true')
  assert.equal(openRow.props['aria-expanded'], true)
  const bodyWrap = findNode(open, (node) => {
    if (!node.props || !node.props.style) return false
    const style = node.props.style
    return style.display === 'flex' && style.flexDirection === 'column' && Object.keys(style).length === 2
  })
  assert.ok(bodyWrap, 'the io-card sits in the native bodyWrap flex column')
  const cards = findAll(open, isIoCard)
  assert.equal(cards.length, 1, 'the open body is exactly one native ioCard')
  assert.deepEqual(cards[0].props.style, NATIVE_IO.card)
  const sections = findAll(open, isIoSection)
  assert.equal(sections.length, 2, 'reason and next step are two native ioSections')
  assert.deepEqual(sections.map((section) => section.props.style), [NATIVE_IO.section, NATIVE_IO.section])
  for (const section of sections) {
    const spans = section.children.filter((child) => child && child.tag === 'span')
    assert.equal(spans.length, 2, 'an ioSection is the ioLabel + ioText pair')
    assert.deepEqual(spans[0].props.style, NATIVE_IO.label)
    assert.deepEqual(spans[1].props.style, NATIVE_IO.text)
    assert.equal(spans[1].props['data-error'], undefined)
  }
  const sectionTexts = sections.map((section) => textOf(section))
  assert.ok(sectionTexts[0].includes(en['deny.reasonLabel']))
  assert.ok(sectionTexts[0].includes(en['deny.reason']))
  assert.ok(sectionTexts[1].includes(en['deny.nextLabel']))
  assert.ok(sectionTexts[1].includes(en['deny.hint']))
  const dividers = findAll(open, isIoDivider)
  assert.equal(dividers.length, 1, 'the two sections are separated by the native ioDivider')
  assert.deepEqual(dividers[0].props.style, NATIVE_IO.divider)
  const cardChildren = cards[0].children.flat()
  assert.equal(cardChildren.length, 3)
  assert.ok(isIoSection(cardChildren[0]))
  assert.ok(isIoDivider(cardChildren[1]))
  assert.ok(isIoSection(cardChildren[2]))
  const openText = textOf(open)
  assert.doesNotMatch(openText, /tower mode:/i, 'the expanded body never shows the raw host sentence')
  assert.doesNotMatch(openText, /is disabled while Tower mode is active/)
  assert.doesNotMatch(openText, /wait_agent/)
  // No hardcoded px type or hex/rgb colour anywhere in the row or its body.
  for (const node of findAll(open, () => true)) {
    const style = node.props && node.props.style
    if (!style) continue
    for (const [prop, value] of Object.entries(style)) {
      assert.doesNotMatch(String(value), /#[0-9a-f]{3,8}\b/i, `denied style ${prop} must not hardcode a hex colour`)
      assert.doesNotMatch(String(value), /^rgba?\(/i, `denied style ${prop} must not hardcode an rgb colour`)
      if (prop === 'fontSize') {
        assert.doesNotMatch(String(value), /^\d+(\.\d+)?px$/, 'the row type scales with the native font tokens, not a px size')
      }
    }
  }

  // A live row keeps the native running row and never opens, even if the seat
  // reports an expanded disclosure.
  const running = render(react, wait.component, {
    toolName: 'wait_agent',
    phase: 'start',
    callId: 'call-running',
    block: { callId: 'call-running', name: 'wait_agent' },
    t: enT,
    useDisclosure: disclosureSeat(true, () => {}),
  })
  assert.equal(running.props['data-tower-denied-view'], 'running')
  const runningRow = disclosureRow(running)
  assert.ok(runningRow)
  assert.equal(runningRow.props['data-primitives-running'], 'true')
  assert.equal(runningRow.props['data-expandable'], 'false')
  assert.equal(runningRow.props['data-open'], 'false', 'a running row cannot open')
  assert.equal(findAll(running, isIoCard).length, 0)
  assert.match(textOf(running), /Blocked while Tower mode is on/)
  assert.match(textOf(running), /Wait for agent/)
  assert.doesNotMatch(textOf(running), /wait_agent/)

  // Non-denial results keep the same native row shape, never a self-drawn card.
  const ordinary = render(react, todo.component, {
    toolName: 'todo_write',
    phase: 'result',
    callId: 'call-ordinary',
    block: { kind: 'tool/result', call: { name: 'todo_write' }, content: [{ type: 'text', text: 'Todo list updated.' }] },
    t: enT,
    useDisclosure: disclosureSeat(true, () => {}),
  })
  assert.equal(ordinary.props['data-tower-denied-view'], 'generic')
  const ordinaryRow = disclosureRow(ordinary)
  assert.ok(ordinaryRow, 'the fallback row is the native row too')
  assert.equal(ordinaryRow.props['data-expandable'], 'false')
  assert.equal(ordinaryRow.props['data-open'], 'false')
  assert.match(textOf(ordinary), /done/)
  assert.equal(findAll(ordinary, isIoCard).length, 0)

  // An ordinary failure is not a Tower-mode denial: localized error summary,
  // and the localized error line in the io-card once expanded.
  const failure = render(react, todo.component, {
    toolName: 'todo_write',
    phase: 'result',
    callId: 'call-failure',
    block: toolErrorNode('todo_write', 'boom: backend unavailable'),
    t: enT,
    useDisclosure: disclosureSeat(false, () => {}),
  })
  assert.equal(failure.props['data-tower-denied-view'], 'generic')
  const failureRow = disclosureRow(failure)
  assert.ok(failureRow)
  assert.equal(failureRow.props['data-expandable'], 'true')
  const failureSummary = findNode(failure, (node) => node.props && node.props.key === 'summary')
  assert.equal(failureSummary.props.style.color, 'var(--dsw-alias-state-error-primary)')
  assert.match(textOf(failure), /Tool failed/)
  assert.equal(findAll(failure, isIoCard).length, 0)

  const failureOpen = render(react, todo.component, {
    toolName: 'todo_write',
    phase: 'result',
    callId: 'call-failure',
    block: toolErrorNode('todo_write', 'boom: backend unavailable'),
    t: enT,
    useDisclosure: disclosureSeat(true, () => {}),
  })
  const errorSections = findAll(failureOpen, isIoSection)
  assert.equal(errorSections.length, 1, 'the error body is one ioSection')
  const errorSpans = errorSections[0].children.filter((child) => child && child.tag === 'span')
  assert.deepEqual(errorSpans[0].props.style, NATIVE_IO.label)
  assert.equal(errorSpans[1].props['data-error'], true)
  assert.deepEqual(errorSpans[1].props.style, NATIVE_IO.textError)
  assert.match(textOf(errorSections[0]), /Error/)
  assert.ok(textOf(errorSections[0]).includes('boom: backend unavailable'))
})

test('every default denied tool renders its localized name, unknown tools keep theirs', async () => {
  const bundle = await components()
  const { react, dock, registrations } = bundle
  render(react, dock, { t, useChat: chatUse(chatSnapshot([commandNode('on')])) })
  const zh = bundle.localeRegistrations[0].dictionaries.zh
  const zhT = dictionaryTranslator(bundle, 'zh')
  const registered = deniedRegistrations(registrations)
  // The default deny surface (17 foreign tools, update_goal included); every
  // name must have a friendly label in the catalogue.
  assert.equal(registered.length, 17)
  for (const entry of registered) {
    const name = entry.options.key
    const message = `tower mode: ${name} is disabled while Tower mode is active; use the Tower tools or /tower off`
    const element = render(react, entry.component, {
      toolName: name,
      phase: 'result',
      callId: 'call-' + name,
      block: toolErrorNode(name, message),
      t: zhT,
      useDisclosure: disclosureSeat(false, () => {}),
    })
    const text = textOf(element)
    assert.ok(text.includes(zh['deny.tool.' + name]), `${name} must render its localized friendly name`)
    assert.doesNotMatch(text, new RegExp(`\\b${name}\\b`), `${name} must not leak its wire id into visible copy`)
    assert.doesNotMatch(text, /tower mode:/i, `${name} must not render the raw host sentence`)
    assert.match(text, /Tower 模式中不可用/)
  }

  // A custom denied tool has no friendly entry, so the native fallback is the
  // wire name itself — the same thing the native row shows for an unknown tool.
  render(react, dock, {
    t,
    useChat: chatUse(chatSnapshot([toolResultNode('tower_mode', { mode: 'on', deniedWhileActive: ['custom_tool'] })])),
  })
  const custom = deniedRegistrations(registrations).find((entry) => entry.options.key === 'custom_tool')
  assert.ok(custom)
  const element = render(react, custom.component, {
    toolName: 'custom_tool',
    phase: 'result',
    callId: 'call-custom',
    block: toolErrorNode('custom_tool', 'tower mode: custom_tool is disabled while Tower mode is active; use /tower off'),
    t: zhT,
    useDisclosure: disclosureSeat(false, () => {}),
  })
  assert.match(textOf(element), /custom_tool/, 'an unknown tool falls back to its own name')
  assert.doesNotMatch(textOf(element), /tower mode:/i)
})

test('mode off keeps the native priority-0 registrations and no dynamic entries', async () => {
  const bundle = await components()
  const element = render(bundle.react, bundle.dock, {
    t,
    useChat: chatUse(chatSnapshot([toolResultNode('tower_mode', { mode: 'off' })])),
  })
  assert.equal(element.props['data-tower-ui'], 'dock-hint')
  assert.equal(deniedRegistrations(bundle.registrations).length, 0)
  const staticToolviews = bundle.registrations.filter(
    (entry) => entry.options.name === 'tool.call.toolview' && entry.options.priority === undefined,
  )
  assert.equal(staticToolviews.length, TOOL_NAMES.length)
})

// ---------------------------------------------------------------------------
// #269 / ADR 0022: native session-panel Tower section. These tests drive the
// real chunk through apply()'s registrations with a fake stateful React, fake
// timers, fake primitives and a recording connection whose rpc.call returns the
// M306 Gateway envelope `{ok:true,value}` or `{ok:false,error}`.
// ---------------------------------------------------------------------------
function createDeferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
async function settle(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve()
}
function installFakeTimers() {
  const realSet = globalThis.setTimeout
  const realClear = globalThis.clearTimeout
  const timers = new Map()
  const delays = []
  let seq = 0
  globalThis.setTimeout = (fn, delay) => {
    seq += 1
    timers.set(seq, { id: seq, fn, delay })
    delays.push(delay)
    return seq
  }
  globalThis.clearTimeout = (id) => { timers.delete(id) }
  return {
    delays,
    count: () => timers.size,
    runNext() {
      const first = timers.values().next().value
      if (!first) return null
      timers.delete(first.id)
      first.fn()
      return first
    },
    restore() {
      globalThis.setTimeout = realSet
      globalThis.clearTimeout = realClear
    },
  }
}
function createTowerConnection(handlers = {}) {
  const calls = []
  return {
    calls,
    rpc: {
      call(channel, endpoint, payload, signal) {
        const args = payload && typeof payload === 'object' ? payload.args : undefined
        const request = args && typeof args.request === 'object' ? args.request : undefined
        const record = { channel, endpoint, args, request, signal }
        calls.push(record)
        const handler = handlers[endpoint]
        if (typeof handler !== 'function') {
          return Promise.resolve({ ok: false, error: { code: 'gateway/service-unavailable', message: 'SECRET no handler', details: {} } })
        }
        try {
          return Promise.resolve(handler(request, record))
        } catch (error) {
          return Promise.reject(error)
        }
      },
    },
  }
}
function towerSnapshot(overrides = {}) {
  return Object.assign({
    active: true, available: true, revision: 1,
    totals: { missions: 1, done: 0, open: 1, inProgress: 0, executing: 0 },
    missions: [], nextCursor: null,
  }, overrides)
}
function towerMission(overrides = {}) {
  return Object.assign({
    id: 'M1', title: 'Mission one', kind: 'implementation', status: 'active', execution: 'idle',
    owner: 'alice', tasks: { total: 2, done: 1, open: 1, dropped: 0, inProgress: 0 }, updatedAt: null,
  }, overrides)
}
function towerTask(index, overrides = {}) {
  return Object.assign({ index, text: 'Task ' + index, status: 'open', note: null }, overrides)
}
function towerMissionDetail(overrides = {}) {
  return Object.assign({
    id: 'M1', title: 'Mission one', kind: 'implementation', status: 'active', execution: 'executing',
    owner: 'alice', updatedAt: 1700000000000,
    scope: { total: 2, entries: ['src/', 'tests/'], truncated: false },
    blockers: { total: 1, entries: ['waiting for review'], truncated: false },
    tasks: { total: 1, done: 0, open: 1, dropped: 0, inProgress: 1 },
  }, overrides)
}
function towerOk(value) { return { ok: true, value } }
function towerSecretFailure() {
  return { ok: false, error: { code: 'remote-access/denied', message: 'SECRET host denial C:\\private\\state.json stack', details: { reason: 'resource-invalid' } } }
}
async function towerComponents(options = {}) {
  const react = createStatefulReact()
  const bundle = loadBundle(react, options)
  const fakeCtx = createFakeContext({ connection: options.connection })
  CLEANUPS.push(fakeCtx)
  await bundle.plugin.apply(fakeCtx.ctx)
  fakeCtx.runInjections()
  const sectionEntry = fakeCtx.registrations.find((entry) => entry.options.name === 'conversation.session.panel.section')
  const actionsEntry = fakeCtx.registrations.find((entry) => entry.options.name === 'conversation.session.panel.section.actions')
  assert.ok(sectionEntry, 'the Tower section must register in conversation.session.panel.section')
  assert.ok(actionsEntry, 'the keyed header actions must register')
  const catalog = loadClientCatalog()
  return {
    react, bundle, fakeCtx, connection: options.connection, catalog, EN: catalog.EN, ZH: catalog.ZH,
    Section: sectionEntry.component, Actions: actionsEntry.component, sectionEntry, actionsEntry,
  }
}
function missionWrappers(tree) {
  return findAll(tree, (node) => node.props && typeof node.props['data-tower-mission'] === 'string')
}
function taskWrappers(tree) {
  return findAll(tree, (node) => node.props && typeof node.props['data-tower-task'] === 'string')
}
function disclosureIn(wrapper) {
  return findNode(wrapper, (node) => node.props && Object.prototype.hasOwnProperty.call(node.props, 'data-primitives-disclosure'))
}
function towerSectionStorePrefixes() {
  return ['section.', 'enum.taskStatus.']
}

test('#269 registers only the verified native session-panel section and keyed actions', async () => {
  const { fakeCtx, sectionEntry, actionsEntry, bundle } = await towerComponents({ connection: createTowerConnection({}) })
  assert.equal(sectionEntry.options.name, 'conversation.session.panel.section')
  assert.equal(sectionEntry.options.id, 'tower')
  assert.equal(sectionEntry.options.order, 150)
  assert.equal(sectionEntry.options.locale, 'dsh-tower')
  assert.equal(typeof sectionEntry.component, 'function')
  assert.equal(typeof sectionEntry.options.label, 'function')
  assert.equal(sectionEntry.options.label(), 'Tower', 'the label thunk resolves localized copy')
  assert.equal(actionsEntry.options.name, 'conversation.session.panel.section.actions')
  assert.equal(actionsEntry.options.key, 'tower')
  assert.equal(actionsEntry.options.locale, 'dsh-tower')
  assert.equal(typeof actionsEntry.component, 'function')
  const names = fakeCtx.registrations.map((entry) => entry.options.name)
  assert.ok(!names.includes('conversation.chat.aside'), 'the native session panel must never be replaced')
  assert.ok(!names.includes('conversation.session.panel.environment.row'))
  assert.ok(!names.some((name) => name.startsWith('conversation.session.panel.activity.')), 'no activity rows are touched')
  assert.equal(names.filter((name) => name === 'tool.call.toolview').length, TOOL_NAMES.length)
  assert.equal(names.filter((name) => name === 'conversation.composer.dock').length, 1)
  assert.equal(names.filter((name) => name === 'shell.overlay').length, 1)
  const diagnostics = bundle.window.__TOWER_UI_DIAG__
  assert.equal(diagnostics.errors.length, 0, JSON.stringify(diagnostics.errors))
  assert.ok(diagnostics.slots.some((entry) => entry.slot === 'conversation.session.panel.section' && entry.id === 'tower' && entry.order === 150))
  assert.ok(diagnostics.slots.some((entry) => entry.slot === 'conversation.session.panel.section.actions' && entry.key === 'tower'))
})

test('#269 mode-off and session-unavailable probe once, return null and stop all polling', async () => {
  for (const reason of ['mode-off', 'session-unavailable']) {
    const connection = createTowerConnection({
      'towerUi/snapshot': () => towerOk({
        active: false, available: false, reason, revision: null, missions: [], nextCursor: null,
        totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 },
      }),
    })
    const timers = installFakeTimers()
    try {
      const { react, Section, Actions, EN } = await towerComponents({ connection })
      const props = { sessionId: 'session-off', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
      react.rerender(Actions, props)
      let section = react.rerender(Section, props)
      assert.notEqual(section, null, 'the initial probe may show its localized loading body')
      assert.ok(textOf(section).includes(EN['section.loading']))
      await settle()
      section = react.rerender(Section, props)
      const actions = react.rerender(Actions, props)
      assert.equal(section, null, `${reason}: the section returns null`)
      assert.equal(actions, null, `${reason}: header actions render nothing`)
      assert.equal(connection.calls.length, 1, `${reason}: only the initial bounded probe ran`)
      assert.equal(connection.calls[0].channel, '/api')
      assert.equal(connection.calls[0].endpoint, 'towerUi/snapshot')
      assert.deepEqual(connection.calls[0].request, { sessionId: 'session-off', limit: 40 })
      assert.ok(connection.calls[0].signal instanceof AbortSignal)
      assert.equal(timers.count(), 0, `${reason}: no polling timer is scheduled`)
      react.unmount(Section)
      react.unmount(Actions)
      assert.equal(connection.calls[0].signal.aborted, true, 'unmount aborts the lifecycle signal')
    } finally {
      timers.restore()
    }
  }
})

test('#269 a missing connection degrades to a localized unavailable state with retry, never breaking apply', async () => {
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, EN, fakeCtx, sectionEntry } = await towerComponents({ connection: undefined })
    assert.equal(typeof sectionEntry.component, 'function')
    assert.equal(fakeCtx.registrations.filter((entry) => entry.options.name === 'tool.call.toolview').length, TOOL_NAMES.length)
    const props = { sessionId: 'session-legacy', t: dictionaryT(EN), presentation: 'overlay', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    const actions = react.rerender(Actions, props)
    let section = react.rerender(Section, props)
    assert.equal(actions, null)
    const text = textOf(section)
    assert.ok(text.includes(EN['section.unavailable']), text)
    assert.doesNotMatch(text, /section\.unavailable|SECRET|gateway|stack/i)
    const retry = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'retry')
    assert.ok(retry, 'the unavailable state offers a retry button')
    retry.props.onClick()
    await settle()
    section = react.rerender(Section, props)
    assert.ok(textOf(section).includes(EN['section.unavailable']))
    assert.ok(timers.delays.length >= 1 && timers.delays.every((delay) => delay === 1500), 'retry polling is bounded to the 1-2 s interval')
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(timers.count(), 0, 'unmount clears the bounded retry timer')
  } finally {
    timers.restore()
  }
})

test('#269 mode on shows loading then an empty body with workspace totals and native header progress', async () => {
  const first = createDeferred()
  const connection = createTowerConnection({ 'towerUi/snapshot': () => first.promise })
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, EN } = await towerComponents({ connection })
    const props = { sessionId: 'session-empty', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    let section = react.rerender(Section, props)
    assert.ok(findNode(section, (node) => node.props && node.props.role === 'status'), 'loading is a status region')
    assert.ok(textOf(section).includes(EN['section.loading']))
    first.resolve(towerOk(towerSnapshot({
      revision: 7, totals: { missions: 2, done: 1, open: 1, inProgress: 1, executing: 1 }, missions: [], nextCursor: null,
    })))
    await settle()
    section = react.rerender(Section, props)
    const actions = react.rerender(Actions, props)
    assert.equal(section.props['data-tower-state'], 'ready')
    assert.equal(section.tag, 'div')
    assert.equal(findAll(section, (node) => ['section', 'h1', 'h2', 'h3', 'h4'].includes(node.tag)).length, 0, 'the section body adds no nested heading/card shell over the native header')
    assert.equal(actions.tag, 'span')
    assert.ok(textOf(section).includes(EN['section.empty']))
    assert.equal(missionWrappers(section).length, 0)
    assert.equal(findNode(section, (node) => node.props && node.props.role === 'alert'), null)
    assert.ok(actions !== null)
    assert.ok(textOf(actions).includes('1/2'), 'workspace totals show even when the loaded page is empty')
    assert.ok(textOf(actions).includes('1 in progress'))
    assert.equal(actions.props['aria-label'], '1 of 2 missions done')
    assert.equal(connection.calls.length, 1)
    assert.deepEqual(connection.calls[0].request, { sessionId: 'session-empty', limit: 40 })
    assert.equal(timers.count(), 1)
    assert.ok(timers.delays[0] >= 1000 && timers.delays[0] <= 2000, 'poll interval is bounded to 1-2 s')
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(connection.calls[0].signal.aborted, true)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
  }
})

test('#269 RPC and malformed responses surface localized errors with retry and never raw host strings', async () => {
  let attempts = 0
  const connection = createTowerConnection({
    'towerUi/snapshot': () => {
      attempts += 1
      if (attempts === 1) return towerSecretFailure()
      if (attempts === 2) return towerOk({ active: true, available: true, revision: 1 })
      return towerOk(towerSnapshot({ revision: 3, missions: [towerMission({ id: 'M1', title: 'Recovered mission' })] }))
    },
  })
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, EN } = await towerComponents({ connection })
    const props = { sessionId: 'session-error', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    let section = react.rerender(Section, props)
    let text = textOf(section)
    assert.ok(text.includes(EN['section.error']))
    assert.doesNotMatch(text, /SECRET|remote-access|resource-invalid|private|state\.json|stack|gateway/i)
    let retry = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'retry')
    assert.ok(retry)
    retry.props.onClick()
    await settle()
    section = react.rerender(Section, props)
    text = textOf(section)
    assert.ok(text.includes(EN['section.error']), 'a malformed projection is a localized parse error')
    assert.doesNotMatch(text, /SECRET|undefined|\[object Object\]/)
    retry = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'retry')
    retry.props.onClick()
    await settle()
    section = react.rerender(Section, props)
    const actions = react.rerender(Actions, props)
    text = textOf(section)
    assert.ok(text.includes('Recovered mission'))
    assert.ok(!text.includes(EN['section.error']))
    assert.ok(textOf(actions).includes('0/1'))
    assert.equal(attempts, 3)
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
  }
})

test('#269 polling is single-flight, marks stale/out-of-date on failed refresh, recovers, and aborts on unmount', async () => {
  let poll = null
  let phase = 0
  const connection = createTowerConnection({
    'towerUi/snapshot': () => {
      phase += 1
      if (phase === 1) return towerOk(towerSnapshot({
        revision: 1, missions: [towerMission({ id: 'M1', title: 'Original title' })],
        totals: { missions: 1, done: 0, open: 1, inProgress: 0, executing: 0 }, nextCursor: null,
      }))
      poll = createDeferred()
      return poll.promise
    },
  })
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, EN } = await towerComponents({ connection })
    const props = { sessionId: 'session-poll', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    let section = react.rerender(Section, props)
    let actions = react.rerender(Actions, props)
    assert.ok(textOf(section).includes('Original title'))
    assert.ok(textOf(actions).includes('0/1'))
    assert.equal(connection.calls.length, 1)
    assert.equal(timers.count(), 1)
    const timer = timers.runNext()
    assert.equal(timer.delay, 1500)
    assert.equal(connection.calls.length, 2, 'the timer fires the next refresh')
    assert.equal(timers.count(), 0, 'no overlapping poll is scheduled while a request is in flight')
    assert.equal(timers.runNext(), null)
    poll.resolve(towerSecretFailure())
    await settle()
    section = react.rerender(Section, props)
    actions = react.rerender(Actions, props)
    let text = textOf(section)
    assert.ok(text.includes('Original title'), 'previous data is retained on a failed refresh')
    assert.ok(text.includes(EN['section.stale']), 'the retained view is clearly marked stale')
    assert.doesNotMatch(text, /\blive\b/i, 'stale data never claims to be live')
    assert.doesNotMatch(text, /SECRET|remote-access|private|stack/i)
    assert.ok(textOf(actions).includes(EN['section.staleTag']))
    assert.equal(timers.count(), 1, 'a later bounded poll is scheduled after the failure settles')
    assert.equal(timers.runNext().delay, 1500)
    assert.equal(connection.calls.length, 3)
    poll.resolve(towerOk(towerSnapshot({
      revision: 2, missions: [towerMission({ id: 'M1', title: 'Updated title' })],
      totals: { missions: 1, done: 1, open: 0, inProgress: 0, executing: 0 }, nextCursor: null,
    })))
    await settle()
    section = react.rerender(Section, props)
    actions = react.rerender(Actions, props)
    text = textOf(section)
    assert.ok(text.includes('Updated title'))
    assert.ok(!text.includes(EN['section.stale']), 'a successful refresh clears the stale marker')
    assert.ok(textOf(actions).includes('1/1'))
    const signals = new Set(connection.calls.map((call) => call.signal))
    assert.equal(signals.size, 1, 'one AbortController lifecycle owns every request')
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(connection.calls[0].signal.aborted, true)
    assert.equal(timers.count(), 0, 'unmount clears the polling timer')
    await settle()
    const countAfterUnmount = connection.calls.length
    assert.equal(countAfterUnmount, 3, 'no request starts after unmount')
  } finally {
    timers.restore()
  }
})

test('#269 expands lazily by keyboard and click, keeps per-id/task state across updates and prunes deleted nodes', async () => {
  let revision = 5
  const connection = createTowerConnection({
    'towerUi/snapshot': () => {
      if (revision === 5) {
        return towerOk(towerSnapshot({
          revision: 5, totals: { missions: 2, done: 0, open: 2, inProgress: 1, executing: 1 }, nextCursor: null,
          missions: [
            towerMission({ id: 'M1', title: 'Build parser', owner: 'alice', execution: 'executing', tasks: { total: 250, done: 1, open: 2, dropped: 0, inProgress: 1 } }),
            towerMission({ id: 'M2', title: 'Write docs', owner: null, status: 'planned', tasks: { total: 1, done: 0, open: 1, dropped: 0, inProgress: 0 } }),
          ],
        }))
      }
      return towerOk(towerSnapshot({
        revision: 6, totals: { missions: 2, done: 0, open: 2, inProgress: 1, executing: 1 }, nextCursor: null,
        missions: [
          towerMission({ id: 'M1', title: 'Build parser v2', owner: 'alice', execution: 'executing', tasks: { total: 250, done: 1, open: 2, dropped: 0, inProgress: 1 } }),
          towerMission({ id: 'M3', title: 'New mission', owner: 'bob', status: 'planned', tasks: { total: 0, done: 0, open: 0, dropped: 0, inProgress: 0 } }),
        ],
      }))
    },
    'towerUi/taskDetail': (request) => {
      if (request.missionId === 'M1' && request.taskIndex === undefined) {
        if (revision === 5) {
          return towerOk({
            active: true, available: true, revision: 5, missionId: 'M1',
            mission: towerMissionDetail({
              id: 'M1', title: 'Build parser', execution: 'executing',
              scope: { total: 25, entries: ['src/parser.js', 'src/lexer.js'], truncated: true },
              blockers: { total: 22, entries: ['Needs review decision'], truncated: true },
              tasks: { total: 250, done: 1, open: 2, dropped: 0, inProgress: 1 },
              reviews: ['SECRET review payload'], notes: ['SECRET mission notes'],
            }),
            tasks: [
              towerTask(0, { text: 'Parse tokens', status: 'done', note: null }),
              towerTask(1, { text: 'Handle errors', status: 'in_progress', note: 'Investigate crash' }),
              towerTask(2, { text: 'Drop old path', status: 'dropped', note: 'Superseded' }),
            ],
            tasksTruncated: true,
          })
        }
        return towerOk({
          active: true, available: true, revision: 6, missionId: 'M1',
          mission: towerMissionDetail({
            id: 'M1', title: 'Build parser v2', execution: 'executing',
            scope: { total: 2, entries: ['src/parser.js'], truncated: false },
            blockers: { total: 0, entries: [], truncated: false },
            tasks: { total: 250, done: 1, open: 2, dropped: 0, inProgress: 1 },
          }),
          tasks: [
            towerTask(0, { text: 'Parse tokens', status: 'done', note: null }),
            towerTask(2, { text: 'Drop old path', status: 'dropped', note: 'Superseded' }),
          ],
          tasksTruncated: true,
        })
      }
      if (request.missionId === 'M1' && request.taskIndex === 1) {
        return towerOk({
          active: true, available: true, revision: 5, missionId: 'M1', taskIndex: 1,
          task: { index: 1, text: 'Handle errors', status: 'in_progress', note: 'Investigate crash', evidence: 'SECRET evidence', checks: ['SECRET check'] },
          mission: { id: 'M1', title: 'Build parser', status: 'active', execution: 'executing', owner: 'alice', updatedAt: 1700000000000 },
        })
      }
      if (request.missionId === 'M1' && request.taskIndex === 0) {
        return towerOk({
          active: true, available: true, revision: revision === 5 ? 5 : 6, missionId: 'M1', taskIndex: 0,
          task: { index: 0, text: 'Parse tokens', status: 'done', note: revision === 5 ? null : 'Updated note across revisions' },
          mission: { id: 'M1', title: revision === 5 ? 'Build parser' : 'Build parser v2', status: 'active', execution: 'executing', owner: 'alice', updatedAt: 1700000000000 },
        })
      }
      return towerOk({ active: true, available: true, revision, missionId: request.missionId, taskIndex: request.taskIndex, task: null, mission: null })
    },
  })
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, EN } = await towerComponents({ connection })
    const props = { sessionId: 'session-tree', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    let section = react.rerender(Section, props)
    assert.equal(missionWrappers(section).length, 2, 'mode on lists one native DisclosureRow per mission')
    assert.equal(taskWrappers(section).length, 0, 'task text is not present before a mission expands')
    assert.equal(connection.calls.filter((call) => call.endpoint === 'towerUi/taskDetail').length, 0, 'mission details are lazy')
    let m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    let m2 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M2')
    let m1Row = disclosureIn(m1)
    assert.equal(m1Row.props.role, 'button')
    assert.equal(m1Row.props.tabIndex, 0)
    assert.equal(m1Row.props['aria-expanded'], false)
    assert.equal(typeof m1Row.props.onClick, 'function')
    assert.equal(typeof m1Row.props.onKeyDown, 'function')
    assert.equal(m1Row.props['data-expandable'], 'true')
    let m1Text = textOf(m1)
    assert.ok(m1Text.includes('M1') && m1Text.includes('Build parser'))
    assert.ok(m1Text.includes('alice'))
    assert.ok(m1Text.includes('tasks 1/250'))
    assert.ok(m1Text.includes('1 in progress'), 'in-progress indicator is localized')
    assert.ok(textOf(m2).includes('unassigned'))
    assert.ok(textOf(m2).includes('planned'))
    // Keyboard Enter on the native DisclosureRow button expands M1 lazily.
    m1Row.props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    let details = connection.calls.filter((call) => call.endpoint === 'towerUi/taskDetail')
    assert.equal(details.length, 1, 'mission expansion issues one lazy taskDetail request')
    assert.equal(details[0].channel, '/api')
    assert.deepEqual(details[0].args, { request: { sessionId: 'session-tree', missionId: 'M1' } })
    assert.deepEqual(Object.keys(details[0].args.request).sort(), ['missionId', 'sessionId'])
    await settle()
    section = react.rerender(Section, props)
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    assert.equal(m1.props['data-tower-mission-open'], 'true')
    m1Text = textOf(m1)
    assert.ok(m1Text.includes('src/parser.js') && m1Text.includes('src/lexer.js'))
    assert.ok(m1Text.includes('Needs review decision'))
    assert.ok(m1Text.includes('Showing the first 2 of 25'))
    assert.ok(m1Text.includes('Showing the first 1 of 22'))
    assert.ok(m1Text.includes('Updated') && m1Text.includes('2023'))
    assert.ok(!m1Text.includes('1700000000000'), 'updatedAt is formatted, not a raw epoch')
    assert.ok(m1Text.includes('Showing the first 3 of 250 tasks'))
    assert.ok(!m1Text.includes('SECRET'), 'raw mission extras never reach the DOM')
    let tasks = taskWrappers(m1)
    assert.equal(tasks.length, 3)
    assert.ok(textOf(tasks[1]).includes('Handle errors') && textOf(tasks[1]).includes('in progress'))
    assert.ok(textOf(tasks[2]).includes('dropped'))
    let task1Row = disclosureIn(tasks[1])
    assert.equal(task1Row.props['aria-expanded'], false)
    task1Row.props.onClick()
    details = connection.calls.filter((call) => call.endpoint === 'towerUi/taskDetail')
    const lookup = details[details.length - 1]
    assert.deepEqual(lookup.args, { request: { sessionId: 'session-tree', missionId: 'M1', taskIndex: 1 } })
    await settle()
    section = react.rerender(Section, props)
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    tasks = taskWrappers(m1)
    assert.equal(tasks[1].props['data-tower-task-open'], 'true')
    assert.ok(textOf(tasks[1]).includes('Note') && textOf(tasks[1]).includes('Investigate crash'))
    assert.doesNotMatch(textOf(tasks[1]), /SECRET evidence|SECRET check/)
    let task0Row = disclosureIn(tasks[0])
    task0Row.props.onClick()
    await settle()
    section = react.rerender(Section, props)
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    tasks = taskWrappers(m1)
    assert.ok(textOf(tasks[0]).includes('No note recorded'))
    assert.ok(textOf(tasks[0]).includes('No more details are recorded for this task.'))
    // Collapse and re-expand the mission: task expansion memory and cached detail survive.
    const beforeCollapseCalls = connection.calls.filter((call) => call.endpoint === 'towerUi/taskDetail').length
    disclosureIn(m1).props.onClick()
    await settle()
    section = react.rerender(Section, props)
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    assert.equal(m1.props['data-tower-mission-open'], 'false')
    assert.equal(taskWrappers(m1).length, 0, 'collapsed mission hides its task rows')
    disclosureIn(m1).props.onClick()
    await settle()
    section = react.rerender(Section, props)
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    tasks = taskWrappers(m1)
    assert.equal(tasks[1].props['data-tower-task-open'], 'true', 'task expansion is remembered while the mission collapsed')
    assert.ok(textOf(tasks[1]).includes('Investigate crash'))
    assert.equal(connection.calls.filter((call) => call.endpoint === 'towerUi/taskDetail').length, beforeCollapseCalls, 're-expanding a cached mission/task issues no new detail request')
    // Revision refresh: M1 stays expanded, deleted task 1 is pruned, new M3 and task 2 start collapsed.
    revision = 6
    assert.equal(timers.count(), 1)
    timers.runNext()
    await settle()
    section = react.rerender(Section, props)
    const ids = missionWrappers(section).map((node) => node.props['data-tower-mission'])
    assert.deepEqual(ids, ['M1', 'M3'], 'the new revision replaces the mission page')
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    const m3 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M3')
    assert.equal(m1.props['data-tower-mission-open'], 'true', 'expansion is retained by mission id across a revision')
    assert.ok(textOf(m1).includes('Build parser v2'))
    assert.equal(m3.props['data-tower-mission-open'], 'false', 'new nodes start collapsed')
    tasks = taskWrappers(m1)
    assert.deepEqual(tasks.map((node) => node.props['data-tower-task-index']), [0, 2])
    assert.equal(tasks[0].props['data-tower-task-open'], 'true', 'surviving task expansion is retained across the revision')
    assert.ok(textOf(tasks[0]).includes('Updated note across revisions'))
    assert.equal(tasks[1].props['data-tower-task-open'], 'false', 'new tasks start collapsed')
    const afterRevision = connection.calls.filter((call) => call.endpoint === 'towerUi/taskDetail')
    assert.ok(afterRevision.some((call) => call.request.missionId === 'M1' && call.request.taskIndex === undefined && call.request.sessionId === 'session-tree'))
    assert.ok(afterRevision.some((call) => call.request.taskIndex === 0 && call.request.missionId === 'M1'))
    assert.equal(afterRevision.filter((call) => call.request.taskIndex === 1).length, 1, 'a deleted task is pruned from expansion memory and never refetched')
    assert.ok(!connection.calls.some((call) => call.endpoint === 'towerUi/taskDetail' && call.request && call.request.missionId === 'M3'), 'new missions do not auto-fetch details')
    assert.ok(!connection.calls.some((call) => call.endpoint === 'towerUi/taskDetail' && call.request && call.request.taskIndex === 2), 'collapsed new tasks are never fetched')
    const tickCount = connection.calls.filter((call) => call.endpoint === 'towerUi/snapshot').length
    assert.equal(tickCount, 2)
    const signals = new Set(connection.calls.map((call) => call.signal))
    assert.equal(signals.size, 1)
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(connection.calls[0].signal.aborted, true)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
  }
})

test('#269 paging follows nextCursor with bounded pages, retries a failed page, and replaces on cursorReset without losing expansion', async () => {
  const page2Deferred = createDeferred()
  let page2Failed = false
  let detailRevision = 10
  const page1 = towerSnapshot({
    revision: 10, totals: { missions: 5, done: 1, open: 3, inProgress: 1, executing: 1 }, nextCursor: 'cur-1',
    missions: [towerMission({ id: 'M1', title: 'M1 title' }), towerMission({ id: 'M2', title: 'M2 title' })],
  })
  const page2 = towerSnapshot({
    revision: 10, totals: { missions: 5, done: 2, open: 2, inProgress: 1, executing: 1 }, nextCursor: 'cur-2',
    missions: [towerMission({ id: 'M3', title: 'M3 title' }), towerMission({ id: 'M4', title: 'M4 title' })],
  })
  const resetPage = towerSnapshot({
    revision: 11, totals: { missions: 2, done: 1, open: 1, inProgress: 0, executing: 0 }, nextCursor: 'cur-new', cursorReset: true,
    missions: [towerMission({ id: 'M1', title: 'M1 new title' }), towerMission({ id: 'M5', title: 'M5 title', status: 'planned', owner: null })],
  })
  const connection = createTowerConnection({
    'towerUi/snapshot': (request) => {
      if (request.cursor === undefined) return towerOk(page1)
      if (request.cursor === 'cur-1') return page2Failed ? towerOk(page2) : page2Deferred.promise
      if (request.cursor === 'cur-2') return towerOk(resetPage)
      return towerSecretFailure()
    },
    'towerUi/taskDetail': (request) => {
      const note = detailRevision === 11 ? 'New note' : 'Old note'
      if (request.missionId === 'M1' && request.taskIndex === undefined) {
        return towerOk({
          active: true, available: true, revision: detailRevision, missionId: 'M1',
          mission: towerMissionDetail({ id: 'M1', title: detailRevision === 11 ? 'M1 new title' : 'M1 title', tasks: { total: 1, done: 0, open: 1, dropped: 0, inProgress: 1 }, scope: { total: 1, entries: ['src/'], truncated: false } }),
          tasks: [towerTask(0, { text: 'First task', status: 'in_progress', note })], tasksTruncated: false,
        })
      }
      if (request.missionId === 'M1' && request.taskIndex === 0) {
        return towerOk({
          active: true, available: true, revision: detailRevision, missionId: 'M1', taskIndex: 0,
          task: { index: 0, text: 'First task', status: 'in_progress', note },
          mission: { id: 'M1', title: 'M1 title', status: 'active', execution: 'executing', owner: 'alice', updatedAt: 1700000000000 },
        })
      }
      return towerOk({ active: true, available: true, revision: detailRevision, missionId: request.missionId, mission: null, tasks: null, task: null })
    },
  })
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, EN } = await towerComponents({ connection })
    const props = { sessionId: 'session-page', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    let section = react.rerender(Section, props)
    let actions = react.rerender(Actions, props)
    assert.deepEqual(missionWrappers(section).map((node) => node.props['data-tower-mission']), ['M1', 'M2'])
    assert.ok(textOf(actions).includes('1/5'), 'header totals are workspace-wide, not the page count')
    assert.ok(textOf(section).includes(EN['section.loadMore']))
    const m1Before = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    disclosureIn(m1Before).props.onClick()
    await settle()
    section = react.rerender(Section, props)
    let m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    let task0 = taskWrappers(m1).find((node) => node.props['data-tower-task-index'] === 0)
    disclosureIn(task0).props.onClick()
    await settle()
    section = react.rerender(Section, props)
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    task0 = taskWrappers(m1).find((node) => node.props['data-tower-task-index'] === 0)
    assert.equal(m1.props['data-tower-mission-open'], 'true')
    assert.equal(task0.props['data-tower-task-open'], 'true')
    assert.ok(textOf(task0).includes('Old note'))
    let loadMore = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'load-more')
    loadMore.props.onClick()
    const cursorCall = connection.calls[connection.calls.length - 1]
    assert.equal(cursorCall.endpoint, 'towerUi/snapshot')
    assert.deepEqual(cursorCall.args, { request: { sessionId: 'session-page', cursor: 'cur-1', limit: 40 } })
    section = react.rerender(Section, props)
    let loadingMore = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'load-more')
    assert.equal(loadingMore.props.disabled, true)
    assert.equal(loadingMore.props['aria-busy'], 'true')
    assert.ok(textOf(loadingMore).includes(EN['section.loadingMore']))
    assert.ok(findNode(section, (node) => node.props && node.props.role === 'status' && textOf(node).includes(EN['section.loadingMore'])), 'page loading is an accessible status')
    assert.equal(missionWrappers(section).length, 2, 'the existing page stays visible while the next page loads')
    page2Failed = true
    page2Deferred.resolve(towerSecretFailure())
    await settle()
    section = react.rerender(Section, props)
    let text = textOf(section)
    assert.ok(text.includes(EN['section.loadMoreError']))
    assert.doesNotMatch(text, /SECRET|remote-access|private|stack/i)
    assert.deepEqual(missionWrappers(section).map((node) => node.props['data-tower-mission']), ['M1', 'M2'], 'a failed page keeps prior data')
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    assert.equal(m1.props['data-tower-mission-open'], 'true', 'a failed page keeps expanded nodes')
    assert.equal(taskWrappers(m1).find((node) => node.props['data-tower-task-index'] === 0).props['data-tower-task-open'], 'true')
    const retryPage = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'retry-page')
    assert.ok(retryPage)
    retryPage.props.onClick()
    await settle()
    section = react.rerender(Section, props)
    actions = react.rerender(Actions, props)
    assert.deepEqual(missionWrappers(section).map((node) => node.props['data-tower-mission']), ['M1', 'M2', 'M3', 'M4'])
    assert.ok(textOf(actions).includes('2/5'))
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    assert.equal(m1.props['data-tower-mission-open'], 'true')
    assert.ok(textOf(m1).includes('Old note'))
    for (const id of ['M3', 'M4']) assert.equal(missionWrappers(section).find((node) => node.props['data-tower-mission'] === id).props['data-tower-mission-open'], 'false')
    detailRevision = 11
    loadMore = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'load-more')
    loadMore.props.onClick()
    const resetCall = connection.calls[connection.calls.length - 1]
    assert.deepEqual(resetCall.args, { request: { sessionId: 'session-page', cursor: 'cur-2', limit: 40 } })
    await settle()
    section = react.rerender(Section, props)
    actions = react.rerender(Actions, props)
    assert.deepEqual(missionWrappers(section).map((node) => node.props['data-tower-mission']), ['M1', 'M5'], 'cursorReset replaces the list with the new revision first page')
    m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    const m5 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M5')
    text = textOf(m1)
    assert.ok(text.includes('M1 new title'))
    assert.equal(m1.props['data-tower-mission-open'], 'true', 'expansion memory is keyed by id and survives cursorReset')
    assert.equal(m5.props['data-tower-mission-open'], 'false', 'the new node starts collapsed')
    task0 = taskWrappers(m1).find((node) => node.props['data-tower-task-index'] === 0)
    assert.equal(task0.props['data-tower-task-open'], 'true', 'task expansion survives the revision replacement')
    assert.ok(textOf(task0).includes('New note'), 'open task details refresh for the new revision')
    assert.ok(textOf(actions).includes('1/2'))
    loadMore = findNode(section, (node) => node.props && node.props['data-tower-action'] === 'load-more')
    assert.ok(loadMore, 'the replacement page keeps its own nextCursor')
    const endpoints = new Set(connection.calls.map((call) => call.endpoint))
    assert.deepEqual([...endpoints].sort(), ['towerUi/snapshot', 'towerUi/taskDetail'])
    const signals = new Set(connection.calls.map((call) => call.signal))
    assert.equal(signals.size, 1)
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(connection.calls[0].signal.aborted, true)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
  }
})

test('#269 section copy is bilingual, localized through seats and honest about stale/empty states', async () => {
  const { EN, ZH } = loadClientCatalog()
  const keys = Object.keys(EN).filter((key) => towerSectionStorePrefixes().some((prefix) => key.startsWith(prefix))).sort()
  assert.equal(keys.length, 31, '27 section strings plus 4 task status labels')
  for (const key of keys) {
    assert.equal(typeof EN[key], 'string', `en ${key}`)
    assert.equal(typeof ZH[key], 'string', `zh ${key}`)
    assert.ok(EN[key].trim() !== '' && ZH[key].trim() !== '')
    assert.ok(EN[key].length <= 240 && ZH[key].length <= 240)
    assert.doesNotMatch(EN[key], /\btower_[a-z]/, `${key} must not name an internal tool id`)
    assert.doesNotMatch(EN[key], /\bmode\.[A-Za-z]/i, `${key} must not name a config key`)
    assert.doesNotMatch(EN[key], /\/tower\s/i, `${key} must not quote an internal command`)
    assert.doesNotMatch(ZH[key], /(?:mission|batch|doctor|board|archive|preset|worktree|review|lease|host|state|worker|reviewer)/i, `${key} leaves a glossary word untranslated`)
  }
  assert.equal(EN['section.title'], 'Tower')
  assert.equal(ZH['section.title'], 'Tower')
  assert.equal(EN['section.loading'], 'Loading missions…')
  assert.equal(ZH['section.loading'], '正在载入任务线…')
  assert.equal(EN['section.empty'], 'No missions yet.')
  assert.equal(ZH['section.empty'], '暂无任务线。')
  assert.equal(EN['enum.taskStatus.in_progress'], 'in progress')
  assert.equal(ZH['enum.taskStatus.in_progress'], '进行中')
  assert.match(EN['section.stale'], /out of date/)
  assert.match(ZH['section.stale'], /过期/)
  const staleCopy = [EN['section.stale'], EN['section.staleTag'], ZH['section.stale'], ZH['section.staleTag']].join(' ')
  assert.doesNotMatch(staleCopy, /\blive\b/i, 'stale copy never claims live data')
  const connection = createTowerConnection({
    'towerUi/snapshot': () => towerOk(towerSnapshot({ revision: 4, totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 }, missions: [] })),
  })
  const timers = installFakeTimers()
  try {
    const { react, Section, Actions, ZH: zh } = await towerComponents({ connection })
    const props = { sessionId: 'session-zh', t: dictionaryT(zh), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    const section = react.rerender(Section, props)
    const actions = react.rerender(Actions, props)
    assert.ok(textOf(section).includes(zh['section.empty']))
    assert.ok(textOf(actions).includes('0/0'))
    assert.equal(actions.props['aria-label'], '0 条任务线，已完成 0 条')
    assert.doesNotMatch(textOf(section), /section\.empty|No missions yet/)
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
  }
})

test('#269 section source is read-only: no storage, DOM, fetch or tower write paths', async () => {
  const source = fs.readFileSync(path.join(CLIENT_DIR, 'client.section.js'), 'utf8')
  assert.doesNotMatch(source, /localStorage|sessionStorage|\bcookie\b|indexedDB|XMLHttpRequest|WebSocket|\bfetch\s*\(/)
  assert.doesNotMatch(source, /\bdocument\./)
  assert.doesNotMatch(source, /tower_(?:init|mission|reconcile|inspect|complete)|writeState|appendActivity|writeBoard|host\.call/)
  assert.match(source, /const REMOTE = 'towerUi\/'/)
  assert.match(source, /callTowerUi\('snapshot'/)
  assert.match(source, /callTowerUi\('taskDetail'/)
  const connection = createTowerConnection({
    'towerUi/snapshot': () => towerOk(towerSnapshot({ revision: 1, missions: [towerMission({ id: 'M1' })] })),
    'towerUi/taskDetail': () => towerOk({ active: true, available: true, revision: 1, missionId: 'M1', mission: null, tasks: null, task: null }),
  })
  const timers = installFakeTimers()
  let storageTouched = false
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() { storageTouched = true; throw new Error('browser storage must not be read or written by #269') },
  })
  try {
    const { react, Section, Actions, EN } = await towerComponents({ connection })
    const props = { sessionId: 'session-readonly', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Actions, props)
    react.rerender(Section, props)
    await settle()
    let section = react.rerender(Section, props)
    const m1 = missionWrappers(section).find((node) => node.props['data-tower-mission'] === 'M1')
    disclosureIn(m1).props.onClick()
    await settle()
    section = react.rerender(Section, props)
    assert.ok(textOf(section).includes('M1'))
    assert.equal(storageTouched, false)
    for (const call of connection.calls) {
      assert.equal(call.channel, '/api')
      assert.ok(call.endpoint === 'towerUi/snapshot' || call.endpoint === 'towerUi/taskDetail')
      assert.deepEqual(Object.keys(call.args), ['request'])
    }
    react.unmount(Section)
    react.unmount(Actions)
    assert.equal(storageTouched, false)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
    if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor)
    else delete globalThis.localStorage
  }
})

const SECTION_CHUNKS = [
  'client.cards.js', 'client.denied.js', 'client.dock.js', 'client.helpers.js', 'client.locales.js',
  'client.mode.js', 'client.overlay.js', 'client.section.js', 'client.styles.js', 'client.toolview.js',
]
function budgetCheck(files, entrySource, ceiling = 3600) {
  const errors = []
  const sizes = files.map((file) => ({ name: file.name, lines: file.lines }))
  for (const file of sizes) {
    if (file.name === 'client.js') {
      if (file.lines > 800) errors.push(`${file.name} is ${file.lines} lines (architecture cap: <= 800)`)
    } else if (file.lines > 400) {
      errors.push(`${file.name} is ${file.lines} lines (split target: <= 400)`)
    }
  }
  const total = sizes.reduce((sum, file) => sum + (file.name === 'client.locales.js' ? 0 : file.lines), 0)
  if (total < 1782) errors.push(`logic total ${total} fell below the 1782-line floor`)
  if (total > ceiling) errors.push(`logic total ${total} exceeds the ${ceiling}-line ceiling`)
  const chunks = sizes.filter((file) => file.name !== 'client.js').map((file) => file.name).sort()
  if (JSON.stringify(chunks) !== JSON.stringify(SECTION_CHUNKS.slice().sort())) errors.push('chunk list differs from the ten pinned chunks')
  for (const name of SECTION_CHUNKS) if (!entrySource.includes(`'./${name}'`)) errors.push(`${name} must be loaded by the entry`)
  return { total, sizes, errors }
}
test('#276 budget amendment is pinned: 3,600 logic ceiling, ten internal chunks, root client <= 800 lines with red mutations', () => {
  const files = CLIENT_FILES.map((name) => ({
    name, lines: fs.readFileSync(path.join(CLIENT_DIR, name), 'utf8').split('\n').length,
  }))
  const real = budgetCheck(files, SOURCE)
  assert.deepEqual(real.errors, [], JSON.stringify(real.errors))
  assert.equal(real.total, 3471, 'measured root entry + nine logic chunks excluding client.locales.js')
  assert.equal(real.sizes.find((file) => file.name === 'client.js').lines, 792)
  assert.equal(real.sizes.find((file) => file.name === 'client.section.js').lines, 377)
  const oldCeiling = budgetCheck(files, SOURCE, 3300)
  assert.ok(oldCeiling.errors.some((message) => /exceeds the 3300-line ceiling/.test(message)), 'the merged root entry does not fit the pre-amendment 3,300 ceiling')
  assert.ok(!oldCeiling.errors.some((message) => /exceeds the 3600-line ceiling/.test(message)))
  // Mutation 1: adding lines only to the section chunk crosses its 400-line cap.
  const overFile = files.map((file) => file.name === 'client.section.js' ? { name: file.name, lines: file.lines + 24 } : file)
  const fileResult = budgetCheck(overFile, SOURCE)
  assert.ok(fileResult.errors.some((message) => /client\.section\.js is 401 lines/.test(message)), JSON.stringify(fileResult.errors))
  // Mutation 1b: the merged root entry is bounded by the 800-line architecture cap.
  const overEntry = files.map((file) => file.name === 'client.js' ? { name: file.name, lines: file.lines + 9 } : file)
  const entryResult = budgetCheck(overEntry, SOURCE)
  assert.ok(entryResult.errors.some((message) => /client\.js is 801 lines \(architecture cap/.test(message)), JSON.stringify(entryResult.errors))
  // Mutation 2: spreading 300 extra logic lines inside existing per-file headroom crosses only the 3,600 ceiling.
  const spread = { 'client.overlay.js': 100, 'client.mode.js': 100, 'client.denied.js': 50, 'client.toolview.js': 50 }
  const overTotal = files.map((file) => spread[file.name] ? { name: file.name, lines: file.lines + spread[file.name] } : file)
  const totalResult = budgetCheck(overTotal, SOURCE)
  assert.equal(totalResult.total, 3771)
  assert.deepEqual(totalResult.errors, ['logic total 3771 exceeds the 3600-line ceiling'])
  // Mutation 3: deleting the section chunk from the shipped set breaks the ten-chunk pin.
  const deleted = budgetCheck(files.filter((file) => file.name !== 'client.section.js'), SOURCE)
  assert.ok(deleted.errors.includes('chunk list differs from the ten pinned chunks'))
  // Mutation 4: leaving the chunk on disk but not loaded by the root entry breaks the loader pin.
  const unloaded = budgetCheck(files, SOURCE.replace("'./client.section.js',", ''))
  assert.deepEqual(unloaded.errors, ['client.section.js must be loaded by the entry'])
})

test('#269 polling interval and endpoint are load-bearing (mutated-chunk negative proof)', async () => {
  const source = fs.readFileSync(path.join(CLIENT_DIR, 'client.section.js'), 'utf8')
  assert.match(source, /const POLL_MS = 1500/)
  const verify = (delays) => assert.ok(delays.length > 0 && delays.every((delay) => delay >= 1000 && delay <= 2000), `poll delays ${delays.join(',')} outside bounded 1-2 s`)
  const mutatedDelay = source.replace('const POLL_MS = 1500', 'const POLL_MS = 50')
  assert.notEqual(mutatedDelay, source)
  const connection = createTowerConnection({
    'towerUi/snapshot': () => towerOk(towerSnapshot({ revision: 1, totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 }, missions: [] })),
  })
  const timers = installFakeTimers()
  try {
    const { react, Section, EN } = await towerComponents({ connection, chunkSources: { 'client.section.js': mutatedDelay } })
    const props = { sessionId: 'session-mutated', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Section, props)
    await settle()
    const section = react.rerender(Section, props)
    assert.ok(section, 'the mutated chunk still renders the ready section')
    assert.throws(() => verify(timers.delays), /outside bounded 1-2 s/, 'the unbounded delay reddens the polling assertion')
    react.unmount(Section)
    assert.equal(timers.count(), 0)
  } finally {
    timers.restore()
  }
  const mutatedEndpoint = source.replace("const REMOTE = 'towerUi/'", "const REMOTE = 'towerUi/write/'")
  assert.notEqual(mutatedEndpoint, source)
  const writeConnection = createTowerConnection({
    'towerUi/write/snapshot': () => towerOk(towerSnapshot({ revision: 1, totals: { missions: 0, done: 0, open: 0, inProgress: 0, executing: 0 }, missions: [] })),
  })
  const timers2 = installFakeTimers()
  try {
    const { react, Section, EN } = await towerComponents({ connection: writeConnection, chunkSources: { 'client.section.js': mutatedEndpoint } })
    const props = { sessionId: 'session-mutated-endpoint', t: dictionaryT(EN), presentation: 'docked', dismissOverlay() {} }
    react.rerender(Section, props)
    await settle()
    const endpoints = writeConnection.calls.map((call) => call.endpoint)
    assert.ok(endpoints.length > 0)
    assert.throws(() => assert.deepEqual(endpoints, ['towerUi/snapshot']), /towerUi\/write\/snapshot/, 'a write-shaped endpoint reddens the read-only RPC assertion')
    react.unmount(Section)
    assert.equal(timers2.count(), 0)
  } finally {
    timers2.restore()
  }
})
