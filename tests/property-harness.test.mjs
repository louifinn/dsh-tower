// #464: enforce the shared property harness and the documented input-count
// arithmetic. These tests are intentionally separate from the `*.prop.mjs`
// glob: they are deterministic static guards and must stay cheap.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import * as harness from './property/helpers/harness.mjs'
import {
  DIRECT_LEGACY_ALLOWLIST,
  HARNESS_OVERRIDE_ALLOWLIST,
  TIER_CONTRACT,
  analyzePropertySource,
  analyzePropertySuite,
  documentedFigureProblems,
  evaluatePropertySuite,
  formatInventory,
} from './property/helpers/harness-guard.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('#464 guard: shared harness resolves the pinned PR and long tier plan', () => {
  assert.equal(harness.PR_SEEDS.length, TIER_CONTRACT.pr.seeds, 'PR tier must keep three fixed seeds')
  assert.ok(harness.PR_SEEDS.every((seed) => Number.isInteger(seed) && seed >= 0), 'PR seeds are fixed integers')
  assert.equal(harness.PR_RUNS, TIER_CONTRACT.pr.runsPerSeed, 'PR tier must keep 100 runs per seed')
  assert.equal(harness.LONG_RUNS, TIER_CONTRACT.long.runsPerSeed, 'long tier must keep 2000 runs')

  const pr = harness.resolvePlan({})
  assert.equal(pr.tier, 'pr')
  assert.equal(pr.replaying, false)
  assert.deepEqual(pr.seeds, harness.PR_SEEDS)
  assert.equal(pr.seeds.length, 3)
  assert.equal(pr.numRuns, 100)

  const long = harness.resolvePlan({ TOWER_PROPERTY_TIER: 'long' })
  assert.equal(long.tier, 'long')
  assert.equal(long.replaying, false)
  assert.equal(long.seeds.length, 1)
  assert.ok(Number.isInteger(long.seeds[0]))
  assert.equal(long.numRuns, 2000)

  const replay = harness.resolvePlan({ FC_SEED: '131', FC_PATH: '0:0:0' })
  assert.equal(replay.replaying, true)
  assert.deepEqual(replay.seeds, [131])
  assert.equal(replay.numRuns, 1, 'a replay stops at the minimal counterexample and is not part of full-run totals')
})

test('#464 guard: property inventory separates harness, legacy direct and deterministic cases', (t) => {
  const { inventory, problems } = analyzePropertySuite(repoRoot)
  assert.deepEqual(problems, [])
  t.diagnostic(formatInventory(inventory))

  assert.equal(inventory.totals.files, inventory.files.length)
  assert.equal(inventory.totals.cases, inventory.totals.harnessCases + inventory.totals.directLegacyCases + inventory.totals.deterministicChecks)
  assert.equal(inventory.totals.prInputs, inventory.totals.harnessPrInputs + inventory.totals.directFixedInputs)
  assert.equal(inventory.totals.longInputs, inventory.totals.harnessLongInputs + inventory.totals.directFixedInputs)
  assert.equal(inventory.totals.harnessPrInputs, inventory.totals.harnessCases * TIER_CONTRACT.pr.seeds * TIER_CONTRACT.pr.runsPerSeed)
  assert.equal(inventory.totals.harnessLongInputs, inventory.totals.harnessCases * TIER_CONTRACT.long.seeds * TIER_CONTRACT.long.runsPerSeed)
  assert.equal(inventory.totals.overrides, 0)
  assert.equal(HARNESS_OVERRIDE_ALLOWLIST.length, 0)

  // The only direct fixed-run calls are the three versioned legacy files, and
  // their reported counts match the allowlist exactly.
  assert.deepEqual(inventory.direct, DIRECT_LEGACY_ALLOWLIST.map((entry) => ({
    file: entry.file,
    calls: entry.expectedRuns.length,
    numRuns: [...entry.expectedRuns],
    fixedInputs: entry.fixedInputs,
  })))
  for (const entry of inventory.direct) {
    assert.equal(entry.fixedInputs, entry.numRuns.reduce((sum, runs) => sum + runs, 0), `${entry.file} fixed-run sum`)
  }
})

