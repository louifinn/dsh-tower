// npm-run flag examples in documentation (#355).
//
// On Windows PowerShell the shape `npm run <script> -- --flag` does not forward
// the flags: after `--`, PowerShell drops the separator, npm then consumes
// `--flag` as its own config, and the script receives only bare values or
// nothing. Direct `node scripts/<tool>.mjs --flag` works in PowerShell, cmd and
// bash, so current docs show that form as the primary example.
//
// This guard scans the current-facing markdown (the docs tree without ADRs,
// both READMEs, CONTRIBUTING and tests/README.md) outside frozen release
// history and rejects every `npm run <script> -- --flag` occurrence that is not
// explicitly qualified in its own paragraph or fenced code block. A block is
// qualified only when it names PowerShell and gives a direct-node alternative:
// that admits literal trap examples ("on PowerShell this breaks, call node
// directly") and bash/CI-only notes carrying the PowerShell caveat with the
// alternative, and nothing else. Fenced code is scanned too, because a copyable
// example in a `powershell` fence is exactly how the broken shape shipped.
// Matching is per block and allows line-wrapped whitespace between every token
// (`npm run test:live --` newline `--check`), reporting the line where `npm`
// starts; a block boundary (blank line, new fence) is never crossed.
// Run through `node scripts/check-docs.mjs`.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** Contributor-facing pages outside docs/ that carry shell instructions. */
const CONTRIBUTOR_PAGES = ['README.md', 'README.en.md', 'CONTRIBUTING.md', 'tests/README.md']

/**
 * Pages whose whole body is frozen history: release evidence and measured
 * reports quote the commands that were run at the time and are never rewritten.
 * `CHANGELOG.md` is listed for callers that pass their own page set; it is not
 * under docs/ and not a contributor page here.
 */
export const FROZEN_SHELL_HISTORY_PAGES = Object.freeze([
  'CHANGELOG.md',
  'COMPATIBILITY.md',
  'docs/operations/jobs-2.13.0-evidence.md',
  'docs/operations/perf-349.md',
])

/**
 * Sections inside an otherwise current page that are frozen history. Each entry
 * masks the heading and every line up to the next level-two heading.
 */
export const FROZEN_SHELL_HISTORY_SECTIONS = Object.freeze({
  'tests/README.md': '## Release evidence',
})

/**
 * `npm run <script> -- --flag` (with an optional `=value` suffix), allowing any
 * whitespace including a markdown line wrap between tokens. It is evaluated per
 * paragraph/fenced block, so the whitespace run can never cross a block boundary.
 */
