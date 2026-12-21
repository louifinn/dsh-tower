import './helpers/ptc-stub.mjs'
// #366: release-evidence and COMPATIBILITY-row gate.
//
// Two mechanisms are pinned here:
//   * the always-on placeholder guard in scripts/check-docs.mjs (`docs:check`,
//     `release:prepublish`, `npm run check`), which rejects provisional markers
//     in live release context with file, line and token while ignoring frozen
//     history and literal examples in code; and
//   * scripts/release-evidence.mjs, which emits facts JSON from real structured
//     measurement outputs and checks the newest COMPATIBILITY.md row and newest
//     tests/README.md evidence block against those facts, with file, line,
//     field, expected and actual on every mismatch.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseCompatibility } from '../host/compatibility.js'
import { releasePlaceholderProblems } from '../scripts/check-docs.mjs'
import {
  FACTS_SCHEMA,
  FACTS_VERSION,
  buildFacts,
  evaluateReleaseEvidence,
  expectedBatchSizes,
  extractReleaseClaims,
  newestCompatibilityRow,
  parsePropertyLogTotals,
  renderFactsClause,
  validateFactsAgainstTree,
} from '../scripts/release-evidence.mjs'
import { removeTemp } from './helpers/cleanup.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(repoRoot, 'scripts', 'release-evidence.mjs')
const VERSION = '9.8.7'
const OFFLINE_NAMES = ['a', 'b', 'c', 'd', 'e']
const INFO = '\u2139'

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

function compatibilityRow(facts) {
  const clause = renderFactsClause(facts)
  return (
    `| 0.3.0-rc.2 | v${facts.release.version} | ${facts.release.verifiedOn ?? '2026-12-20'} | ` +
    'mount smoke on Node >=24.9 (Node v25.8.1, npm 11.21.3): `node scripts/mount-smoke.mjs` passed on the first attempt — ' +
    `\`mount smoke ok: dsh-tower@${facts.release.version} mounts on @deepseek-ai/dsh@0.3.0-rc.2 (11.2s)\` (12.5 s wall), loading 18 of 18 tower tools. ` +
    `Bounded offline suite through \`scripts/test-shards.mjs\`. ${clause} |`
  )
}