test('#464 guard: documented totals in tests/README.md and the closure record match source', () => {
  const { inventory, problems } = analyzePropertySuite(repoRoot)
  assert.deepEqual(problems, [])
  assert.deepEqual(documentedFigureProblems(repoRoot, inventory), [])
})

test('#464 guard: a new direct fc.assert or fc.check outside the allowlist is rejected and named', () => {
  const source = [
    "import fc from 'fast-check'",
    "import { runProperty } from './helpers/harness.mjs'",
    "runProperty({ name: 'still registered', arbitrary: fc.integer(), predicate: () => {} })",
    'fc.assert(fc.property(fc.integer(), () => {}), { numRuns: 100 })',
  ].join('\n')
  const analysis = analyzePropertySource('tests/property/scratch-direct.prop.mjs', source)
  assert.equal(analysis.directCalls.length, 1)
  assert.equal(analysis.directCalls[0].member, 'assert')
  assert.equal(analysis.directCalls[0].numRuns, 100)
  assert.equal(analysis.registrations.length, 1)

  const result = evaluatePropertySuite([analysis], { tier: TIER_CONTRACT, directAllowlist: [] })
  assert.ok(
    result.problems.some((problem) => problem.startsWith('tests/property/scratch-direct.prop.mjs:') && problem.includes('direct fc.assert') && problem.includes('numRuns 100')),
    result.problems.join('\n'),
  )
  assert.equal(result.inventory.totals.harnessCases, 1)
  assert.equal(result.inventory.totals.directLegacyCases, 1)
  assert.equal(result.inventory.totals.directFixedInputs, 100)

  const checkSource = [
    "import fc from 'fast-check'",
    'fc.check(fc.property(fc.integer(), () => {}), { numRuns: 25 })',
  ].join('\n')
  const checkAnalysis = analyzePropertySource('tests/property/scratch-check.prop.mjs', checkSource)
  const checkResult = evaluatePropertySuite([checkAnalysis], { tier: TIER_CONTRACT, directAllowlist: [] })
  assert.ok(
    checkResult.problems.some((problem) => problem.includes('tests/property/scratch-check.prop.mjs:') && problem.includes('direct fc.check') && problem.includes('numRuns 25')),
    checkResult.problems.join('\n'),
  )
})

test('#464 guard: changing a legacy direct numRuns is caught against the versioned allowlist', () => {
  const file = 'tests/property/plan-attempts.prop.mjs'
  const original = fs.readFileSync(path.join(repoRoot, file), 'utf8')
  const mutated = original.replace('}), { numRuns: 80 })', '}), { numRuns: 81 })')
  assert.notEqual(mutated, original, 'mutation fixture must change the first legacy numRuns')

  const analysis = analyzePropertySource(file, mutated)
  assert.deepEqual(analysis.directCalls.map((call) => call.numRuns), [81, 50, 30])
  const allowlist = DIRECT_LEGACY_ALLOWLIST.filter((entry) => entry.file === file)
  const result = evaluatePropertySuite([analysis], { tier: TIER_CONTRACT, directAllowlist: allowlist })
  assert.ok(
    result.problems.some((problem) => problem.includes(file) && problem.includes('numRuns 81') && problem.includes('expected 80')),
    result.problems.join('\n'),
  )
  assert.equal(result.inventory.totals.directFixedInputs, 161, 'the changed override is included in the recomputed fixed-run total')
})

