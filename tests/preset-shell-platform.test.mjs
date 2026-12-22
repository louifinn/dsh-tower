import './helpers/ptc-stub.mjs'
// #393: platform-aware writable preset shell.
//
// The writable tower-worker and tower-survey-sandbox policy contracts carry
// exactly the shell the host mounts on this platform — `pwsh` on Windows,
// `bash` on POSIX — while the read-only reviewer and shared survey remain
// shell-less on both. These tests pin the frozen policy tables, planning and
// application across win32/POSIX for the legacy, allow and rc.2 deny mask
// shapes, late shell registration, the cordis.patch.yml row conditions and
// polarity, and mutation-based red proofs for each layer.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as exposure from '../domain/exposure.js'
import {
  PRESET_ALLOWS,
  PRESET_ALLOWS_BY_PLATFORM,
  PRESET_SHELL_TOOLS,
  narrowPresetAllow,
  planPresetMask,
  presetAllowsFor,
  presetShellFor,
} from '../domain/exposure.js'
import { applyPresetAllow, presetToolAllow } from '../host/tool-profiles.js'
import * as workerModule from '../worker.js'
import * as reviewerModule from '../reviewer.js'
import * as surveyModule from '../survey.js'
import * as surveySandboxModule from '../survey-sandbox.js'
import { seedShellGuardsRemoved } from '../scripts/mount-smoke/fixtures.mjs'
import {
  SHELL_MODULE_BY_TOOL,
  checkPresetShellComposition,
  expectedShellModule,
} from '../scripts/mount-smoke/surface.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')
const PATCH = read('cordis.patch.yml')

const WRITABLE = ['tower-worker', 'tower-survey-sandbox']
const READ_ONLY = ['tower-reviewer', 'tower-survey']
const ALL_PRESETS = [...WRITABLE, ...READ_ONLY]
const PLATFORMS = ['win32', 'linux', 'darwin']
const sorted = (list) => [...list].sort()
const otherShell = (shell) => (shell === 'pwsh' ? 'bash' : 'pwsh')

/** Global host-plane Tower tools the rc.2 fakes register. */
const TOWER_GLOBAL = [
  'tower_script',
  'tower_mode',
  'tower_reload',
  'tower_complete',
  'tower_finding',
  'tower_inbox',
  'tower_inspect',
  'tower_merge',
  'tower_plan',
  'tower_review',
  'tower_send',
  'tower_spawn',
  'tower_verify',
]

// ---------------------------------------------------------------------------
// Policy planning
// ---------------------------------------------------------------------------

