import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assertNoAbsolutePathLeaks,
  assertNoDiagnosticLeaks,
  assertNoRawErrorLeaks,
  findAbsolutePathLeaks,
  findDiagnosticLeaks,
  findRawErrorLeaks,
} from './helpers/path-leak.mjs'

// #421: the leak oracle consumes parsed JSON values, never serialized text.
// These fixtures deliberately carry both Windows spellings (backslash and
// forward slash), a UNC path, and a POSIX path so the same assertions prove
// the same guarantee on every host platform.
const DOCUMENTED_PATH_FIELDS = Object.freeze([
  'advisory.root',
  'advisory.items[].path',
  'plan.decisions[].path',
])
const WINDOWS_BACKSLASH = 'C:\\Users\\runneradmin\\AppData\\Local\\Temp\\dsh-tower-leak-1'
const WINDOWS_FORWARD = 'C:/Users/runneradmin/AppData/Local/Temp/dsh-tower-leak-1'
const WINDOWS_UNC = '\\\\fileserver\\shares\\temp\\dsh-tower-leak-1'
const POSIX = '/tmp/dsh-tower-leak-1'

test('#421 oracle: a seeded Windows-backslash, Windows-forward, UNC or POSIX path in a diagnostic field is a leak', () => {
  const fixtures = [
    { label: 'Windows backslash path in a prose diagnostic', root: WINDOWS_BACKSLASH, flavor: 'windows-drive' },
    { label: 'Windows forward-slash path in a prose diagnostic', root: WINDOWS_FORWARD, flavor: 'windows-drive' },
    { label: 'Windows UNC path in a prose diagnostic', root: WINDOWS_UNC, flavor: 'windows-unc' },
    { label: 'POSIX path in a prose diagnostic', root: POSIX, flavor: 'posix' },
  ]
  for (const { label, root, flavor } of fixtures) {
    const seeded = {
      reason: 'git-timeout',
      diagnostic: `timed out reading ${root}`,
    }
    const leaks = findAbsolutePathLeaks(seeded, { allowedPathFields: DOCUMENTED_PATH_FIELDS })
    assert.equal(leaks.length, 1, label)
    assert.equal(leaks[0].kind, 'absolute-path', label)
    assert.equal(leaks[0].flavor, flavor, label)
    assert.equal(leaks[0].locator, 'diagnostic', label)
    assert.equal(leaks[0].value.includes(root), true, label)
    assert.equal(leaks[0].match.length > 0, true, label)
    assert.throws(
      () => assertNoDiagnosticLeaks(seeded, { label, allowedPathFields: DOCUMENTED_PATH_FIELDS }),
      (error) => {
        assert.match(error.message, new RegExp(`${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}: diagnostic leak`))
        assert.match(error.message, /diagnostic/)
        assert.match(error.message, /absolute-path/)
        return true
      },
      `${label}: the assertion helper must throw for a seeded leak`,
    )
  }
})

test('#421 oracle: every nested diagnostic string leaf is inspected, not only top-level diagnostic keys', () => {
  const seeded = {
    reason: 'git-timeout',
    errors: [
      `spawn git ENOENT at ${WINDOWS_FORWARD}`,
      { note: `could not inspect ${POSIX}` },
      { path: WINDOWS_BACKSLASH },
    ],
  }
  const leaks = findAbsolutePathLeaks(seeded, { allowedPathFields: DOCUMENTED_PATH_FIELDS })
  assert.deepEqual(
    leaks.map((leak) => [leak.locator, leak.flavor]),
    [
      ['errors[]', 'windows-drive'],
      ['errors[].note', 'posix'],
      // A diagnostic object whose property happens to be named `path` is not a
      // documented structural path field: the oracle checks exact locations,
      // never key-name stripping.
      ['errors[].path', 'windows-drive'],
    ],
  )
})

test('#421 oracle: a serialized-substring check is not the oracle and cannot replace parsed-leaf inspection', () => {
  // The legacy assertion checked JSON.stringify(parsed).includes(tempRoot).
  // JSON.stringify doubles Windows backslashes, so that assertion is vacuous
  // for a backslash path on every platform.
  const windowsLeak = { reason: 'git-timeout', diagnostic: `timed out reading ${WINDOWS_BACKSLASH}` }
  assert.equal(
    JSON.stringify(windowsLeak).includes(WINDOWS_BACKSLASH),
    false,
    'serialized JSON never contains the raw Windows backslash spelling',
  )
  assert.equal(
    findDiagnosticLeaks(windowsLeak, { allowedPathFields: DOCUMENTED_PATH_FIELDS }).some(
      (leak) => leak.kind === 'absolute-path' && leak.locator === 'diagnostic' && leak.flavor === 'windows-drive',
    ),
    true,
    'parsed-leaf inspection catches the Windows leak that the serialized substring check misses',
  )

  // The old structural helper removed every `path`/`root` key anywhere, so a
  // nested diagnostic that happened to use those key names was silently
  // stripped. Exact documented locators keep legitimate fields and still see
  // this leak.
  const nestedDiagnosticPath = { diagnostic: { path: WINDOWS_BACKSLASH }, error: { root: POSIX } }
  assert.equal(
    findAbsolutePathLeaks(nestedDiagnosticPath, { allowedPathFields: DOCUMENTED_PATH_FIELDS }).length,
    2,
    'keys named path/root outside the documented locations are diagnostics, not structural path fields',
  )
})

