import './helpers/ptc-stub.mjs'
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
import { applyPresetAllow, presetAllowDrops, presetAllowFailures, presetToolAllow } from '../host/tool-profiles.js'
import { toolMaskCheck } from '../host/tool-masks.js'
import { PRESET_ALLOWS, planPresetMask, presetShellFor } from '../domain/exposure.js'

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
  // M323 / ADR 0026 live facade surface: the sole orchestration tool + direct tower tools.
  'tower_script',
  'tower_mode',
  'tower_reload',
]

/**
 * Native names each shipped preset mounts inside its own scope on rc.2
 * (#393): the writable presets carry the platform shell, reviewer and
 * read-only survey none.
 * @param {string} [platform]
 */
function nativeByPreset(platform = process.platform) {
  const shell = presetShellFor(platform)
  return {
    'tower-worker': ['read', 'write', 'edit', 'glob', 'grep', shell],
    'tower-reviewer': ['read', 'glob', 'grep'],
    'tower-survey': ['read', 'glob', 'grep'],
    'tower-survey-sandbox': ['read', 'write', 'edit', 'glob', 'grep', shell],
  }
}

const sorted = (list) => [...list].sort()

/**
 * An rc.2-shaped registry scoped to a preset (R321 F256-1):
 * - the preset ctx carries the dsh-scope tag (a Symbol('dsh.scope') own key),
 *   so scopeKeyOf(ctx) finds the real scope key;
 * - names() / names(ctx) are unscoped global reads; ONLY names(scopeKey)
 *   reports the preset's own native registrations in `known`;
 * - restrict({ allow }) validates allow names against `restrictable` only
 *   (global + inherited), and throws for own-scope names;
 * - restrict({ deny }) accepts any name, restrictions installed at the preset
 *   scope apply to the child agent view, and every successful restrict emits
 *   `tools/change` again (ToolsService.notifyChange);
 * - registering native tools appends to the preset's own layer and emits
 *   `tools/change` like the real rc.2 layer effect.
 *
 * offeredVia (what the offered getAll() reads return):
 *   'scopeKey'     — real rc.2 shape: only getAll(scopeKey) returns the preset's
 *                    own tools; no-arg getAll()/getAll(ctx) return globals only
 *   'unscoped'     — a host whose no-arg getAll() also includes the own layer
 *   'ctx'          — a host that keys offered reads by the ctx proxy
 *   'globalsOnly'  — a partial offered read (globals only); the layer-known
 *                    names from names(scopeKey) must still make the deny mask
 *                    complete
 * root:
 *   'native'       — the registry offers registered tools through getAll()
 *   'ptc'          — rc.2 dsh-tool-registry-ptc.getAll() always returns only
 *                    the run_code program entry; names(scopeKey) still reports
 *                    every layer registration
 */
