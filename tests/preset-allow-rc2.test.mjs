// F189 / #336: on 0.3.0-rc.2 the web bundle moves the native tool providers
// (dsh-tool-fs, dsh-tool-fs-search, dsh-tool-pwsh) out of the host plane and
// into each agent preset's own scope. Their registrations are then the preset
// scope's OWN contributions: tools.restrict({ allow }) validates names only
// against names(scope).restrictable (global + inherited, NOT own), while a
// restriction installed on the preset scope DOES apply to every agent below
// it. Narrowing the preset list to the global restrictable set therefore kept
// only tower_* names and hid read/glob/grep/pwsh. These tests pin the rc.2
// shape: declared native tools stay visible, non-allowed Tower tools stay
// hidden, and the retired skill name still drops.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { applyPresetAllow, presetAllowDrops, presetToolAllow } from '../host/tool-profiles.js'
import { toolMaskCheck } from '../host/tool-masks.js'
import { PRESET_ALLOWS, planPresetMask } from '../domain/exposure.js'

/** Global host-plane Tower tools registered on the root tools service. */
const TOWER_NAMES = [
  'tower_complete',
  'tower_finding',
  'tower_inbox',
  'tower_inspect',
  'tower_merge',
  'tower_mission',
  'tower_plan',
  'tower_review',
  'tower_send',
  'tower_spawn',
  'tower_verify',
]

/** Native names each shipped preset mounts inside its own scope on rc.2. */
const NATIVE_BY_PRESET = {
  'tower-worker': ['read', 'write', 'edit', 'glob', 'grep', 'pwsh'],
  'tower-reviewer': ['read', 'glob', 'grep'],
  'tower-survey': ['read', 'glob', 'grep'],
  'tower-survey-sandbox': ['read', 'write', 'edit', 'glob', 'grep', 'pwsh'],
}

const sorted = (list) => [...list].sort()

/**
 * An rc.2-shaped registry scoped to a preset:
 * - names(scope) reports only the GLOBAL restrictable layer (the preset's own
 *   native registrations are own-layer and never restrictable);
 * - restrict({ allow }) validates allow names against that set and throws;
 * - restrict({ deny }) accepts any name;
 * - restrictions installed at the preset scope apply to the child agent view,
 *   including the preset's own native tools;
 * - getAll()/getAll(ctx) offer the registered tools, in the variants below.
 *
 * offeredVia:
 *   'getAll'      — getAll() lists every registered tool, getAll(ctx) only globals
 *   'getAllCtx'   — getAll() lists only globals, getAll(ctx) lists every tool
 *   'visibleOnly' — both reads list only globals; native tools are merely
 *                   registered/visible in the preset layer (the timing-safe shape)
 */
function rc2Host({ preset = 'tower-survey', nativeNames = ['read', 'glob', 'grep'], offeredVia = 'getAll', nativeAtApply = true } = {}) {
  const registered = new Set(TOWER_NAMES)
  if (nativeAtApply) for (const name of nativeNames) registered.add(name)
  const restrictable = new Set(TOWER_NAMES)
  const rules = []
  const calls = []
  const offered = () => [...registered].map((name) => ({ name, description: 'probe ' + name }))
  const globalOnly = () => TOWER_NAMES.map((name) => ({ name, description: 'probe ' + name }))
  const tools = {
    names() {
      return { restrictable: new Set(restrictable), known: new Set(restrictable) }
    },
    getAll(scope) {
      if (offeredVia === 'getAllCtx') return scope === undefined ? globalOnly() : offered()
      if (offeredVia === 'visibleOnly') return globalOnly()
      // 'getAll': the no-arg read is complete; the ctx-proxy read is global.
      return scope === undefined ? offered() : globalOnly()
    },
    restrict(filter) {
      calls.push(filter)
      if (filter.allow === undefined && filter.deny === undefined) throw new Error('tools.restrict({}) is a no-op')
      if ([...(filter.allow ?? []), ...(filter.deny ?? [])].includes('run_code')) throw new Error('tools.restrict() cannot name run_code')
      const unknown = (filter.allow ?? []).filter((name) => !restrictable.has(name))
      if (unknown.length > 0) {
        throw new Error('tools.restrict() names unknown inherited tool' + (unknown.length > 1 ? 's' : '') + ' ' + unknown.map((n) => '"' + n + '"').join(', ') + '; known inherited tools: ' + [...restrictable].sort().join(', '))
      }
      const compiled = {}
      if (filter.allow !== undefined) compiled.allow = new Set(filter.allow)
      if (filter.deny !== undefined) compiled.deny = new Set(filter.deny)
      rules.push(compiled)
      return () => {
        const index = rules.indexOf(compiled)
        if (index >= 0) rules.splice(index, 1)
      }
    },
  }
  return {
    ctx: { tools },
    calls,
    rules,
    registerNatives() {
      for (const name of nativeNames) registered.add(name)
    },
    visible() {
      return sorted(
        [...registered].filter((name) =>
          rules.every((rule) => (rule.allow === undefined || rule.allow.has(name)) && (rule.deny === undefined || !rule.deny.has(name))),
        ),
      )
    },
  }
}

