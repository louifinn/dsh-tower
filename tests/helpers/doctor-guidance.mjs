// #422: deterministic guard over operator-facing doctor guidance.
//
// Doctor advice is rendered from string and template literals in
// `host/doctor*.js`. Comments may name a retired tool as history; operator
// advice may not, because a reader acts on it and 3.0 only registers
// `tower_script`, direct `tower_mode` and optional `tower_reload`. This helper
// tokenizes JavaScript literals (ignoring comments), reports each retired
// pre-3.0 `tower_*` direct-tool identifier with file/line provenance, and is
// pure enough to self-test with seeded sources.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { LEGACY_TOOL_REPLACEMENTS } from '../../host/tool-profiles.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

// Former model-facing direct tools removed in 3.0 (docs/reference/tools.md's
// 2.16 -> 3.0.0 mapping, also guarded for docs by tests/r417-docs-guard.test.mjs).
const REMOVED_DIRECT_TOOLS_30 = Object.freeze([
  'tower_init',
  'tower_inspect',
  'tower_plan',
  'tower_spawn',
  'tower_mission',
  'tower_send',
  'tower_inbox',
  'tower_complete',
  'tower_interrupt',
  'tower_finding',
  'tower_review',
  'tower_verify',
  'tower_merge',
  'tower_rebase',
  'tower_recover',
  'tower_teardown',
  'tower_test',
  'tower_batch',
  'tower_resource',
  'tower_import',
  'tower_wait',
])

/**
 * Every retired direct-tool identifier: the older folded names from the
 * registry's `LEGACY_TOOL_REPLACEMENTS` plus the direct tools removed by the
 * 3.0 facade. Live `tower_script` / `tower_mode` / `tower_reload` are absent.
 */
export const RETIRED_TOOL_NAMES = Object.freeze(
  [...new Set([...Object.keys(LEGACY_TOOL_REPLACEMENTS), ...REMOVED_DIRECT_TOOLS_30])].sort((left, right) =>
    right.length === left.length ? (left < right ? -1 : left > right ? 1 : 0) : right.length - left.length,
  ),
)

const RETIRED_PATTERN = new RegExp(`\\b(?:${RETIRED_TOOL_NAMES.join('|')})\\b`, 'g')

/** Retired tool ids in `text`, unique and in first-occurrence order. */
export function retiredToolNamesIn(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const names = []
  for (const match of text.matchAll(RETIRED_PATTERN)) {
    if (!names.includes(match[0])) names.push(match[0])
  }
  return names
}

/**
 * Extract every string and template literal static segment from JavaScript
 * source, ignoring comments. Template expression interiors are scanned too, so
 * a retired name in a conditional action string cannot hide. Returns
 * `{ value, offset }` where `offset` is the literal's start in `source`.
 * This is intentionally a small JavaScript lexer, not a parser: doctor modules
 * use plain literals and templates, not regex literals containing quotes.
 * @param {string} source
 * @returns {Array<{ value: string, offset: number }>}
 */
