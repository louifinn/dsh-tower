import './helpers/ptc-stub.mjs'
// Cumulative Release notes.
//
// Policy: a GitHub Release aggregates every CHANGELOG section since the previous
// Release, because tag-only versions have no Release of their own. These tests
// pin the window `(since, version]`, the SemVer ordering (including pre-release
// identifiers), the exact body shape the corrected live Releases use, the error
// codes, and `--check` against a real notes file.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'
import {
  MIN_BODY_BYTES,
  PREP_CAVEAT_BEGIN,
  PREP_CAVEAT_END,
  assertUsableNotes,
  extractSections,
  generateReleaseNotes,
  normalizePublicationFacts,
  transformPrepCaveats,
} from '../scripts/release-notes.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(root, 'scripts', 'release-notes.mjs')
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')

// Deliberately stored newest-first, like the real CHANGELOG. 2.1.1 and 2.1.2
// are tag-only versions (no GitHub Release), so a 2.3.0 Release must carry them.
// `## 2.2.0` has no blank line before it, mirroring the real file.
const FIXTURE = [
  '# Changelog',
  '',
  '> fixture',
  '',
  '## 未发布（Unreleased）',
  '',
  '## 2.5.0-beta（2026-10-30）',
  '',
  '- beta',
  '',
  '## 2.5.0-alpha.10（2026-10-30）',
  '',
  '- alpha ten',
  '',
  '## 2.5.0-alpha.2（2026-10-30）',
  '',
  '- alpha two',
  '',
  '## 2.4.0（2026-10-24）',
  '',
  '### 新增',
  '',
  '- feat: four',
  '',
  '## 2.3.0（2026-10-23）',
  '',
  '### 修复',
  '',
  '- fix: three',
  '## 2.2.0（2026-10-23）',
  '',
  '- feat: two',
  '',
  '## 2.1.2（2026-10-23）',
  '',
  '- fix: one-two',
  '',
  '## 2.1.1（2026-10-23）',
  '',
  '### 修复',
  '',
  '- fix: one-one',
  '- fix: keep the single-version window above the minimum body size',
  '- fix: refuse a nine-byte stub instead of publishing it',
  '- fix: validate the tag before any notes file is written',
  '- fix: reject duplicate and unknown arguments with the usage block',
  '- fix: never create or truncate the output file on a failed run',
  '',
  '## 2.1.0（2026-10-23）',
  '',
  '- feat: one',
  '- feat: a stable window after a pre-release is still real notes',
  '- feat: the minimum-body guard never rejects a stable release window',
  '',
  '## 2.1.0-beta.1（2026-10-22）',
  '',
  '- feat: prerelease',
  '',
].join('\n')

// Every version a test may name as `--since` (except 2.1.1, which the missing
// tag test proves is absent) exists as a real tag, and 9.0.0 is stored without
// the `v` prefix so both tag spellings are covered. 10.0.0 is generated but
// never tagged: a target version does not need to exist yet.
const TAG_VERSIONS = [
  '2.5.0-beta',
  '2.5.0-alpha.10',
  '2.5.0-alpha.2',
  '2.4.0',
  '2.3.0',
  '2.2.0',
  '2.1.2',
  '2.1.0',
  '2.1.0-beta.1',
  '9.0.0',
]

function git(dir, args) {
  const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout || `exit ${result.status}`}`)
  }
  return result.stdout ?? ''
}

function makeRoot(changelog = FIXTURE, { packageVersion = '2.3.0' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-release-notes-'))
  if (changelog !== null) fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), changelog)
  if (packageVersion !== null) {
    fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name: 'fixture', version: packageVersion })}\n`)
  }
  // `--since` is validated against the real tag list, so the fixture root is a
  // real repository with real tags. 9.0.0 is tagged without the v prefix.
  git(dir, ['init', '-q'])
  git(dir, ['config', 'user.email', 'fixture@example.com'])
  git(dir, ['config', 'user.name', 'fixture'])
  git(dir, ['add', '-A'])
  git(dir, ['commit', '-qm', 'fixture'])
  for (const version of TAG_VERSIONS) git(dir, ['tag', version === '9.0.0' ? version : `v${version}`])
  return dir
}

