// #390: detect and clean legacy separate Tower UI profile remnants.
//
// 3.0.0 merged the Web UI into the root `dsh-tower` package (#276). A profile
// upgraded from 2.x can still carry the retired `dsh-tower-ui`/`tower-ui`
// entries: a dependency in package.json, an entry in `dsh.profile.bundles`,
// and/or a row in the profile's `cordis.patch.yml`. While those remain, the
// root client deliberately suppresses duplicate UI registration for the one
// minor 3.0.x compatibility window. The explicit upgrade
// (scripts/upgrade-profile.mjs) uses this module to remove them safely with
// backups, or to report an unmissable pending-migration warning when an entry
// shape cannot be edited exactly.
//
// Everything here is pure except the small stale-package helpers, which only
// stat/rename under `<profile>/node_modules`. Nothing touches the running Host.
import fs from 'node:fs'
import path from 'node:path'

export const LEGACY_UI_NAMES = Object.freeze(['dsh-tower-ui', 'tower-ui'])
const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies']

/** A retired separate-UI package name (the dependency and bundle-list spelling). */
export function isLegacyUiName(value) {
  return typeof value === 'string' && LEGACY_UI_NAMES.includes(value)
}

/** A retired loader row id/name/name prefix (`tower-ui` or `dsh-tower-ui[\/...]`). */
export function isLegacyUiRowValue(value) {
  if (typeof value !== 'string') return false
  const trimmed = value.trim()
  return (
    isLegacyUiName(trimmed) ||
    trimmed.startsWith('dsh-tower-ui/') ||
    trimmed.startsWith('tower-ui/')
  )
}

/** What legacy separate-UI entries package.json still lists. */
export function scanLegacyManifest(data) {
  const dependencies = []
  for (const section of DEPENDENCY_SECTIONS) {
    const map = data !== null && typeof data === 'object' ? data[section] : null
    if (map === null || typeof map !== 'object' || Array.isArray(map)) continue
    for (const name of LEGACY_UI_NAMES) {
      if (Object.prototype.hasOwnProperty.call(map, name)) {
        dependencies.push({ section, name, spec: map[name] })
      }
    }
  }
  const bundles = []
  const list = data?.dsh?.profile?.bundles
  if (Array.isArray(list)) {
    list.forEach((name, index) => {
      if (isLegacyUiName(name)) bundles.push({ index, name })
    })
  }
  return { dependencies, bundles, total: dependencies.length + bundles.length }
}

/** Remove legacy dependencies and bundle selections from parsed package data. */
export function stripLegacyManifest(data) {
  const removed = []
  for (const entry of scanLegacyManifest(data).dependencies) {
    delete data[entry.section][entry.name]
    removed.push({ kind: 'dependency', section: entry.section, name: entry.name, spec: entry.spec })
  }
  const bundles = data?.dsh?.profile?.bundles
  if (Array.isArray(bundles)) {
    const kept = []
    for (const name of bundles) {
      if (isLegacyUiName(name)) removed.push({ kind: 'bundle', name })
      else kept.push(name)
    }
    if (kept.length !== bundles.length) data.dsh.profile.bundles = kept
  }
  return removed
}

/** JSON text with the original indentation, line endings and final newline. */
export function serializeManifest(data, originalText) {
  const eol = originalText.includes('\r\n') ? '\r\n' : '\n'
  const indentMatch = /\r?\n([ \t]+)"/.exec(originalText)
  const indent = indentMatch ? indentMatch[1] : '  '
  let text = JSON.stringify(data, null, indent)
  if (eol !== '\r\n') return /\r?\n$/.test(originalText) ? text + eol : text
  text = text.replace(/\n/g, eol)
  return /\r?\n$/.test(originalText) ? text + eol : text
}

const LIST_ITEM = /^(\s*)-(?:[ \t]+(.*))?$/
const MAPPING_KEY = /^([A-Za-z0-9_.-]+)[ \t]*:[ \t]*(.*)$/

function leading(line) {
  const match = /^[ \t]*/.exec(line)
  return match ? match[0].length : 0
}

function isBlank(line) {
  return line.trim() === ''
}

function isComment(line) {
  return /^\s*#/.test(line)
}

function splitInlineComment(text) {
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '#' && (index === 0 || /[ \t]/.test(text[index - 1]))) return text.slice(0, index)
  }
  return text
}

