import './helpers/ptc-stub.mjs'
// #366 rework (R398): fail-closed newest-row categories, evidence-block
// optional-by-presence, CHANGELOG head bounds and emitter fail-closed hardening.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { releasePlaceholderProblems } from '../scripts/check-docs.mjs'
import {
  FACTS_SCHEMA,
  FACTS_VERSION,
  buildFacts,
  evaluateReleaseEvidence,
  parsePropertyLogTotals,
  renderFactsClause,
} from '../scripts/release-evidence.mjs'
import { removeTemp } from './helpers/cleanup.mjs'

const VERSION = '9.8.7'
const INFO = '\u2139'
const ROW_MISSING = 'missing or unrecognized in the newest COMPATIBILITY row'

function cleanFacts() {
  return {
    schema: FACTS_SCHEMA,
    schemaVersion: FACTS_VERSION,
    release: { version: VERSION, verifiedOn: '2026-12-20' },
    tests: {
      total: 9,
      pass: 8,
      skip: 1,
      fail: 0,
      files: 5,
      batches: 2,
      batchLimit: 3,
      batchSizes: [3, 2],
      fileList: [
        'tests/a.test.mjs',
        'tests/b.test.mjs',
        'tests/c.test.mjs',
        'tests/d.test.mjs',
        'tests/e.test.mjs',
      ],
    },
    property: { total: 6, pass: 6, skip: 0, fail: 0, files: 2 },
    pack: { files: 4 },
    support: { node: '>=24.9', dsh: '0.3.0-rc.2' },
    mountSmoke: { status: 'pass', duration: '11.2s', wall: '12.5 s' },
  }
}

function compatibilityRow(facts = cleanFacts()) {
  return (
    `| 0.3.0-rc.2 | v${facts.release.version} | ${facts.release.verifiedOn} | ` +
    'mount smoke on Node >=24.9 (Node v25.8.1): `mount smoke ok: dsh-tower@9.8.7 mounts on @deepseek-ai/dsh@0.3.0-rc.2 (11.2s)` (12.5 s wall). ' +
    `${renderFactsClause(facts)} |`
  )
}

function evidenceWithLine(line) {
  return [
    '# Tower tests',
    '',
    '## Release evidence',
    '',
    `### ${VERSION} release evidence (2026-12-20)`,
    '',
    line,
    '',
    '### 9.8.6 release evidence (2026-12-19)',
    '',
    'Frozen earlier block: PROVISIONAL-OLD-BLOCK and @MOUNT@ are historical text only.',
    '',
  ].join('\n')
}

