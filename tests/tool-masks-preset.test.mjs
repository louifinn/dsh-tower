import './helpers/ptc-stub.mjs'
// F188: a preset's allow-list is the #163 L0 contract, and on 0.3.0 the preset's
// own `restrict({ allow })` throws as soon as one name is not a restrictable
// inherited tool (`skill` is gone) — the preset policy swallows the throw, so a
// child kept the whole surface — and the #164 ladder abstains for every preset
// agent by design. Two layers now enforce the same list: the preset narrows it
// to what the host can restrict before calling `restrict` (pinned below), and
// the mask on the agent's own scope derives `deny = names − (allowList ∩ role
// contract ∩ ladder)`. These tests pin both layers, the cohort-consistent
// surface they leave, the bounded ledgers, and the `tool-masks` doctor row.
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureToolMasks, installToolMasks, toolMaskCheck } from '../host/tool-masks.js'
import {
  applyPresetAllow,
  presetAllowDrops,
  presetAllowFailures,
  presetForAgent,
  presetToolAllow,
  roleAllowsTool,
} from '../host/tool-profiles.js'
import { narrowPresetAllow } from '../domain/exposure.js'
import { apply as applyWorker } from '../worker.js'
import { apply as applyReviewer } from '../reviewer.js'
import { apply as applySurvey } from '../survey.js'
import { apply as applySurveySandbox } from '../survey-sandbox.js'

/** The busy surface the host registers: every tower tool in the exposure table. */
const NAMES = [
  // M323 live facade tools
  'tower_script',
  'tower_mode',
  'tower_reload',
  // historical names remain in the busy probe surface to prove they are denied when not declared
  'tower_batch', 'tower_complete', 'tower_finding', 'tower_import', 'tower_inbox', 'tower_init', 'tower_inspect',
  'tower_interrupt', 'tower_merge', 'tower_mission', 'tower_plan', 'tower_rebase', 'tower_recover', 'tower_resource',
  'tower_review', 'tower_send', 'tower_spawn', 'tower_teardown', 'tower_test', 'tower_verify', 'tower_wait',
]

/** The survey preset's tower allow-list (`domain/exposure.js`). */
const SURVEY_ALLOW = ['tower_script']

/** Let the mask queue settle. */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * A fake agent whose scoped tools service records each `restrict({ deny })`.
 * `preset` lands in the child session header, exactly where the presets
 * registry writes it.
 */
function fakeAgent(id, { preset = null, restrict = null } = {}) {
  const calls = []
  const agent = {
    id,
    session: { header: { agentPreset: preset } },
    ctx: {
      tools:
        restrict === 'absent'
          ? {}
          : {
              restrict(filter) {
                const record = { filter, disposed: false }
                calls.push(record)
                record.dispose = () => {
                  record.disposed = true
                }
                return () => record.dispose()
              },
            },
    },
    calls,
  }
  return agent
}

/** The host seam: one ctx, one agents list, the recorded events, one installation. */
function harness({ agents = [], names = NAMES, gate, roleAllowed = roleAllowsTool, presetOf, allowList } = {}) {
  const handlers = new Map()
  const installed = []
  const ctx = {
    agents: { list: () => agents },
    // F188: the registry projection answers for an agent whose header never got
    // the preset stamp.
    get(name) {
      if (name !== 'agentPresets') return undefined
      return { composedPreset: (agentCtx) => agentCtx?.presetId ?? null }
    },
    on(name, listener) {
      const list = handlers.get(name) ?? []
      list.push(listener)
      handlers.set(name, list)
      return () => {
        handlers.set(name, (handlers.get(name) ?? []).filter((entry) => entry !== listener))
      }
    },
    effect(fn) {
      installed.push(fn())
      return () => {}
    },
  }
  const deps = { names, gate, roleAllowed }
  if (presetOf) deps.presetOf = presetOf
  if (allowList) deps.allowList = allowList
  const record = ensureToolMasks(ctx, deps)
  const emit = (name, payload, next = () => {}) => (handlers.get(name) ?? []).map((listener) => listener(payload, next))
  return { ctx, agents, emit, masks: record, handlers }
}