function rc2Host({ preset = 'tower-survey', nativeNames = ['read', 'glob', 'grep'], offeredVia = 'scopeKey', nativeAtApply = true, root = 'native' } = {}) {
  const scopeKey = {}
  const kScope = Symbol('dsh.scope')
  const globalNames = new Set(TOWER_NAMES)
  const own = new Set(nativeAtApply ? nativeNames : [])
  const restrictable = new Set(TOWER_NAMES)
  const rules = []
  const calls = []
  const listeners = new Set()
  const effects = []
  let events = 0
  const runCode = { name: 'run_code', description: 'PTC program entry' }
  const asDefs = (names) => [...names].map((name) => ({ name, description: 'probe ' + name }))
  const emitChange = () => {
    events += 1
    for (const listener of [...listeners]) listener()
  }
  const admits = (name) => rules.every((rule) => (rule.allow === undefined || rule.allow.has(name)) && (rule.deny === undefined || !rule.deny.has(name)))
  const visibleGlobals = () => [...globalNames].filter(admits)
  const fullNames = () => new Set([...globalNames, ...own])
  const tools = {
    names(scope) {
      const base = new Set(restrictable)
      if (scope === scopeKey) return { restrictable: base, known: new Set([...base, ...own]) }
      return { restrictable: base, known: new Set(base) }
    },
    getAll(scope) {
      if (root === 'ptc') return [runCode]
      if (offeredVia === 'unscoped') return asDefs(fullNames())
      if (offeredVia === 'ctx') return scope === undefined ? asDefs(globalNames) : asDefs(fullNames())
      if (offeredVia === 'globalsOnly') return asDefs(globalNames)
      // 'scopeKey' (real rc.2): only the scope-keyed read returns the preset's
      // own layer; unscoped and ctx-proxy reads see the global layer only.
      // Inherited globals pass through the installed restrictions; the preset
      // scope's own registrations stay exempt from its own restrictions.
      if (scope === scopeKey) return asDefs([...visibleGlobals(), ...own])
      return asDefs(globalNames)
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
      emitChange()
      return () => {
        const index = rules.indexOf(compiled)
        if (index >= 0) rules.splice(index, 1)
        emitChange()
      }
    },
  }
  const ctx = {
    tools,
    [kScope]: scopeKey,
    on(event, listener) {
      if (event !== 'tools/change' || typeof listener !== 'function') return () => false
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') effects.push(dispose)
      return dispose
    },
  }
  return {
    ctx,
    calls,
    rules,
    get eventCount() {
      return events
    },
    get scopeKey() {
      return scopeKey
    },
    registerNative(name) {
      own.add(name)
      emitChange()
    },
    registerNatives(names = nativeNames) {
      for (const name of names) own.add(name)
      emitChange()
    },
    emitChange,
    dispose() {
      for (const off of effects.splice(0).reverse()) off()
    },
    visible() {
      return sorted([...fullNames()].filter(admits))
    },
  }
}

test('F189/rc.2 + #393: every shipped preset keeps its declared native tools and hides non-allowed Tower tools on both platforms', () => {
  for (const platform of ['win32', 'linux']) {
    const nativeTables = nativeByPreset(platform)
    for (const [preset, nativeNames] of Object.entries(nativeTables)) {
      const host = rc2Host({ preset, nativeNames })
      const result = applyPresetAllow(host.ctx, preset, platform)
      const declared = presetToolAllow(preset, platform)
      const expected = sorted([...nativeNames, ...declared.filter((name) => TOWER_NAMES.includes(name))])
      const label = `${preset} on ${platform}`
      assert.equal(result.applied, true, label + ' installs a restriction')
      assert.deepEqual(host.visible(), expected, label + ' keeps declared natives and allowed Tower tools, and nothing else')
      const last = host.calls.at(-1)
      assert.ok(last && Array.isArray(last.deny), label + ' uses the deny namespace on rc.2 because allow cannot name own-scope tools')
      assert.equal(last.allow, undefined, label + ' never asks allow for names the scope cannot restrict')
      for (const native of nativeNames) assert.equal(last.deny.includes(native), false, native + ' is not denied to ' + label)
      const writable = preset === 'tower-worker' || preset === 'tower-survey-sandbox'
      const shell = presetShellFor(platform)
      const otherShell = shell === 'pwsh' ? 'bash' : 'pwsh'
      if (writable) {
        assert.ok(nativeNames.includes(shell), label + ' mounts the platform shell')
        assert.equal(nativeNames.includes(otherShell), false, label + ' does not mount the other platform shell')
        assert.ok(result.allow.includes(shell), label + ' declares the platform shell')
        assert.equal(result.allow.includes(otherShell), false, label + ' never declares the other platform shell')
      } else {
        assert.equal(nativeNames.includes('bash') || nativeNames.includes('pwsh'), false, label + ' is shell-less')
        assert.equal(result.allow.includes('bash') || result.allow.includes('pwsh'), false, label + ' declares no shell')
      }
      const notAllowed = TOWER_NAMES.filter((name) => !declared.includes(name))
      assert.ok(notAllowed.includes('tower_merge') && notAllowed.includes('tower_spawn'), 'the probe surface has non-allowed Tower tools')
      for (const hidden of notAllowed) {
        assert.ok(last.deny.includes(hidden), hidden + ' is denied to ' + label)
        assert.equal(host.visible().includes(hidden), false, hidden + ' is absent from ' + label)
      }
      if (preset === 'tower-survey' || preset === 'tower-survey-sandbox') {
        assert.ok(notAllowed.includes('tower_send'), 'tower_send is not declared for ' + label)
        assert.equal(host.visible().includes('tower_send'), false, 'tower_send stays hidden to ' + label)
      }
      assert.equal(host.visible().includes('skill'), false, 'retired skill is absent')
      assert.deepEqual(result.dropped, ['skill'], 'only the genuinely unknown retired name drops')
      assert.equal(host.calls.length, 1, label + ' installs exactly one restriction')
    }
  }
})

