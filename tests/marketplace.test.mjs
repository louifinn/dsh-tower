import './helpers/ptc-stub.mjs'
// Marketplace listing assets: screenshots.json must stay a small list of
// relative PNG paths, every listed screenshot must really exist with a PNG
// signature, and both READMEs must embed each one for the storefront probe.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const EXPECTED_SCREENSHOTS = Object.freeze([
  'assets/screenshots/plugins.png',
  'assets/screenshots/plugin-detail.png',
  'assets/screenshots/review-policy.png',
])
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const README_FILES = Object.freeze(['README.md', 'README.en.md'])
const MAX_SCREENSHOTS = 8

function screenshotEntryProblems(entry, index) {
  const at = `screenshots[${index}]`
  if (typeof entry !== 'string' || entry.trim() === '') return [`${at} must be a non-empty string`]
  const problems = []
  if (entry !== entry.trim()) problems.push(`${at} must not have surrounding whitespace: ${JSON.stringify(entry)}`)
  if (path.posix.isAbsolute(entry) || path.win32.isAbsolute(entry) || /^[a-z][a-z0-9+.-]*:/i.test(entry)) {
    problems.push(`${at} must be a relative path, not rooted or external: ${entry}`)
  }
  if (entry.includes('\\')) problems.push(`${at} must use forward slashes: ${entry}`)
  if (entry.split(/[\\/]/).includes('..')) problems.push(`${at} must not contain a ".." segment: ${entry}`)
  return problems
}

function screenshotListProblems(value) {
  if (!Array.isArray(value)) return ['screenshots.json must be a JSON array']
  const problems = []
  if (value.length < 1 || value.length > MAX_SCREENSHOTS) {
    problems.push(`screenshots.json must list between 1 and ${MAX_SCREENSHOTS} screenshots, got ${value.length}`)
  }
  value.forEach((entry, index) => problems.push(...screenshotEntryProblems(entry, index)))
  return problems
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** A markdown image embed with non-empty alt text, not a bare path mention. */
function embedsImage(markdown, target) {
  const pattern = new RegExp(`!\\[[^\\]\\n]*\\S[^\\]\\n]*\\]\\(\\s*${escapeRegExp(target)}\\s*\\)`)
  return pattern.test(markdown)
}

function marketplaceProblems(repositoryRoot, expected = EXPECTED_SCREENSHOTS) {
  let declared
  try {
    declared = JSON.parse(fs.readFileSync(path.join(repositoryRoot, 'screenshots.json'), 'utf8'))
  } catch (error) {
    return [`screenshots.json cannot be read as JSON: ${error.message}`]
  }
  const problems = screenshotListProblems(declared)
  if (!Array.isArray(declared)) return problems
  if (declared.length !== expected.length || declared.some((entry, index) => entry !== expected[index])) {
    problems.push(`screenshots.json must match the reviewed list in order: expected ${JSON.stringify(expected)}, got ${JSON.stringify(declared)}`)
  }
  for (const [index, entry] of declared.entries()) {
    if (screenshotEntryProblems(entry, index).length > 0) continue
    const resolved = path.resolve(repositoryRoot, entry)
    const stat = fs.statSync(resolved, { throwIfNoEntry: false })
    if (!stat?.isFile()) {
      problems.push(`screenshots[${index}] ${entry} is missing or not a file`)
      continue
    }
    const bytes = fs.readFileSync(resolved)
    if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
      problems.push(`screenshots[${index}] ${entry} does not start with the PNG signature`)
    }
  }
  for (const name of README_FILES) {
    let markdown = ''
    try {
      markdown = fs.readFileSync(path.join(repositoryRoot, name), 'utf8')
    } catch {
      problems.push(`${name} is missing`)
      continue
    }
    for (const entry of declared) {
      if (typeof entry !== 'string' || entry.trim() === '') continue
      if (!embedsImage(markdown, entry)) problems.push(`${name} must embed ${entry} as a Markdown image with alt text`)
    }
  }
  return problems
}

function withFixture(t, overrides = {}, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-marketplace-'))
  t.after(() => removeTemp(dir))
  const files = {
    'screenshots.json': `${JSON.stringify(EXPECTED_SCREENSHOTS, null, 2)}\n`,
    'README.md': EXPECTED_SCREENSHOTS.map((entry, index) => `![截图 ${index + 1}](${entry})`).join('\n\n') + '\n',
    'README.en.md': EXPECTED_SCREENSHOTS.map((entry, index) => `![Screenshot ${index + 1}](${entry})`).join('\n\n') + '\n',
    ...Object.fromEntries(EXPECTED_SCREENSHOTS.map((entry) => [entry, PNG_SIGNATURE])),
    ...overrides,
  }
  for (const [file, content] of Object.entries(files)) {
    if (content === null) continue
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true })
    fs.writeFileSync(path.join(dir, file), content)
  }
  return run(dir)
}