test('F189/rc.2: every shipped preset keeps its declared native tools and hides non-allowed Tower tools', () => {
  for (const [preset, nativeNames] of Object.entries(NATIVE_BY_PRESET)) {
    const host = rc2Host({ preset, nativeNames })
    const result = applyPresetAllow(host.ctx, preset)
    const declared = presetToolAllow(preset)
    const expected = sorted([...nativeNames, ...declared.filter((name) => TOWER_NAMES.includes(name))])
    assert.equal(result.applied, true, preset + ' installs a restriction')
    assert.deepEqual(host.visible(), expected, preset + ' keeps declared natives and allowed Tower tools, and nothing else')
    const last = host.calls.at(-1)
    assert.ok(last && Array.isArray(last.deny), preset + ' uses the deny namespace on rc.2 because allow cannot name own-scope tools')
    assert.equal(last.allow, undefined, preset + ' never asks allow for names the scope cannot restrict')
    for (const native of nativeNames) assert.equal(last.deny.includes(native), false, native + ' is not denied to ' + preset)
    const notAllowed = TOWER_NAMES.filter((name) => !declared.includes(name))
    assert.ok(notAllowed.includes('tower_merge') && notAllowed.includes('tower_spawn'), 'the probe surface has non-allowed Tower tools')
    for (const hidden of notAllowed) {
      assert.ok(last.deny.includes(hidden), hidden + ' is denied to ' + preset)
      assert.equal(host.visible().includes(hidden), false, hidden + ' is absent from ' + preset)
    }
    if (preset === 'tower-survey' || preset === 'tower-survey-sandbox') {
      assert.ok(notAllowed.includes('tower_send'), 'tower_send is not declared for ' + preset)
      assert.equal(host.visible().includes('tower_send'), false, 'tower_send stays hidden to ' + preset)
    }
    assert.equal(host.visible().includes('skill'), false, 'retired skill is absent')
    assert.deepEqual(result.dropped, ['skill'], 'only the genuinely unknown retired name drops')
    assert.equal(host.calls.length, 1, preset + ' installs exactly one restriction')
  }
})

test('F189/rc.2: offered names read through getAll() or getAll(ctx) are enough to choose the inverted mask', () => {
  for (const offeredVia of ['getAll', 'getAllCtx', 'visibleOnly']) {
    const host = rc2Host({ preset: 'tower-survey', offeredVia })
    const result = applyPresetAllow(host.ctx, 'tower-survey')
    assert.equal(result.applied, true, offeredVia + ': restriction installed')
    assert.equal(result.mode, 'deny', offeredVia + ': inverted deny mask chosen')
    assert.deepEqual(result.dropped, ['skill'], offeredVia + ': skill is still the only dropped name')
    for (const native of ['read', 'glob', 'grep']) {
      assert.equal(host.calls.at(-1).deny.includes(native), false, offeredVia + ': ' + native + ' is not denied')
      assert.ok(host.visible().includes(native), offeredVia + ': ' + native + ' stays visible')
    }
    assert.equal(host.visible().includes('tower_spawn'), false, offeredVia + ': tower_spawn is absent')
    assert.equal(host.visible().includes('tower_merge'), false, offeredVia + ': tower_merge is absent')
  }
})