test('F189/rc.2 + #393: a shell registered after the policy keeps exactly the platform shell for writable presets and none for read-only presets', () => {
  for (const platform of ['win32', 'linux']) {
    const shell = presetShellFor(platform)
    const otherShell = shell === 'pwsh' ? 'bash' : 'pwsh'
    for (const preset of ['tower-worker', 'tower-survey-sandbox']) {
      const label = `${preset} on ${platform}`
      const host = rc2Host({ preset, nativeNames: [], nativeAtApply: false })
      const result = applyPresetAllow(host.ctx, preset, platform)
      assert.equal(result.applied, true, label + ': initial deny mask installed')
      assert.equal(result.mode, 'deny', label + ': inverted mask chosen')
      assert.equal(host.calls.length, 1, label + ': exactly one initial restrict call')

      // The declared platform shell arrives late: it is already in the
      // intended allow-list, so it stays visible without extending deny.
      host.registerNative(shell)
      assert.equal(host.calls.length, 1, label + ': the declared late shell never extends the deny mask')
      assert.equal(host.visible().includes(shell), true, label + ': the declared late ' + shell + ' stays visible')
      assert.equal(result.deny.includes(shell), false, label + ': the returned deny ledger never includes the declared shell')

      // The other platform's shell is undeclared: the tools/change refresh
      // must subtract it just like any other late undeclared provider.
      host.registerNative(otherShell)
      assert.equal(host.calls.length, 2, label + ': the wrong-platform late shell extends the deny mask once')
      assert.deepEqual(host.calls[1], { deny: [otherShell] }, label + ': the additive rule denies only the wrong-platform shell')
      assert.equal(host.visible().includes(otherShell), false, label + ': the wrong-platform late ' + otherShell + ' is denied')
      assert.equal(host.visible().includes(shell), true, label + ': the declared shell remains visible')
      assert.ok(result.deny.includes(otherShell), label + ': the deny ledger records the wrong-platform shell')
      for (const kept of ['read', 'write', 'edit']) {
        host.registerNative(kept)
        assert.equal(host.visible().includes(kept), true, label + ': declared late ' + kept + ' stays visible')
      }
      host.dispose()
    }

    for (const preset of ['tower-reviewer', 'tower-survey']) {
      const label = `${preset} on ${platform}`
      const host = rc2Host({ preset, nativeNames: [], nativeAtApply: false })
      const result = applyPresetAllow(host.ctx, preset, platform)
      assert.equal(result.applied, true, label + ': initial deny mask installed')
      host.registerNative(shell)
      assert.equal(host.calls.length, 2, label + ': the late platform shell extends the deny mask once')
      assert.deepEqual(host.calls[1], { deny: [shell] }, label + ': the read-only preset denies the late platform shell')
      assert.equal(host.visible().includes(shell), false, label + ': the read-only preset never exposes ' + shell)
      host.registerNative(otherShell)
      assert.equal(host.calls.length, 3, label + ': the late other shell extends the deny mask once')
      assert.deepEqual(host.calls[2], { deny: [otherShell] }, label + ': the read-only preset denies the late other shell')
      assert.equal(host.visible().includes(otherShell), false, label + ': the read-only preset never exposes ' + otherShell)
      host.dispose()
    }
  }
})