function cleanup(dir) {
  try {
    removeTemp(dir)
  } catch {
    // Windows can keep a temp directory busy for a moment; the OS cleans it.
  }
}

// Always exercise the documented `--root <dir>` surface so a fixture never
// depends on the test runner's cwd.
function runNotes(dir, args) {
  const result = spawnSync(process.execPath, [script, '--root', dir, ...args], {
    cwd: root,
    encoding: 'utf8',
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
  }
}

function headingIndexes(text, versions) {
  return versions.map((version) => text.indexOf(`## ${version}`))
}

// --- the body shape ----------------------------------------------------------

test('a body above the minimum is emitted for a single-version window', () => {
  const dir = makeRoot()
  try {
    const run = runNotes(dir, ['--version', '2.1.1', '--since', '2.1.0'])
    assert.equal(run.status, 0, run.output)
    assert.ok(
      run.stdout.startsWith('# dsh-tower 2.1.1\n\n> 自上一个 Release `v2.1.0` 起的变更。\n\n---\n\n## 2.1.1'),
      run.stdout,
    )
    assert.ok(Buffer.byteLength(run.stdout, 'utf8') > MIN_BODY_BYTES, String(Buffer.byteLength(run.stdout, 'utf8')))
    assert.ok(run.stdout.includes('## 2.1.1（2026-10-23）'))
    assert.ok(!run.stdout.includes('本 Release 包含'))
    assert.ok(!run.stdout.includes('## 2.1.0（'))
    assert.ok(!run.stdout.includes('2.1.0-beta.1'))
    // Exactly one separator after the provenance block, exactly one trailing newline.
    assert.equal((run.stdout.match(/\n\n---\n\n/g) ?? []).length, 1)
    assert.ok(run.stdout.endsWith('\n'))
    assert.ok(!run.stdout.endsWith('\n\n'))
  } finally {
    cleanup(dir)
  }
})

test('the cumulative window includes tag-only versions in ascending order', () => {
  const dir = makeRoot()
  try {
    const run = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0'])
    assert.equal(run.status, 0, run.output)
    assert.ok(
      run.stdout.includes(
        '> 本 Release 包含自上一个 Release `v2.1.0` 以来的全部变更：2.1.1、2.1.2、2.2.0、2.3.0。',
      ),
      run.stdout,
    )
    const versions = ['2.1.1', '2.1.2', '2.2.0', '2.3.0']
    const indexes = headingIndexes(run.stdout, versions)
    assert.ok(indexes.every((index) => index >= 0), run.stdout)
    assert.deepEqual([...indexes].sort((left, right) => left - right), indexes)
    assert.ok(!run.stdout.includes('## 2.1.0（'))
    assert.ok(!run.stdout.includes('## 2.4.0'))
    assert.ok(!run.stdout.includes('2.1.0-beta.1'))
    // header block + four sections, separated by the documented `---` rule.
    assert.equal(run.stdout.split('\n\n---\n\n').length, 5)
    assert.equal((run.stdout.match(/\n\n---\n\n/g) ?? []).length, 4)
    assert.ok(run.stdout.endsWith('\n'))
  } finally {
    cleanup(dir)
  }
})

test('a pre-release Since boundary includes only the stable version after it', () => {
  const dir = makeRoot()
  try {
    const run = runNotes(dir, ['--version', '2.1.0', '--since', '2.1.0-beta.1'])
    assert.equal(run.status, 0, run.output)
    assert.ok(run.stdout.includes('> 自上一个 Release `v2.1.0-beta.1` 起的变更。'), run.stdout)
    assert.ok(run.stdout.includes('## 2.1.0（2026-10-23）'))
    assert.ok(!run.stdout.includes('## 2.1.0-beta.1（'))
    assert.ok(!run.stdout.includes('## 2.1.1'))
    assert.ok(!run.stdout.includes('## 2.2.0'))
  } finally {
    cleanup(dir)
  }
})

test('pre-release identifiers order numerically, not lexically', () => {
  const dir = makeRoot()
  try {
    const run = runNotes(dir, ['--version', '2.5.0-beta', '--since', '2.5.0-alpha.2'])
    assert.equal(run.status, 0, run.output)
    assert.ok(run.stdout.includes('2.5.0-alpha.10、2.5.0-beta。'), run.stdout)
    const indexes = headingIndexes(run.stdout, ['2.5.0-alpha.10', '2.5.0-beta'])
    assert.ok(indexes.every((index) => index >= 0), run.stdout)
    assert.ok(indexes[0] < indexes[1], run.stdout)
    assert.ok(!run.stdout.includes('## 2.5.0-alpha.2（'))
  } finally {
    cleanup(dir)
  }
})

test('descending CHANGELOG storage still emits ascending sections', () => {
  const parsed = extractSections(FIXTURE).map((section) => section.version)
  assert.deepEqual(parsed.slice(0, 4), ['2.5.0-beta', '2.5.0-alpha.10', '2.5.0-alpha.2', '2.4.0'])
  const result = generateReleaseNotes({ changelog: FIXTURE, version: '2.3.0', since: '2.1.0' })
  assert.deepEqual(result.versions, ['2.1.1', '2.1.2', '2.2.0', '2.3.0'])
  // The real file is newest-first too; the body order comes from SemVer, not
  // from the order the sections happen to appear in.
  assert.ok(result.text.indexOf('## 2.1.1') < result.text.indexOf('## 2.1.2'))
  assert.ok(result.text.indexOf('## 2.1.2') < result.text.indexOf('## 2.2.0'))
  assert.ok(result.text.indexOf('## 2.2.0') < result.text.indexOf('## 2.3.0'))
})

// --- the real repository window ---------------------------------------------

test('the real CHANGELOG: 2.1.0 to 2.3.0 includes exactly the four later sections', () => {
  const run = spawnSync(
    process.execPath,
    [script, '--version', '2.3.0', '--since', '2.1.0', '--root', root],
    { cwd: root, encoding: 'utf8' },
  )
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`)
  const headings = [...run.stdout.matchAll(/^## (\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gm)].map((match) => match[1])
  assert.deepEqual(headings, ['2.1.1', '2.1.2', '2.2.0', '2.3.0'])
  assert.ok(
    run.stdout.includes(
      '> 本 Release 包含自上一个 Release `v2.1.0` 以来的全部变更：2.1.1、2.1.2、2.2.0、2.3.0。',
    ),
    run.stdout,
  )
  assert.ok(!run.stdout.includes('## 2.1.0（'))
  assert.ok(!run.stdout.includes('## 2.1.0-beta.1（'))
  assert.ok(!run.stdout.includes('## 2.4.0'))
})

// --- argument and window failures -------------------------------------------

test('a missing --since is a usage error; --version falls back to package.json', () => {
  const dir = makeRoot()
  try {
    const noSince = runNotes(dir, ['--version', '2.3.0'])
    assert.equal(noSince.status, 2, noSince.output)
    assert.match(noSince.stderr, /--since <semver> is required/)
    assert.match(noSince.stderr, /usage:/)

    const defaulted = runNotes(dir, ['--since', '2.1.0'])
    assert.equal(defaulted.status, 0, defaulted.output)
    assert.ok(defaulted.stdout.startsWith('# dsh-tower 2.3.0\n\n'), defaulted.stdout)
  } finally {
    cleanup(dir)
  }
})

test('a missing --version with no package.json is still a usage error', () => {
  const dir = makeRoot(FIXTURE, { packageVersion: null })
  try {
    const run = runNotes(dir, ['--since', '2.1.0'])
    assert.equal(run.status, 2, run.output)
    assert.match(run.stderr, /--version <semver> is required/)
    assert.match(run.stderr, /usage:/)
  } finally {
    cleanup(dir)
  }
})

test('unknown options and positional arguments fail without writing anything', () => {
  const dir = makeRoot()
  const out = path.join(dir, 'notes.md')
  try {
    // The npm-rewritten form that produced the historical 9-byte stub: the
    // wrapper eats `--version` and leaves `--silent --` in front of the rest.
    const cases = [
      ['--version', '2.3.0', '--since', '2.1.0', '--bogus'],
      ['notes.md'],
      ['--silent', '--', '--version', '2.3.0', '--since', '2.1.0'],
    ]
    for (const args of cases) {
      const run = runNotes(dir, [...args, '--output', out])
      assert.equal(run.status, 2, `${args.join(' ')}\n${run.output}`)
      assert.match(run.stderr, /unknown argument/, run.output)
      assert.ok(!fs.existsSync(out), `no output for ${args.join(' ')}`)
    }
  } finally {
    cleanup(dir)
  }
})

test('--version and --since are accepted at most once', () => {
  const dir = makeRoot()
  try {
    const version = runNotes(dir, ['--version', '2.3.0', '--version', '2.3.0', '--since', '2.1.0'])
    assert.equal(version.status, 2, version.output)
    assert.match(version.stderr, /--version may be given only once/)
    assert.match(version.stderr, /usage:/)

    const since = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--since', '2.1.0'])
    assert.equal(since.status, 2, since.output)
    assert.match(since.stderr, /--since may be given only once/)

    const output = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--output', 'a.md', '--out', 'b.md'])
    assert.equal(output.status, 2, output.output)
    assert.match(output.stderr, /--output may be given only once/)
  } finally {
    cleanup(dir)
  }
})

test('--since must name an existing tag, with or without the v prefix', () => {
  const dir = makeRoot()
  try {
    const missing = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.1'])
    assert.equal(missing.status, 2, missing.output)
    assert.match(missing.stderr, /--since "2\.1\.1" is not an existing tag/)
    assert.match(missing.stderr, /looked for 2\.1\.1 and v2\.1\.1/)

    const withoutPrefix = runNotes(dir, ['--version', '2.1.1', '--since', '2.1.0'])
    assert.equal(withoutPrefix.status, 0, withoutPrefix.output)
    const withPrefix = runNotes(dir, ['--version', '2.1.1', '--since', 'v2.1.0'])
    assert.equal(withPrefix.status, 0, withPrefix.output)
    assert.equal(withPrefix.stdout, withoutPrefix.stdout)
  } finally {
    cleanup(dir)
  }
})

test('a body below the minimum is refused and never written', () => {
  const dir = makeRoot()
  const out = path.join(dir, 'notes.md')
  try {
    const short = runNotes(dir, ['--version', '2.2.0', '--since', '2.1.2', '--output', out])
    assert.equal(short.status, 2, short.output)
    assert.match(short.stderr, /generated notes for 2\.2\.0 are \d+ bytes, below the 200-byte minimum/)
    assert.match(short.stderr, /refusing to write a stub/)
    assert.ok(!fs.existsSync(out), 'a rejected run must not create the output file')

    fs.writeFileSync(out, 'existing notes\n')
    const again = runNotes(dir, ['--version', '2.2.0', '--since', '2.1.2', '--output', out])
    assert.equal(again.status, 2, again.output)
    assert.equal(fs.readFileSync(out, 'utf8'), 'existing notes\n', 'an existing file is never truncated')
    assert.equal(runNotes(dir, ['--version', '2.2.0', '--since', '2.1.2']).status, 2)
  } finally {
    cleanup(dir)
  }
})

test('generated notes must start with the version heading', () => {
  assert.throws(
    () => assertUsableNotes('## 2.3.0\n\n- no top-level heading\n', '2.3.0'),
    /missing the "# dsh-tower 2\.3\.0" heading/,
  )
  const valid = `# dsh-tower 2.3.0\n\n${'x'.repeat(MIN_BODY_BYTES)}`
  assert.ok(assertUsableNotes(valid, '2.3.0') >= MIN_BODY_BYTES)
})

test('unparsable versions are rejected instead of silently truncated', () => {
  const dir = makeRoot()
  try {
    const run = runNotes(dir, ['--version', '2.3', '--since', '2.1.0'])
    assert.equal(run.status, 2, run.output)
    assert.match(run.stderr, /"2\.3" is not a SemVer version/)

    const badSince = runNotes(dir, ['--version', '2.3.0', '--since', 'not-a-version'])
    assert.equal(badSince.status, 2, badSince.output)
    assert.match(badSince.stderr, /not-a-version.*is not a SemVer version/)
  } finally {
    cleanup(dir)
  }
})

test('since must be strictly older than version', () => {
  const dir = makeRoot()
  try {
    for (const since of ['2.3.0', '2.4.0']) {
      const run = runNotes(dir, ['--version', '2.3.0', '--since', since])
      assert.equal(run.status, 2, run.output)
      assert.match(run.stderr, /--since .* must be older than --version 2\.3\.0/)
    }
  } finally {
    cleanup(dir)
  }
})

test('an empty window and an unreadable CHANGELOG both fail with exit 2', () => {
  const empty = makeRoot()
  try {
    const window = runNotes(empty, ['--version', '10.0.0', '--since', '9.0.0'])
    assert.equal(window.status, 2, window.output)
    assert.match(window.stderr, /no CHANGELOG section falls in the window \(9\.0\.0, 10\.0\.0\]/)
  } finally {
    cleanup(empty)
  }

  const missing = makeRoot(null)
  try {
    const run = runNotes(missing, ['--version', '2.3.0', '--since', '2.1.0'])
    assert.equal(run.status, 2, run.output)
    assert.match(run.stderr, /cannot read .*CHANGELOG\.md/)
  } finally {
    cleanup(missing)
  }
})

test('--output writes the exact notes text to a file', () => {
  const dir = makeRoot()
  try {
    const stdout = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0'])
    assert.equal(stdout.status, 0, stdout.output)

    const outputPath = path.join(dir, 'notes.md')
    const written = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--output', outputPath])
    assert.equal(written.status, 0, written.output)
    assert.match(written.stdout, /wrote .*notes\.md \(4 section\(s\): 2\.1\.1, 2\.1\.2, 2\.2\.0, 2\.3\.0\)/)
    assert.equal(fs.readFileSync(outputPath, 'utf8'), stdout.stdout)
  } finally {
    cleanup(dir)
  }
})

test('--check matches byte-for-byte and rejects a drifted notes file', () => {
  const dir = makeRoot()
  try {
    const outputPath = path.join(dir, 'notes.md')
    const written = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--output', outputPath])
    assert.equal(written.status, 0, written.output)

    const match = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--check', outputPath])
    assert.equal(match.status, 0, match.output)
    assert.match(match.stdout, /matches the generated notes for 2\.3\.0 \(4 section\(s\)/)

    fs.writeFileSync(outputPath, `${fs.readFileSync(outputPath, 'utf8')}\nextra\n`)
    const mismatch = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--check', outputPath])
    assert.equal(mismatch.status, 1, mismatch.output)
    assert.match(mismatch.stderr, /does not match the generated notes for 2\.3\.0/)
    assert.match(mismatch.stderr, /first difference at line \d+/)
    assert.match(mismatch.stderr, /expected \d+ bytes, found \d+ bytes/)

    const absent = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--check', path.join(dir, 'nope.md')])
    assert.equal(absent.status, 2, absent.output)
    assert.match(absent.stderr, /cannot read .*nope\.md/)
  } finally {
    cleanup(dir)
  }
})

test('--output and --check are mutually exclusive', () => {
  const dir = makeRoot()
  try {
    const run = runNotes(dir, ['--version', '2.3.0', '--since', '2.1.0', '--output', 'a.md', '--check', 'b.md'])
    assert.equal(run.status, 2, run.output)
    assert.match(run.stderr, /--output and --check are mutually exclusive/)
  } finally {
    cleanup(dir)
  }
})

// --- preparation caveats and publication facts (#513) ----------------------

const PREP_CAVEAT = '本准备提交不声称 2.3.0 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。'
const PUBLISHED_FACTS = {
  tag: 'v2.3.0',
  ciRun: 'https://github.com/louifinn/dsh-tower/actions/runs/123456789',
  releaseUrl: 'https://github.com/louifinn/dsh-tower/releases/tag/v2.3.0',
}

const CAVEAT_FIXTURE = [
  '# Changelog',
  '',
  '## 未发布（Unreleased）',
  '',
  '## 2.3.0（2027-01-02）',
  '',
  `> 预发布候选说明。${PREP_CAVEAT_BEGIN}${PREP_CAVEAT}${PREP_CAVEAT_END}`,
  '',
  '### 修复',
  '',
  '- fix: replace the preparation-only caveat when verified publication facts are supplied',
  '- fix: keep the preparation-only caveat verbatim before publication and strip only the invisible boundary comments',
  '',
].join('\n')

test('#513: marked preparation caveats remain verbatim without publication facts and strip boundary comments', () => {
  const dir = makeRoot(CAVEAT_FIXTURE)
  try {
    const run = runNotes(dir, ['--version', '2.3.0', '--since', '2.2.0'])
    assert.equal(run.status, 0, run.output)
    assert.ok(run.stdout.includes(PREP_CAVEAT), run.stdout)
    assert.ok(!run.stdout.includes(PREP_CAVEAT_BEGIN), run.stdout)
    assert.ok(!run.stdout.includes(PREP_CAVEAT_END), run.stdout)
    assert.ok(!run.stdout.includes('发布事实：'), run.stdout)
  } finally {
    cleanup(dir)
  }
})

test('#513: marked preparation caveats are replaced only when all publication facts are supplied', () => {
  const dir = makeRoot(CAVEAT_FIXTURE)
  try {
    const run = runNotes(dir, [
      '--version',
      '2.3.0',
      '--since',
      '2.2.0',
      '--tag',
      PUBLISHED_FACTS.tag,
      '--ci-run',
      PUBLISHED_FACTS.ciRun,
      '--release-url',
      PUBLISHED_FACTS.releaseUrl,
    ])
    assert.equal(run.status, 0, run.output)
    assert.ok(!run.stdout.includes(PREP_CAVEAT), run.stdout)
    assert.ok(!run.stdout.includes(PREP_CAVEAT_BEGIN), run.stdout)
    assert.ok(!run.stdout.includes(PREP_CAVEAT_END), run.stdout)
    assert.ok(
      run.stdout.includes(
        `发布事实：已发布 npm 版本 \`2.3.0\`，Git tag \`${PUBLISHED_FACTS.tag}\`，` +
          `tag CI 运行 ${PUBLISHED_FACTS.ciRun}，GitHub Release ${PUBLISHED_FACTS.releaseUrl}。`,
      ),
      run.stdout,
    )
    assert.ok(run.stdout.includes('## 2.3.0（2027-01-02）'))
    assert.ok(run.stdout.includes('### 修复'))
  } finally {
    cleanup(dir)
  }
})

test('#513: partial or invalid publication facts and missing tags fail with exit 2 without writing', () => {
  const dir = makeRoot(CAVEAT_FIXTURE)
  const out = path.join(dir, 'notes.md')
  try {
    const partial = [
      [['--tag', PUBLISHED_FACTS.tag], /missing --ci-run, --release-url/],
      [['--ci-run', PUBLISHED_FACTS.ciRun], /missing --tag, --release-url/],
      [['--tag', PUBLISHED_FACTS.tag, '--ci-run', PUBLISHED_FACTS.ciRun], /missing --release-url/],
    ]
    for (const [flags, pattern] of partial) {
      const run = runNotes(dir, ['--version', '2.3.0', '--since', '2.2.0', ...flags, '--output', out])
      assert.equal(run.status, 2, run.output)
      assert.match(run.stderr, pattern)
      assert.ok(!fs.existsSync(out), 'partial facts must not write output')
    }

    const mismatchedTag = runNotes(dir, [
      '--version',
      '2.3.0',
      '--since',
      '2.2.0',
      '--tag',
      'v2.4.0',
      '--ci-run',
      PUBLISHED_FACTS.ciRun,
      '--release-url',
      PUBLISHED_FACTS.releaseUrl,
    ])
    assert.equal(mismatchedTag.status, 2, mismatchedTag.output)
    assert.match(mismatchedTag.stderr, /--tag "v2\.4\.0" does not match --version 2\.3\.0/)

    const badUrl = runNotes(dir, [
      '--version',
      '2.3.0',
      '--since',
      '2.2.0',
      '--tag',
      PUBLISHED_FACTS.tag,
      '--ci-run',
      'http://example.com/run/1',
      '--release-url',
      PUBLISHED_FACTS.releaseUrl,
    ])
    assert.equal(badUrl.status, 2, badUrl.output)
    assert.match(badUrl.stderr, /--ci-run .* must be an https:\/\/ URL/)

    const missingTagFixture = makeRoot(
      CAVEAT_FIXTURE.replace('2.3.0', '2.6.0').replace('2.3.0', '2.6.0'),
      { packageVersion: '2.6.0' },
    )
    try {
      const untagged = runNotes(missingTagFixture, [
        '--version',
        '2.6.0',
        '--since',
        '2.2.0',
        '--tag',
        'v2.6.0',
        '--ci-run',
        PUBLISHED_FACTS.ciRun,
        '--release-url',
        'https://github.com/louifinn/dsh-tower/releases/tag/v2.6.0',
        '--output',
        path.join(missingTagFixture, 'notes.md'),
      ])
      assert.equal(untagged.status, 2, untagged.output)
      assert.match(untagged.stderr, /--tag "v2\.6\.0" is not an existing tag/)
      assert.ok(!fs.existsSync(path.join(missingTagFixture, 'notes.md')))
    } finally {
      cleanup(missingTagFixture)
    }

    assert.equal(normalizePublicationFacts(null, '2.3.0'), null)
    assert.equal(normalizePublicationFacts({}, '2.3.0'), null)
    assert.deepEqual(normalizePublicationFacts(PUBLISHED_FACTS, '2.3.0'), PUBLISHED_FACTS)
  } finally {
    cleanup(dir)
  }
})

test('#513: malformed caveat markers fail instead of leaking partial boundaries', () => {
  assert.throws(
    () => transformPrepCaveats(`before ${PREP_CAVEAT_BEGIN}unclosed`, { version: '2.3.0' }),
    /unclosed <!-- release-prep-caveat:begin -->/,
  )
  assert.throws(
    () => transformPrepCaveats(`before ${PREP_CAVEAT_END}`, { version: '2.3.0' }),
    /unmatched <!-- release-prep-caveat:end -->/,
  )
  assert.throws(
    () => transformPrepCaveats(`${PREP_CAVEAT_BEGIN}a${PREP_CAVEAT_BEGIN}b${PREP_CAVEAT_END}`, { version: '2.3.0' }),
    /nested <!-- release-prep-caveat:begin -->/,
  )
  const dir = makeRoot(
    CAVEAT_FIXTURE.replace(PREP_CAVEAT_END, ''),
  )
  try {
    const run = runNotes(dir, ['--version', '2.3.0', '--since', '2.2.0'])
    assert.equal(run.status, 2, run.output)
    assert.match(run.stderr, /unclosed <!-- release-prep-caveat:begin -->/)
  } finally {
    cleanup(dir)
  }
})

test('#513: the real 3.0.0-rc.7 CHANGELOG caveat stays truthful before publish and transforms with facts', () => {
  const changelog = read('CHANGELOG.md')
  const rc7Caveat = '本准备提交不声称 rc.7 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。'
  assert.ok(changelog.includes(`${PREP_CAVEAT_BEGIN}${rc7Caveat}${PREP_CAVEAT_END}`))

  const prep = generateReleaseNotes({ changelog, version: '3.0.0-rc.7', since: '3.0.0-rc.6' })
  assert.ok(prep.text.includes(rc7Caveat), prep.text)
  assert.ok(!prep.text.includes(PREP_CAVEAT_BEGIN), prep.text)
  assert.ok(!prep.text.includes(PREP_CAVEAT_END), prep.text)

  const published = generateReleaseNotes({
    changelog,
    version: '3.0.0-rc.7',
    since: '3.0.0-rc.6',
    publication: {
      tag: 'v3.0.0-rc.7',
      ciRun: 'https://github.com/louifinn/dsh-tower/actions/runs/999',
      releaseUrl: 'https://github.com/louifinn/dsh-tower/releases/tag/v3.0.0-rc.7',
    },
  })
  assert.ok(!published.text.includes(rc7Caveat), published.text)
  assert.ok(!published.text.includes(PREP_CAVEAT_BEGIN), published.text)
  assert.ok(!published.text.includes(PREP_CAVEAT_END), published.text)
  assert.ok(
    published.text.includes(
      '发布事实：已发布 npm 版本 `3.0.0-rc.7`，Git tag `v3.0.0-rc.7`，' +
        'tag CI 运行 https://github.com/louifinn/dsh-tower/actions/runs/999，' +
        'GitHub Release https://github.com/louifinn/dsh-tower/releases/tag/v3.0.0-rc.7。',
    ),
    published.text,
  )
})

test('#513: cumulative multi-version windows attribute earlier caveats to the target Release and refuse unmarked target caveats', () => {
  const multi = [
    '# Changelog',
    '',
    '## 2.3.0 (2027-01-02)',
    '',
    `${PREP_CAVEAT_BEGIN}本准备提交不声称 2.3.0 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。${PREP_CAVEAT_END}`,
    '',
    '- Added feature delta and verified release workflow checks across packages and docs.',
    '- Ensured cumulative release notes stay accurate for bundled tag-only versions.',
    '',
    '## 2.2.0 (2027-01-01)',
    '',
    `${PREP_CAVEAT_BEGIN}本准备提交不声称 2.2.0 已发布、已打 tag、已有 CI 结果或已创建 GitHub Release；这些由发布负责人在其后完成。${PREP_CAVEAT_END}`,
    '',
    '- Earlier bundled change with enough description text to exceed minimum body size.',
    '- Kept release metadata separated from publication claims during preparation.',
    '',
  ].join('\n')
  const pub = {
    tag: 'v2.3.0',
    ciRun: 'https://github.com/louifinn/dsh-tower/actions/runs/123',
    releaseUrl: 'https://github.com/louifinn/dsh-tower/releases/tag/v2.3.0',
  }
  const out = generateReleaseNotes({ changelog: multi, version: '2.3.0', since: '2.1.0', publication: pub })
  assert.ok(
    out.text.includes(
      '发布事实：本条变更已随 npm 版本 `2.3.0` 发布，Git tag `v2.3.0`，' +
        'tag CI 运行 https://github.com/louifinn/dsh-tower/actions/runs/123，' +
        'GitHub Release https://github.com/louifinn/dsh-tower/releases/tag/v2.3.0。',
    ),
    out.text,
  )
  assert.ok(
    out.text.includes(
      '发布事实：已发布 npm 版本 `2.3.0`，Git tag `v2.3.0`，' +
        'tag CI 运行 https://github.com/louifinn/dsh-tower/actions/runs/123，' +
        'GitHub Release https://github.com/louifinn/dsh-tower/releases/tag/v2.3.0。',
    ),
    out.text,
  )
  assert.ok(!out.text.includes('已发布 npm 版本 `2.2.0`'), out.text)

  const unmarkedTarget = multi
    .replace(PREP_CAVEAT_BEGIN, '')
    .replace(PREP_CAVEAT_END, '')
  assert.throws(
    () => generateReleaseNotes({ changelog: unmarkedTarget, version: '2.3.0', since: '2.1.0', publication: pub }),
    /unmarked preparation caveat/,
  )
})

// --- wiring and documentation ------------------------------------------------

test('package.json exposes release:notes', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.equal(pkg.scripts['release:notes'], 'node scripts/release-notes.mjs')
})

test('the release checklist documents the cumulative policy and the exact commands', () => {
  const release = read('docs/guide/release.md')
  for (const required of [
    'Cumulative Release notes / 累积发布说明',
    'previous Release',
    'pre-release',
    'tag-only',
    '2.1.1',
    '2.1.2',
    '2.2.0',
    '2.3.0',
    'node scripts/release-notes.mjs --version <v> --since <prev-release> --output notes.md',
    '--notes-file notes.md',
    'gh release create',
    'gh release edit',
    '--check',
    'authoritative',
    // The release checklist also carries the mechanical release claim (#M74).
    'npm run release:prepublish',
    'prepublishOnly',
  ]) {
    assert.ok(release.includes(required), `docs/guide/release.md must document: ${required}`)
  }
  // Publishing precedes tagging, and both gates run before their action.
  assert.ok(
    release.indexOf('npm run release:prepublish') < release.indexOf('npm publish --tag next'),
    'the prepublish gate must be documented before publishing',
  )
})
