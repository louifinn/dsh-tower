// Fail when the published file list drifts from the reviewed snapshot.
// Run: node scripts/check-pack.mjs [--write] [--root <dir>]
//
// #71/#276: the Web client ships inside the main package as one root client
// entry plus internal chunks beside it, so the required list asserts the root
// entry, every chunk and the merged package manifest — the old ui-bundle
// package/patch identity must stay out. `requiredMissing` is exported so a
// fixture can prove that removing one of them fails the check; `--root` lets
// that fixture run the real gate against a temporary package.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { capabilityLocalePaths, presetLocalePaths } from './generate-capability-locale.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REQUIRED_FILES = [
  'cordis.patch.yml',
  'index.js',
  // #M40: the core Web Client half carries the Plugins-page review policy
  // control; it is part of the published bundle like ui-bundle/.
  'client.js',
  // #276: the internal UI chunks live beside the single root client entry
  // (DSH package-local chunks resolve from dirname(exports["./client"])).
  'client.cards.js',
  'client.denied.js',
  'client.dock.js',
  'client.helpers.js',
  'client.locales.js',
  'client.mode.js',
  'client.overlay.js',
  'client.section.js',
  'client.styles.js',
  'client.toolview.js',
  'locale/en.json',
  'locale/zh.json',
  // #121: every optional capability row and both preset-declaring rows explain
  // themselves on the Plugins page through a subpath locale resource, so those
  // generated files are required.
  ...capabilityLocalePaths(),
  ...presetLocalePaths(),
  'host/preset-worker.js',
  'host/preset-reviewer.js',
  'host/preset-survey.js',
  'survey.js',
  'ui-bundle/README.md',
  'COMPATIBILITY.md',
]

function requiredMissing(paths, required = REQUIRED_FILES) {
  return required.filter((file) => !paths.includes(file))
}

/**
 * Locate the package entry in `npm pack --dry-run --json` output. Older npm
 * prints an array or one flat entry object; npm 12 prints one object keyed by
 * package name. A missing or ambiguous entry is an error, never an empty pack.
 */
function packEntry(parsed, packageName = '') {
  if (Array.isArray(parsed)) return parsed[0]
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.files)) return parsed
    if (packageName && parsed[packageName] && typeof parsed[packageName] === 'object' && Array.isArray(parsed[packageName].files)) {
      return parsed[packageName]
    }
    const entries = Object.values(parsed).filter((entry) => entry && typeof entry === 'object' && Array.isArray(entry.files))
    if (entries.length === 1) return entries[0]
  }
  throw new Error('npm pack --dry-run --json returned no package entry with a file list')
}

function main() {
  const rootArg = process.argv.indexOf('--root')
  const root = rootArg > 0 ? path.resolve(process.argv[rootArg + 1]) : ROOT
  const manifestFile = path.join(root, 'scripts', 'pack-manifest.txt')
  const write = process.argv.includes('--write')

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  let parsed
  let entry
  try {
    const output = execFileSync(npm, ['pack', '--dry-run', '--json'], {
      cwd: root,
      encoding: 'utf8',
      shell: process.platform === 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    parsed = JSON.parse(output)
    const packageName = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name
    entry = packEntry(parsed, packageName)
  } catch (error) {
    console.error(`pack check: npm pack failed: ${String(error?.message ?? error)}`)
    process.exit(1)
  }

  const paths = (entry.files ?? []).map((file) => file.path).filter(Boolean).sort()
  if (write) {
    fs.writeFileSync(manifestFile, `${paths.join('\n')}\n`)
    console.log(`pack check: wrote ${paths.length} paths to ${path.relative(root, manifestFile)}`)
    process.exit(0)
  }
  const expected = fs.readFileSync(manifestFile, 'utf8').split('\n').filter(Boolean).sort()
  const added = paths.filter((file) => !expected.includes(file))
  const removed = expected.filter((file) => !paths.includes(file))
  if (added.length > 0 || removed.length > 0) {
    console.error('pack check: published file list changed; review and update scripts/pack-manifest.txt')
    if (added.length > 0) console.error(`  added: ${added.join(', ')}`)
    if (removed.length > 0) console.error(`  removed: ${removed.join(', ')}`)
    process.exit(1)
  }
  const missing = requiredMissing(paths)
  if (missing.length > 0) {
    console.error(`pack check: required runtime files missing: ${missing.join(', ')}`)
    process.exit(1)
  }
  console.log(`pack check: ${paths.length} files match scripts/pack-manifest.txt`)
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) main()

export { REQUIRED_FILES, requiredMissing, packEntry }