/** A synthetic checkout with the live files and synthetic measured claims. */
function createTree(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-release-evidence-'))
  t.after(() => removeTemp(root))
  const write = (relative, text) => {
    const full = path.join(root, relative)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  const canonical = cleanFacts()
  for (const name of options.offline ?? OFFLINE_NAMES) write(`tests/${name}.test.mjs`, '// fixture\n')
  for (const name of options.property ?? ['one', 'two']) write(`tests/property/${name}.prop.mjs`, '// fixture\n')
  const packCount = options.pack ?? 4
  write('scripts/pack-manifest.txt', Array.from({ length: packCount }, (_, index) => `fixture-${index}.js`).join('\n') + '\n')
  write('scripts/support.json', `${JSON.stringify({ node: '>=24.9', dsh: '0.3.0-rc.2' }, null, 2)}\n`)
  write('package.json', `${JSON.stringify({ name: 'dsh-tower', version: options.version ?? VERSION }, null, 2)}\n`)
  write(
    'COMPATIBILITY.md',
    options.compatibility ??
      [
        '# Compatibility',
        '',
        '| dsh version | tag / commit | verified on | what was run |',
        '|---|---|---|---|',
        compatibilityRow(canonical),
        '| 0.3.0-rc.2 | v9.8.6 | 2026-12-19 | Frozen history: the old record kept PROVISIONAL-OLD-ROW and @LIVE@ as literal historical text. |',
        '',
      ].join('\n'),
  )
  write(
    'tests/README.md',
    options.evidence ??
      [
        '# Tower tests',
        '',
        '## Release evidence',
        '',
        `### ${VERSION} release evidence (2026-12-20)`,
        '',
        'The checks are named by pattern: every `tests/*.test.mjs` file through `scripts/test-shards.mjs` and `npm run release:prepublish` (which includes `scripts/check-docs.mjs` / `npm run docs:check`).',
        '',
        '### 9.8.6 release evidence (2026-12-19)',
        '',
        'Frozen earlier block: PROVISIONAL-OLD-BLOCK and @MOUNT@ are historical text only.',
        '',
      ].join('\n'),
  )
  write(
    'CHANGELOG.md',
    options.changelog ??
      [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '- Notes in progress.',
        '',
        `## ${VERSION} (2026-12-20)`,
        '',
        '- Every lowercase provisional note or pending item is ordinary prose, not a marker.',
        '- Literal token examples stay in inline code: `PROVISIONAL-INLINE-EXAMPLE`.',
        '',
        '## 9.8.6 (2026-12-19)',
        '',
        '- Historical note: PROVISIONAL-LEGACY-MARKER and @LIVE@ stayed in the frozen old release record.',
        '',
      ].join('\n'),
  )
  write(
    'docs/guide/release.md',
    options.guide ??
      [
        '# Release checklist',
        '',
        'A literal marker such as `PROVISIONAL-ROW-PENDING-FINAL-MEASUREMENTS`, `PENDING-TESTS` or `@MOUNT@` is an example and is ignored inside inline code. Lowercase provisional and pending are ordinary prose.',
        '',
        '```text',
        'PROVISIONAL-EXAMPLE',
        'PENDING-DEMO',
        '@OFFLINE@',
        '```',
        '',
      ].join('\n'),
  )
  return { root, canonical }
}

function evidenceWithNumericLine(extra = '') {
  const line =
    `Structured totals 9 tests: 8 pass / 0 fail / 1 skip; ` +
    'over all 5 `tests/*.test.mjs` files in 2 sequential batches of at most 3 files (3, 2); ' +
    '`npm run test:property`: 6 cases in 2 files, 6 pass / 0 fail; pack:check: 4 files.'
  return [
    '# Tower tests',
    '',
    '## Release evidence',
    '',
    `### ${VERSION} release evidence (2026-12-20)`,
    '',
    extra || line,
    '',
    '### 9.8.6 release evidence (2026-12-19)',
    '',
    'Frozen earlier block: PROVISIONAL-OLD-BLOCK and @MOUNT@ are historical text only.',
    '',
  ].join('\n')
}

test('#366: the checkout itself has no provisional markers in live release context', () => {
  assert.deepEqual(releasePlaceholderProblems(repoRoot), [])
  const rows = parseCompatibility(fs.readFileSync(path.join(repoRoot, 'COMPATIBILITY.md'), 'utf8'))
  assert.ok(rows.length > 0, 'historical COMPATIBILITY rows must keep parsing')
  // Release candidates name their annotated tag with a SemVer pre-release suffix (v3.0.0-rc.1).
  assert.match(rows[0].commit, /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/)
})

test('#366: the shipped newest COMPATIBILITY row prose parses into consistent claims', () => {
  const located = newestCompatibilityRow(fs.readFileSync(path.join(repoRoot, 'COMPATIBILITY.md'), 'utf8'))
  assert.ok(located, 'the checkout must carry a newest COMPATIBILITY row')
  const claims = extractReleaseClaims(located.line)
  assert.ok(claims.testsTotals, 'the newest row must state its measured test totals')
  assert.equal(
    claims.testsTotals.total,
    claims.testsTotals.pass + claims.testsTotals.fail + claims.testsTotals.skip,
    'the newest row totals must add up',
  )
  assert.equal(claims.testsTotals.fail, 0, 'the newest row must claim no failures')
  assert.ok(claims.testsFiles, 'the newest row must state the offline file count')
  assert.ok(claims.batches, 'the newest row must state its shard batch plan')
  assert.equal(claims.batches.batchSizes.length, claims.batches.batches)
  assert.equal(claims.batches.batchSizes.reduce((sum, size) => sum + size, 0), claims.testsFiles.files)
  assert.ok(claims.property, 'the newest row must state the property tier counts')
  assert.equal(claims.property.total, claims.property.pass + claims.property.fail + claims.property.skip)
  assert.ok(claims.pack, 'the newest row must state the pack file count')
})

test('#366: a clean current row, generated evidence and literal examples pass', (t) => {
  const { root, canonical } = createTree(t)
  assert.deepEqual(releasePlaceholderProblems(root), [])
  const result = evaluateReleaseEvidence({ root, facts: canonical })
  assert.deepEqual(result.problems, [])
  assert.equal(result.ok, true)
  assert.equal(result.parsed.rowLine, 5)
  assert.equal(result.parsed.evidenceVersion, VERSION)
  assert.equal(result.parsed.offlineFiles, 5)
  assert.equal(result.parsed.propertyFiles, 2)
  assert.equal(result.parsed.packFiles, 4)
  // Older historical rows still parse alongside the newest structured row.
  const rows = parseCompatibility(fs.readFileSync(path.join(root, 'COMPATIBILITY.md'), 'utf8'))
  assert.deepEqual(rows.map((row) => row.commit), [`v${VERSION}`, 'v9.8.6'])
})

test('#366: a placeholder in live release context fails naming file, line and token', async (t) => {
  const cases = [
    {
      name: 'newest COMPATIBILITY row',
      async apply(root) {
        const file = path.join(root, 'COMPATIBILITY.md')
        const lines = fs.readFileSync(file, 'utf8').split('\n')
        const row = newestCompatibilityRow(lines.join('\n'))
        lines[row.index] = lines[row.index].replace('passed on the first attempt', 'PROVISIONAL-ROW-PENDING-FINAL-MEASUREMENTS @MOUNT@ passed')
        lines[row.index] = lines[row.index].replace('(11.2s)', '(@MOUNT@)')
        fs.writeFileSync(file, lines.join('\n'))
        return { file: 'COMPATIBILITY.md', line: row.number, tokens: ['PROVISIONAL-ROW-PENDING-FINAL-MEASUREMENTS', '@MOUNT@'] }
      },
    },
    {
      name: 'live CHANGELOG section',
      async apply(root) {
        const file = path.join(root, 'CHANGELOG.md')
        const lines = fs.readFileSync(file, 'utf8').split('\n')
        const index = lines.indexOf('- Notes in progress.')
        lines.splice(index + 1, 0, '- Draft figures use @STATIC@ and PENDING-MEASUREMENTS.')
        fs.writeFileSync(file, lines.join('\n'))
        return { file: 'CHANGELOG.md', line: index + 2, tokens: ['@STATIC@', 'PENDING-MEASUREMENTS'] }
      },
    },
    {
      name: 'newest tests/README evidence block, including inline code',
      async apply(root) {
        const file = path.join(root, 'tests', 'README.md')
        const lines = fs.readFileSync(file, 'utf8').split('\n')
        const index = lines.findIndex((line) => line.startsWith(`### ${VERSION} release evidence`))
        lines.splice(index + 1, 0, '', 'Draft figures still use `@OFFLINE@`.')
        fs.writeFileSync(file, lines.join('\n'))
        return { file: 'tests/README.md', line: index + 3, tokens: ['@OFFLINE@'] }
      },
    },
    {
      name: 'release guide prose outside code',
      async apply(root) {
        const file = path.join(root, 'docs', 'guide', 'release.md')
        const lines = fs.readFileSync(file, 'utf8').split('\n')
        lines.push('Do not ship PENDING-NOTES or @STATIC@ in prose here.', '')
        fs.writeFileSync(file, lines.join('\n'))
        return { file: 'docs/guide/release.md', line: lines.length - 1, tokens: ['PENDING-NOTES', '@STATIC@'] }
      },
    },
  ]
  for (const entry of cases) {
    const { root, canonical } = createTree(t)
    const expectation = await entry.apply(root)
    const result = evaluateReleaseEvidence({ root, facts: canonical })
    assert.equal(result.ok, false, `${entry.name}: structured check must fail`)
    for (const token of expectation.tokens) {
      const expected = `${expectation.file}:${expectation.line}: release placeholder token ${JSON.stringify(token)} is not allowed in live release context`
      assert.ok(
        result.problems.some((problem) => problem.startsWith(expected)),
        `${entry.name}: expected ${expected}; got ${JSON.stringify(result.problems)}`,
      )
    }
  }
})

test('#366: docs:check rejects a provisional placeholder in the real shipped row (end-to-end)', (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-placeholder-gate-'))
  t.after(() => removeTemp(parent))
  const copy = path.join(parent, 'repo')
  fs.cpSync(repoRoot, copy, {
    recursive: true,
    filter: (source) => !['.git', 'node_modules'].includes(path.basename(source)),
  })
  const compatibilityPath = path.join(copy, 'COMPATIBILITY.md')
  const lines = fs.readFileSync(compatibilityPath, 'utf8').split('\n')
  const row = newestCompatibilityRow(lines.join('\n'))
  assert.ok(row, 'the checkout must carry a newest COMPATIBILITY row')
  lines[row.index] = lines[row.index].replace(/\|\s*$/, ' PROVISIONAL-ROW-PENDING-FINAL-MEASUREMENTS @MOUNT@ |')
  fs.writeFileSync(compatibilityPath, lines.join('\n'))
  // Run the real script from the checkout (its imports resolve against the
  // installed dependencies) while pointing it at the tampered copy.
  const run = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'check-docs.mjs'), '--root', copy], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(run.status, 1, 'the real docs:check CLI must reject a live placeholder')
  assert.match(
    run.stderr,
    new RegExp(`COMPATIBILITY\\.md:${row.number}: release placeholder token "PROVISIONAL-ROW-PENDING-FINAL-MEASUREMENTS"`),
  )
  assert.match(run.stderr, new RegExp(`COMPATIBILITY\\.md:${row.number}: release placeholder token "@MOUNT@"`))
})