test('F189/rc.2: offered names read through getAll(scopeKey), getAll() or getAll(ctx) are enough to choose the inverted mask', () => {
  for (const offeredVia of ['scopeKey', 'unscoped', 'ctx', 'globalsOnly']) {
    const host = rc2Host({ preset: 'tower-survey', offeredVia })
    if (offeredVia === 'scopeKey') {
      // Pin the real rc.2 read shape: the ctx is tagged with the dsh.scope
      // symbol, ONLY getAll(scopeKey) and names(scopeKey).known see the own
      // layer; no-arg and ctx-proxy reads return globals only.
      const namesOf = (list) => list.map((tool) => tool.name)
      assert.ok(namesOf(host.ctx.tools.getAll(host.scopeKey)).includes('read'), 'getAll(scopeKey) sees the preset-scope tools')
      assert.equal(namesOf(host.ctx.tools.getAll()).includes('read'), false, 'no-arg getAll() returns globals only')
      assert.equal(namesOf(host.ctx.tools.getAll(host.ctx)).includes('read'), false, 'getAll(ctx) returns globals only')
      assert.equal(host.ctx.tools.names(host.scopeKey).known.has('read'), true, 'names(scopeKey).known sees the preset-scope tools')
      assert.equal(host.ctx.tools.names().known.has('read'), false, 'names() is unscoped')
      assert.equal(host.ctx.tools.names(host.ctx).known.has('read'), false, 'names(ctx) is unscoped')
    }
    const result = applyPresetAllow(host.ctx, 'tower-survey')
    assert.equal(result.applied, true, offeredVia + ': restriction installed')
    assert.equal(result.mode, 'deny', offeredVia + ': inverted deny mask chosen')
    assert.deepEqual(result.dropped, ['skill'], offeredVia + ': skill is still the only dropped name')
    for (const native of ['read', 'glob', 'grep']) {
      assert.equal(host.calls.at(-1).deny.includes(native), false, offeredVia + ': ' + native + ' is not denied')
      assert.ok(host.visible().includes(native), offeredVia + ': ' + native + ' stays visible')
    }
    assert.ok(result.deny.includes('tower_spawn'), offeredVia + ': tower_spawn is in the deny ledger')
    assert.ok(result.deny.includes('tower_merge'), offeredVia + ': tower_merge is in the deny ledger')
    assert.equal(host.visible().includes('tower_spawn'), false, offeredVia + ': tower_spawn is absent')
    assert.equal(host.visible().includes('tower_merge'), false, offeredVia + ': tower_merge is absent')
  }
})

test('F189/rc.2: natives registered AFTER the preset policy still stay visible', () => {
  // EntryTree.update starts sibling rows concurrently, so the policy row may
  // run before dsh-tool-fs has registered read/glob/grep. The inverted mask
  // must not depend on those names being offered at apply time.
  const host = rc2Host({ preset: 'tower-survey', nativeAtApply: false })
  const result = applyPresetAllow(host.ctx, 'tower-survey')
  assert.equal(result.applied, true)
  assert.equal(result.mode, 'deny')
  assert.equal(host.visible().includes('read'), false, 'not registered yet')
  host.registerNatives()
  assert.deepEqual(
    host.visible(),
    sorted(['read', 'glob', 'grep', 'tower_script']),
    'late native registrations in the preset scope remain visible; non-allowed Tower tools stay denied',
  )
  for (const hidden of ['tower_merge', 'tower_spawn', 'tower_send', 'tower_review', 'tower_verify', 'tower_plan', 'tower_mode', 'tower_reload']) {
    assert.equal(host.visible().includes(hidden), false, hidden + ' is absent')
  }
  assert.equal(host.visible().includes('skill'), false)
  assert.deepEqual(result.dropped, ['skill'])
  assert.equal(host.calls.length, 1, 'declared late natives never extend the deny mask')
})

