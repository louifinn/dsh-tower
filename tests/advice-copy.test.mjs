import './helpers/ptc-stub.mjs'
// Guard for F159: the take-over advice must name the field the tool accepts.
//
// `tower_spawn` takes `op:"takeover"`. The legacy `takeover:true` boolean is not
// declared, and since 2.9.10 (#230) an undeclared key is refused instead of
// dropped — so any page or production `nextAction` that still prints the old
// field is advice the tool rejects. M213 fixed one copy; the sweep in the same
// wave fixed the rest, and this test keeps them fixed.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, relative } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const LEGACY = /\btakeover\s*:\s*true\b/
// A page may *describe* the removal ("the old takeover:true field is rejected");
// that is history, not an instruction. Only advice lines are offenders.
const DESCRIBES_REMOVAL = /reject|refus|removed|obsolete|legacy|deprecated|not declared|旧的|会以|已移除/i

// Historical records may quote the old field: a changelog entry, an ADR that
// explains why it was removed, and the migration notes that tell a reader what
// to change. Everything else is current guidance.
const HISTORICAL = [
  /^CHANGELOG\.md$/,
  /^docs\/adr\//,
  /^docs\/guide\/install-upgrade-migration\.md$/,
  /^docs\/zh\/guide\/install-upgrade-migration\.md$/,
]

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('.')) continue
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (entry.isFile()) out.push(path)
  }
  return out
}

function isHistorical(path) {
  return HISTORICAL.some((pattern) => pattern.test(path))
}

function currentPages() {
  const out = []
  for (const name of ['README.md', 'README.en.md', 'SECURITY.md', 'CONTRIBUTING.md', 'PRINCIPLES.md', 'GLOSSARY.md']) {
    out.push(name)
  }
  for (const path of [...walk(join(ROOT, 'docs')), ...walk(join(ROOT, 'skills')), ...walk(join(ROOT, 'ui-bundle'))]) {
    out.push(relative(ROOT, path).replaceAll('\\', '/'))
  }
  return out.filter((path) => !isHistorical(path) && /\.(md|json|js)$/.test(path))
}

const PRODUCTION = ['domain', 'app', 'host', 'tools', 'adapters']

function productionFiles() {
  const out = []
  for (const dir of PRODUCTION) {
    for (const path of walk(join(ROOT, dir))) {
      if (extname(path) === '.js') out.push(relative(ROOT, path).replaceAll('\\', '/'))
    }
  }
  return out
}

function offenders(paths) {
  const found = []
  for (const path of paths) {
    let text
    try {
      if (!statSync(join(ROOT, path)).isFile()) continue
      text = readFileSync(join(ROOT, path), 'utf8')
    } catch {
      continue
    }
    text.split('\n').forEach((line, index) => {
      if (LEGACY.test(line) && !DESCRIBES_REMOVAL.test(line)) found.push(`${path}:${index + 1}: ${line.trim()}`)
    })
  }
  return found
}

test('F159: no shipped page still prints the legacy take-over field', () => {
  const found = offenders(currentPages())
  assert.deepEqual(found, [], `pages still name takeover:true — the tool refuses that key:\n${found.join('\n')}`)
})

test('F159: no production nextAction still prints the legacy take-over field', () => {
  const found = offenders(productionFiles())
  assert.deepEqual(found, [], `production copy still names takeover:true:\n${found.join('\n')}`)
})

test('F159: the printed advice is the shape the tool actually accepts', () => {
  // The field the copy names must be the one the input contract declares, so a
  // reader who follows the sentence is not rejected for an unknown key.
  const source = readFileSync(join(ROOT, 'domain/contracts/tool-inputs/collaboration.js'), 'utf8')
  assert.match(source, /op:\s*Type\.Optional/, 'SpawnInput must declare op')

  const guidance = readFileSync(join(ROOT, 'domain/collab/spawn.js'), 'utf8')
  assert.match(guidance, /pass op:"takeover"/, 'the live-worker refusal must name op:"takeover"')
})