test('#393: planPresetMask and narrowPresetAllow keep the platform shell for every mask shape', () => {
  for (const platform of PLATFORMS) {
    const shell = presetShellFor(platform)
    const other = otherShell(shell)
    for (const preset of ALL_PRESETS) {
      const writable = WRITABLE.includes(preset)
      const declared = presetToolAllow(preset, platform)
      assert.deepEqual(declared, presetAllowsFor(platform)[preset], `${preset} on ${platform} reads the platform table`)
      if (writable) {
        assert.ok(declared.includes(shell), `${preset} on ${platform} declares ${shell}`)
        assert.equal(declared.includes(other), false, `${preset} on ${platform} never declares ${other}`)
      } else {
        assert.equal(declared.includes('bash') || declared.includes('pwsh'), false, `${preset} on ${platform} stays shell-less`)
      }

      // Legacy shape: no restrictable/offered namespace, the full declared list.
      const legacy = { mode: 'legacy', allow: [...declared], deny: [], dropped: [], offeredDropped: [] }
      assert.deepEqual(planPresetMask(preset, null, null, platform), legacy, `${preset} on ${platform}: legacy plan`)
      assert.deepEqual(planPresetMask(preset, undefined, undefined, platform), legacy, `${preset} on ${platform}: undefined is legacy too`)
      assert.deepEqual(narrowPresetAllow(preset, null, platform), { allow: [...declared], dropped: [] }, `${preset} on ${platform}: legacy narrow`)

      // Allow shape (rc.1 / any host whose restrictable covers live names):
      // only the retired `skill` name drops.
      const restrictable = new Set(declared.filter((name) => name !== 'skill'))
      const expectedAllow = declared.filter((name) => name !== 'skill')
      for (const offered of [new Set(restrictable), new Set([...restrictable, 'tower_spawn'])]) {
        const plan = planPresetMask(preset, restrictable, offered, platform)
        assert.equal(plan.mode, 'allow', `${preset} on ${platform}: allow shape chosen`)
        assert.deepEqual(plan.allow, expectedAllow, `${preset} on ${platform}: allow keeps every live declared name`)
        assert.deepEqual(plan.deny, [], `${preset} on ${platform}: allow never denies`)
        assert.deepEqual(plan.dropped, ['skill'], `${preset} on ${platform}: only retired skill drops`)
        assert.deepEqual(plan.offeredDropped, [], `${preset} on ${platform}: no offered declared name was dropped`)
        if (writable) {
          assert.ok(plan.allow.includes(shell), `${preset} on ${platform}: allow keeps ${shell}`)
          assert.equal(plan.allow.includes(other), false, `${preset} on ${platform}: allow never names ${other}`)
        } else {
          assert.equal(plan.allow.includes('bash') || plan.allow.includes('pwsh'), false, `${preset} on ${platform}: read-only allow stays shell-less`)
        }
      }
      assert.deepEqual(
        narrowPresetAllow(preset, restrictable, platform),
        { allow: expectedAllow, dropped: ['skill'] },
        `${preset} on ${platform}: narrow matches the allow plan`,
      )

      // Deny shape (rc.2 own-scope providers): both shell names are offered;
      // the declared platform shell stays visible and the wrong-platform one
      // is subtracted together with every non-allowed Tower tool.
      const natives = ['read', 'glob', 'grep', ...(writable ? ['write', 'edit'] : []), 'bash', 'pwsh']
      const offered = new Set([...TOWER_GLOBAL, ...natives])
      const plan = planPresetMask(preset, new Set(TOWER_GLOBAL), offered, platform)
      assert.equal(plan.mode, 'deny', `${preset} on ${platform}: rc.2 inverts to deny`)
      assert.deepEqual(plan.dropped, ['skill'], `${preset} on ${platform}: retired skill is the only drop`)
      assert.deepEqual(plan.offeredDropped, [], `${preset} on ${platform}: skill is not offered`)
      assert.ok(plan.allow.includes('tower_script'), `${preset} on ${platform}: tower_script is declared`)
      assert.equal(plan.deny.includes('tower_script'), false, `${preset} on ${platform}: declared tower_script is not denied`)
      for (const hidden of ['tower_merge', 'tower_spawn', 'tower_review', 'tower_send', 'tower_mode']) {
        assert.ok(plan.deny.includes(hidden), `${preset} on ${platform}: non-allowed ${hidden} is denied`)
      }
      for (const kept of writable ? ['read', 'write', 'edit', 'glob', 'grep', shell] : ['read', 'glob', 'grep']) {
        assert.equal(plan.deny.includes(kept), false, `${preset} on ${platform}: ${kept} is never denied`)
      }
      if (writable) {
        assert.ok(plan.allow.includes(shell), `${preset} on ${platform}: deny plan declares ${shell}`)
        assert.equal(plan.allow.includes(other), false, `${preset} on ${platform}: deny plan never declares ${other}`)
        assert.ok(plan.deny.includes(other), `${preset} on ${platform}: offered wrong-platform ${other} is denied`)
      } else {
        for (const shellTool of ['bash', 'pwsh']) {
          assert.equal(plan.allow.includes(shellTool), false, `${preset} on ${platform}: read-only allow never names ${shellTool}`)
          assert.ok(plan.deny.includes(shellTool), `${preset} on ${platform}: offered ${shellTool} is denied`)
        }
      }
    }
  }
})

// ---------------------------------------------------------------------------
// Policy application (host shapes + late shell registration)
// ---------------------------------------------------------------------------

/**
 * A minimal ToolsService-shaped host for applyPresetAllow. `names()` only
 * reports the inherited/global restrictable set and `getAll()` reports the
 * offered native names; registering a name appends it to the offered set and
 * emits `tools/change` like rc.2's scope layer.
 */