test('marketplace screenshots: the repository declares exactly the three reviewed PNGs and passes every guard', () => {
  const declared = JSON.parse(fs.readFileSync(path.join(root, 'screenshots.json'), 'utf8'))
  assert.deepEqual(declared, [...EXPECTED_SCREENSHOTS])
  assert.deepEqual(marketplaceProblems(root), [])
  for (const entry of declared) {
    assert.deepEqual(fs.readFileSync(path.join(root, entry)).subarray(0, PNG_SIGNATURE.length), PNG_SIGNATURE)
  }
})

test('marketplace screenshots: malformed declarations outside 1-8 relative paths are refused', () => {
  const invalid = [
    [null, /JSON array/],
    [{ screenshots: [...EXPECTED_SCREENSHOTS] }, /JSON array/],
    [[], /between 1 and 8/],
    [Array.from({ length: 9 }, (_, index) => `assets/screenshots/${index}.png`), /between 1 and 8/],
    [[42], /non-empty string/],
    [[''], /non-empty string/],
    [['   '], /non-empty string/],
    [[' /assets/screenshots/plugins.png'], /surrounding whitespace/],
    [['/assets/screenshots/plugins.png'], /relative path/],
    [['C:/assets/screenshots/plugins.png'], /relative path/],
    [['https://example.com/plugins.png'], /relative path/],
    [['assets/../screenshots/plugins.png'], /"\.\." segment/],
    [['assets\\..\\screenshots\\plugins.png'], /forward slashes/],
  ]
  for (const [value, expected] of invalid) {
    const problems = screenshotListProblems(value)
    assert.ok(problems.length > 0, `expected ${JSON.stringify(value)} to be refused`)
    assert.ok(problems.some((problem) => expected.test(problem)), `${JSON.stringify(value)} -> ${problems.join('; ')}`)
  }
  assert.deepEqual(screenshotListProblems([...EXPECTED_SCREENSHOTS]), [])
})

test('marketplace screenshots: missing files and files without the PNG signature are refused', (t) => {
  withFixture(t, {}, (dir) => assert.deepEqual(marketplaceProblems(dir), []))
  withFixture(t, { 'assets/screenshots/plugin-detail.png': null }, (dir) => {
    const problems = marketplaceProblems(dir)
    assert.ok(problems.some((problem) => problem.includes('assets/screenshots/plugin-detail.png') && problem.includes('missing')), problems.join('\n'))
  })
  withFixture(t, { 'assets/screenshots/plugins.png': Buffer.from('this is not a PNG file') }, (dir) => {
    const problems = marketplaceProblems(dir)
    assert.ok(problems.some((problem) => problem.includes('assets/screenshots/plugins.png') && problem.includes('PNG signature')), problems.join('\n'))
  })
})

test('marketplace screenshots: both READMEs must embed every declared image with alt text', (t) => {
  for (const name of README_FILES) {
    withFixture(t, { [name]: '# Title\n\nNo screenshots here.\n' }, (dir) => {
      const problems = marketplaceProblems(dir)
      for (const entry of EXPECTED_SCREENSHOTS) {
        assert.ok(problems.some((problem) => problem.includes(name) && problem.includes(entry)), `${name} must be asked to embed ${entry}: ${problems.join('\n')}`)
      }
      assert.ok(problems.every((problem) => problem.includes(name)), problems.join('\n'))
    })
    withFixture(t, { [name]: EXPECTED_SCREENSHOTS.map((entry) => `See \`${entry}\`.`).join('\n') }, (dir) => {
      const problems = marketplaceProblems(dir)
      assert.ok(problems.some((problem) => problem.includes(name) && problem.includes('assets/screenshots/plugins.png')), 'a bare path mention is not an embedded image')
    })
  }
  withFixture(t, { 'README.md': EXPECTED_SCREENSHOTS.map((entry) => `![ ](${entry})`).join('\n\n') }, (dir) => {
    const problems = marketplaceProblems(dir)
    assert.ok(problems.some((problem) => problem.includes('README.md') && problem.includes('alt text')), problems.join('\n'))
  })
})

test('marketplace screenshots: a declaration that drifts from the reviewed list is refused', (t) => {
  withFixture(t, {}, (dir) => {
    const reordered = marketplaceProblems(dir, [...EXPECTED_SCREENSHOTS].reverse())
    assert.ok(reordered.some((problem) => problem.includes('reviewed list')), reordered.join('\n'))
    const removed = marketplaceProblems(dir, EXPECTED_SCREENSHOTS.slice(0, 2))
    assert.ok(removed.some((problem) => problem.includes('reviewed list')), removed.join('\n'))
  })
})

test('marketplace screenshots: unreadable or non-JSON screenshots.json fails closed', (t) => {
  withFixture(t, { 'screenshots.json': null }, (dir) => {
    const problems = marketplaceProblems(dir)
    assert.ok(problems.length > 0 && problems[0].includes('screenshots.json cannot be read as JSON'), problems.join('\n'))
  })
  withFixture(t, { 'screenshots.json': '{not json' }, (dir) => {
    const problems = marketplaceProblems(dir)
    assert.ok(problems.length > 0 && problems[0].includes('screenshots.json cannot be read as JSON'), problems.join('\n'))
  })
})