export const NPM_RUN_FLAG_PATTERN = /\bnpm\s+run\s+[A-Za-z0-9:_-]+\s+--\s+--[A-Za-z0-9][A-Za-z0-9-]*(?:=[^\s`'"|,);]*)?/g

const POWERSHELL_PATTERN = /\b(?:Windows\s+)?PowerShell\b|\bpwsh\b/i
const DIRECT_NODE_PATTERN = /\bnode\s+(?:scripts\/|tests\/live\/)/

/**
 * Markdown pages the npm-run flag scan reads: every page under docs/ (the zh
 * mirrors included, ADRs and frozen history pages excluded) plus the four
 * contributor-facing pages. A missing page is simply not scanned, so a minimal
 * fixture root works.
 *
 * @param {string} [root] repository root
 * @returns {string[]} absolute page paths, sorted
 */
export function npmRunFlagDocPages(root = PACKAGE_ROOT) {
  const frozen = new Set(FROZEN_SHELL_HISTORY_PAGES)
  const pages = []
  const docs = path.join(root, 'docs')
  if (fs.existsSync(docs)) {
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== 'adr') walk(full)
        } else if (entry.name.endsWith('.md')) {
          const relative = path.relative(root, full).split(path.sep).join('/')
          if (!frozen.has(relative)) pages.push(full)
        }
      }
    }
    walk(docs)
  }
  for (const name of CONTRIBUTOR_PAGES) {
    const full = path.join(root, name)
    if (!frozen.has(name) && fs.existsSync(full)) pages.push(full)
  }
  return pages.sort()
}

/** Blank a frozen history section (heading through the next `## ` heading). */
function maskFrozenSection(lines, heading) {
  let masked = false
  return lines.map((line) => {
    if (!masked && line.trim() === heading) {
      masked = true
      return ''
    }
    if (masked && /^##\s+/.test(line)) masked = false
    return masked ? '' : line
  })
}

/**
 * Split markdown into the units a caveat can live in: one fenced code block
 * each (fence lines included, so a ```powershell fence is part of its block),
 * and blank-line separated paragraphs otherwise. Line indices stay 0-based.
 *
 * @param {string[]} lines normalized page lines
 * @returns {{ start: number, end: number, text: string }[]}
 */
function contextBlocks(lines) {
  const blocks = []
  let index = 0
  while (index < lines.length) {
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(lines[index])
    if (fence) {
      const marker = fence[1]
      let end = index + 1
      while (end < lines.length) {
        const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(lines[end])
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length) break
        end += 1
      }
      const last = Math.min(end, lines.length - 1)
      blocks.push({ start: index, end: last, text: lines.slice(index, last + 1).join('\n') })
      index = last + 1
      continue
    }
    if (lines[index].trim() === '') {
      index += 1
      continue
    }
    let end = index
    while (
      end < lines.length
      && lines[end].trim() !== ''
      && !/^\s{0,3}(`{3,}|~{3,})/.test(lines[end])
    ) {
      end += 1
    }
    blocks.push({ start: index, end: end - 1, text: lines.slice(index, end).join('\n') })
    index = end
  }
  return blocks
}

/** 1-based line number of a character offset inside a block's joined text. */
function lineOfOffset(text, offset, startLine) {
  let line = startLine
  for (let index = 0; index < offset; index += 1) {
    if (text.charCodeAt(index) === 10) line += 1
  }
  return line
}

/**
 * Find unqualified `npm run <script> -- --flag` examples in current docs.
 *
 * @param {string} [root] repository root
 * @returns {string[]} one problem per unqualified occurrence, naming file and line
 */
export function npmRunFlagProblems(root = PACKAGE_ROOT) {
  const problems = []
  for (const page of npmRunFlagDocPages(root)) {
    const relative = path.relative(root, page).split(path.sep).join('/')
    let lines = fs.readFileSync(page, 'utf8').replace(/\r\n?/g, '\n').split('\n')
    const frozenHeading = FROZEN_SHELL_HISTORY_SECTIONS[relative]
    if (frozenHeading) lines = maskFrozenSection(lines, frozenHeading)
    for (const block of contextBlocks(lines)) {
      const matches = [...block.text.matchAll(NPM_RUN_FLAG_PATTERN)]
      if (matches.length === 0) continue
      // Only an explicit PowerShell caveat that gives the working direct-node
      // form qualifies a block: a bash/CI-only note must carry both, and a trap
      // example explains the failure with the alternative beside it.
      if (POWERSHELL_PATTERN.test(block.text) && DIRECT_NODE_PATTERN.test(block.text)) continue
      for (const match of matches) {
        const line = lineOfOffset(block.text, match.index, block.start + 1)
        problems.push(
          `${relative}:${line}: unqualified npm-run flag example ${JSON.stringify(match[0])} breaks in Windows PowerShell (after -- PowerShell drops the separator; npm consumes --flag as its own config). Use the direct-node form instead, for example "node scripts/perf-gate.mjs --report perf-report.json", which works in PowerShell, cmd and bash; or keep the npm form only in an explicitly bash/CI-only note that names the PowerShell caveat and gives the direct-node alternative.`,
        )
      }
    }
  }
  return problems
}