function maskHost({ restrictable, offered = [] }) {
  const calls = []
  const listeners = new Set()
  const globalNames = new Set(restrictable)
  const offeredNames = new Set(offered)
  const ctx = {
    tools: {
      names: () => ({ restrictable: new Set(globalNames), known: new Set([...globalNames, ...offeredNames]) }),
      getAll: () => [...offeredNames].map((name) => ({ name, description: 'probe ' + name })),
      restrict(filter) {
        calls.push(filter)
        return () => {}
      },
    },
    on(event, listener) {
      if (event !== 'tools/change' || typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    effect(callback) {
      return callback()
    },
  }
  return {
    ctx,
    calls,
    register(name) {
      offeredNames.add(name)
      for (const listener of [...listeners]) listener()
    },
  }
}

test('#393: applyPresetAllow keeps the platform shell on legacy, allow and deny host shapes', () => {
  for (const platform of PLATFORMS) {
    const shell = presetShellFor(platform)
    const other = otherShell(shell)
    for (const preset of ALL_PRESETS) {
      const writable = WRITABLE.includes(preset)
      const declared = presetToolAllow(preset, platform)
      const label = `${preset} on ${platform}`

      // Legacy host: tools.restrict({ allow }) without names()/getAll().
      const legacyCalls = []
      const legacy = { tools: { restrict: (filter) => legacyCalls.push(filter) } }
      const legacyResult = applyPresetAllow(legacy, preset, platform)
      assert.equal(legacyResult.mode, 'legacy', label + ': legacy host detected')
      assert.equal(legacyResult.applied, true, label + ': legacy mask installed')
      assert.deepEqual(legacyResult.allow, [...declared], label + ': legacy result carries the platform list')
      assert.deepEqual(legacyResult.deny, [], label + ': legacy host never uses deny')
      assert.deepEqual(legacyResult.dropped, [], label + ': legacy host drops nothing')
      assert.equal(legacyCalls.length, 1, label + ': exactly one legacy restrict call')
      assert.deepEqual(legacyCalls[0], { allow: [...declared] }, label + ': legacy host receives the platform allow list')

      // Allow host: restrictable covers the live names, only retired skill drops.
      const restrictable = declared.filter((name) => name !== 'skill')
      const expectedAllow = declared.filter((name) => name !== 'skill')
      const allowHost = maskHost({ restrictable, offered: restrictable })
      const allowResult = applyPresetAllow(allowHost.ctx, preset, platform)
      assert.equal(allowResult.mode, 'allow', label + ': allow shape detected')
      assert.equal(allowResult.applied, true, label + ': allow mask installed')
      assert.deepEqual(allowResult.allow, expectedAllow, label + ': allow result')
      assert.deepEqual(allowResult.dropped, ['skill'], label + ': retired skill dropped')
      assert.equal(allowHost.calls.length, 1, label + ': exactly one allow restrict call')
      assert.deepEqual(allowHost.calls[0], { allow: expectedAllow }, label + ': allow host receives the narrowed list')
      if (writable) {
        assert.ok(allowHost.calls[0].allow.includes(shell), label + ': allow host receives ' + shell)
        assert.equal(allowHost.calls[0].allow.includes(other), false, label + ': allow host never receives ' + other)
      } else {
        assert.equal(allowHost.calls[0].allow.includes('bash') || allowHost.calls[0].allow.includes('pwsh'), false, label + ': read-only allow stays shell-less')
      }

      // Deny host: rc.2 own-scope natives are not restrictable, and the native
      // shell arrives after the policy row. The declared platform shell must
      // stay visible with no extra deny; the wrong-platform shell is denied.
      const denyHost = maskHost({ restrictable: TOWER_GLOBAL, offered: [...TOWER_GLOBAL, 'read', 'glob', 'grep'] })
      const denyResult = applyPresetAllow(denyHost.ctx, preset, platform)
      assert.equal(denyResult.mode, 'deny', label + ': deny shape detected')
      assert.equal(denyResult.applied, true, label + ': deny mask installed')
      assert.equal(denyHost.calls.length, 1, label + ': exactly one initial deny restrict call')
      assert.ok(denyHost.calls[0].deny.includes('tower_spawn'), label + ': non-allowed Tower tools are denied')
      assert.equal(denyHost.calls[0].deny.includes('tower_script'), false, label + ': tower_script is never denied')
      assert.deepEqual(denyResult.allow, declared.filter((name) => name !== 'skill'), label + ': deny result keeps the live declared platform list')
      assert.equal(denyResult.allow.includes('skill'), false, label + ': deny result drops the retired skill')
      assert.ok(denyResult.allow.includes('tower_script'), label + ': deny result keeps tower_script')

      if (writable) {
        assert.ok(denyResult.allow.includes(shell), label + ': declared platform shell is in the intended allow-list')
        assert.equal(denyResult.allow.includes(other), false, label + ': wrong-platform shell is not declared')
        // Late declared shell: covered by the allow-list, no additive deny rule.
        denyHost.register(shell)
        assert.equal(denyHost.calls.length, 1, label + ': late declared ' + shell + ' never extends the deny mask')
        assert.equal(denyResult.deny.includes(shell), false, label + ': late declared ' + shell + ' stays out of the deny ledger')
        // Late wrong-platform shell: undeclared, so the refresh denies it once.
        denyHost.register(other)
        assert.equal(denyHost.calls.length, 2, label + ': late wrong-platform ' + other + ' extends the deny mask once')
        assert.deepEqual(denyHost.calls[1], { deny: [other] }, label + ': additive rule names only the wrong-platform shell')
        assert.ok(denyResult.deny.includes(other), label + ': wrong-platform shell is recorded as denied')
        assert.equal(denyResult.deny.includes(shell), false, label + ': declared shell is still not denied')
      } else {
        assert.equal(denyResult.allow.includes('bash') || denyResult.allow.includes('pwsh'), false, label + ': read-only deny result is shell-less')
        assert.equal(denyResult.deny.includes('bash') || denyResult.deny.includes('pwsh'), false, label + ': neither shell was offered yet')
        denyHost.register('bash')
        assert.equal(denyHost.calls.length, 2, label + ': late bash extends the read-only deny mask once')
        assert.deepEqual(denyHost.calls[1], { deny: ['bash'] }, label + ': additive rule names the late bash')
        assert.ok(denyResult.deny.includes('bash'), label + ': late bash is recorded as denied')
        denyHost.register('pwsh')
        assert.equal(denyHost.calls.length, 3, label + ': late pwsh extends the read-only deny mask once')
        assert.deepEqual(denyHost.calls[2], { deny: ['pwsh'] }, label + ': additive rule names the late pwsh')
        assert.ok(denyResult.deny.includes('pwsh'), label + ': late pwsh is recorded as denied')
      }
    }
  }
})

test('#393: shipped policy modules apply the shell of the platform being composed and keep exported lists frozen', () => {
  const modules = [
    { mod: workerModule, preset: 'tower-worker', writable: true },
    { mod: surveySandboxModule, preset: 'tower-survey-sandbox', writable: true },
    { mod: reviewerModule, preset: 'tower-reviewer', writable: false },
    { mod: surveyModule, preset: 'tower-survey', writable: false },
  ]
  const original = Object.getOwnPropertyDescriptor(process, 'platform')
  assert.ok(original, 'process.platform is an own property')
  try {
    for (const platform of ['win32', 'linux']) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true })
      const shell = presetShellFor(platform)
      const other = otherShell(shell)
      for (const { mod, preset, writable } of modules) {
        const calls = []
        const sections = []
        mod.apply({
          tools: {
            restrict(filter) {
              calls.push(filter)
              return () => {}
            },
          },
          systemPrompt: {
            section(section) {
              sections.push(section)
              return () => {}
            },
          },
        })
        const label = `${preset} apply on ${platform}`
        assert.equal(calls.length, 1, label + ': exactly one restrict call')
        assert.deepEqual(calls[0].allow, [...presetAllowsFor(platform)[preset]], label + ': applies the platform table')
        if (writable) {
          assert.ok(calls[0].allow.includes(shell), label + ': keeps ' + shell)
          assert.equal(calls[0].allow.includes(other), false, label + ': never declares ' + other)
        } else {
          assert.equal(calls[0].allow.includes('bash') || calls[0].allow.includes('pwsh'), false, label + ': read-only module stays shell-less')
        }
        assert.equal(sections.length, 1, label + ': still registers its protocol section')
      }
    }
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
  // Frozen exported lists preserve the current-platform behavior/identity.
  const current = original.value
  assert.equal(workerModule.ALLOW, presetAllowsFor(current)['tower-worker'])
  assert.equal(reviewerModule.ALLOW, presetAllowsFor(current)['tower-reviewer'])
  assert.equal(PRESET_ALLOWS, presetAllowsFor(current))
  assert.ok(Object.isFrozen(PRESET_ALLOWS))
  for (const preset of ALL_PRESETS) assert.ok(Object.isFrozen(PRESET_ALLOWS[preset]))
  assert.ok(Object.isFrozen(workerModule.ALLOW))
  assert.ok(Object.isFrozen(reviewerModule.ALLOW))
  assert.equal(PRESET_ALLOWS_BY_PLATFORM.win32['tower-worker'].includes('pwsh'), true)
  assert.equal(PRESET_ALLOWS_BY_PLATFORM.posix['tower-worker'].includes('bash'), true)
})