/** Minimal synthetic checkout for strict row/evidence/emitter cases. */
function createTree(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-release-evidence-strict-'))
  t.after(() => removeTemp(root))
  const write = (relative, text) => {
    const full = path.join(root, relative)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  for (const name of ['a', 'b', 'c', 'd', 'e']) write(`tests/${name}.test.mjs`, '// fixture\n')
  for (const name of ['one', 'two']) write(`tests/property/${name}.prop.mjs`, '// fixture\n')
  write('scripts/pack-manifest.txt', 'fixture-0.js\nfixture-1.js\nfixture-2.js\nfixture-3.js\n')
  write('scripts/support.json', `${JSON.stringify({ node: '>=24.9', dsh: '0.3.0-rc.2' }, null, 2)}\n`)
  write('package.json', `${JSON.stringify({ name: 'dsh-tower', version: VERSION }, null, 2)}\n`)
  const row = options.row ?? compatibilityRow()
  write(
    'COMPATIBILITY.md',
    [
      '# Compatibility',
      '',
      '| dsh version | tag / commit | verified on | what was run |',
      '|---|---|---|---|',
      row,
      '| 0.3.0-rc.2 | v9.8.6 | 2026-12-19 | Frozen history row kept for parsing. |',
      '',
    ].join('\n'),
  )
  write('tests/README.md', options.evidence ?? evidenceWithLine('The checks are named by pattern through `scripts/check-docs.mjs` / `npm run docs:check`. No measured figures are restated here.'))
  if (options.changelog !== undefined) write('CHANGELOG.md', options.changelog)
  return { root }
}

test('#366 R398 F313-1: clean canonical row passes; every structured category is required in the newest row', (t) => {
  const facts = cleanFacts()
  const clean = createTree(t)
  assert.deepEqual(evaluateReleaseEvidence({ root: clean.root, facts }).problems, [])

  const baseRow = compatibilityRow(facts)
  const rowProblem = (field, expected) =>
    `COMPATIBILITY.md:5: ${field} expected ${JSON.stringify(expected)} from recorded facts, actual ${ROW_MISSING}`
  const totalsMissing = [
    rowProblem('tests.total', 9),
    rowProblem('tests.pass', 8),
    rowProblem('tests.fail', 0),
    rowProblem('tests.skip', 1),
  ]
  const cases = [
    {
      name: 'totals reworded with a colon (lead example)',
      from: 'totals 9 tests: 8 pass / 0 fail / 1 skip',
      to: 'totals: 999 tests: 100 pass / 1 fail / 0 skip',
      expected: totalsMissing,
    },
    {
      name: 'totals removed',
      from: 'totals 9 tests: 8 pass / 0 fail / 1 skip',
      to: 'test summary omitted',
      expected: totalsMissing,
    },
    {
      name: 'totals missing the skip component',
      from: 'totals 9 tests: 8 pass / 0 fail / 1 skip',
      to: 'totals 9 tests: 8 pass / 0 fail',
      expected: totalsMissing,
    },
    {
      name: 'offline file count reworded',
      from: 'over all 5 `tests/*.test.mjs` files',
      to: 'across 5 test files of the offline suite',
      expected: [rowProblem('tests.files', 5)],
    },
    {
      name: 'offline file count removed',
      from: 'over all 5 `tests/*.test.mjs` files ',
      to: '',
      expected: [rowProblem('tests.files', 5)],
    },
    {
      name: 'shard batch plan reworded',
      from: 'in 2 sequential batches of at most 3 files (3, 2)',
      to: 'in several batches of 3 files',
      expected: [
        rowProblem('tests.batches', 2),
        rowProblem('tests.batchLimit', 3),
        rowProblem('tests.batchSizes', [3, 2]),
      ],
    },
    {
      name: 'shard batch sizes removed while count and limit remain',
      from: 'in 2 sequential batches of at most 3 files (3, 2)',
      to: 'in 2 sequential batches of at most 3 files',
      expected: [rowProblem('tests.batchSizes', [3, 2])],
    },
    {
      name: 'property result reworded',
      from: '`npm run test:property`: 6 cases in 2 files, 6 pass / 0 fail; ',
      to: 'property suite looked fine; ',
      expected: [
        rowProblem('property.total', 6),
        rowProblem('property.files', 2),
        rowProblem('property.pass', 6),
        rowProblem('property.fail', 0),
        rowProblem('property.skip', 0),
      ],
    },
    {
      name: 'property result renamed without the run command',
      from: '`npm run test:property`: 6 cases in 2 files, 6 pass / 0 fail;',
      to: 'property tier: 6 cases in 2 files, 6 pass / 0 fail;',
      expected: [
        rowProblem('property.total', 6),
        rowProblem('property.files', 2),
        rowProblem('property.pass', 6),
        rowProblem('property.fail', 0),
        rowProblem('property.skip', 0),
      ],
    },
    {
      name: 'pack count reworded as "pack check:" (lead example)',
      from: 'pack:check: 4 files.',
      to: 'pack check: 999 files.',
      expected: [rowProblem('pack.files', 4)],
    },
    {
      name: 'pack count removed',
      from: 'pack:check: 4 files.',
      to: 'pack snapshot reviewed.',
      expected: [rowProblem('pack.files', 4)],
    },
  ]
  for (const entry of cases) {
    const row = baseRow.replace(entry.from, entry.to)
    assert.notEqual(row, baseRow, `${entry.name}: fixture replacement must apply`)
    const { root } = createTree(t, { row })
    const result = evaluateReleaseEvidence({ root, facts })
    assert.equal(result.ok, false, `${entry.name}: the gate must fail`)
    for (const expected of entry.expected) {
      assert.ok(result.problems.includes(expected), `${entry.name}: expected ${expected}; got ${JSON.stringify(result.problems)}`)
    }
  }
})

test('#366 R398 F313-1: evidence block checks stay optional-by-presence', (t) => {
  const facts = cleanFacts()
  // A recognized numeric claim that is present must match.
  const ok = createTree(t, { evidence: evidenceWithLine('Checks named by pattern; pack:check: 4 files.') })
  assert.deepEqual(evaluateReleaseEvidence({ root: ok.root, facts }).problems, [])

  // Unrecognized spellings in the evidence block are not treated as claims,
  // and absent categories are not errors there (#229 keeps numbers out).
  const ignored = createTree(t, {
    evidence: evidenceWithLine('Narrative totals: 999 tests: 100 pass / 1 fail / 0 skip; pack check: 999 files.'),
  })
  assert.deepEqual(evaluateReleaseEvidence({ root: ignored.root, facts }).problems, [])

  // A recognized but disagreeing numeric claim still fails.
  const wrong = createTree(t, { evidence: evidenceWithLine('Checks named by pattern; pack:check: 5 files.') })
  const result = evaluateReleaseEvidence({ root: wrong.root, facts })
  assert.equal(result.ok, false)
  assert.ok(
    result.problems.includes(
      'tests/README.md:7: pack.files expected 4 from recorded facts, actual 5 in the latest release evidence',
    ),
    result.problems.join('\n'),
  )
})

test('#366 R398 N398.3: CHANGELOG head stays bounded with fewer than three ## headings and fenced headings', (t) => {
  const headOnly = ['# Changelog', '', '## Unreleased', '', '- Draft uses @STATIC@ here.', ''].join('\n')
  const headProblems = releasePlaceholderProblems(createTree(t, { changelog: headOnly }).root)
  assert.ok(
    headProblems.some((problem) => problem.startsWith('CHANGELOG.md:5: release placeholder token "@STATIC@"')),
    headProblems.join('\n'),
  )

  // Two headings: Unreleased plus the newest version. There is no historical
  // section; the newest version is still inside the live head.
  const twoHeadings = [
    '# Changelog',
    '',
    '## Unreleased',
    '',
    '- Notes in progress.',
    '',
    `## ${VERSION} (2026-12-20)`,
    '',
    '- Draft uses PENDING-NOTES here.',
    '',
  ].join('\n')
  const twoProblems = releasePlaceholderProblems(createTree(t, { changelog: twoHeadings }).root)
  assert.ok(
    twoProblems.some((problem) => problem.startsWith('CHANGELOG.md:9: release placeholder token "PENDING-NOTES"')),
    twoProblems.join('\n'),
  )

  // A "## ..." line inside a fence is not a section boundary; the placeholder
  // in the fenced example is ignored while the live placeholder after it fails.
  const fencedHead = [
    '# Changelog',
    '',
    '## Unreleased',
    '',
    '- Notes in progress.',
    '',
    '```text',
    '## 1.0.0 historical example',
    'PROVISIONAL-EXAMPLE',
    '```',
    '',
    '- Draft uses @OFFLINE@ here.',
    '',
  ].join('\n')
  const fencedProblems = releasePlaceholderProblems(createTree(t, { changelog: fencedHead }).root)
  assert.ok(
    fencedProblems.some((problem) => problem.startsWith('CHANGELOG.md:12: release placeholder token "@OFFLINE@"')),
    fencedProblems.join('\n'),
  )
  assert.ok(!fencedProblems.some((problem) => problem.includes('PROVISIONAL-EXAMPLE')), fencedProblems.join('\n'))
})

function summaryBlock({ tests, pass, fail, skipped = 0, cancelled = 0, todo = 0 }) {
  return [
    `${INFO} tests ${tests}`,
    `${INFO} suites 0`,
    `${INFO} pass ${pass}`,
    `${INFO} fail ${fail}`,
    `${INFO} cancelled ${cancelled}`,
    `${INFO} skipped ${skipped}`,
    `${INFO} todo ${todo}`,
    `${INFO} duration_ms 12.3`,
  ].join('\n')
}

test('#366 R398 N398.2: facts require the complete shard plan/list and logs require cancelled/todo lines', (t) => {
  const { root } = createTree(t)
  for (const [key, pattern] of [
    ['batchLimit', /^facts\.json: tests\.batchLimit expected integer 1\.\.25, actual undefined$/],
    ['batchSizes', /^facts\.json: tests\.batchSizes expected an array of positive integers, actual undefined$/],
    ['fileList', /^facts\.json: tests\.fileList expected an array of strings, actual undefined$/],
  ]) {
    const facts = cleanFacts()
    delete facts.tests[key]
    const result = evaluateReleaseEvidence({ root, facts })
    assert.equal(result.ok, false, `missing tests.${key} must fail`)
    assert.ok(result.problems.some((problem) => pattern.test(problem)), `${key}: ${JSON.stringify(result.problems)}`)
  }

  const block = summaryBlock({ tests: 3, pass: 3, fail: 0 })
  assert.deepEqual(parsePropertyLogTotals(block), { total: 3, pass: 3, skip: 0, fail: 0 })
  for (const key of ['cancelled', 'todo']) {
    const stripped = block.split('\n').filter((line) => !line.includes(` ${key} `)).join('\n')
    assert.throws(() => parsePropertyLogTotals(stripped), new RegExp(`missing ${key}`))
  }

  const files = cleanFacts().tests.fileList
  const summary = {
    version: 1,
    outcome: 'green',
    command: { size: 3 },
    totals: { files: 5, batches: 2, failedBatches: 0, failedFiles: 0, real: 0, loadOnly: 0, unparsedBatches: 0 },
    batches: [
      { files: files.slice(0, 3), code: 0, ok: true },
      { files: files.slice(3), code: 0, ok: true },
    ],
  }
  const shardsLog = [
    'test-shards: batch 1/2 (3 files)',
    summaryBlock({ tests: 6, pass: 6, fail: 0 }),
    'test-shards: batch 2/2 (2 files)',
    summaryBlock({ tests: 3, pass: 2, fail: 0, skipped: 1 }),
  ].join('\n')
  const propertyLog = summaryBlock({ tests: 6, pass: 6, fail: 0 })
  const facts = buildFacts({ root, version: VERSION, shardsSummary: summary, shardsLog, propertyLog })
  assert.equal(facts.tests.batchLimit, 3)
  assert.equal(facts.tests.total, 9)
  assert.throws(
    () => buildFacts({ root, version: VERSION, shardsSummary: { ...summary, command: {} }, shardsLog, propertyLog }),
    /command\.size expected an integer 1\.\.25, actual undefined/,
  )
  assert.throws(
    () => buildFacts({ root, version: VERSION, shardsSummary: { ...summary, batches: undefined }, shardsLog, propertyLog }),
    /batches expected an array, actual undefined/,
  )
})