test('#464 guard: harness numRuns overrides are rejected unless explicitly allowlisted and counted', () => {
  const file = 'tests/property/scratch-override.prop.mjs'
  const source = (runs) => [
    "import fc from 'fast-check'",
    "import { runProperty } from './helpers/harness.mjs'",
    `runProperty({ name: 'overridden property', arbitrary: fc.integer(), predicate: () => {}, numRuns: ${runs} })`,
  ].join('\n')

  const analysis = analyzePropertySource(file, source(101))
  assert.equal(analysis.registrations.length, 1)
  assert.equal(analysis.registrations[0].name, 'overridden property')
  assert.equal(analysis.registrations[0].numRuns, 101)
  const denied = evaluatePropertySuite([analysis], { tier: TIER_CONTRACT, directAllowlist: [] })
  assert.ok(
    denied.problems.some((problem) => problem.includes(file) && problem.includes('numRuns override 101') && problem.includes('not explicitly allowlisted')),
    denied.problems.join('\n'),
  )
  assert.equal(denied.inventory.totals.harnessPrInputs, 101 * 3, 'the override is still visible in the arithmetic')
  assert.equal(denied.inventory.totals.harnessLongInputs, 101)

  const allowedAnalysis = analyzePropertySource(file, source(10))
  const allowedEntry = Object.freeze({ version: 1, id: 'fixture-override-v1', file, name: 'overridden property', numRuns: 10, reason: 'unit fixture only' })
  const allowed = evaluatePropertySuite([allowedAnalysis], { tier: TIER_CONTRACT, directAllowlist: [], overrideAllowlist: [allowedEntry] })
  assert.deepEqual(allowed.problems, [])
  assert.equal(allowed.inventory.totals.overrides, 1)
  assert.equal(allowed.inventory.totals.harnessPrInputs, 10 * 3, 'an explicitly allowlisted override replaces the PR tier run count in the arithmetic')
  assert.equal(allowed.inventory.totals.harnessLongInputs, 10, 'an explicitly allowlisted override replaces the long tier run count in the arithmetic')
  assert.equal(allowed.inventory.totals.prInputs, 30)
  assert.equal(allowed.inventory.totals.longInputs, 10)

  const stale = evaluatePropertySuite([allowedAnalysis], {
    tier: TIER_CONTRACT,
    directAllowlist: [],
    overrideAllowlist: [{ version: 1, id: 'stale-override-v1', file, name: 'other property', numRuns: 10, reason: 'unit fixture only' }],
  })
  assert.ok(stale.problems.some((problem) => problem.includes('stale-override-v1') && problem.includes('stale')), stale.problems.join('\n'))
})

test('#464 guard: a weakened harness tier plan is rejected', () => {
  const weakened = { pr: { seeds: 2, runsPerSeed: 100 }, long: { seeds: 1, runsPerSeed: 2000 } }
  const result = evaluatePropertySuite([], { tier: weakened, tierContract: TIER_CONTRACT, directAllowlist: [] })
  assert.ok(result.problems.some((problem) => problem.includes('does not match the enforced contract')), result.problems.join('\n'))
})

test('#464 guard: stale documented totals in tests/README.md or the closure record are rejected', () => {
  const { inventory, problems } = analyzePropertySuite(repoRoot)
  assert.deepEqual(problems, [])

  const readme = fs.readFileSync(path.join(repoRoot, 'tests/README.md'), 'utf8')
  assert.ok(readme.includes('**37,090 inputs**'), 'README keeps the current PR-tier total')
  const staleReadme = readme.replace('**37,090 inputs**', '**37,091 inputs**')
  assert.notEqual(staleReadme, readme)
  const readmeProblems = documentedFigureProblems(repoRoot, inventory, { readmeText: staleReadme })
  assert.ok(
    readmeProblems.some((problem) => problem.startsWith('tests/README.md:') && problem.includes('37,091') && problem.includes('37090')),
    readmeProblems.join('\n'),
  )

  const closure = fs.readFileSync(path.join(repoRoot, 'docs/architecture/hot-edit-ownership-closure.md'), 'utf8')
  assert.ok(closure.includes('**239,390'), 'closure record keeps the current long-tier total')
  const staleClosure = closure.replace('**239,390', '**239,391')
  assert.notEqual(staleClosure, closure)
  const closureProblems = documentedFigureProblems(repoRoot, inventory, { closureText: staleClosure })
  assert.ok(
    closureProblems.some((problem) => problem.startsWith('docs/architecture/hot-edit-ownership-closure.md:') && problem.includes('239,391') && problem.includes('239390')),
    closureProblems.join('\n'),
  )
})