const sorted = (list) => [...list].sort()

test('F188: a tower-survey child is denied every tower name its allow-list does not admit', async () => {
  // The allow-list names include tools the host does not register here
  // (read/glob/grep/skill); they are simply not part of the busy surface.
  const agent = fakeAgent('survey-1', { preset: 'tower-survey' })
  const { masks } = harness({ agents: [agent] })
  await masks.ready
  assert.equal(agent.calls.length, 1, 'the survey child is masked')
  // The ladder abstains for preset agents, so before F188 the deny set held
  // only the role-owned names and the child kept tower_merge/tower_spawn/....
  assert.deepEqual(sorted(agent.calls[0].filter.deny), sorted(NAMES.filter((name) => !SURVEY_ALLOW.includes(name))))
  for (const leaked of ['tower_merge', 'tower_spawn', 'tower_review', 'tower_verify', 'tower_send']) {
    assert.ok(agent.calls[0].filter.deny.includes(leaked), `${leaked} is denied to a survey child`)
  }
  for (const allowed of SURVEY_ALLOW) assert.ok(!agent.calls[0].filter.deny.includes(allowed), `${allowed} stays visible`)
  masks.dispose()
})

test('F188/#252: a tower-worker child keeps the sole facade tool and loses removed direct review/merge/orchestration names', async () => {
  const agent = fakeAgent('worker-1', { preset: 'tower-worker' })
  const { masks } = harness({ agents: [agent] })
  await masks.ready
  const deny = agent.calls[0].filter.deny
  for (const kept of ['tower_script']) {
    assert.ok(!deny.includes(kept), `${kept} is in the worker allow-list and facade role contract; methods are filtered inside it`)
  }
  for (const hidden of ['tower_send', 'tower_verify', 'tower_complete']) assert.ok(deny.includes(hidden), `${hidden} direct tool is removed and absent from the live allow-list`)
  for (const name of ['tower_review', 'tower_merge', 'tower_spawn', 'tower_teardown']) {
    assert.ok(deny.includes(name), `${name} is denied to a worker child`)
  }
  masks.dispose()
})

test('F188: a preset Tower does not ship falls back to the role contract and the ladder', async () => {
  // `custom-worker` is a configurable preset id: roleForPreset sees the token,
  // PRESET_ALLOWS has no list for it, so the mask must fall back to the #163
  // contract rather than deny everything.
  const agent = fakeAgent('custom-1', { preset: 'custom-worker' })
  const { masks } = harness({ agents: [agent] })
  await masks.ready
  // The worker role owns tower_complete and tower_verify (#252) and loses
  // review; nothing else is subtracted without a gate.
  assert.deepEqual(sorted(agent.calls[0].filter.deny), ['tower_review'])
  const report = masks.report()
  assert.equal(report.attempts.at(-1).outcome, 'masked')
  assert.equal(report.attempts.at(-1).preset, 'custom-worker')
  masks.dispose()
})

test('F188: the role contract still narrows a preset allow-list', async () => {
  // A configurable allow-list that admits tower_complete must not widen the
  // reviewer role: the contract and the allow-list intersect.
  const agent = fakeAgent('reviewer-1', { preset: 'tower-reviewer' })
  const { masks } = harness({ agents: [agent], allowList: () => ['tower_complete', 'tower_inspect'] })
  await masks.ready
  const deny = agent.calls[0].filter.deny
  assert.ok(deny.includes('tower_complete'), 'the reviewer role still forbids tower_complete')
  assert.ok(!deny.includes('tower_inspect'), 'the allow-list and the role both admit tower_inspect')
  assert.ok(deny.includes('tower_mission'), 'a name outside the allow-list is denied')
  masks.dispose()
})