test('#366: arithmetic drift in the newest COMPATIBILITY row names file, field, expected and actual', (t) => {
  const facts = cleanFacts()
  const baseRow = compatibilityRow(facts)
  const cases = [
    {
      name: 'one extra pass than the facts',
      from: 'totals 9 tests: 8 pass / 0 fail / 1 skip',
      to: 'totals 9 tests: 9 pass / 0 fail / 1 skip',
      expected: [
        'COMPATIBILITY.md:5: tests.pass expected 8 from recorded facts, actual 9 in the latest release evidence',
      ],
    },
    {
      name: 'claimed total does not add up',
      from: 'totals 9 tests:',
      to: 'totals 10 tests:',
      expected: [
        'COMPATIBILITY.md:5: tests.total expected 9 from recorded facts, actual 10 in the latest release evidence',
      ],
    },
    {
      name: 'wrong offline suite file count',
      from: 'over all 5 `tests/*.test.mjs` files',
      to: 'over all 6 `tests/*.test.mjs` files',
      expected: [
        'COMPATIBILITY.md:5: tests.files expected 5 from recorded facts, actual 6 in the latest release evidence',
      ],
    },
    {
      name: 'wrong shard batch plan',
      from: 'in 2 sequential batches of at most 3 files (3, 2)',
      to: 'in 3 sequential batches of at most 3 files (3, 1, 1)',
      expected: [
        'COMPATIBILITY.md:5: tests.batches expected 2 from recorded facts, actual 3 in the latest release evidence',
        'COMPATIBILITY.md:5: tests.batchSizes expected [3,2] from recorded facts, actual [3,1,1] in the latest release evidence',
      ],
    },
    {
      name: 'wrong property case count',
      from: '6 cases in 2 files, 6 pass / 0 fail',
      to: '7 cases in 2 files, 7 pass / 0 fail',
      expected: [
        'COMPATIBILITY.md:5: property.total expected 6 from recorded facts, actual 7 in the latest release evidence',
        'COMPATIBILITY.md:5: property.pass expected 6 from recorded facts, actual 7 in the latest release evidence',
      ],
    },
    {
      name: 'wrong property file count',
      from: '6 cases in 2 files, 6 pass / 0 fail',
      to: '6 cases in 3 files, 6 pass / 0 fail',
      expected: [
        'COMPATIBILITY.md:5: property.files expected 2 from recorded facts, actual 3 in the latest release evidence',
      ],
    },
    {
      name: 'wrong pack count',
      from: 'pack:check: 4 files.',
      to: 'pack:check: 5 files.',
      expected: [
        'COMPATIBILITY.md:5: pack.files expected 4 from recorded facts, actual 5 in the latest release evidence',
      ],
    },
    {
      name: 'wrong host pin',
      from: '| 0.3.0-rc.2 | v9.8.7 |',
      to: '| 0.3.1 | v9.8.7 |',
      expected: [
        'COMPATIBILITY.md:5: support.dsh expected "0.3.0-rc.2" from recorded facts, actual "0.3.1" in the latest release evidence',
      ],
    },
    {
      name: 'wrong Node floor',
      from: 'mount smoke on Node >=24.9',
      to: 'mount smoke on Node >=22',
      expected: [
        'COMPATIBILITY.md:5: support.node expected "Node >=24.9" from recorded facts, actual "Node >=22" in the latest release evidence',
      ],
    },
    {
      name: 'unmeasured mount duration text',
      from: '(12.5 s wall)',
      to: '(99.9 s wall)',
      expected: [
        'COMPATIBILITY.md:5: mountSmoke.wall expected "12.5 s" from recorded facts, actual missing from the latest release evidence',
      ],
    },
  ]
  for (const entry of cases) {
    const row = baseRow.replace(entry.from, entry.to)
    assert.notEqual(row, baseRow, `${entry.name}: fixture replacement must apply`)
    const { root } = createTree(t, {
      compatibility: [
        '# Compatibility',
        '',
        '| dsh version | tag / commit | verified on | what was run |',
        '|---|---|---|---|',
        row,
        '',
      ].join('\n'),
    })
    const result = evaluateReleaseEvidence({ root, facts })
    assert.equal(result.ok, false, `${entry.name}: the gate must fail`)
    for (const expected of entry.expected) {
      assert.ok(result.problems.includes(expected), `${entry.name}: expected ${expected}; got ${JSON.stringify(result.problems)}`)
    }
  }
})

