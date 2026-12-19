// Guarded numeric claims in documentation (#367).
//
// Accepted ADRs and reference pages quote operational numbers that are owned by
// exported constants (for example the DSH Go overview window). Prose drifts
// silently when the constant moves, so a claim opts in explicitly by wrapping
// the number in paired markers:
//
//   <!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const -->
//
// The checker scans markdown under docs/ plus the contributor-facing pages,
// ignores examples inside inline/fenced code, imports the owning module from
// the root being checked (a fresh module instance per run, so a temporary
// fixture or tamper is observed) and compares the live export with the claimed
// number. The registry maps constant names to their owning module and stores no
// values: the export is the only source of truth. Unknown, malformed or
// unclosed markers fail closed. Run through `node scripts/check-docs.mjs`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Constant name -> owning module, relative to the checked root. No values live here. */
export const GUARDED_CONSTANT_MODULES = Object.freeze({
  DSH_GO_MAX_MISSIONS: 'domain/dsh-go-native.js',
  DSH_GO_OVERVIEW_MAX_NODES: 'domain/dsh-go-native.js',
  DSH_GO_OVERVIEW_MAX_DEPTH: 'domain/dsh-go-native.js',
  DSH_GO_STRIP_MAX_CODE_POINTS: 'domain/dsh-go-native.js',
  DSH_GO_SNAPSHOT_LIMIT: 'host/dsh-go-native.js',
  DSH_GO_REFRESH_INTERVAL_MS: 'host/dsh-go-native.js',
  CHECKPOINT_LIMIT: 'domain/missions/checkpoints.js',
  CHECKPOINT_TOTAL_BYTES_LIMIT: 'domain/missions/checkpoints.js',
  CHECKPOINT_TASK_LIMIT: 'domain/missions/checkpoints.js',
  CHECKPOINT_TASK_TEXT_MAX: 'domain/missions/checkpoints.js',
  CHECKPOINT_NOTE_MAX: 'domain/missions/checkpoints.js',
  TOWER_SUMMARY_MAX_CHARS: 'domain/vocabulary.js',
})

/** Contributor-facing pages outside docs/ that may state a guarded claim. */
const CONTRIBUTOR_PAGES = ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'tests/README.md']
const NAME_PATTERN = /^[A-Z][A-Z0-9_]*$/
// Plain integers or decimals, with optional comma thousands groups ("32,768").
const CLAIMED_NUMBER = /^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d+)?$/
const MARKER_EXAMPLE = '"<!-- tower-const:EXPORT_NAME --><number><!-- /tower-const -->"'

/** A fresh module URL per check keeps a mutated copy from hitting Node's ESM cache. */
let importSequence = 0

/**
 * Markdown pages the guarded-constant scan reads: every page under docs/
 * (including accepted ADRs and the zh mirrors) plus the contributor pages.
 *
 * @param {string} [root] repository root
 * @returns {string[]} absolute page paths, sorted
 */
export function guardedDocPages(root = PACKAGE_ROOT) {
  const pages = []
  const docs = path.join(root, 'docs')
  if (fs.existsSync(docs)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.md')) pages.push(full)
      }
    }
    walk(docs)
  }
  for (const name of CONTRIBUTOR_PAGES) {
    const full = path.join(root, name)
    if (fs.existsSync(full)) pages.push(full)
  }
  return pages.sort()
}

/** Blank inline code spans on one line, keeping every character offset. */
function maskInlineCode(line) {
  let out = ''
  let index = 0
  while (index < line.length) {
    if (line[index] !== '`') {
      out += line[index]
      index += 1
      continue
    }
    let end = index
    while (end < line.length && line[end] === '`') end += 1
    const run = line.slice(index, end)
    const close = line.indexOf(run, end)
    if (close === -1) {
      out += run
      index = end
      continue
    }
    out += ' '.repeat(close + run.length - index)
    index = close + run.length
  }
  return out
}

/**
 * Mask fenced code blocks and inline code spans with spaces while preserving
 * line numbers, so documentation can show the marker syntax as an example.
 *
 * @param {string} text normalized markdown
 * @returns {string} same length and line layout as text
 */
function maskedMarkdown(text) {
  const lines = text.split('\n')
  const masked = []
  let fence = null
  for (const line of lines) {
    const marker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)
    if (fence !== null) {
      masked.push(' '.repeat(line.length))
      if (
        marker &&
        line.trim() === marker[1] &&
        marker[1][0] === fence.char &&
        marker[1].length >= fence.length
      ) {
        fence = null
      }
      continue
    }
    if (marker) {
      fence = { char: marker[1][0], length: marker[1].length }
      masked.push(' '.repeat(line.length))
      continue
    }
    masked.push(maskInlineCode(line))
  }
  return masked.join('\n')
}

/** 1-based line number of a character offset. */
function lineAt(text, offset) {
  let line = 1
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1
  }
  return line
}

/**
 * Import one owning module from the checked root, once per check run.
 *
 * @param {string} root repository root being checked
 * @param {string} moduleRelative owning module, root-relative POSIX path
 * @param {Map<string, { module?: Record<string, unknown>, error?: string }>} cache per-run cache
 */