test('F189/rc.2/R321 F256-1: late-registered undeclared preset-scope tools are denied after tools/change', () => {
  // Real 0.3.0-rc.2 dsh-tool-fs registers read, write, edit, apply_patch
  // (applyPatch defaults to edit) and — once attachments are present —
  // read_image through ctx.inject. No shipped preset declares apply_patch or
  // read_image. The policy row can run before the fs row, so those names were
  // not in the initial offered snapshot; tools/change must extend the deny
  // mask before a worker or survey-sandbox child can inherit them.
  for (const preset of ['tower-worker', 'tower-survey-sandbox']) {
    const host = rc2Host({ preset, nativeNames: [], nativeAtApply: false })
    const result = applyPresetAllow(host.ctx, preset)
    assert.equal(result.applied, true, preset + ': initial deny mask installed')
    assert.equal(result.mode, 'deny', preset + ': inverted mask chosen')
    assert.equal(host.calls.length, 1, preset + ': exactly one initial restrict call')
    assert.equal(host.calls[0].allow, undefined, preset + ': never asks allow for own-scope names')
    assert.equal(host.visible().includes('read'), false, preset + ': no native registered yet')
    assert.equal(host.visible().includes('apply_patch'), false, preset + ': undeclared tool absent before registration')
    assert.equal(host.visible().includes('tower_spawn'), false, preset + ': non-allowed Tower tool denied from the start')

    // Declared natives register first: nothing new to deny, no extra restrict.
    host.registerNatives(['read', 'write', 'edit'])
    assert.equal(host.calls.length, 1, preset + ': declared natives never extend the deny mask')
    for (const kept of ['read', 'write', 'edit']) assert.ok(host.visible().includes(kept), preset + ': ' + kept + ' stays visible')

    // apply_patch registers in the same preset scope and emits tools/change.
    host.registerNative('apply_patch')
    assert.equal(host.calls.length, 2, preset + ': apply_patch extends the deny mask once')
    assert.deepEqual(host.calls[1], { deny: ['apply_patch'] }, preset + ': additive rule denies only the new undeclared name')
    assert.equal(host.visible().includes('apply_patch'), false, preset + ': late undeclared apply_patch is denied')

    // read_image arrives later (ctx.inject(['attachments'])) and emits again.
    host.registerNative('read_image')
    assert.equal(host.calls.length, 3, preset + ': read_image extends the deny mask once')
    assert.deepEqual(host.calls[2], { deny: ['read_image'] }, preset + ': second additive rule names read_image only')
    assert.equal(host.visible().includes('read_image'), false, preset + ': late undeclared read_image is denied')

    for (const kept of ['read', 'write', 'edit']) assert.ok(host.visible().includes(kept), preset + ': ' + kept + ' remains visible after the refresh')
    assert.equal(host.visible().includes('tower_spawn'), false, preset + ': global tower_spawn stays denied after the refresh')
    assert.equal(host.visible().includes('skill'), false, preset + ': retired skill never appears')

    // The returned ledger is updated with every name that ended up denied.
    for (const name of ['apply_patch', 'read_image', 'tower_spawn']) {
      assert.ok(result.deny.includes(name), preset + ': returned deny ledger includes ' + name)
    }
    for (const name of ['read', 'write', 'edit', 'run_code']) {
      assert.equal(result.deny.includes(name), false, preset + ': returned deny ledger never includes ' + name)
    }
    assert.equal(result.applied, true)

    // Re-entrancy: the initial restrict, three registration bursts and two
    // additive restrict calls each emit tools/change. The two re-entrant
    // emits from our own restrict calls must stop immediately (no recursion).
    assert.equal(host.eventCount, 6, preset + ': restrict calls and registration events are bounded')
    assert.equal(host.calls.length, 3, preset + ': no endless recursion in the tools/change handler')

    // Disposal is tied to the plugin lifecycle through ctx.effect(ctx.on(...)).
    host.dispose()
    host.registerNative('tower_late_after_dispose')
    assert.equal(host.calls.length, 3, preset + ': a disposed listener no longer extends the mask')
  }
})

