// Property 10 (#130, #136): config resolution is total, strictly one-pass
// idempotent, and no longer carries a cross-field rule — `tests.enabled` was
// removed, so the `tower-tests` component row is the only switch and the
// resolver has nothing left to contradict.
//
// WHAT THIS FILE CHECKS
// ---------------------
// `resolveTowerConfig` (`domain/config/schema.js`) is the only entry point that
// turns a raw `tower.json` body into the runtime config. It:
//
//   * rejects non-objects and unknown keys with `TowerToolError`;
//   * fills schema defaults for every group;
//   * folds the legacy top-level `section`/`allowAgentControl` aliases into
//     `mode`, and materializes the resolved `mode.promptSection` so `section`
//     always mirrors it;
//   * rejects the retired `tests.enabled` key as `config-unknown-key` (#136): a
//     config that still writes it cannot silently keep a second switch.
//
// The properties below pin those promises:
//
//   * totality: every generated valid config resolves without throwing, and the
//     resolved object always carries all 25 documented surfaces with `section`
//     and `mode.promptSection` as strings and `gates`/`tests` as objects;
//   * fixed point: `resolve(resolve(raw))` deep-equals `resolve(raw)` for every
//     generated valid config. One pass materializes every resolved field,
//     including `mode.promptSection` (which mirrors `section`) and the legacy
//     aliases, so the output is a fixed point of its own resolver (F17). A raw
//     config that omits both `section` and `mode.promptSection` used to need a
//     second pass to back-fill `mode.promptSection`; it no longer does;
//   * the 16-way presence table for `gates.requireTests` × the `tests` group
//     (absent group, empty group, explicit `true`, explicit `false`): every cell
//     resolves, because the removed `tests.enabled` was the only contradiction;
//     the retired key itself is rejected as an unknown key in its own property;
//   * invalid inputs (non-objects, unknown keys, wrong types) are rejected with
//     `TowerToolError` and the documented code — resolution is total only over
//     configs that could actually be written.
//
// No shrunk counterexample has been observed across the three PR seeds
// (131, 40961, 978217) or the long tier.
import assert from 'node:assert/strict'
import fc from 'fast-check'

import { resolveTowerConfig } from '../../domain/config/schema.js'
import { TowerToolError } from '../../domain/errors.js'
import { configArb, legacyAliasConfigArb } from './arbitraries/index.mjs'
import { runProperty } from './helpers/harness.mjs'

const SURFACES = [
  'section',
  'init',
  'mode',
  'review',
  'merge',
  'git',
  'worktrees',
  'spawn',
  'send',
  'survey',
  'tests',
  'gates',
  'docs',
  'archive',
  'activity',
  // #224 added the `lockHolds` section after `activity`; the surface table is
  // part of the contract, so a new section must be named here in the same change.
  'lockHolds',
  'leases',
  'dev',
  // #271 (2.9.11) added the `diagnostics` section; the surface table is part of
  // the contract, so a new section must be named here in the same change.
  'diagnostics',
  // #348 added the `perf` section; #349 found this property still pinned the
  // pre-#348 count and adds the missing documented surface here.
  'perf',
  // #276 (3.0.0 UI merge, M325) added the `ui` section.
  'ui',
  // #263/#267 (M326, ADR 0018/0021) added the `plan` and `scheduler` sections.
  'plan',
  'scheduler',
  // #266 (M327, ADR 0020) added the `forge` and `landing` sections: 25 total.
  'forge',
  'landing',
]

/**
 * @param {unknown} error
 * @param {string} code
 * @param {RegExp} [messageRe]
 */
function assertToolError(error, code, messageRe) {
  assert.ok(error instanceof TowerToolError, `expected a TowerToolError, got ${String(error)}`)
  assert.equal(error.code, code)
  if (messageRe) assert.match(error.message, messageRe)
}

/** @param {() => unknown} callback @param {string} code @param {RegExp} [messageRe] */
function assertRejects(callback, code, messageRe) {
  assert.throws(callback, (error) => {
    assertToolError(error, code, messageRe)
    return true
  })
}

/**
 * @param {Record<string, unknown>} config
 * @returns {Record<string, any>}
 */
function resolve(config) {
  return /** @type {Record<string, any>} */ (resolveTowerConfig(config))
}

// ---------------------------------------------------------------------------
// Totality and shape.
// ---------------------------------------------------------------------------