async function loadOwningModule(root, moduleRelative, cache) {
  if (cache.has(moduleRelative)) return cache.get(moduleRelative)
  let result
  const absolute = path.join(root, moduleRelative)
  if (!fs.existsSync(absolute)) {
    result = { error: `owning module ${moduleRelative} is missing` }
  } else {
    try {
      const url = `${pathToFileURL(absolute).href}?tower-const=${(importSequence += 1)}`
      result = { module: await import(url) }
    } catch (error) {
      result = { error: `cannot import ${moduleRelative}: ${error?.message ?? error}` }
    }
  }
  cache.set(moduleRelative, result)
  return result
}

/**
 * Check every explicit tower-const claim in the markdown tree against the live
 * exports of the root being checked.
 *
 * @param {string} [root] repository root
 * @returns {Promise<string[]>} one problem per drifted, malformed or unresolvable claim
 */
export async function docConstantProblems(root = PACKAGE_ROOT) {
  const problems = []
  const modules = new Map()
  for (const page of guardedDocPages(root)) {
    const relative = path.relative(root, page).split(path.sep).join('/')
    const text = fs.readFileSync(page, 'utf8').replace(/\r\n?/g, '\n')
    const masked = maskedMarkdown(text)
    const claims = []
    let pending = null
    for (const match of masked.matchAll(/<!--([\s\S]*?)-->/g)) {
      const body = match[1].trim()
      const line = lineAt(text, match.index)
      const at = `${relative}:${line}`
      // CommonMark starts an HTML block when a line begins with `<!--`, which
      // ends the paragraph and renders the claim as a separate fragment. Require
      // prose text before every tower-const marker on its line.
      const isTowerConstMarker =
        body.startsWith('tower-const:') || body === '/tower-const' || body.startsWith('/tower-const')
      if (isTowerConstMarker) {
        const lineStart = masked.lastIndexOf('\n', match.index - 1) + 1
        const before = masked.slice(lineStart, match.index)
        if (!/[\p{L}\p{N}]/u.test(before)) {
          problems.push(
            `${at}: tower-const marker must be inline after prose on the same line; a line beginning with <!-- starts an HTML block and splits the paragraph`,
          )
        }
      }
      if (body.startsWith('tower-const:')) {
        if (pending) {
          problems.push(
            `${relative}:${pending.line}: unclosed tower-const ${pending.label} marker; wrap the claimed number and close it with <!-- /tower-const -->`,
          )
        }
        const rawName = body.slice('tower-const:'.length).trim()
        if (!NAME_PATTERN.test(rawName)) {
          problems.push(`${at}: malformed tower-const marker; write ${MARKER_EXAMPLE}`)
          pending = { line, label: rawName || 'marker', invalid: true, endsAt: match.index + match[0].length }
        } else if (!Object.hasOwn(GUARDED_CONSTANT_MODULES, rawName)) {
          problems.push(
            `${at}: tower-const names unknown constant "${rawName}"; register its owning module in scripts/lib/doc-constants.mjs (GUARDED_CONSTANT_MODULES)`,
          )
          pending = { line, label: rawName, invalid: true, endsAt: match.index + match[0].length }
        } else {
          pending = { line, label: rawName, name: rawName, invalid: false, endsAt: match.index + match[0].length }
        }
        continue
      }
      if (body === '/tower-const') {
        if (!pending) {
          problems.push(`${at}: closing tower-const marker without an opening <!-- tower-const:NAME --> marker`)
          continue
        }
        const open = pending
        pending = null
        if (open.invalid) continue
        const raw = text.slice(open.endsAt, match.index)
        if (!CLAIMED_NUMBER.test(raw)) {
          problems.push(
            `${relative}:${open.line}: tower-const ${open.name} claim must be a plain number between its markers (for example "<!-- tower-const:${open.name} --><number><!-- /tower-const -->"); found ${JSON.stringify(raw)}`,
          )
          continue
        }
        claims.push({ name: open.name, line: open.line, raw, value: Number(raw.replaceAll(',', '')) })
        continue
      }
      if (body.startsWith('/tower-const')) {
        problems.push(`${at}: malformed closing tower-const marker; write <!-- /tower-const -->`)
        continue
      }
      if (/\btower-const\b/.test(body)) {
        problems.push(`${at}: malformed tower-const marker; write ${MARKER_EXAMPLE}`)
      }
    }
    if (pending) {
      problems.push(
        `${relative}:${pending.line}: unclosed tower-const ${pending.label} marker; wrap the claimed number and close it with <!-- /tower-const -->`,
      )
    }
    for (const claim of claims) {
      const moduleRelative = GUARDED_CONSTANT_MODULES[claim.name]
      const loaded = await loadOwningModule(root, moduleRelative, modules)
      if (loaded.error) {
        problems.push(`${relative}:${claim.line}: tower-const ${claim.name}: ${loaded.error}`)
        continue
      }
      const expected = loaded.module[claim.name]
      if (typeof expected !== 'number' || !Number.isFinite(expected)) {
        const found = typeof expected === 'number' ? String(expected) : typeof expected
        problems.push(
          `${relative}:${claim.line}: tower-const ${claim.name}: ${moduleRelative} does not export a finite numeric value (found ${found})`,
        )
        continue
      }
      if (claim.value !== expected) {
        problems.push(
          `${relative}:${claim.line}: tower-const ${claim.name}: documented value ${claim.raw} does not match ${moduleRelative} (expected ${expected}, found ${claim.value})`,
        )
      }
    }
  }
  return problems
}