// ---------------------------------------------------------------------------
// cordis.patch.yml rows: conditions and polarity (#393)
// ---------------------------------------------------------------------------

const PATCH_ROWS = [
  { rowId: 'preset-tower-worker', preset: 'tower-worker', prefix: 'tower-worker', writable: true },
  { rowId: 'preset-tower-reviewer', preset: 'tower-reviewer', prefix: 'tower-reviewer', writable: false },
  { rowId: 'preset-tower-survey', preset: 'tower-survey', prefix: 'tower-survey', writable: false },
  { rowId: 'preset-tower-survey-sandbox', preset: 'tower-survey-sandbox', prefix: 'tower-survey-sandbox', writable: true },
]
const BASH_DISABLED = "!!js process.platform === 'win32'"
const PWSH_DISABLED = "!!js process.platform !== 'win32'"
const stripComment = (line) => line.replace(/\s+#.*$/, '')
const indentOf = (line) => /^(\s*)/.exec(line)[1].length

/** One preset row block and its direct child plugin rows (id, name, disabled). */
function parsePlugins(text, rowId) {
  const lines = text.split(/\r?\n/)
  const start = lines.findIndex((line) => new RegExp(`^\\s*- id: ${rowId}\\s*$`).test(line))
  assert.notEqual(start, -1, `cordis.patch.yml declares row ${rowId}`)
  const rowIndent = indentOf(lines[start])
  const block = [lines[start]]
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() && !/^\s*#/.test(line) && indentOf(line) <= rowIndent) break
    block.push(line)
  }
  const pluginsAt = block.findIndex((line) => /^\s*plugins:\s*$/.test(line))
  assert.notEqual(pluginsAt, -1, `${rowId} declares plugins`)
  const pluginsIndent = indentOf(block[pluginsAt])
  const plugins = []
  let itemIndent = null
  let current = null
  for (let index = pluginsAt + 1; index < block.length; index += 1) {
    const raw = block[index]
    const line = stripComment(raw)
    if (!line.trim() || /^\s*#/.test(raw)) continue
    const indent = indentOf(line)
    if (indent <= pluginsIndent) break
    const item = /^\s*- id:\s*(\S+)\s*$/.exec(line)
    if (item) {
      if (itemIndent === null) itemIndent = indent
      if (indent === itemIndent) {
        current = { id: item[1], name: undefined, disabled: undefined }
        plugins.push(current)
        continue
      }
    }
    if (!current || indent !== itemIndent + 2) continue
    const name = /^\s*name:\s*'([^']+)'\s*$/.exec(line)
    if (name) current.name = name[1]
    const disabled = /^\s*disabled:\s*(.+?)\s*$/.exec(line)
    if (disabled) current.disabled = disabled[1]
  }
  return plugins
}