test('#366: numeric claims in the newest evidence block are checked when present', (t) => {
  const facts = cleanFacts()
  const clean = createTree(t, { evidence: evidenceWithNumericLine() })
  assert.deepEqual(evaluateReleaseEvidence({ root: clean.root, facts }).problems, [])

  const badLine = 'Structured totals 9 tests: 9 pass / 0 fail / 1 skip; pack:check: 4 files.'
  const tampered = createTree(t, { evidence: evidenceWithNumericLine(badLine) })
  const result = evaluateReleaseEvidence({ root: tampered.root, facts })
  assert.equal(result.ok, false)
  // Heading line 5, blank line 6, numeric line 7 in the fixture.
  assert.ok(
    result.problems.includes('tests/README.md:7: tests.pass expected 8 from recorded facts, actual 9 in the latest release evidence'),
    result.problems.join('\n'),
  )
})

test('#366: facts arithmetic drift, non-zero failures and wrong tree counts are rejected', (t) => {
  const base = cleanFacts()
  const cases = [
    {
      name: 'tests.total drift',
      facts: { ...base, tests: { ...base.tests, total: 10 } },
      expected: /^facts\.json: tests\.total expected 9 \(pass \+ skip \+ fail\), actual 10$/,
    },
    {
      name: 'tests.fail non-zero',
      facts: { ...base, tests: { ...base.tests, pass: 7, fail: 1 } },
      expected: /^facts\.json: tests\.fail expected 0 .*actual 1$/,
    },
    {
      name: 'property.total drift',
      facts: { ...base, property: { ...base.property, total: 7 } },
      expected: /^facts\.json: property\.total expected 6 \(pass \+ skip \+ fail\), actual 7$/,
    },
    {
      name: 'property.fail non-zero',
      facts: { ...base, property: { ...base.property, pass: 5, fail: 1 } },
      expected: /^facts\.json: property\.fail expected 0 .*actual 1$/,
    },
    {
      name: 'wrong offline file count in facts',
      facts: {
        ...base,
        tests: {
          ...base.tests,
          files: 6,
          batches: 2,
          batchSizes: [3, 3],
          fileList: [...base.tests.fileList, 'tests/f.test.mjs'],
        },
      },
      expected: /^facts\.json: tests\.files expected 5 from tests\/\*\.test\.mjs, actual 6$/,
    },
    {
      name: 'wrong batch rule in facts',
      facts: { ...base, tests: { ...base.tests, batches: 3 } },
      expected: /^facts\.json: tests\.batches expected 2 \(ceil\(5 files \/ 3 per batch\)\), actual 3$/,
    },
    {
      name: 'wrong pack count in facts',
      facts: { ...base, pack: { files: 5 } },
      expected: /^facts\.json: pack\.files expected 4 from scripts\/pack-manifest\.txt, actual 5$/,
    },
    {
      name: 'wrong property file count in facts',
      facts: { ...base, property: { ...base.property, files: 3 } },
      expected: /^facts\.json: property\.files expected 2 from tests\/property\/\*\.prop\.mjs, actual 3$/,
    },
    {
      name: 'support pin drift in facts',
      facts: { ...base, support: { node: '>=22', dsh: '0.3.0-rc.2' } },
      expected: /^facts\.json: support\.node expected ">=24\.9" from scripts\/support\.json, actual ">=22"$/,
    },
    {
      name: 'release version drift in facts',
      facts: { ...base, release: { ...base.release, version: '9.8.8' } },
      expected: /^facts\.json: release\.version expected "9\.8\.7" from package\.json, actual "9\.8\.8"$/,
    },
  ]
  for (const entry of cases) {
    const { root } = createTree(t)
    const result = evaluateReleaseEvidence({ root, facts: entry.facts })
    assert.equal(result.ok, false, `${entry.name}: the gate must fail`)
    assert.ok(
      result.problems.some((problem) => entry.expected.test(problem)),
      `${entry.name}: expected ${entry.expected}; got ${JSON.stringify(result.problems)}`,
    )
  }
})