test('F189/rc.2/R321 F256-1: a PTC-only root still gets a non-empty deny mask from layer names', () => {
  // Installed rc.2 dsh-tool-registry-ptc.getAll() returns only its run_code
  // program entry. ToolsService.names(scopeKey).known/restrictable walk the
  // layers regardless of the selected root, so the offered∪known∪restrictable
  // union still makes deny non-empty (undeclared Tower tools here, then the
  // late fs natives). No special-case note is needed: the mask is installed.
  const host = rc2Host({ preset: 'tower-worker', nativeNames: [], nativeAtApply: false, root: 'ptc' })
  assert.deepEqual(host.ctx.tools.getAll().map((tool) => tool.name), ['run_code'])
  assert.deepEqual(host.ctx.tools.getAll(host.scopeKey).map((tool) => tool.name), ['run_code'])
  const result = applyPresetAllow(host.ctx, 'tower-worker')
  assert.equal(result.applied, true, 'mask installed from layer names even though getAll offered only run_code')
  assert.equal(result.mode, 'deny')
  assert.ok(result.deny.length > 0, 'deny is non-empty from the global layer names')
  for (const hidden of ['tower_spawn', 'tower_merge', 'tower_review']) {
    assert.ok(result.deny.includes(hidden), hidden + ' is denied under the PTC root')
  }
  // 3.0: worker/reviewer ownership of verification is a facade-method ACL rule inside tower_script;
  // the old direct tower_verify tool is not part of the declared preset allow-list and is denied.
  assert.equal(result.deny.includes('tower_verify'), true, 'the removed direct tower_verify name is denied under the PTC root')
  assert.equal(result.deny.includes('tower_script'), false, 'every role keeps the sole tower_script facade tool under the PTC root')
  assert.equal(result.deny.includes('run_code'), false, 'run_code is never denied')
  assert.equal(host.calls.length, 1)
  assert.deepEqual(host.calls[0].deny.includes('run_code'), false)

  // The late rc.2 fs registration is still denied through tools/change.
  host.registerNatives(['read', 'write', 'edit', 'apply_patch', 'read_image'])
  assert.equal(host.calls.length, 2, 'one additive deny extension for the late batch')
  assert.deepEqual(host.calls[1], { deny: ['apply_patch', 'read_image'] }, 'the late undeclared fs names are added to the deny mask')
  assert.equal(host.eventCount, 3, 'initial restrict + registration emit + extension restrict; the re-entrant emit stops')
  for (const kept of ['read', 'write', 'edit']) assert.ok(host.visible().includes(kept), kept + ' stays visible under the PTC root')
  for (const hidden of ['apply_patch', 'read_image', 'tower_spawn']) {
    assert.equal(host.visible().includes(hidden), false, hidden + ' is hidden under the PTC root')
    assert.ok(result.deny.includes(hidden), 'returned deny ledger includes ' + hidden)
  }
})