runProperty({
  name: 'config totality: every generated valid config resolves to all documented surfaces',
  arbitrary: configArb,
  predicate: (raw) => {
    const resolved = resolve(raw)
    assert.deepEqual(Object.keys(resolved).sort(), [...SURFACES].sort(), 'resolution must expose exactly the 25 surfaces')
    assert.equal(typeof resolved.section, 'string', 'section is always a string')
    assert.equal(typeof resolved.mode, 'object', 'mode is always an object')
    assert.ok(resolved.mode !== null && !Array.isArray(resolved.mode))
    assert.equal(typeof resolved.gates, 'object', 'gates is always an object')
    assert.ok(resolved.gates !== null && !Array.isArray(resolved.gates))
    assert.equal(typeof resolved.tests, 'object', 'tests is always an object')
    assert.ok(resolved.tests !== null && !Array.isArray(resolved.tests))
    assert.equal(typeof resolved.gates.requireTests, 'boolean', 'requireTests resolves to a boolean default')
    assert.equal(typeof resolved.tests.admission, 'string', 'tests.admission resolves to a string default')
    assert.equal('enabled' in resolved.tests, false, 'tests has no enabled switch (#136)')
    assert.ok(Array.isArray(resolved.mode.denyTools) && resolved.mode.denyTools.length > 0, 'denyTools is always populated')
    assert.equal(typeof resolved.mode.promptSection, 'string', 'mode.promptSection is always a string')
    assert.equal(resolved.section, resolved.mode.promptSection, 'section mirrors promptSection')
    // #M39/#M66: `review.mode` is always one of the three documented values, and
    // the resolved shape carries no alias mirror any more: the one-release
    // `review.requireReview` boolean was removed in 2.8.0.
    // #406: every valid config resolves the nested autoCleanup policy to
    // exactly the five independent booleans, whether the raw layer omitted the
    // section, sent an empty object or sent a partial boolean object.
    assert.deepEqual(Object.keys(resolved.worktrees.autoCleanup).sort(), ['enabled', 'includeAbandoned', 'includeLeftovers', 'includeReviewCheckouts', 'includeSandboxes'])
    for (const key of ['enabled', 'includeAbandoned', 'includeSandboxes', 'includeReviewCheckouts', 'includeLeftovers']) {
      assert.equal(typeof resolved.worktrees.autoCleanup[key], 'boolean', `worktrees.autoCleanup.${key} resolves to a boolean`)
    }
    assert.ok(['off', 'optional', 'required'].includes(resolved.review.mode), 'review.mode resolves to one of the three modes')
    assert.equal('requireReview' in resolved.review, false, 'the removed alias is not materialized')
  },
})

runProperty({
  name: 'config totality: legacy alias-only configs resolve and fold into mode',
  arbitrary: legacyAliasConfigArb,
  predicate: (raw) => {
    const resolved = resolve(raw)
    if (raw.section !== undefined) assert.equal(resolved.section, raw.section)
    if (raw.allowAgentControl !== undefined) assert.equal(resolved.mode.allowAgentControl, raw.allowAgentControl)
    if (raw.section === undefined && raw.allowAgentControl === undefined) {
      assert.equal(resolved.section, '')
    }
  },
})

runProperty({
  name: 'config totality: empty objects and nullish configs take pure defaults',
  arbitrary: fc.constantFrom(undefined, null, {}),
  predicate: (raw) => {
    const resolved = resolve(/** @type {any} */ (raw))
    assert.equal(resolved.section, '')
    assert.equal(resolved.gates.requireTests, false)
    assert.equal(resolved.tests.admission, 'off')
    assert.equal('requireReview' in resolved.review, false)
    assert.equal(resolved.review.mode, 'optional', 'the documented default review policy is optional')
  },
})

// ---------------------------------------------------------------------------
// Strict one-pass fixed point (F17).
// ---------------------------------------------------------------------------

runProperty({
  name: 'config fixed point: resolve(resolve(raw)) deep-equals resolve(raw) for every valid config',
  arbitrary: configArb,
  predicate: (raw) => {
    const once = resolve(raw)
    const twice = resolve(/** @type {any} */ (once))
    assert.deepEqual(twice, once, 'one pass must materialize every resolved field, including mode.promptSection')
    // A raw config that omits both `section` and `mode.promptSection` is the
    // F17 regression; one pass must already back-fill the empty prompt section.
    if (raw.section === undefined && raw.mode?.promptSection === undefined) {
      assert.equal(once.mode.promptSection, '', 'the first pass materializes the default promptSection')
      assert.equal(once.section, '', 'section mirrors the materialized promptSection')
    }
  },
})

runProperty({
  name: 'config fixed point: resolve is also stable from an empty config',
  arbitrary: fc.constant({}),
  predicate: (raw) => {
    const once = resolveTowerConfig(raw)
    assert.equal(once.section, '')
    assert.equal(once.mode.promptSection, '')
    assert.deepEqual(resolveTowerConfig(/** @type {any} */ (once)), once)
  },
})

// ---------------------------------------------------------------------------
// The 16-way `gates.requireTests` × `tests`-group presence table (#136).
// ---------------------------------------------------------------------------

/** Build a config for one cell of the 16-way table. */
function combination(requireTests, tests) {
  /** @type {Record<string, any>} */
  const config = {}
  if (requireTests !== 'absent') {
    config.gates = requireTests === 'empty' ? {} : { requireTests: requireTests === 'true' }
  }
  if (tests !== 'absent') {
    config.tests = tests === 'empty' ? {} : { admission: tests === 'true' ? 'complete' : 'off' }
  }
  return config
}

