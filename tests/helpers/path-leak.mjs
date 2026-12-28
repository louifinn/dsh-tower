// #421: shared platform-independent diagnostic leak oracle.
//
// The oracle consumes a parsed object and inspects every string leaf. It never
// checks JSON.stringify(output) text: serialization doubles Windows backslashes
// (`C:\Temp\x` becomes `C:\\Temp\\x`), which makes raw substring checks vacuous
// for Windows paths, while a structural "drop every path/root key" pass hides
// diagnostic values that merely use those key names. Here a caller names the
// exact documented path-field locators; absolute paths are legitimate there
// and nowhere else, on every host platform and for every path spelling
// (Windows drive backslash, Windows drive forward slash, UNC, POSIX).
import { AssertionError } from 'node:assert'

const WINDOWS_DRIVE_ABSOLUTE = /(?<![A-Za-z0-9+.-])[A-Za-z]:(?:\\|\/)[^\s"'`<>|]*/g
const WINDOWS_UNC_ABSOLUTE = /(?<![A-Za-z0-9_])\\\\[A-Za-z0-9._$-]+\\[^\s"'`<>|]+/g
const POSIX_ABSOLUTE = new RegExp('(?<![A-Za-z0-9_:+./-])\\/(?![/*])[^\\s"\'`<>|]+', 'g')

/** Raw child-process failure shapes that normalized diagnostics must never copy. */
export const RAW_CHILD_PROCESS_ERROR_PATTERNS = Object.freeze([
  Object.freeze({ rule: 'spawn-error', pattern: /\bspawn\s+\S+\s+(?:ENOENT|EACCES|EPERM|ETIMEDOUT)\b/ }),
  Object.freeze({ rule: 'errno-code', pattern: /\b(?:ENOENT|EACCES|EPERM|ETIMEDOUT|ENOTEMPTY)\b/ }),
  Object.freeze({ rule: 'git-fatal', pattern: /\bfatal:/ }),
  Object.freeze({ rule: 'command-failed', pattern: /\bCommand failed:/ }),
])

/**
 * Find absolute path tokens inside one parsed string leaf. Works identically
 * for the host OS and for foreign path spellings: a Windows backslash path is
 * visible inside a POSIX test and a POSIX path is visible inside a Windows test.
 * @param {string} text
 * @returns {Array<{ flavor: 'windows-drive' | 'windows-unc' | 'posix', match: string, index: number }>}
 */
export function absolutePathMatches(text) {
  if (typeof text !== 'string' || text.length === 0) return []
  const found = []
  for (const [flavor, pattern] of [
    ['windows-drive', WINDOWS_DRIVE_ABSOLUTE],
    ['windows-unc', WINDOWS_UNC_ABSOLUTE],
    ['posix', POSIX_ABSOLUTE],
  ]) {
    pattern.lastIndex = 0
    for (const match of text.matchAll(pattern)) {
      found.push({ flavor, match: match[0], index: match.index ?? 0 })
    }
  }
  found.sort((left, right) => left.index - right.index || right.match.length - left.match.length)
  // A contained token of another flavor is part of the longer absolute path.
  const kept = []
  for (const token of found) {
    if (kept.some((entry) => token.index >= entry.index && token.index + token.match.length <= entry.index + entry.match.length)) continue
    kept.push(token)
  }
  return kept
}

/**
 * Walk a parsed JSON-like value and yield every string leaf with a stable
 * structural locator: `advisory.root`, `advisory.items[].path`,
 * `plan.decisions[].reason`. Arrays use `[]` rather than indices so one
 * documented field pattern covers every element.
 * @param {unknown} value
 * @returns {Array<{ locator: string, value: string }>}
 */
export function stringLeaves(value) {
  const leaves = []
  const active = new Set()
  const walk = (node, locator) => {
    if (typeof node === 'string') {
      leaves.push({ locator: locator || '$', value: node })
      return
    }
    if (node === null || typeof node !== 'object') return
    if (active.has(node)) return
    active.add(node)
    if (Array.isArray(node)) {
      const childLocator = locator ? `${locator}[]` : '[]'
      for (const entry of node) walk(entry, childLocator)
    } else {
      for (const [key, entry] of Object.entries(node)) {
        walk(entry, locator ? `${locator}.${key}` : key)
      }
    }
    active.delete(node)
  }
  walk(value, '')
  return leaves
}

/**
 * Absolute paths are legitimate only in the caller's documented structural
 * path fields. Every other string leaf (reason, detail, message, error,
 * advisories, arbitrary nested diagnostics) must not contain one.
 * @param {unknown} value parsed object, never serialized text
 * @param {{ allowedPathFields?: readonly string[] }} [options]
 * @returns {Array<{ kind: 'absolute-path', flavor: string, locator: string, value: string, match: string, index: number }>}
 */
export function findAbsolutePathLeaks(value, options = {}) {
  const allowedPathFields = new Set(options.allowedPathFields ?? [])
  const leaks = []
  for (const leaf of stringLeaves(value)) {
    if (allowedPathFields.has(leaf.locator)) continue
    for (const token of absolutePathMatches(leaf.value)) {
      leaks.push({
        kind: 'absolute-path',
        flavor: token.flavor,
        locator: leaf.locator,
        value: leaf.value,
        match: token.match,
        index: token.index,
      })
    }
  }
  return leaks
}

/** @param {unknown} rawErrors @returns {string[]} */
function rawErrorFragments(rawErrors) {
  const fragments = []
  const add = (text) => {
    if (typeof text !== 'string') return
    const trimmed = text.trim()
    if (trimmed.length > 0 && !fragments.includes(trimmed)) fragments.push(trimmed)
  }
  if (rawErrors === null || rawErrors === undefined) return fragments
  for (const entry of Array.isArray(rawErrors) ? rawErrors : [rawErrors]) {
    if (typeof entry === 'string') {
      add(entry)
      continue
    }
    if (!entry || typeof entry !== 'object') continue
    for (const key of ['message', 'stderr', 'stdout']) add(entry[key])
    if (typeof entry.code === 'string' && !String(entry.message ?? '').includes(entry.code)) add(entry.code)
  }
  return fragments
}

/**
 * Raw child-process/Git error text is banned across the whole parsed object,
 * including inside documented path fields: normalized diagnostics may name an
 * enum reason, never copy the thrown error or its stderr.
 * @param {unknown} value parsed object, never serialized text
 * @param {readonly (string | Error | { message?: string, code?: string, stderr?: string, stdout?: string })[]} [rawErrors]
 * @param {{ childProcessPatterns?: ReadonlyArray<{ rule: string, pattern: RegExp }> }} [options]
 * @returns {Array<{ kind: 'raw-error', source: 'supplied-error' | 'child-process', rule: string, locator: string, value: string, match: string, index: number }>}
 */
export function findRawErrorLeaks(value, rawErrors = [], options = {}) {
  const fragments = rawErrorFragments(rawErrors)
  const patterns = options.childProcessPatterns ?? RAW_CHILD_PROCESS_ERROR_PATTERNS
  const leaks = []
  for (const leaf of stringLeaves(value)) {
    const local = []
    const addLocal = (entry) => {
      const overlaps = local.some(
        (existing) =>
          entry.index >= existing.index &&
          entry.index + entry.match.length <= existing.index + existing.match.length,
      )
      if (!overlaps) local.push(entry)
    }
    for (const fragment of fragments) {
      const index = leaf.value.indexOf(fragment)
      if (index === -1) continue
      addLocal({
        kind: 'raw-error',
        source: 'supplied-error',
        rule: 'raw-error-text',
        locator: leaf.locator,
        value: leaf.value,
        match: fragment,
        index,
      })
    }
    for (const { rule, pattern } of patterns) {
      const scan = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`)
      for (const match of leaf.value.matchAll(scan)) {
        const index = match.index ?? 0
        addLocal({
          kind: 'raw-error',
          source: 'child-process',
          rule,
          locator: leaf.locator,
          value: leaf.value,
          match: match[0],
          index,
        })
      }
    }
    leaks.push(...local)
  }
  return leaks
}

/**
 * Combined oracle: raw errors anywhere plus absolute paths outside the named
 * documented path fields.
 */
export function findDiagnosticLeaks(value, options = {}) {
  return [
    ...findRawErrorLeaks(value, options.rawErrors ?? [], {
      childProcessPatterns: options.childProcessPatterns ?? RAW_CHILD_PROCESS_ERROR_PATTERNS,
    }),
    ...findAbsolutePathLeaks(value, { allowedPathFields: options.allowedPathFields ?? [] }),
  ]
}

/** @param {string} label @param {Array<Record<string, any>>} leaks */
function failOnLeaks(label, leaks) {
  if (leaks.length === 0) return
  const lines = leaks.map((leak) => {
    const detail = leak.kind === 'absolute-path' ? `${leak.flavor} path` : `raw error (${leak.source}/${leak.rule})`
    return `  - ${leak.locator}: ${detail} ${JSON.stringify(leak.match)} in ${JSON.stringify(String(leak.value).slice(0, 200))}`
  })
  throw new AssertionError({
    message: `${label}: diagnostic leak oracle found ${leaks.length} leak(s):\n${lines.join('\n')}`,
    actual: leaks,
    expected: [],
    operator: 'deepStrictEqual',
  })
}

/** Throw when a non-documented string leaf contains an absolute path. */
export function assertNoAbsolutePathLeaks(value, options = {}) {
  const { label = 'diagnostic result', ...rest } = options
  failOnLeaks(label, findAbsolutePathLeaks(value, rest))
}

/** Throw when raw error text is copied anywhere in the parsed result. */
export function assertNoRawErrorLeaks(value, rawErrors = [], options = {}) {
  const { label = 'diagnostic result', ...rest } = options
  failOnLeaks(label, findRawErrorLeaks(value, rawErrors, rest))
}

/** Throw when either class of diagnostic leak is present. */
export function assertNoDiagnosticLeaks(value, options = {}) {
  const { label = 'diagnostic result', ...rest } = options
  failOnLeaks(label, findDiagnosticLeaks(value, rest))
}