test('F188: the preset id comes from the child header, then from the registry projection', async () => {
  const stamped = { session: { header: { agentPreset: 'tower-survey' } } }
  assert.equal(presetForAgent(stamped, undefined), 'tower-survey')
  const unstamped = { session: { header: {} }, ctx: { presetId: 'tower-worker' } }
  const host = { get: (name) => (name === 'agentPresets' ? { composedPreset: (ctx) => ctx?.presetId ?? null } : undefined) }
  assert.equal(presetForAgent(unstamped, host), 'tower-worker')
  assert.equal(presetForAgent({}, { get: () => { throw new Error('no service') } }), null)
  assert.equal(presetToolAllow('tower-survey').includes('tower_script'), true)
  assert.equal(presetToolAllow('custom-worker'), null)
  assert.equal(presetToolAllow(undefined), null)
})

test('F188: the ledger records one bounded attempt per derivation', async () => {
  const agents = []
  const { masks, emit } = harness({ agents })
  await tick()
  for (let index = 0; index < 25; index += 1) {
    const agent = fakeAgent(`a${index}`, { preset: 'tower-survey' })
    agents.push(agent)
    emit('agent/created', { agent })
  }
  await tick()
  await tick()
  const report = masks.report()
  assert.equal(report.installed, true)
  assert.equal(report.attempts.length, 20, 'the ledger is bounded')
  const newest = report.attempts.at(-1)
  assert.equal(newest.preset, 'tower-survey')
  assert.equal(newest.outcome, 'masked')
  assert.equal(typeof newest.at, 'number')
  assert.ok(Array.isArray(newest.deny) && newest.deny.length > 0)
  assert.equal(masks.size(), 25)
  masks.dispose()
})

test('F188: toolMasks doctor passes while the live masks carry names', async () => {
  const agent = fakeAgent('survey-2', { preset: 'tower-survey' })
  const { ctx, masks } = harness({ agents: [agent] })
  await masks.ready
  const row = toolMaskCheck(ctx)
  assert.equal(row.id, 'tool-masks')
  assert.equal(row.status, 'pass')
  assert.match(row.detail, /1 agent\(s\) carry a mask/)
  assert.match(row.detail, /tower-survey/)
  masks.dispose()
})

test('F188: toolMasks doctor warns when a preset child is masked by nothing', async () => {
  // An allow-list that admits every busy name leaves nothing to subtract: the
  // child would keep the whole surface, which is the F188 state.
  const agent = fakeAgent('survey-3', { preset: 'tower-survey' })
  const { ctx, masks } = harness({ agents: [agent], names: ['tower_complete'], allowList: () => ['tower_complete'] })
  await masks.ready
  assert.equal(agent.calls.length, 0, 'no mask is installed for an empty deny set')
  const row = toolMaskCheck(ctx)
  assert.equal(row.status, 'warn')
  assert.match(row.detail, /tower-survey/)
  assert.match(row.detail, /whole Tower surface/)
  assert.match(row.action, /environment health check/)
  masks.dispose()
})

test('F188: a 0.2.x surface and an absent registration are reported without a warning', async () => {
  // The host exposes no scoped restrict: the attempt is still recorded, and the
  // preset plugins own the surface there (ADR 0009), so doctor stays a pass.
  const agent = fakeAgent('old-host', { preset: 'tower-survey', restrict: 'absent' })
  const { ctx, masks } = harness({ agents: [agent] })
  await masks.ready
  assert.equal(masks.report().attempts.at(-1).outcome, 'missing-api')
  assert.equal(toolMaskCheck(ctx).status, 'pass')
  masks.dispose()

  // A composition that never registered a tower tool has no installation.
  const bare = { get: () => undefined, on: () => () => {} }
  const row = toolMaskCheck(bare)
  assert.equal(row.status, 'pass')
  assert.match(row.detail, /no Tower tool is registered/)
})