function parseAllPlugins(text) {
  return Object.fromEntries(PATCH_ROWS.map((row) => [row.preset, parsePlugins(text, row.rowId)]))
}

/** Evaluate the exact host-compatible `!!js` platform predicates. */
function evaluateDisabled(raw, platform) {
  if (raw === undefined) return false
  if (raw === "!!js process.platform === 'win32'") return platform === 'win32'
  if (raw === "!!js process.platform !== 'win32'") return platform !== 'win32'
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`unexpected disabled expression ${JSON.stringify(raw)}`)
}

function compositionFromParsed(parsed, platform) {
  const presets = {}
  for (const preset of ALL_PRESETS) {
    presets[preset] = {
      rows: (parsed[preset] ?? []).map((plugin) => ({
        entryId: plugin.id,
        moduleName: plugin.name,
        enabled: !evaluateDisabled(plugin.disabled, platform),
      })),
    }
  }
  return { source: 'compositionInventory', presets }
}

/** A text-level checker for the shell rows; returns failure lines. */
function checkShellPatch(text) {
  const failures = []
  const shellModules = Object.values(SHELL_MODULE_BY_TOOL)
  const parsed = parseAllPlugins(text)
  for (const row of PATCH_ROWS) {
    const plugins = parsed[row.preset]
    const shells = plugins.filter((plugin) => shellModules.includes(plugin.name))
    if (!row.writable) {
      if (shells.length > 0) {
        failures.push(`${row.rowId}: read-only preset declares shell rows ${shells.map((plugin) => plugin.id).join(', ')}`)
      }
      continue
    }
    for (const [tool, expectedId, expectedDisabled] of [
      ['bash', `${row.prefix}-bash`, BASH_DISABLED],
      ['pwsh', `${row.prefix}-pwsh`, PWSH_DISABLED],
    ]) {
      const moduleName = SHELL_MODULE_BY_TOOL[tool]
      const rows = shells.filter((plugin) => plugin.name === moduleName)
      if (rows.length !== 1) {
        failures.push(`${row.rowId}: expected one ${moduleName} row, found ${rows.length}`)
        continue
      }
      const plugin = rows[0]
      if (plugin.id !== expectedId) failures.push(`${row.rowId}: ${moduleName} row id ${plugin.id}, expected ${expectedId}`)
      if (plugin.disabled !== expectedDisabled) {
        failures.push(`${row.rowId}: ${moduleName} disabled ${JSON.stringify(plugin.disabled)}, expected ${JSON.stringify(expectedDisabled)}`)
      }
      if (plugin.disabled === undefined) failures.push(`${row.rowId}: ${moduleName} is an unconditional shell row`)
    }
    for (const platform of ['win32', 'linux']) {
      let enabled
      try {
        enabled = sorted(shells.filter((plugin) => !evaluateDisabled(plugin.disabled, platform)).map((plugin) => plugin.name))
      } catch (error) {
        failures.push(`${row.rowId}: ${error.message}`)
        continue
      }
      const expected = [expectedShellModule(platform)]
      if (JSON.stringify(enabled) !== JSON.stringify(expected)) {
        failures.push(`${row.rowId}: on ${platform} enabled shell modules ${JSON.stringify(enabled)}, expected ${JSON.stringify(expected)}`)
      }
    }
  }
  return failures
}