test('F189/rc.2: natives registered AFTER the preset policy still stay visible', () => {
  // EntryTree.update starts sibling rows concurrently, so the policy row may
  // run before dsh-tool-fs has registered read/glob/grep. The inverted mask
  // must not depend on those names being offered at apply time.
  const host = rc2Host({ preset: 'tower-survey', offeredVia: 'getAll', nativeAtApply: false })
  const result = applyPresetAllow(host.ctx, 'tower-survey')
  assert.equal(result.applied, true)
  assert.equal(result.mode, 'deny')
  assert.equal(host.visible().includes('read'), false, 'not registered yet')
  host.registerNatives()
  assert.deepEqual(
    host.visible(),
    sorted(['read', 'glob', 'grep', 'tower_mission', 'tower_inspect', 'tower_finding', 'tower_inbox', 'tower_complete']),
    'late native registrations in the preset scope remain visible; non-allowed Tower tools stay denied',
  )
  for (const hidden of ['tower_merge', 'tower_spawn', 'tower_send', 'tower_review', 'tower_verify', 'tower_plan']) {
    assert.equal(host.visible().includes(hidden), false, hidden + ' is absent')
  }
  assert.equal(host.visible().includes('skill'), false)
  assert.deepEqual(result.dropped, ['skill'])
})

test('F189: planPresetMask keeps the F188 allow shape when restrictable covers the live names', () => {
  // rc.1 shape: the native tools are in the restrictable namespace; only the
  // retired skill is missing and it is not offered, so allow is unchanged.
  const survey = presetToolAllow('tower-survey')
  const restrictable = new Set([...survey.filter((name) => name !== 'skill'), 'tower_merge', 'tower_spawn'])
  const offered = new Set([...survey.filter((name) => name !== 'skill'), 'tower_merge', 'tower_spawn'])
  const plan = planPresetMask('tower-survey', restrictable, offered)
  assert.equal(plan.mode, 'allow')
  assert.deepEqual(plan.allow, survey.filter((name) => name !== 'skill'))
  assert.deepEqual(plan.deny, [])
  assert.deepEqual(plan.dropped, ['skill'])
  assert.deepEqual(plan.offeredDropped, [])

  // A null restrictable set is the 0.2.x unknown-host shape: full list as before.
  assert.deepEqual(planPresetMask('tower-survey', null, offered), {
    mode: 'legacy',
    allow: [...survey],
    deny: [],
    dropped: [],
    offeredDropped: [],
  })
  // An unknown preset names nothing.
  assert.deepEqual(planPresetMask('custom-worker', restrictable, offered), {
    mode: 'none',
    allow: [],
    deny: [],
    dropped: [],
    offeredDropped: [],
  })
})

test('F189: planPresetMask inverts on rc.2 and records only unknown retired names as dropped', () => {
  const plan = planPresetMask(
    'tower-survey',
    new Set(TOWER_NAMES),
    new Set([...TOWER_NAMES, 'read', 'glob', 'grep']),
  )
  assert.equal(plan.mode, 'deny')
  for (const hidden of ['tower_merge', 'tower_plan', 'tower_review', 'tower_spawn', 'tower_verify', 'tower_send']) {
    assert.ok(plan.deny.includes(hidden), hidden + ' is in offered minus intendedAllow')
  }
  for (const kept of ['read', 'glob', 'grep', 'tower_mission', 'tower_inspect', 'tower_finding', 'tower_inbox', 'tower_complete']) {
    assert.equal(plan.deny.includes(kept), false, kept + ' is never denied')
    assert.ok(plan.allow.includes(kept), kept + ' stays in the declared kept set')
  }
  assert.deepEqual(plan.dropped, ['skill'])
  assert.deepEqual(plan.offeredDropped, [])
  // Even before any native provider registers, the missing non-retired native
  // names choose the inversion rather than a narrowing that would hide them.
  const early = planPresetMask('tower-survey', new Set(TOWER_NAMES), new Set(TOWER_NAMES))
  assert.equal(early.mode, 'deny')
  assert.deepEqual(early.dropped, ['skill'])
  assert.equal(early.deny.includes('tower_spawn'), true)
})