runProperty({
  name: 'config totality: all 16 gates.requireTests × tests-group cells resolve (the contradiction is gone)',
  arbitrary: fc.constant(null),
  predicate: () => {
    const cells = []
    for (const requireTests of /** @type {const} */ (['absent', 'empty', 'true', 'false'])) {
      for (const tests of /** @type {const} */ (['absent', 'empty', 'true', 'false'])) {
        const config = combination(requireTests, tests)
        const label = `requireTests=${requireTests}, tests=${tests}`
        const resolved = resolve(config)
        assert.equal(resolved.gates.requireTests, requireTests === 'true', `${label}: requireTests default/value`)
        assert.equal(resolved.tests.admission, tests === 'true' ? 'complete' : 'off', `${label}: admission default/value`)
        cells.push(label)
      }
    }
    assert.equal(cells.length, 16, 'all 16 presence cells must resolve: no cross-field rule remains')
  },
})

runProperty({
  name: 'config rejection: the retired tests.enabled switch is rejected as an unknown key (#136)',
  arbitrary: fc.constantFrom(true, false),
  predicate: (enabled) => {
    // #136: the `tower-tests` row is the switch. A repository upgrade that still
    // writes the old boolean must fail loudly rather than keep a second switch
    // that can only disagree with the registry.
    assertRejects(() => resolveTowerConfig({ tests: { enabled } }), 'config-unknown-key', /tests\.enabled/)
    assertRejects(
      () => resolveTowerConfig({ gates: { requireTests: true }, tests: { enabled } }),
      'config-unknown-key',
      /tests\.enabled/,
    )
  },
})

runProperty({
  name: 'config rejection: the removed review.requireReview alias is rejected as an unknown key (#M66)',
  arbitrary: fc.record(
    {
      mode: fc.option(fc.constantFrom('off', 'optional', 'required'), { nil: undefined }),
      requireReview: fc.boolean(),
    },
    { requiredKeys: ['requireReview'] },
  ),
  predicate: (review) => {
    // 2.8.0 retired the one-release boolean alias. It must fail loudly with the
    // dated upgrade note naming review.mode, never resolve to a silently
    // different review posture.
    assertRejects(
      () => resolveTowerConfig({ review }),
      'config-unknown-key',
      /review\.requireReview.*removed on 2026-11-11[\s\S]*review\.mode/,
    )
  },
})

// ---------------------------------------------------------------------------
// Rejection totality: only non-config inputs are outside the total domain.
// ---------------------------------------------------------------------------

runProperty({
  name: 'config rejection: primitive and symbol configs are rejected with config-invalid',
  arbitrary: fc.constantFrom('config', 42, 0, true, Symbol('config')),
  predicate: (raw) => {
    assertRejects(() => resolveTowerConfig(/** @type {any} */ (raw)), 'config-invalid', /must be an object/)
  },
})

runProperty({
  name: 'config rejection: arrays are rejected (empty via config-invalid, non-empty via unknown index keys)',
  arbitrary: fc.constantFrom([], [1, 2], ['gates']),
  predicate: (raw) => {
    // `resolveTowerConfig` only type-checks `typeof raw === 'object'`, so an
    // array reaches `assertKnownKeys`: `[]` has no keys and falls through to the
    // schemastery validator (`config-invalid`), while `[1,2]` reports its index
    // keys as unknown (`config-unknown-key`). Either way the input is rejected
    // with an actionable TowerToolError; only the code varies.
    assert.throws(() => resolveTowerConfig(/** @type {any} */ (raw)), (error) => {
      assert.ok(error instanceof TowerToolError)
      assert.ok(
        error.code === 'config-invalid' || error.code === 'config-unknown-key',
        `unexpected array rejection code ${error.code}`,
      )
      return true
    })
  },
})

runProperty({
  name: 'config rejection: an unknown top-level key is rejected with config-unknown-key',
  arbitrary: fc.constantFrom('notARealKey', 'unknownGroup', 'gate', 'test', 'modes', 'sectionAlias'),
  predicate: (key) => {
    assertRejects(() => resolveTowerConfig({ [key]: {} }), 'config-unknown-key', new RegExp(key))
  },
})

runProperty({
  name: 'config rejection: an unknown nested group key is rejected with config-unknown-key',
  arbitrary: fc.constantFrom(
    ['gates', 'notAGate'],
    ['tests', 'notATest'],
    ['review', 'notAReviewOption'],
    ['spawn', 'notASpawnOption'],
    ['merge', 'notAMergeOption'],
  ),
  predicate: ([group, key]) => {
    assertRejects(() => resolveTowerConfig({ [group]: { [key]: true } }), 'config-unknown-key', new RegExp(key))
  },
})

runProperty({
  name: 'config rejection: wrong-typed known keys are rejected with config-invalid (never crash)',
  arbitrary: fc.constantFrom(
    { gates: { requireTests: 'yes' } },
    { tests: { admission: 'sometimes' } },
    { review: { maxRoundsPerReviewer: 'five' } },
    { spawn: { maxLiveWorkers: 0 } },
    { merge: { timeoutMs: -1 } },
    { section: 42 },
    { mode: { denyTools: 'bash' } },
  ),
  predicate: (raw) => {
    assertRejects(() => resolveTowerConfig(raw), 'config-invalid')
  },
})