export function stringLiteralTokens(source) {
  const tokens = []
  const n = source.length

  const skipNestedLiteral = (start, quote) => {
    let j = start
    while (j < n) {
      const char = source[j]
      if (char === '\\') {
        j += 2
        continue
      }
      if (char === quote) return j + 1
      j += 1
    }
    return n
  }

  const skipTemplateExpression = (start) => {
    let depth = 1
    let j = start
    while (j < n) {
      const char = source[j]
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) return j + 1
      } else if (char === "'" || char === '"' || char === '`') {
        j = skipNestedLiteral(j + 1, char)
        continue
      } else if (char === '/' && source[j + 1] === '/') {
        const end = source.indexOf('\n', j)
        j = end === -1 ? n : end
        continue
      } else if (char === '/' && source[j + 1] === '*') {
        const end = source.indexOf('*/', j + 2)
        j = end === -1 ? n : end + 2
        continue
      }
      j += 1
    }
    return n
  }

  const scan = (from, to) => {
    let i = from
    while (i < to) {
      const char = source[i]
      if (char === '\n' || char === '\r' || char === ' ' || char === '\t') {
        i += 1
        continue
      }
      if (char === '/' && source[i + 1] === '/') {
        let end = source.indexOf('\n', i)
        if (end === -1 || end > to) end = to
        i = end
        continue
      }
      if (char === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        const stop = end === -1 || end + 2 > to ? to : end + 2
        i = stop
        continue
      }
      if (char === "'" || char === '"') {
        const offset = i
        let value = ''
        let j = i + 1
        while (j < to) {
          const next = source[j]
          if (next === '\\') {
            value += source[j + 1] ?? ''
            j += 2
            continue
          }
          if (next === char) {
            j += 1
            break
          }
          value += next
          j += 1
        }
        tokens.push({ value, offset })
        i = j
        continue
      }
      if (char === '`') {
        const offset = i
        let value = ''
        let j = i + 1
        while (j < to) {
          const next = source[j]
          if (next === '\\') {
            value += source[j + 1] ?? ''
            j += 2
            continue
          }
          if (next === '`') {
            j += 1
            break
          }
          if (next === '$' && source[j + 1] === '{') {
            const end = skipTemplateExpression(j + 2)
            scan(j + 2, Math.max(j + 2, end - 1))
            j = end
            continue
          }
          value += next
          j += 1
        }
        tokens.push({ value, offset })
        i = j
        continue
      }
      if (/[A-Za-z_$]/.test(char)) {
        let j = i + 1
        while (j < to && /[A-Za-z0-9_$]/.test(source[j])) j += 1
        i = j
        continue
      }
      if (/[0-9]/.test(char)) {
        let j = i + 1
        while (j < to && /[0-9a-fx._]/i.test(source[j])) j += 1
        i = j
        continue
      }
      i += 1
    }
  }

  scan(0, n)
  return tokens
}

/**
 * @param {string} relative repository-relative file label
 * @param {string} source module source
 * @returns {Array<{ file: string, line: number, name: string, excerpt: string }>}
 */
export function doctorGuidanceSourceFindings(relative, source) {
  const lineStarts = [0]
  for (let index = 0; index < source.length; index += 1) {
    if (source[index] === '\n') lineStarts.push(index + 1)
  }
  const lineOf = (offset) => {
    let low = 0
    let high = lineStarts.length - 1
    while (low < high) {
      const mid = Math.ceil((low + high) / 2)
      if (lineStarts[mid] <= offset) low = mid
      else high = mid - 1
    }
    return low + 1
  }
  const findings = []
  for (const token of stringLiteralTokens(source)) {
    for (const name of retiredToolNamesIn(token.value)) {
      findings.push({
        file: relative,
        line: lineOf(token.offset),
        name,
        excerpt: token.value.slice(0, 160),
      })
    }
  }
  return findings
}

/**
 * Sweep every `host/doctor*.js` module for operator-facing strings that name a
 * retired direct tool. `root` defaults to this repository checkout.
 * @param {string} [root]
 * @returns {Array<{ file: string, line: number, name: string, excerpt: string }>}
 */
export function doctorGuidanceFindings(root = packageRoot) {
  const hostDir = path.join(root, 'host')
  const files = fs
    .readdirSync(hostDir)
    .filter((name) => /^doctor.*\.js$/.test(name))
    .sort()
  const findings = []
  for (const name of files) {
    const relative = `host/${name}`
    const source = fs.readFileSync(path.join(hostDir, name), 'utf8')
    findings.push(...doctorGuidanceSourceFindings(relative, source))
  }
  return findings
}

/** Human-readable findings for CI or ad-hoc guard output. */
export function doctorGuidanceProblems(root = packageRoot) {
  return doctorGuidanceFindings(root).map(
    (finding) =>
      `${finding.file}:${finding.line} operator guidance names retired tool "${finding.name}"; use tower_script with the tower.* facade instead`,
  )
}