test('F188: installToolMasks keeps its injectable seams for a host without presets', async () => {
  // The frozen seam tests pass no preset hooks; a plain agent (no preset, no
  // header service) must derive exactly the contract-plus-ladder deny set.
  const agent = fakeAgent('plain-1')
  const handlers = new Map()
  const ctx = {
    agents: { list: () => [agent] },
    on(name, listener) {
      handlers.set(name, listener)
      return () => handlers.delete(name)
    },
  }
  const masks = installToolMasks({ ctx, names: ['tower_complete', 'tower_review'], gate: () => false })
  await masks.ready
  assert.deepEqual(sorted(agent.calls[0].filter.deny), ['tower_complete', 'tower_review'])
  assert.equal(masks.report().installed, true)
  masks.dispose()
})

test('F188: narrowPresetAllow drops the name the host cannot restrict and keeps the rest', () => {
  // The 0.3.0 surface: `skill` is gone, so the survey list narrows to the eight
  // names that still exist. Nothing else changes.
  const { allow, dropped } = narrowPresetAllow('tower-survey', new Set(['read', 'glob', 'grep', 'tower_mission']))
  assert.deepEqual(dropped, ['tower_script', 'skill'])
  assert.deepEqual(allow, ['read', 'glob', 'grep'])

  // An array works too, and an unknown preset names nothing at all. #393: the
  // writable preset narrows to the shell of the platform being composed.
  assert.deepEqual(narrowPresetAllow('tower-worker', ['read', 'pwsh'], 'win32').allow, ['read', 'pwsh'])
  assert.deepEqual(narrowPresetAllow('tower-worker', ['read', 'bash'], 'linux').allow, ['read', 'bash'])
  assert.deepEqual(narrowPresetAllow('tower-worker', ['read', 'bash'], 'win32').allow, ['read'])
  assert.deepEqual(narrowPresetAllow('not-a-preset', ['read']), { allow: [], dropped: [] })
})

test('F188: narrowPresetAllow leaves a host that cannot enumerate alone (0.2.x)', () => {
  // `names()` is a 0.3.0 API: without it the list must reach `restrict` exactly
  // as before, `skill` included, or the pinned preset tests would change meaning.
  const { allow, dropped } = narrowPresetAllow('tower-worker', null)
  assert.deepEqual(allow, [...presetToolAllow('tower-worker')])
  assert.deepEqual(dropped, [])
})

test('F188: the preset layer narrows before restrict() instead of losing the whole mask', () => {
  const calls = []
  const ctx = {
    tools: {
      names: () => ({ restrictable: new Set([...SURVEY_ALLOW, 'read', 'glob', 'grep']), known: new Set() }),
      restrict(filter) {
        calls.push(filter)
        return () => {}
      },
    },
  }
  const result = applyPresetAllow(ctx, 'tower-survey')
  // One call, with the names the host can actually restrict — `skill` is not in
  // the list, so 0.3.0 no longer throws the whole mask away.
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].allow, ['read', 'glob', 'grep', ...SURVEY_ALLOW])
  assert.deepEqual(result.dropped, ['skill'])
  assert.equal(result.applied, true)
  // The drop is remembered for the doctor row, bounded, newest last.
  const rows = presetAllowDrops()
  assert.equal(rows.at(-1).preset, 'tower-survey')
  assert.deepEqual(rows.at(-1).dropped, ['skill'])
})

test('F188: the preset layer keeps the old call on a host without names() or restrict', () => {
  // 0.2.x: no `names()`, so the full list goes through unchanged (the frozen
  // preset tests pin `skill` in it); a host without `restrict` is a no-op.
  const calls = []
  const legacy = { tools: { restrict: (filter) => calls.push(filter) } }
  const result = applyPresetAllow(legacy, 'tower-worker')
  assert.deepEqual(calls[0].allow, [...presetToolAllow('tower-worker')])
  assert.deepEqual(result.dropped, [])

  const absent = applyPresetAllow({ tools: {} }, 'tower-worker')
  assert.equal(absent.applied, false)
  assert.deepEqual(absent.allow, [])
})