function parseScalar(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return ''
  if (text[0] === '"' || text[0] === "'") {
    const quote = text[0]
    let value = ''
    let index = 1
    while (index < text.length) {
      const character = text[index]
      if (quote === '"' && character === '\\' && index + 1 < text.length) {
        value += text[index + 1]
        index += 2
        continue
      }
      if (character === quote) {
        if (quote === "'" && text[index + 1] === "'") {
          value += "'"
          index += 2
          continue
        }
        return value
      }
      value += character
      index += 1
    }
    return value
  }
  text = splitInlineComment(text).trim()
  return text
}

function itemEnd(lines, start) {
  const indent = leading(lines[start])
  let last = start
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (isBlank(line) || isComment(line)) continue
    if (leading(line) <= indent) break
    last = index
  }
  return last
}

function parseItems(lines) {
  const items = []
  for (let start = 0; start < lines.length; start += 1) {
    const line = lines[start]
    if (isComment(line)) continue
    const match = LIST_ITEM.exec(line)
    if (!match) continue
    const indent = match[1].length
    const rest = match[2] ?? ''
    const end = itemEnd(lines, start)
    const keys = []
    let keyIndent = null
    const first = MAPPING_KEY.exec(rest)
    if (first) {
      keyIndent = line.length - rest.length
      keys.push({ line: start, indent: keyIndent, key: first[1], raw: first[2] })
    } else if (rest.trim() === '') {
      for (let index = start + 1; index <= end; index += 1) {
        const candidate = lines[index]
        if (isBlank(candidate) || isComment(candidate)) continue
        if (leading(candidate) > indent && !/^\s*-/.test(candidate)) {
          const keyMatch = MAPPING_KEY.exec(candidate.slice(leading(candidate)))
          if (keyMatch) keyIndent = leading(candidate)
        }
        break
      }
    }
    if (keyIndent !== null) {
      for (let index = start + 1; index <= end; index += 1) {
        const candidate = lines[index]
        if (isBlank(candidate) || isComment(candidate)) continue
        if (leading(candidate) !== keyIndent || /^\s*-/.test(candidate)) continue
        const keyMatch = MAPPING_KEY.exec(candidate.slice(keyIndent))
        if (keyMatch) keys.push({ line: index, indent: keyIndent, key: keyMatch[1], raw: keyMatch[2] })
      }
    }
    const values = {}
    for (const key of keys) {
      if (!(key.key in values)) values[key.key] = parseScalar(key.raw)
    }
    const id = typeof values.id === 'string' ? values.id : undefined
    const name = typeof values.name === 'string' ? values.name : undefined
    items.push({
      start,
      end,
      indent,
      keys,
      id,
      name,
      legacy: isLegacyUiRowValue(id) || isLegacyUiRowValue(name),
      parent: null,
    })
  }
  for (const item of items) {
    let parent = null
    for (const candidate of items) {
      if (candidate === item) continue
      if (candidate.start >= item.start || candidate.end < item.end) continue
      if (candidate.indent >= item.indent) continue
      if (parent === null || candidate.indent > parent.indent) parent = candidate
    }
    item.parent = parent
  }
  return items
}

function legacyReferencePattern(value) {
  return (
    value === 'dsh-tower-ui' ||
    value === 'tower-ui' ||
    value.startsWith('dsh-tower-ui/') ||
    value.startsWith('tower-ui/')
  )
}

function lineReferencesLegacy(line) {
  const text = splitInlineComment(line)
  const matches = text.matchAll(/[A-Za-z0-9_.-]+/g)
  for (const match of matches) {
    if (legacyReferencePattern(match[0])) return true
  }
  return false
}

function rowLabel(item) {
  const id = item.id ?? '?'
  const name = item.name ?? '?'
  return `${id} (${name})`
}

/**
 * Inspect a profile `cordis.patch.yml` for legacy separate-UI loader rows.
 * Returns the exact cleaned text for the safe shapes; otherwise reports the
 * unrecognized references as pending with the offending line numbers.
 *
 * @param {string} text
 */
