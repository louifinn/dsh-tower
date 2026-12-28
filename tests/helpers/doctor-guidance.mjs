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
import { FACADE_METHOD_NAMES } from '../../domain/facade/acl.js'
import { validateFacadeInput } from '../../domain/facade/input.js'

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

/** Registered direct model-facing tools on the 3.0 surface. */
export const LIVE_DIRECT_TOOL_NAMES = Object.freeze(['tower_script', 'tower_mode', 'tower_reload'])

// Non-`host/doctor*.js` modules that also render doctor rows. Their guidance
// is either the whole file or the named row-producing functions, so internal
// handler identifiers such as cancellation `tool: 'tower_interrupt'` fields
// are not mistaken for operator-facing advice. Every string literal inside
// the listed guidance scope is checked; there is no retired-name allowance.
export const DOCTOR_GUIDANCE_CONTRIBUTORS = Object.freeze([
  Object.freeze({ file: 'tools/views/doctor.js' }),
  Object.freeze({ file: 'host/tool-observers.js', functions: Object.freeze(['catalogObservationCheck', 'observationTickCheck']) }),
  Object.freeze({ file: 'domain/integration/liveness.js', functions: Object.freeze(['rosterDoctorFacts']) }),
  Object.freeze({ file: 'host/compatibility.js' }),
  Object.freeze({ file: 'host/ralph-stance.js' }),
  Object.freeze({ file: 'host/inspect-budget.js' }),
  Object.freeze({ file: 'host/tool-masks.js' }),
  Object.freeze({ file: 'domain/forge/doctor.js' }),
])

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
 * Skip one string or template literal starting at its opening quote, honouring
 * escapes and template `${...}` expressions. Used only for locating function
 * bodies so comments/strings cannot confuse brace matching.
 */
function skipLiteralAt(source, start, quote) {
  const n = source.length
  let j = start + 1
  while (j < n) {
    const char = source[j]
    if (char === '\\') {
      j += 2
      continue
    }
    if (char === quote) return j + 1
    if (quote === '`' && char === '$' && source[j + 1] === '{') {
      j = skipTemplateExpressionAt(source, j + 2)
      continue
    }
    j += 1
  }
  return n
}

/** Skip a template `${...}` expression, returning the index after its `}`. */
function skipTemplateExpressionAt(source, start) {
  const n = source.length
  let depth = 1
  let j = start
  while (j < n) {
    const char = source[j]
    if (char === "'" || char === '"' || char === '`') {
      j = skipLiteralAt(source, j, char)
      continue
    }
    if (char === '/' && source[j + 1] === '/') {
      const end = source.indexOf('\n', j)
      j = end === -1 ? n : end
      continue
    }
    if (char === '/' && source[j + 1] === '*') {
      const end = source.indexOf('*/', j + 2)
      j = end === -1 ? n : end + 2
      continue
    }
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) return j + 1
    }
    j += 1
  }
  return n
}

/**
 * Locate the source range of each named function declaration, including its
 * body. Throws when a listed guidance function is missing or unterminated so a
 * renamed/removed function cannot silently escape the guard.
 * @param {string} source
 * @param {string[]} names
 * @returns {Array<[number, number]>}
 */
export function guidanceFunctionRanges(source, names) {
  const wanted = new Set(names)
  const ranges = []
  const declaration = /(?:^|\n)[ \t]*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/g
  for (const match of source.matchAll(declaration)) {
    const name = match[1]
    if (!wanted.has(name)) continue
    const start = match.index + (match[0][0] === '\n' ? 1 : 0)
    let i = match.index + match[0].length
    let parens = 1
    while (i < source.length && parens > 0) {
      const char = source[i]
      if (char === "'" || char === '"' || char === '`') {
        i = skipLiteralAt(source, i, char)
        continue
      }
      if (char === '/' && source[i + 1] === '/') {
        const end = source.indexOf('\n', i)
        i = end === -1 ? source.length : end
        continue
      }
      if (char === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        i = end === -1 ? source.length : end + 2
        continue
      }
      if (char === '(') parens += 1
      else if (char === ')') parens -= 1
      i += 1
    }
    if (parens !== 0) throw new Error(`guidance function "${name}" has an unterminated parameter list`)
    while (i < source.length && source[i] !== '{') {
      if (source[i] === '/' && source[i + 1] === '/') {
        const end = source.indexOf('\n', i)
        i = end === -1 ? source.length : end
        continue
      }
      if (source[i] === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        i = end === -1 ? source.length : end + 2
        continue
      }
      i += 1
    }
    if (source[i] !== '{') throw new Error(`guidance function "${name}" has no body`)
    let depth = 0
    let closedAt = -1
    while (i < source.length) {
      const char = source[i]
      if (char === "'" || char === '"' || char === '`') {
        i = skipLiteralAt(source, i, char)
        continue
      }
      if (char === '/' && source[i + 1] === '/') {
        const end = source.indexOf('\n', i)
        i = end === -1 ? source.length : end
        continue
      }
      if (char === '/' && source[i + 1] === '*') {
        const end = source.indexOf('*/', i + 2)
        i = end === -1 ? source.length : end + 2
        continue
      }
      if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          closedAt = i + 1
          break
        }
      }
      i += 1
    }
    if (closedAt === -1) throw new Error(`guidance function "${name}" has an unterminated body`)
    ranges.push([start, closedAt])
    wanted.delete(name)
  }
  if (wanted.size > 0) {
    throw new Error(`doctor guidance function(s) not found: ${[...wanted].join(', ')}`)
  }
  return ranges.sort((left, right) => left[0] - right[0])
}