test('#393: cordis.patch.yml mounts conditional bash/pwsh rows with host-compatible polarity on the two writable presets only', () => {
  assert.deepEqual(checkShellPatch(PATCH), [], 'the shipped patch is valid')
  assert.deepEqual(
    { win32: expectedShellModule('win32'), posix: expectedShellModule('linux') },
    { win32: '@deepseek-ai/dsh-tool-pwsh', posix: '@deepseek-ai/dsh-tool-bash' },
  )
  // Exact row ids, modules and conditions, matching DSH's own web preset rows.
  const parsed = parseAllPlugins(PATCH)
  for (const row of PATCH_ROWS.filter((entry) => entry.writable)) {
    const shells = parsed[row.preset].filter((plugin) => Object.values(SHELL_MODULE_BY_TOOL).includes(plugin.name))
    assert.deepEqual(
      shells,
      [
        { id: `${row.prefix}-bash`, name: '@deepseek-ai/dsh-tool-bash', disabled: "!!js process.platform === 'win32'" },
        { id: `${row.prefix}-pwsh`, name: '@deepseek-ai/dsh-tool-pwsh', disabled: "!!js process.platform !== 'win32'" },
      ],
      `${row.rowId}: both conditional shell rows with the exact host polarity`,
    )
  }
  for (const row of PATCH_ROWS.filter((entry) => !entry.writable)) {
    const names = parsed[row.preset].map((plugin) => plugin.name)
    assert.equal(names.some((name) => name.includes('dsh-tool-bash') || name.includes('dsh-tool-pwsh')), false, `${row.rowId}: read-only preset mounts no shell`)
    for (const plugin of parsed[row.preset]) {
      assert.equal(/pwsh|bash/i.test(plugin.id), false, `${row.rowId}: no shell-like plugin id (${plugin.id})`)
    }
  }
  // There are exactly the four conditional shell rows in the whole patch and
  // no remaining unconditional shell row.
  assert.equal((PATCH.match(/name: '@deepseek-ai\/dsh-tool-(?:bash|pwsh)'/g) ?? []).length, 4)
  assert.equal((PATCH.match(/disabled: !!js process\.platform (?:===|!==) 'win32'/g) ?? []).length, 4)
  for (const platform of ['win32', 'linux']) {
    const composition = compositionFromParsed(parsed, platform)
    assert.deepEqual(
      checkPresetShellComposition(composition, { platform }),
      [],
      `${platform}: the rows parsed from the live patch satisfy the composition oracle`,
    )
    for (const row of PATCH_ROWS) {
      const enabledShells = composition.presets[row.preset].rows
        .filter((entry) => shellModules().includes(entry.moduleName) && entry.enabled === true)
        .map((entry) => entry.moduleName)
      if (row.writable) {
        assert.deepEqual(enabledShells, [expectedShellModule(platform)], `${row.preset} on ${platform}: exactly ${expectedShellModule(platform)}`)
      } else {
        assert.deepEqual(enabledShells, [], `${row.preset} on ${platform}: no enabled shell`)
      }
    }
  }
})