test('F188: an empty restrictable surface never installs a hide-everything mask', () => {
  // `restrict({ allow: [] })` would hide every tool; a host that enumerates
  // nothing gets no preset restriction at all, and the agent-scope mask (whose
  // deny set is then total) is still the layer that hides the surface.
  let calls = 0
  const ctx = { tools: { names: () => ({ restrictable: new Set() }), restrict: () => { calls += 1 } } }
  const result = applyPresetAllow(ctx, 'tower-survey')
  assert.equal(calls, 0)
  assert.equal(result.applied, false)
  assert.equal(result.dropped.length, presetToolAllow('tower-survey').length)
})

test('F188: a preset whose allow-list names an unregistered tool still ends with only the role tools', async () => {
  // The composition: the preset layer narrows `skill` away (no throw), and the
  // agent-scope mask subtracts everything the narrowed list does not admit. The
  // visible surface is the allow-list, not the registry.
  const restrictable = new Set([...NAMES, 'read', 'glob', 'grep'])
  const narrowed = narrowPresetAllow('tower-survey', restrictable)
  assert.deepEqual(narrowed.dropped, ['skill'])
  const agent = fakeAgent('survey-child', { preset: 'tower-survey' })
  const { ctx, masks } = harness({ agents: [agent] })
  await masks.ready
  const deny = agent.calls[0].filter.deny
  const visible = NAMES.filter((name) => !deny.includes(name))
  const towerAllowed = narrowed.allow.filter((name) => NAMES.includes(name))
  assert.deepEqual(sorted(visible), sorted(towerAllowed))
  // Exactly the roles' own tools: no spawn, no merge, no review.
  assert.equal(visible.includes('tower_spawn'), false)
  assert.equal(visible.includes('tower_merge'), false)
  assert.equal(visible.includes('tower_review'), false)
  assert.equal(visible.includes('tower_script'), true, 'the sole facade tool stays visible to the survey preset')
  assert.equal(visible.includes('tower_complete'), false, 'removed direct completion tool is not visible')
  assert.equal(toolMaskCheck(ctx).status, 'pass')
  masks.dispose()
})

test('F188: the doctor row names the allow-list names a preset had to drop', async () => {
  // `applyPresetAllow` records the drop; the row carries it read-only.
  const ctx = {
    tools: { names: () => ({ restrictable: new Set(['read']) }), restrict: () => () => {} },
  }
  applyPresetAllow(ctx, 'tower-survey')
  const row = toolMaskCheck({ get: () => undefined, on: () => () => {} })
  assert.equal(row.status, 'pass')
  assert.match(row.detail, /preset allow-lists dropped tower-survey → /)
  assert.match(row.detail, /skill/)
})

/**
 * One shipped preset module's own scope, as the host hands it to `apply()`.
 * `skill` is absent from `restrictable` — the only set `restrict()` validates
 * an allow name against — which is the measured 0.3.0 shape: one retired name
 * used to throw the whole preset mask away.
 */