/** Blank everything outside the function ranges while preserving newlines. */
function maskOutsideRanges(source, ranges) {
  const blank = (text) => text.replace(/[^\r\n]/g, ' ')
  let out = ''
  let cursor = 0
  for (const [start, end] of ranges) {
    out += blank(source.slice(cursor, start))
    out += source.slice(start, end)
    cursor = end
  }
  return out + blank(source.slice(cursor))
}

/**
 * @param {string} relative repository-relative file label
 * @param {string} source module source
 * @param {{ functions?: readonly string[] }} [options] when set, only string
 *        literals inside those named guidance-producing functions are scanned
 * @returns {Array<{ file: string, line: number, name: string, excerpt: string }>}
 */
export function doctorGuidanceSourceFindings(relative, source, options = {}) {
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
  const scanned =
    Array.isArray(options.functions) && options.functions.length > 0
      ? maskOutsideRanges(source, guidanceFunctionRanges(source, options.functions))
      : source
  const findings = []
  for (const token of stringLiteralTokens(scanned)) {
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

/** Split comma-separated top-level object-literal arguments without cutting inside strings. */
function splitTopLevelArguments(inner) {
  const parts = []
  let current = ''
  let quote = null
  let escaped = false
  for (const char of inner) {
    if (quote !== null) {
      current += char
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      current += char
      continue
    }
    if (char === ',') {
      parts.push(current)
      current = ''
      continue
    }
    current += char
  }
  if (quote !== null) return null
  parts.push(current)
  return parts
}

/** Parse the simple object literal used by replacement guidance arguments. */
function parseReplacementArguments(text) {
  const trimmed = text.trim()
  if (trimmed.length < 2 || trimmed[0] !== '{' || trimmed[trimmed.length - 1] !== '}') {
    return { error: 'arguments must be a plain object literal' }
  }
  const inner = trimmed.slice(1, -1).trim()
  if (inner === '') return { value: {} }
  const parts = splitTopLevelArguments(inner)
  if (parts === null) return { error: 'unterminated quoted argument value' }
  const pair = /^(?:"([A-Za-z][A-Za-z0-9]*)"|'([A-Za-z][A-Za-z0-9]*)'|([A-Za-z][A-Za-z0-9]*))\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|true|false|null|-?\d+(?:\.\d+)?)$/
  const value = {}
  for (const rawPart of parts) {
    const part = rawPart.trim()
    const match = pair.exec(part)
    if (!match) return { error: `unsupported argument expression ${JSON.stringify(part)}` }
    const key = match[1] ?? match[2] ?? match[3]
    if (Object.hasOwn(value, key)) return { error: `duplicate argument "${key}"` }
    const token = match[4]
    if (token.startsWith('"')) {
      try {
        value[key] = JSON.parse(token)
      } catch {
        return { error: `invalid string argument for "${key}"` }
      }
    } else if (token.startsWith("'")) {
      value[key] = token.slice(1, -1).replace(/\\(.)/g, '$1')
    } else if (token === 'true') value[key] = true
    else if (token === 'false') value[key] = false
    else if (token === 'null') value[key] = null
    else value[key] = Number(token)
  }
  return { value }
}

/**
 * Validate the replacement-guidance values of `LEGACY_TOOL_REPLACEMENTS`.
 *
 * Each value must be a registered direct 3.0 tool (`tower_mode` / optional
 * `tower_reload`) or exactly `tower_script tower.<method>({...})` where the
 * method exists in the live facade ACL and the parsed argument object passes
 * the real strict `validateFacadeInput` validator. No value may name a retired
 * direct tool identifier, and no bare `tower_script` without a real call is
 * accepted. Returns human-readable problems (empty when the mapping is clean)
 * so a tampered or regressed mapping turns the deterministic guard red.
 * @param {Record<string, string>} entries
 * @param {{ liveDirectTools?: readonly string[], facadeMethods?: readonly string[], validateInput?: (method: string, input: unknown) => unknown }} [options]
 * @returns {string[]}
 */
export function legacyReplacementProblems(entries, options = {}) {
  const liveDirectTools = new Set(options.liveDirectTools ?? LIVE_DIRECT_TOOL_NAMES)
  const facadeMethods = options.facadeMethods ?? FACADE_METHOD_NAMES
  const validateInput = options.validateInput ?? validateFacadeInput
  const problems = []
  if (entries === null || typeof entries !== 'object' || Array.isArray(entries)) {
    return ['LEGACY_TOOL_REPLACEMENTS must be a plain mapping object']
  }
  for (const [retired, replacement] of Object.entries(entries)) {
    const where = `LEGACY_TOOL_REPLACEMENTS.${retired}`
    if (!RETIRED_TOOL_NAMES.includes(retired)) {
      problems.push(`${where}: key is not a retired direct tool name`)
    }
    if (typeof replacement !== 'string' || replacement.trim().length === 0) {
      problems.push(`${where}: replacement must be a non-empty string`)
      continue
    }
    if (replacement !== replacement.trim()) {
      problems.push(`${where}: replacement must not have surrounding whitespace`)
    }
    for (const name of retiredToolNamesIn(replacement)) {
      problems.push(`${where}: replacement ${JSON.stringify(replacement)} names retired tool "${name}" as guidance`)
    }
    // A bare registered direct tool is a valid replacement. A bare
    // `tower_script` is not: every facade replacement must include its call.
    if (liveDirectTools.has(replacement) && replacement !== 'tower_script') continue
    const call = /^tower_script tower\.([a-z][a-z0-9]*\.[A-Za-z][A-Za-z0-9]*)\((.*)\)$/.exec(replacement)
    if (!call) {
      problems.push(
        `${where}: ${JSON.stringify(replacement)} must be a registered direct tool (tower_mode/tower_reload) or "tower_script tower.<method>({...})"`,
      )
      continue
    }
    const method = call[1]
    if (!facadeMethods.includes(method)) {
      problems.push(`${where}: facade method "${method}" is not in the live FACADE_METHOD_NAMES`)
      continue
    }
    const parsed = parseReplacementArguments(call[2])
    if (parsed.error) {
      problems.push(`${where}: ${method} argument object is not a documented callable example (${parsed.error})`)
      continue
    }
    try {
      validateInput(method, parsed.value)
    } catch (error) {
      problems.push(`${where}: ${method} arguments fail the real facade validator: ${String(error?.message ?? error)}`)
    }
  }
  return problems
}

/**
 * Every doctor guidance source reachable from the doctor entries: all
 * `host/doctor*.js` modules plus the contributor modules whose row actions are
 * rendered into the doctor report.
 * @param {string} [root]
 * @returns {Array<{ file: string, functions?: readonly string[] }>}
 */
export function doctorGuidanceSourceFiles(root = packageRoot) {
  const hostDir = path.join(root, 'host')
  const sources = fs
    .readdirSync(hostDir)
    .filter((name) => /^doctor.*\.js$/.test(name))
    .sort()
    .map((name) => ({ file: `host/${name}` }))
  for (const contributor of DOCTOR_GUIDANCE_CONTRIBUTORS) {
    if (fs.existsSync(path.join(root, contributor.file))) sources.push(contributor)
  }
  return sources
}

/**
 * Zero-tolerance sweep of every reachable doctor guidance source for
 * operator-facing strings that name a retired direct tool. `root` defaults to
 * this repository checkout.
 * @param {string} [root]
 * @returns {Array<{ file: string, line: number, name: string, excerpt: string }>}
 */
export function doctorGuidanceFindings(root = packageRoot) {
  const findings = []
  for (const source of doctorGuidanceSourceFiles(root)) {
    const text = fs.readFileSync(path.join(root, source.file), 'utf8')
    findings.push(...doctorGuidanceSourceFindings(source.file, text, { functions: source.functions }))
  }
  // Imported legacy replacement values are rendered doctor guidance too
  // (deprecated-tool-names row, docs-check suggestions and components copy).
  const profilesFile = path.join(root, 'host/tool-profiles.js')
  if (fs.existsSync(profilesFile)) {
    const lines = fs.readFileSync(profilesFile, 'utf8').split(/\r?\n/)
    const mappingLine = Math.max(1, lines.findIndex((line) => line.includes('LEGACY_TOOL_REPLACEMENTS = Object.freeze')) + 1)
    for (const problem of legacyReplacementProblems(LEGACY_TOOL_REPLACEMENTS)) {
      findings.push({
        file: 'host/tool-profiles.js',
        line: mappingLine,
        name: 'legacy-replacement-guidance',
        excerpt: problem.slice(0, 160),
      })
    }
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