export function inspectLegacyPatch(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const items = parseItems(lines)
  const legacyItems = items.filter((item) => item.legacy)
  const legacyLines = new Set()
  for (const item of legacyItems) {
    for (let index = item.start; index <= item.end; index += 1) legacyLines.add(index)
  }
  const pending = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (legacyLines.has(index)) continue
    if (isBlank(line) || isComment(line)) continue
    if (lineReferencesLegacy(line)) {
      pending.push({ line: index + 1, text: line.trim(), reason: 'not a simple removable loader row' })
    }
  }
  const rows = legacyItems.map((item) => ({
    line: item.start + 1,
    endLine: item.end + 1,
    id: item.id ?? null,
    name: item.name ?? null,
    label: rowLabel(item),
  }))
  if (pending.length > 0) {
    return {
      original: text,
      text,
      changed: false,
      legacyRows: rows,
      removed: [],
      pending,
    }
  }
  if (legacyItems.length === 0) {
    return {
      original: text,
      text,
      changed: false,
      legacyRows: [],
      removed: [],
      pending: [],
    }
  }

  const removedLines = new Set()
  for (const item of legacyItems) {
    for (let index = item.start; index <= item.end; index += 1) removedLines.add(index)
  }
  // Prune now-empty containers/keys on the ancestor chain (e.g. a
  // `- insert:` wrapper whose only row was the legacy row, or a group row's
  // `config:` key whose only child was the legacy row).
  let changed = true
  while (changed) {
    changed = false
    for (const item of items) {
      if (item.legacy) continue
      let containsRemoved = false
      for (let index = item.start + 1; index <= item.end; index += 1) {
        if (removedLines.has(index)) {
          containsRemoved = true
          break
        }
      }
      if (!containsRemoved) continue
      const content = []
      for (let index = item.start; index <= item.end; index += 1) {
        const line = lines[index]
        if (isBlank(line) || isComment(line)) continue
        content.push(index)
      }
      const remaining = content.filter((index) => !removedLines.has(index))
      if (remaining.length === 0) {
        const pureContainer = item.keys.every((key) => key.raw.trim() === '' && ['insert', 'config', 'plugins'].includes(key.key))
        if (pureContainer) {
          const next = new Set(removedLines)
          for (let index = item.start; index <= item.end; index += 1) next.add(index)
          if (next.size !== removedLines.size) {
            for (const index of next) removedLines.add(index)
            changed = true
          }
        }
        continue
      }
      const remainingSet = new Set(remaining)
      for (const key of item.keys) {
        if (!['insert', 'config', 'plugins'].includes(key.key) || key.raw.trim() !== '') continue
        const childLines = []
        for (let index = key.line + 1; index <= item.end; index += 1) {
          const line = lines[index]
          if (isBlank(line) || isComment(line)) continue
          if (leading(line) <= key.indent) break
          childLines.push(index)
        }
        if (childLines.length > 0 && childLines.every((index) => !remainingSet.has(index))) {
          if (!removedLines.has(key.line)) {
            removedLines.add(key.line)
            changed = true
          }
        }
      }
    }
  }
  const cleanedText = lines.filter((_, index) => !removedLines.has(index)).join(eol)
  const verify = inspectLegacyPatch(cleanedText)
  if (verify.legacyRows.length > 0 || verify.pending.length > 0) {
    return {
      original: text,
      text,
      changed: false,
      legacyRows: rows,
      removed: [],
      pending: [
        {
          line: null,
          text: 'cordis.patch.yml',
          reason: 'the legacy row could not be removed without leaving another legacy reference',
        },
      ],
    }
  }
  return {
    original: text,
    text: cleanedText,
    changed: cleanedText !== text,
    legacyRows: rows,
    removed: rows.map((row) => ({ ...row })),
    pending: [],
  }
}

/** Stale installed legacy packages under `<profile>/node_modules`. */
export function findStaleLegacyPackages(directory) {
  const found = []
  for (const name of LEGACY_UI_NAMES) {
    const target = path.join(directory, 'node_modules', name)
    try {
      fs.lstatSync(target)
      found.push({ name, path: target })
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
  }
  return found
}

/** Move a stale legacy package directory aside to a `.bak-<version>` sibling. */
export function moveStaleLegacyPackage(entry, version) {
  let target = `${entry.path}.bak-${version}`
  let suffix = 2
  const exists = (file) => {
    try {
      fs.lstatSync(file)
      return true
    } catch (error) {
      if (error?.code === 'ENOENT') return false
      throw error
    }
  }
  while (exists(target)) {
    target = `${entry.path}.bak-${version}-${suffix}`
    suffix += 1
  }
  fs.renameSync(entry.path, target)
  if (exists(entry.path)) throw new Error(`legacy package ${entry.path} is still present after moving it to ${target}`)
  return target
}