function presetScope(preset) {
  const restrictable = new Set(presetToolAllow(preset).filter((name) => name !== 'skill'))
  const calls = []
  const sections = []
  return {
    calls,
    sections,
    ctx: {
      tools: {
        names: () => ({ restrictable, known: new Set(restrictable) }),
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
    },
  }
}

test('F188/N318.4: each shipped preset module narrows through its own apply()', () => {
  // N318.4: the four policy modules are exercised through `apply(fakeCtx)`, not
  // only through `applyPresetAllow` directly. Each case is load-bearing:
  // deleting the module's `applyPresetAllow(ctx, '<preset>')` call — worker.js:30,
  // reviewer.js:28, survey.js:22, survey-sandbox.js:27 — reds `calls.length` for
  // that preset; rewriting the narrowing line (domain/exposure.js:309) to
  // `allow.push(name)` reds the `no skill` assertion in all four cases.
  const cases = [
    { preset: 'tower-worker', apply: applyWorker, section: 'tower:worker-protocol' },
    { preset: 'tower-reviewer', apply: applyReviewer, section: 'tower:reviewer-protocol' },
    { preset: 'tower-survey', apply: applySurvey, section: 'tower:survey-protocol' },
    { preset: 'tower-survey-sandbox', apply: applySurveySandbox, section: 'tower:survey-sandbox-protocol' },
  ]
  for (const { preset, apply, section } of cases) {
    const { ctx, calls, sections } = presetScope(preset)
    const expected = presetToolAllow(preset).filter((name) => name !== 'skill')
    apply(ctx)
    assert.equal(calls.length, 1, `${preset} installs exactly one restriction`)
    assert.deepEqual(calls[0].allow, expected, `${preset} keeps every restrictable allow name`)
    assert.equal(calls[0].allow.includes('skill'), false, `${preset} never asks restrict() for the retired name`)
    // The dropped name is in the bounded ledger, under this preset's own id.
    const recorded = presetAllowDrops().at(-1)
    assert.equal(recorded.preset, preset)
    assert.deepEqual(recorded.dropped, ['skill'])
    // The preset still ships its protocol text even when it had to narrow.
    assert.equal(sections.length, 1, `${preset} still registers its protocol section`)
    assert.equal(sections[0].name, section)
  }
})

test('F188/N318.3: the preset layer unions both registry reads and never narrows by `known`', () => {
  // The honest read: `names(scope)` returns `{ restrictable, known }`, and only
  // `restrictable` is what `restrict({ allow })` accepts. `write` is present in
  // the unscoped read only; the union must keep it rather than let a per-context
  // read silently drop a registered name. `skill` is in `known` only; reading
  // `known` instead would keep it and send it to restrict(), so the test would
  // go red — only the rejectable set may narrow.
  const calls = []
  const ctx = {
    tools: {
      names(scope) {
        if (scope === undefined) return { restrictable: new Set(['read', 'write']), known: new Set(['read', 'write', 'skill']) }
        return { restrictable: new Set(['read']), known: new Set(['read', 'skill']) }
      },
      restrict(filter) {
        calls.push(filter)
        return () => {}
      },
    },
  }
  const result = applyPresetAllow(ctx, 'tower-worker')
  // `write` survives the union; `skill` is dropped because it is not
  // restrictable even though `known` names it.
  assert.deepEqual(calls[0].allow, ['read', 'write'])
  assert.equal(result.dropped.includes('skill'), true)
})

test('F188/N318.2: a preset restrict() that still throws is recorded and warns in doctor', () => {
  // The fail-open path must not be a silent one: the throw lands in its own
  // bounded ledger and the tool-masks row says which preset failed and why.
  const ctx = {
    tools: {
      names: () => ({ restrictable: new Set(presetToolAllow('tower-worker').filter((name) => name !== 'skill')) }),
      restrict() {
        throw new Error('tools.restrict() names unknown inherited tools "ghost"')
      },
    },
  }
  const result = applyPresetAllow(ctx, 'tower-worker')
  assert.equal(result.applied, false, 'the throw still fails open')
  const failures = presetAllowFailures()
  const newest = failures.at(-1)
  assert.equal(newest.preset, 'tower-worker')
  assert.match(newest.reason, /names unknown inherited tools "ghost"/)
  const row = toolMaskCheck({ get: () => undefined, on: () => () => {} })
  assert.equal(row.status, 'warn')
  assert.match(row.detail, /preset tower-worker restriction failed to install/)
  assert.match(row.detail, /ghost/)
})