test('#366: facts drift when new offline, property or packed files land in the tree', (t) => {
  const facts = cleanFacts()
  const offline = createTree(t)
  fs.writeFileSync(path.join(offline.root, 'tests', 'extra.test.mjs'), '// added after measuring\n')
  const offlineResult = evaluateReleaseEvidence({ root: offline.root, facts })
  assert.ok(
    offlineResult.problems.some((problem) => /^facts\.json: tests\.files expected 6 from tests\/\*\.test\.mjs, actual 5$/.test(problem)),
    offlineResult.problems.join('\n'),
  )

  const property = createTree(t)
  fs.writeFileSync(path.join(property.root, 'tests', 'property', 'three.prop.mjs'), '// added after measuring\n')
  const propertyResult = evaluateReleaseEvidence({ root: property.root, facts })
  assert.ok(
    propertyResult.problems.some((problem) => /^facts\.json: property\.files expected 3 from tests\/property\/\*\.prop\.mjs, actual 2$/.test(problem)),
    propertyResult.problems.join('\n'),
  )

  const packed = createTree(t)
  fs.appendFileSync(path.join(packed.root, 'scripts', 'pack-manifest.txt'), 'fixture-4.js\n')
  const packedResult = evaluateReleaseEvidence({ root: packed.root, facts })
  assert.ok(
    packedResult.problems.some((problem) => /^facts\.json: pack\.files expected 5 from scripts\/pack-manifest\.txt, actual 4$/.test(problem)),
    packedResult.problems.join('\n'),
  )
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

test('#366: --emit builds facts from measured outputs; --render and --check round-trip the row', (t) => {
  const { root } = createTree(t)
  const canonical = cleanFacts()
  const measurements = path.join(root, '.measurements')
  fs.mkdirSync(measurements, { recursive: true })
  const files = canonical.tests.fileList
  const summary = {
    version: 1,
    generatedAt: '2026-12-20T00:00:00.000Z',
    outcome: 'green',
    root,
    command: { size: 3, isolate: false, forwarded: [] },
    totals: { files: 5, batches: 2, failedBatches: 0, failedFiles: 0, real: 0, loadOnly: 0, unparsedBatches: 0 },
    batches: [
      { index: 1, files: files.slice(0, 3), code: 0, signal: null, ms: 1, ok: true, failures: [] },
      { index: 2, files: files.slice(3), code: 0, signal: null, ms: 1, ok: true, failures: [] },
    ],
    isolated: [],
  }
  const shardsSummaryPath = path.join(measurements, 'shards.json')
  const shardsLogPath = path.join(measurements, 'shards.log')
  const propertyLogPath = path.join(measurements, 'property.log')
  const factsPath = path.join(measurements, 'facts.json')
  fs.writeFileSync(shardsSummaryPath, `${JSON.stringify(summary, null, 2)}\n`)
  fs.writeFileSync(
    shardsLogPath,
    [
      'test-shards: 5 files in 2 sequential batch(es) of at most 3',
      'test-shards: batch 1/2 (3 files)',
      summaryBlock({ tests: 6, pass: 6, fail: 0 }),
      'test-shards: batch 1/2 passed in 100ms',
      'test-shards: batch 2/2 (2 files)',
      summaryBlock({ tests: 3, pass: 2, fail: 0, skipped: 1 }),
      'test-shards: batch 2/2 passed in 50ms',
      'test-shards: 2 batch(es), 5 file(s), 0 failed',
      '',
    ].join('\n'),
  )
  fs.writeFileSync(
    propertyLogPath,
    ['✔ sample property (1ms)', summaryBlock({ tests: 6, pass: 6, fail: 0 }), ''].join('\n'),
  )

  const emit = spawnSync(
    process.execPath,
    [
      script,
      '--emit',
      factsPath,
      '--root',
      root,
      '--version',
      VERSION,
      '--shards-summary',
      shardsSummaryPath,
      '--shards-log',
      shardsLogPath,
      '--property-log',
      propertyLogPath,
      '--mount-status',
      'pass',
      '--mount-duration',
      '11.2s',
      '--mount-wall',
      '12.5 s',
      '--verified-on',
      '2026-12-20',
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  assert.equal(emit.status, 0, emit.stderr)
  assert.match(emit.stdout, /release evidence: wrote .*v9\.8\.7: 9 tests in 5 files \/ 2 batches, property 6 cases in 2 files, pack 4 files/)
  const generated = JSON.parse(fs.readFileSync(factsPath, 'utf8'))
  assert.deepEqual(generated, canonical)

  const render = spawnSync(process.execPath, [script, '--render', '--facts', factsPath, '--root', root], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(render.status, 0, render.stderr)
  assert.equal(render.stdout.trim(), renderFactsClause(canonical))

  const check = spawnSync(process.execPath, [script, '--check', '--facts', factsPath, '--root', root], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(check.status, 0, check.stderr)
  assert.match(check.stdout, /^release evidence ok: v9\.8\.7 in COMPATIBILITY\.md and tests\/README\.md; tests 9 \(8 pass \/ 0 fail \/ 1 skip\) in 5 files \/ 2 batches/)

  // Tamper the row by one pass: the CLI exits 1 and names file, field, expected and actual.
  const compatPath = path.join(root, 'COMPATIBILITY.md')
  fs.writeFileSync(
    compatPath,
    fs.readFileSync(compatPath, 'utf8').replace('totals 9 tests: 8 pass', 'totals 9 tests: 9 pass'),
  )
  const bad = spawnSync(process.execPath, [script, '--check', '--facts', factsPath, '--root', root], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(bad.status, 1)
  assert.match(
    bad.stderr,
    /release evidence: COMPATIBILITY\.md:5: tests\.pass expected 8 from recorded facts, actual 9 in the latest release evidence/,
  )

  // Emit refuses a summary that is not a plain green run.
  const red = { ...summary, outcome: 'red' }
  const redPath = path.join(measurements, 'red.json')
  fs.writeFileSync(redPath, `${JSON.stringify(red, null, 2)}\n`)
  const refused = spawnSync(
    process.execPath,
    [
      script,
      '--emit',
      path.join(measurements, 'red-facts.json'),
      '--root',
      root,
      '--shards-summary',
      redPath,
      '--shards-log',
      shardsLogPath,
      '--property-log',
      propertyLogPath,
    ],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  assert.equal(refused.status, 1)
  assert.match(refused.stderr, /outcome expected "green", actual "red"/)
})

test('#366: raw measurement parsers fail closed on failures and malformed summaries', () => {
  const property = parsePropertyLogTotals(['✔ sample', summaryBlock({ tests: 3, pass: 2, fail: 0, skipped: 1 })].join('\n'))
  assert.deepEqual(property, { total: 3, pass: 2, skip: 1, fail: 0 })
  assert.throws(
    () => parsePropertyLogTotals(summaryBlock({ tests: 3, pass: 2, fail: 1, cancelled: 0 })),
    /1 property case\(s\) failed; facts record only a green run/,
  )
  assert.throws(
    () => parsePropertyLogTotals(summaryBlock({ tests: 4, pass: 2, fail: 1, skipped: 0 })),
    /does not equal 2 pass \+ 1 fail \+ 0 skip/,
  )
  assert.deepEqual(expectedBatchSizes(5, 3), [3, 2])
  assert.deepEqual(expectedBatchSizes(6, 3), [3, 3])
  const claims = extractReleaseClaims('totals 4 tests: 3 pass / 0 fail / 1 skip')
  assert.deepEqual(claims.testsTotals, { total: 4, pass: 3, fail: 0, skip: 1, index: 0 })

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-release-evidence-unit-'))
  try {
    fs.mkdirSync(path.join(root, 'tests'), { recursive: true })
    fs.mkdirSync(path.join(root, 'scripts'), { recursive: true })
    for (const name of OFFLINE_NAMES) fs.writeFileSync(path.join(root, 'tests', `${name}.test.mjs`), '// fixture\n')
    fs.mkdirSync(path.join(root, 'tests', 'property'), { recursive: true })
    fs.writeFileSync(path.join(root, 'tests', 'property', 'one.prop.mjs'), '// fixture\n')
    fs.writeFileSync(path.join(root, 'scripts', 'pack-manifest.txt'), 'a.js\nb.js\n')
    fs.writeFileSync(path.join(root, 'scripts', 'support.json'), JSON.stringify({ node: '>=24.9', dsh: '0.3.0-rc.2' }))
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: VERSION }))
    const facts = buildFacts({
      root,
      version: VERSION,
      shardsSummary: {
        version: 1,
        outcome: 'green',
        command: { size: 3 },
        totals: { files: 5, batches: 2, failedBatches: 0, failedFiles: 0, real: 0, loadOnly: 0, unparsedBatches: 0 },
        batches: [
          { files: ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/c.test.mjs'], code: 0, ok: true },
          { files: ['tests/d.test.mjs', 'tests/e.test.mjs'], code: 0, ok: true },
        ],
      },
      shardsLog: [
        'test-shards: batch 1/2 (3 files)',
        summaryBlock({ tests: 2, pass: 2, fail: 0 }),
        'test-shards: batch 2/2 (2 files)',
        summaryBlock({ tests: 1, pass: 1, fail: 0 }),
      ].join('\n'),
      propertyLog: summaryBlock({ tests: 2, pass: 2, fail: 0 }),
    })
    assert.equal(facts.tests.total, 3)
    assert.equal(facts.property.files, 1)
    assert.equal(facts.pack.files, 2)
    assert.deepEqual(validateFactsAgainstTree(facts, root).problems, [])
  } finally {
    removeTemp(root)
  }
})

test('#366: release:evidence script is wired, documented, and excluded from the tarball snapshot', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(pkg.scripts['release:evidence'], 'node scripts/release-evidence.mjs')
  const helperFiles = [
    'scripts/release-evidence.mjs',
    'scripts/lib/release-evidence.mjs',
    'scripts/lib/release-evidence-measure.mjs',
  ]
  const manifest = fs.readFileSync(path.join(repoRoot, 'scripts', 'pack-manifest.txt'), 'utf8').split(/\r?\n/).filter(Boolean)
  for (const file of helperFiles) {
    assert.ok(pkg.files.includes(`!${file}`), `the dev-only evidence helper must not ship: ${file}`)
    assert.ok(!manifest.includes(file), `the reviewed pack snapshot must not list the dev-only helper: ${file}`)
  }
  assert.match(pkg.scripts['release:prepublish'], /npm run docs:check/)
  const release = fs.readFileSync(path.join(repoRoot, 'docs', 'guide', 'release.md'), 'utf8')
  for (const required of [
    'scripts/release-evidence.mjs',
    '--emit',
    '--render',
    '--check',
    '--facts',
    'PROVISIONAL',
    'PENDING-',
    '@MOUNT@',
    'not committed',
  ]) {
    assert.ok(release.includes(required), `docs/guide/release.md must document ${required}`)
  }
})