test('F189/rc.2/R321 F256-1: a late refresh failure is recorded in the bounded ledger and never escapes tools/change', () => {
  const host = rc2Host({ preset: 'tower-worker', nativeNames: [], nativeAtApply: false })
  const result = applyPresetAllow(host.ctx, 'tower-worker')
  assert.equal(result.applied, true)
  assert.equal(host.calls.length, 1)
  // The host starts refusing restrict() after the first install.
  host.ctx.tools.restrict = (filter) => {
    host.calls.push(filter)
    throw new Error('late restrict exploded')
  }
  // emit() must not see a throw from our handler: no exception escapes the
  // agent/tool loop, the failure is recorded and doctor warns on it.
  host.registerNative('apply_patch')
  assert.equal(host.calls.length, 2, 'the handler attempted the additive restrict')
  const newest = presetAllowFailures().at(-1)
  assert.equal(newest.preset, 'tower-worker')
  assert.match(newest.reason, /late restrict exploded/)
  assert.ok(newest.reason.length <= 300, 'the failure reason keeps the bounded shape')
  assert.equal(result.deny.includes('apply_patch'), false, 'a failed extension is not recorded as installed')
  const row = toolMaskCheck({ get: () => undefined, on: () => () => {} })
  assert.equal(row.id, 'tool-masks')
  assert.equal(row.status, 'warn')
  assert.match(row.detail, /preset tower-worker restriction failed to install/)
  assert.match(row.detail, /late restrict exploded/)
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
  for (const hidden of ['tower_merge', 'tower_plan', 'tower_review', 'tower_spawn', 'tower_verify', 'tower_send', 'tower_mode', 'tower_reload']) {
    assert.ok(plan.deny.includes(hidden), hidden + ' is in offered minus intendedAllow')
  }
  for (const kept of ['read', 'glob', 'grep', 'tower_script']) {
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

async function mountRealRc2(scopeDir, { preset, nativeNames, nativeAtApply, rootKind = 'native' }) {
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
  const defineProbe = (name) =>
    defineTool({
      name,
      description: 'M256 probe ' + name,
      parameters: {},
      output: { schema: { type: 'string' }, render: () => [] },
      execute: async () => name,
    })
  if (rootKind === 'ptc') {
    // Model installed rc.2 dsh-tool-registry-ptc: getAll() (with or without a
    // scope key) returns only the run_code program entry; every registration
    // is a binding instead of a model-direct entry, while ToolsService layers
    // still record the names that names(scope).known/restrictable report.
    const runCode = defineProbe('run_code')
    root.tools.setRoot({
      register() {
        return () => {}
      },
      include() {
        return () => {}
      },
      get(name) {
        return name === 'run_code' ? runCode : undefined
      },
      getAll() {
        return [runCode]
      },
    })
  } else {
    root.tools.setRoot(new NativeToolRegistry())
  }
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
  const entries = sorted(root.tools.getAll(agentKey).map((tool) => tool.name))
  // Under a PTC root getAll(agent) lists only run_code; the registrations the
  // agent's programs may bind are the service's visible contributions, which
  // is also what the preset-scope deny restriction filters.
  const visible = rootKind === 'ptc' ? sorted([...root.tools.visible(agentKey).keys()]) : entries
  await root.fiber.dispose()
  return { result, visible, entries }
}

test('F189/rc.2 real-package probe: real ToolsService keeps native tools visible under the preset mask', async (t) => {
  const scopeDir = findRc2Packages()
  if (scopeDir === null) {
    t.skip('0.3.0-rc.2 packages not installed (set DSH_TOWER_RC2_PACKAGES to probe)')
    return
  }
  // #393: the real host mounted this process on its own platform, so the
  // writable presets carry that platform's shell (pwsh on Windows, bash on POSIX).
  const workerNatives = ['read', 'write', 'edit', 'glob', 'grep', presetShellFor()]
  const fsUndeclared = ['apply_patch', 'read_image']
  const cases = [
    { label: 'survey, natives before policy', preset: 'tower-survey', nativeNames: ['read', 'glob', 'grep'], nativeAtApply: true },
    { label: 'survey, natives after policy', preset: 'tower-survey', nativeNames: ['read', 'glob', 'grep'], nativeAtApply: false },
    { label: 'worker, declared natives after policy', preset: 'tower-worker', nativeNames: workerNatives, nativeAtApply: false },
    { label: 'worker, rc.2 fs order incl. undeclared fs tools', preset: 'tower-worker', nativeNames: [...workerNatives, ...fsUndeclared], nativeAtApply: false, undeclared: fsUndeclared },
    { label: 'survey-sandbox, rc.2 fs order incl. undeclared fs tools', preset: 'tower-survey-sandbox', nativeNames: [...workerNatives, ...fsUndeclared], nativeAtApply: false, undeclared: fsUndeclared },
    { label: 'worker under PTC-only root, late fs tools', preset: 'tower-worker', nativeNames: [...workerNatives, ...fsUndeclared], nativeAtApply: false, rootKind: 'ptc', undeclared: fsUndeclared },
  ]
  for (const entry of cases) {
    const { preset, nativeNames, undeclared = [] } = entry
    const label = entry.label ?? preset
    const { result, visible, entries } = await mountRealRc2(scopeDir, entry)
    const declared = presetToolAllow(preset)
    const expected = sorted([...nativeNames.filter((name) => !undeclared.includes(name)), ...declared.filter((name) => TOWER_NAMES.includes(name))])
    assert.equal(result.applied, true, label + ': restriction installed')
    assert.equal(result.mode, 'deny', label + ': real rc.2 takes the inverted deny mask')
    assert.deepEqual(result.dropped, ['skill'], label + ': skill remains the only dropped name')
    assert.deepEqual(visible, expected, label + ': child surface')
    for (const hidden of TOWER_NAMES.filter((name) => !declared.includes(name))) {
      assert.equal(visible.includes(hidden), false, hidden + ' is absent from the real rc.2 child under ' + label)
    }
    for (const name of undeclared) {
      assert.equal(result.deny.includes(name), true, label + ': late undeclared ' + name + ' is in the deny ledger')
      assert.equal(result.allow.includes(name), false, label + ': ' + name + ' is never part of the declared allow set')
      assert.equal(visible.includes(name), false, label + ': late undeclared ' + name + ' is absent from the real rc.2 child')
    }
    if (!declared.includes('tower_send')) assert.equal(visible.includes('tower_send'), false, 'tower_send is absent from ' + label)
    assert.equal(visible.includes('skill'), false, 'the retired skill name never appears')
    if (entry.rootKind === 'ptc') assert.deepEqual(entries, ['run_code'], label + ': a PTC root lists only its program entry')
  }
  assert.equal(PRESET_ALLOWS['tower-survey'].includes('skill'), true, 'the shipped table still declares skill (dropped on this host)')
})