test('F189: doctor tool-masks warns when a preset mask drops a declared name the host offers', () => {
  // A host that offers skill while restrictable excludes it: the allow path
  // has to drop an offered declared name, which is a live tool loss. The row
  // must warn naming the preset and the dropped name (not stay pass).
  const survey = presetToolAllow('tower-survey')
  const restrictable = new Set(survey.filter((name) => name !== 'skill'))
  const offered = [...survey, 'tower_merge', 'tower_spawn'].map((name) => ({ name }))
  const calls = []
  const ctx = {
    tools: {
      names: () => ({ restrictable: new Set(restrictable), known: new Set(restrictable) }),
      getAll: () => offered,
      restrict(filter) {
        calls.push(filter)
        return () => {}
      },
    },
  }
  const result = applyPresetAllow(ctx, 'tower-survey')
  assert.equal(result.applied, true)
  assert.equal(result.mode, 'allow')
  assert.deepEqual(calls[0].allow, survey.filter((name) => name !== 'skill'))
  assert.deepEqual(result.dropped, ['skill'])
  const recorded = presetAllowDrops().at(-1)
  assert.equal(recorded.preset, 'tower-survey')
  assert.deepEqual(recorded.dropped, ['skill'])
  assert.deepEqual(recorded.offered, ['skill'], 'the ledger separates names the host actually offered from unknown drops')
  // Read-only doctor view of the ledgers, without installing any mask.
  const row = toolMaskCheck({ get: () => undefined, on: () => () => {} })
  assert.equal(row.id, 'tool-masks')
  assert.equal(row.status, 'warn')
  assert.match(row.detail, /tower-survey/)
  assert.match(row.detail, /skill/)
  assert.match(row.detail, /declared tools the host offers/)
  assert.match(row.action, /environment health check/)
})
// ---------------------------------------------------------------------------
// Real-package probe: 0.3.0-rc.2 ToolsService + dsh-scope + Cordis.
// Skipped cleanly when the packages are not installed beside this checkout.
// Point DSH_TOWER_RC2_PACKAGES at a node_modules/@deepseek-ai directory (or
// run npm install @deepseek-ai/dsh-tools@0.3.0-rc.2
// @deepseek-ai/dsh-scope@0.3.0-rc.2 @deepseek-ai/cordis@4.2.0 in a temp dir).
// ---------------------------------------------------------------------------

function findRc2Packages() {
  const candidates = []
  if (typeof process.env.DSH_TOWER_RC2_PACKAGES === 'string' && process.env.DSH_TOWER_RC2_PACKAGES !== '') {
    candidates.push(process.env.DSH_TOWER_RC2_PACKAGES)
  }
  const temps = new Set([os.tmpdir(), process.env.TEMP, process.env.TMP, 'C:\\Users\\32256\\AppData\\Local\\Temp'])
  for (const temp of temps) {
    if (typeof temp !== 'string' || temp === '') continue
    candidates.push(path.join(temp, 'm256-pkg', 'node_modules', '@deepseek-ai'))
    candidates.push(path.join(temp, 'node_modules', '@deepseek-ai'))
  }
  for (const dir of candidates) {
    try {
      if (!fs.existsSync(path.join(dir, 'dsh-tools', 'package.json'))) continue
      if (!fs.existsSync(path.join(dir, 'dsh-scope', 'package.json'))) continue
      if (!fs.existsSync(path.join(dir, 'cordis', 'package.json'))) continue
      const toolsVersion = JSON.parse(fs.readFileSync(path.join(dir, 'dsh-tools', 'package.json'), 'utf8')).version
      const scopeVersion = JSON.parse(fs.readFileSync(path.join(dir, 'dsh-scope', 'package.json'), 'utf8')).version
      if (toolsVersion !== '0.3.0-rc.2' || scopeVersion !== '0.3.0-rc.2') continue
      return dir
    } catch {
      // try the next candidate
    }
  }
  return null
}