test('#421 oracle: legitimate documented path/root fields never trigger on Windows or POSIX spellings', () => {
  for (const root of [WINDOWS_BACKSLASH, WINDOWS_FORWARD, WINDOWS_UNC, POSIX]) {
    const report = {
      settings: { enabled: true },
      inventory: { worktrees: { count: 1, byStatus: { merged: 1 } } },
      advisory: {
        category: 'E',
        available: true,
        reason: null,
        root,
        count: 2,
        items: [
          { name: 'orphan-a', path: `${root}/orphan-a`, branch: 'tower/orphan-a', head: 'a'.repeat(40), reason: 'unrecorded-worktree' },
          { name: 'orphan-b', path: `${root}/orphan-b`, branch: null, head: null, reason: 'unrecorded-worktree' },
        ],
      },
      plan: {
        category: 'cleanup',
        readOnly: true,
        decisions: [
          { category: 'worktree', missionId: 'M1', path: `${root}/m1`, action: 'keep', reason: 'worktree-list-failed', advisories: [] },
        ],
        aggregates: { byAction: { keep: 1 } },
      },
      activity: { available: true, events: [] },
    }
    assert.deepEqual(
      findAbsolutePathLeaks(report, { allowedPathFields: DOCUMENTED_PATH_FIELDS }),
      [],
      `${root}: documented root/path fields are legitimate`,
    )
    assert.doesNotThrow(() => assertNoAbsolutePathLeaks(report, { label: `${root}: clean report`, allowedPathFields: DOCUMENTED_PATH_FIELDS }))

    // The oracle is not vacuous for the same root spellings: copying a
    // legitimate documented path into a diagnostic field is immediately a leak.
    const leaked = {
      ...report,
      error: `raw probe output for ${root}`,
      diagnostic: { root },
    }
    const leaks = findAbsolutePathLeaks(leaked, { allowedPathFields: DOCUMENTED_PATH_FIELDS })
    assert.deepEqual(
      leaks.map((leak) => leak.locator),
      ['error', 'diagnostic.root'],
      `${root}: the same absolute path outside documented fields is reported`,
    )
  }
})

test('#421 oracle: raw child-process error text fails anywhere, including inside a documented path field', () => {
  const rawMissing = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
  const clean = {
    reason: 'git-unavailable',
    advisory: { root: WINDOWS_BACKSLASH, items: [] },
    diagnostic: 'the Git worktree catalog is unavailable',
  }
  assert.deepEqual(findRawErrorLeaks(clean, [rawMissing]), [], 'normalized diagnostics are not raw child-process errors')
  assert.doesNotThrow(() => assertNoRawErrorLeaks(clean, [rawMissing], { label: 'clean' }))

  const rawCopy = {
    reason: 'git-unavailable',
    detail: `Git is unavailable: ${rawMissing.message}`,
    nested: ['stderr: fatal: not a git repository'],
    advisory: { root: WINDOWS_BACKSLASH, items: [] },
  }
  const rawLeaks = findRawErrorLeaks(rawCopy, [rawMissing])
  assert.equal(rawLeaks.some((leak) => leak.locator === 'detail' && leak.match === 'spawn git ENOENT'), true)
  assert.equal(rawLeaks.some((leak) => leak.locator === 'nested[]' && leak.match.startsWith('fatal:')), true)
  assert.equal(rawLeaks.every((leak) => leak.kind === 'raw-error'), true)
  assert.throws(
    () => assertNoRawErrorLeaks(rawCopy, [rawMissing], { label: 'raw' }),
    /raw: diagnostic leak oracle/,
  )

  // Raw error text is banned across the whole object, even where an absolute
  // path itself is legitimate.
  const poisonedAllowedField = {
    advisory: { root: `fatal: corrupt ${WINDOWS_BACKSLASH}`, items: [] },
  }
  const poisonedLeaks = findDiagnosticLeaks(poisonedAllowedField, {
    allowedPathFields: DOCUMENTED_PATH_FIELDS,
    rawErrors: [`fatal: corrupt ${WINDOWS_BACKSLASH}`],
  })
  assert.equal(poisonedLeaks.some((leak) => leak.kind === 'raw-error' && leak.locator === 'advisory.root'), true)
  assert.throws(
    () =>
      assertNoDiagnosticLeaks(poisonedAllowedField, {
        label: 'poisoned',
        allowedPathFields: DOCUMENTED_PATH_FIELDS,
        rawErrors: [`fatal: corrupt ${WINDOWS_BACKSLASH}`],
      }),
    /poisoned: diagnostic leak oracle/,
  )
})