function shellModules() {
  return Object.values(SHELL_MODULE_BY_TOOL)
}

// ---------------------------------------------------------------------------
// Mutation-based red proofs (#393)
// ---------------------------------------------------------------------------

/** Contract violations one policy module has for one platform. */
function policyContractProblems(mod, platform) {
  const table = mod.presetAllowsFor(platform)
  const shell = platform === 'win32' ? 'pwsh' : 'bash'
  const other = otherShell(shell)
  const problems = []
  for (const preset of WRITABLE) {
    if (!table[preset].includes(shell)) problems.push(`${preset} missing ${shell}`)
    if (table[preset].includes(other)) problems.push(`${preset} includes ${other}`)
  }
  for (const preset of READ_ONLY) {
    if (table[preset].includes('bash') || table[preset].includes('pwsh')) problems.push(`${preset} is not shell-less`)
  }
  return problems
}

test('#393 red proof: a policy that ignores the platform fails the POSIX contract for every non-win32 platform', async () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    assert.deepEqual(policyContractProblems(exposure, platform), [], `${platform}: the shipped policy satisfies the contract`)
  }
  const source = read('domain/exposure.js')
  const needle = "return platform === 'win32' ? PRESET_ALLOWS_BY_PLATFORM.win32 : PRESET_ALLOWS_BY_PLATFORM.posix"
  assert.ok(source.includes(needle), 'the mutation target exists in domain/exposure.js')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-exposure-mutant-'))
  try {
    const file = path.join(tmp, 'exposure.mutant.mjs')
    // The regression this mission fixes: platform ignored, static win32/pwsh table.
    fs.writeFileSync(file, source.replace(needle, 'return PRESET_ALLOWS_BY_PLATFORM.win32'))
    const mutant = await import(pathToFileURL(file).href)
    assert.deepEqual(policyContractProblems(mutant, 'win32'), [], 'the mutant still looks green on Windows')
    for (const platform of ['linux', 'darwin']) {
      const problems = policyContractProblems(mutant, platform)
      assert.ok(problems.includes('tower-worker missing bash'), `${platform}: the mutant loses bash for tower-worker`)
      assert.ok(problems.includes('tower-worker includes pwsh'), `${platform}: the mutant wrongly declares pwsh for tower-worker`)
      assert.ok(problems.includes('tower-survey-sandbox missing bash'), `${platform}: the mutant loses bash for tower-survey-sandbox`)
      assert.ok(problems.includes('tower-survey-sandbox includes pwsh'), `${platform}: the mutant wrongly declares pwsh for tower-survey-sandbox`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('#393 red proof: flipped or removed patch conditions and leaked read-only shell rows redden the checker and oracle', () => {
  assert.deepEqual(checkShellPatch(PATCH), [], 'live patch is green before mutation')

  // 1. Flipped bash polarity: both shells enable on Windows, neither on POSIX.
  const flipped = PATCH.replace("disabled: !!js process.platform === 'win32'", "disabled: !!js process.platform !== 'win32'")
  assert.notEqual(flipped, PATCH, 'the polarity mutation applied')
  const flippedFailures = checkShellPatch(flipped)
  assert.ok(flippedFailures.some((line) => /tower-worker.*bash.*disabled/.test(line)), 'flipped polarity is named against the row')
  assert.ok(flippedFailures.some((line) => /on win32 enabled shell modules/.test(line)), 'Windows composition fails with both shells enabled')
  assert.ok(flippedFailures.some((line) => /on linux enabled shell modules \[\]/.test(line)), 'POSIX composition fails with no shell enabled')
  for (const platform of ['win32', 'linux']) {
    const oracleFailures = checkPresetShellComposition(compositionFromParsed(parseAllPlugins(flipped), platform), { platform })
    assert.ok(oracleFailures.some((line) => line.startsWith('composition: tower-worker enabled shell modules')), `${platform}: flipped composition row is rejected`)
  }

  // 2. Removing the guard from pwsh leaves an unconditional pwsh row.
  const unconditional = PATCH.replace("                disabled: !!js process.platform !== 'win32'\n", '')
  assert.notEqual(unconditional, PATCH, 'the guard-removal mutation applied')
  const unconditionalFailures = checkShellPatch(unconditional)
  assert.ok(unconditionalFailures.some((line) => /tower-worker.*unconditional shell row|tower-worker.*pwsh.*disabled/.test(line)), 'unconditional shell row is caught')
  const unconditionalOracle = checkPresetShellComposition(compositionFromParsed(parseAllPlugins(unconditional), 'linux'), { platform: 'linux' })
  assert.ok(unconditionalOracle.some((line) => line.startsWith('composition: tower-worker enabled shell modules')), 'unconditional pwsh fails POSIX composition')

  // 3. Leaking an unconditional shell row into the read-only reviewer preset.
  const needle = '          - id: tower-reviewer-fs-search\n'
  assert.ok(PATCH.includes(needle), 'reviewer fs-search anchor exists')
  const leaked = PATCH.replace(
    needle,
    '          - id: tower-reviewer-pwsh\n' +
      "            name: '@deepseek-ai/dsh-tool-pwsh'\n" +
      needle,
  )
  assert.notEqual(leaked, PATCH, 'the read-only leak mutation applied')
  const leakedFailures = checkShellPatch(leaked)
  assert.ok(leakedFailures.some((line) => /preset-tower-reviewer: read-only preset declares shell rows/.test(line)), 'read-only shell leak is caught from patch text')
  for (const platform of ['win32', 'linux']) {
    const oracleFailures = checkPresetShellComposition(compositionFromParsed(parseAllPlugins(leaked), platform), { platform })
    assert.ok(oracleFailures.some((line) => /read-only preset tower-reviewer enables shell modules/.test(line)), `${platform}: leaked read-only shell is rejected by the oracle`)
  }
})

test('#393 red proof: the exported fixture seed stripping every platform guard reddens the composition oracle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-shell-guard-mutant-'))
  try {
    const file = path.join(tmp, 'cordis.patch.yml')
    fs.copyFileSync(path.join(root, 'cordis.patch.yml'), file)
    seedShellGuardsRemoved(tmp)
    const mutated = fs.readFileSync(file, 'utf8')
    assert.notEqual(mutated, PATCH, 'the fixture seed changed the copied patch')
    assert.equal((mutated.match(/disabled: !!js process\.platform/g) ?? []).length, 0, 'all four platform guards are gone')
    const patchFailures = checkShellPatch(mutated)
    assert.ok(patchFailures.some((line) => /tower-worker.*unconditional shell row/.test(line)))
    assert.ok(patchFailures.some((line) => /tower-survey-sandbox.*unconditional shell row/.test(line)))
    for (const platform of ['win32', 'linux']) {
      const oracleFailures = checkPresetShellComposition(compositionFromParsed(parseAllPlugins(mutated), platform), { platform })
      assert.ok(
        oracleFailures.some((line) =>
          line.startsWith('composition: tower-worker enabled shell modules [@deepseek-ai/dsh-tool-bash, @deepseek-ai/dsh-tool-pwsh]'),
        ),
        `${platform}: tower-worker enables both shells after the seed`,
      )
      assert.ok(
        oracleFailures.some((line) =>
          line.startsWith('composition: tower-survey-sandbox enabled shell modules [@deepseek-ai/dsh-tool-bash, @deepseek-ai/dsh-tool-pwsh]'),
        ),
        `${platform}: tower-survey-sandbox enables both shells after the seed`,
      )
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