async function mountRealRc2(scopeDir, { preset, nativeNames, nativeAtApply }) {
  const { Context } = await import(pathToFileURL(path.join(scopeDir, 'cordis', 'lib', 'index.js')).href)
  const { ToolsService, defineTool } = await import(pathToFileURL(path.join(scopeDir, 'dsh-tools', 'lib', 'index.js')).href)
  const { NativeToolRegistry } = await import(pathToFileURL(path.join(scopeDir, 'dsh-tools', 'lib', 'pipeline.js')).href)
  const { createScope } = await import(pathToFileURL(path.join(scopeDir, 'dsh-scope', 'lib', 'index.js')).href)

  const root = new Context()
  await root.plugin({
    name: 'm256-system-prompt-stub',
    apply(ctx) {
      ctx.provide('systemPrompt', {
        tools() {},
        section() {
          return () => {}
        },
        getSectionOrder() {
          return 0
        },
      })
    },
  })
  await root.plugin(ToolsService)
  root.tools.setRoot(new NativeToolRegistry())
  const defineProbe = (name) =>
    defineTool({
      name,
      description: 'M256 probe ' + name,
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      execute: async () => name,
    })
  for (const name of TOWER_NAMES) root.tools.register(defineProbe(name))

  const presetKey = {}
  const presetScope = createScope(root, presetKey)
  let result
  const policy = {
    name: 'm256-preset-policy',
    inject: ['tools'],
    apply(ctx) {
      result = applyPresetAllow(ctx, preset)
    },
  }
  const natives = {
    name: 'm256-preset-natives',
    inject: ['tools'],
    apply(ctx) {
      for (const name of nativeNames) ctx.tools.register(defineProbe(name))
    },
  }
  if (nativeAtApply) {
    await presetScope.ctx.plugin(natives)
    await presetScope.ctx.plugin(policy)
  } else {
    // The policy row runs first; native providers register into the SAME
    // preset scope afterwards, as EntryTree.update's sibling rows can.
    await presetScope.ctx.plugin(policy)
    await presetScope.ctx.plugin(natives)
  }
  const agentKey = {}
  createScope(root, agentKey, { parent: presetKey })
  const visible = sorted(root.tools.getAll(agentKey).map((tool) => tool.name))
  await root.fiber.dispose()
  return { result, visible }
}

test('F189/rc.2 real-package probe: real ToolsService keeps native tools visible under the preset mask', async (t) => {
  const scopeDir = findRc2Packages()
  if (scopeDir === null) {
    t.skip('0.3.0-rc.2 packages not installed (set DSH_TOWER_RC2_PACKAGES to probe)')
    return
  }
  const cases = [
    { preset: 'tower-survey', nativeNames: ['read', 'glob', 'grep'], nativeAtApply: true },
    { preset: 'tower-survey', nativeNames: ['read', 'glob', 'grep'], nativeAtApply: false },
    { preset: 'tower-worker', nativeNames: ['read', 'write', 'edit', 'glob', 'grep', 'pwsh'], nativeAtApply: false },
  ]
  for (const entry of cases) {
    const { preset, nativeNames } = entry
    const { result, visible } = await mountRealRc2(scopeDir, entry)
    const declared = presetToolAllow(preset)
    const expected = sorted([...nativeNames, ...declared.filter((name) => TOWER_NAMES.includes(name))])
    assert.equal(result.applied, true, preset + ' nativeAtApply=' + entry.nativeAtApply + ': restriction installed')
    assert.equal(result.mode, 'deny', preset + ': real rc.2 takes the inverted deny mask')
    assert.deepEqual(result.dropped, ['skill'], preset + ': skill remains the only dropped name')
    assert.deepEqual(visible, expected, preset + ' nativeAtApply=' + entry.nativeAtApply + ': child surface')
    for (const hidden of ['tower_merge', 'tower_plan', 'tower_review', 'tower_spawn', 'tower_verify']) {
      assert.equal(visible.includes(hidden), false, hidden + ' is absent from the real rc.2 child')
    }
    if (preset !== 'tower-worker') assert.equal(visible.includes('tower_send'), false, 'tower_send is absent from ' + preset)
    assert.equal(visible.includes('skill'), false, 'the retired skill name never appears')
  }
  assert.equal(PRESET_ALLOWS['tower-survey'].includes('skill'), true, 'the shipped table still declares skill (dropped on this host)')
})
