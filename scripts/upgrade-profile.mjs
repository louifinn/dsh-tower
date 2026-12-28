#!/usr/bin/env node
// Upgrade a DSH profile's pinned dsh-tower without the running plugin manager (#298).
//
// While the Host plugin is loaded, `plugin_manager({action:"remove_bundle", target:"dsh-tower"})`
// returns `bundle-in-use` (observed on 2.9.12): the check reads the live loader, and
// the `tower-host` row it means is loaded from the profile patch, so it is neither
// in the plugin list nor addressable (`set_plugin tower-host` -> unknown-plugin,
// `include:tower-host` -> unaddressable). Editing the overlay row does not clear it
// either. The installed DSH 0.3.0-rc.2 `removeBundle` still throws `bundle-in-use`
// while a contributed row still has a live loader entry. `install_bundle` then
// refuses the release as `already-installed`.
//
// This script upgrades; it does not uninstall. To uninstall, quit DSH and run
// `dsh plugin --profile <dir> remove dsh-tower` through the CLI (verified live with
// the bundled DSH 0.3.0-rc.2 CLI on throwaway profiles, #304): the CLI removes the
// dependency, `node_modules/dsh-tower` and the `dsh.profile.bundles` selection with
// pnpm, leaving any stale `minimumReleaseAgeExclude` entry in place.
//
// What works — and what this script automates — is the profile edit itself:
// pin the dependency in <profile>/package.json, add the release to that package's
// `minimumReleaseAgeExclude` entry in <profile>/pnpm-workspace.yaml, run
// `pnpm install --prefer-offline`, then read the installed package version back.
//
// Dry-run is the default. --apply snapshots the profile files, keeps the two
// .bak-<version> backups, applies the edits and runs the install. A failure
// after any write (a refused install, a policy block, an edit error or a
// verification error) restores the pre-run bytes of package.json,
// pnpm-workspace.yaml and pnpm-lock.yaml, keeps the backups, and reports what
// was restored, what was not verified and the manual step that remains (#335).
// The script never talks to the running Host, never starts a server, and writes
// only inside --profile.
//
// A profile that has been alive for a while can accumulate drifted non-Tower
// dependencies (#308), or a lockfile that still pins the previous dsh-tower
// prerelease (#416). One bounded automatic retry is used, never more:
//   - a broken lockfile (ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY / "Broken
//     lockfile") keeps the #308 retry with --fix-lockfile;
//   - ERR_PNPM_OUTDATED_LOCKFILE (stale root specifier) and
//     ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY (pnpm refuses to purge
//     node_modules without a TTY) retry with --no-frozen-lockfile explicitly
//     and CI=true in the pnpm child environment, dropping any inherited
//     npm_config_frozen_lockfile override so the explicit CLI flag decides.
// A release-age/resolution policy refusal is never retried or bypassed: it
// names the offending package@version and prints the exact
// minimumReleaseAgeExclude line. A refused install is rolled back completely,
// byte-for-byte for package.json/pnpm-workspace.yaml/pnpm-lock.yaml:
// no foreign line and no dsh-tower exclude is left written. Foreign lines and
// the explicit dsh-tower decision are printed for manual recovery. If the one
// bounded retry also fails, the report names the flags and environment that
// actually ran and prints a manual remedy instead of repeating the same
// guaranteed-failing command.
//
// A profile that is upgraded to 3.0.x can still carry the retired separate
// `dsh-tower-ui`/`tower-ui` entries (#390): a package.json dependency, a
// `dsh.profile.bundles` selection and/or a loader row in the profile's
// `cordis.patch.yml`. The doctor check is pull-only, so this explicit upgrade
// also detects those remnants, removes the safe shapes with backups, and refuses
// to report a successful migration while any active legacy remnant remains. A
// shape that cannot be edited exactly stops the run with an unmissable
// PENDING LEGACY UI MIGRATION warning and the exact manual remediation. It never
// reintroduces a separate UI package: removing the legacy entries lets the root
// `dsh-tower` client own the UI (the 3.0.x duplicate-suppression window ends).
//
// Usage:
//   node scripts/upgrade-profile.mjs --profile <dir> --version <version> [--apply] [--pnpm <file>]
//
// `--pnpm` is the test/explicit-binary seam: a .js/.mjs/.cjs shim is run with the
// current Node, a .cmd/.bat goes through ComSpec on Windows, anything else is
// executed directly. Without it, pnpm is resolved from PATH.
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs, runMain, UsageError } from './lib/cli.mjs'
import {
  findStaleLegacyPackages,
  inspectLegacyPatch,
  moveStaleLegacyPackage,
  scanLegacyManifest,
  serializeManifest,
  stripLegacyManifest,
} from './lib/legacy-ui-profile.mjs'

const USAGE = `usage: node scripts/upgrade-profile.mjs --profile <dir> --version <version> [--apply] [--pnpm <file>]

  --profile   DSH profile directory (contains package.json and pnpm-workspace.yaml)
  --version   exact dsh-tower version to install, e.g. 2.9.13
  --apply     back up, edit and install; without it the run is a dry run
  --pnpm      pnpm executable (or a .js/.mjs/.cjs shim) to use instead of PATH
  --help      print this text

Dry-run is the default: it prints the five steps and the exact edits, and changes
nothing. --apply copies package.json to package.json.bak-<version> and
pnpm-workspace.yaml to pnpm-workspace.yaml.bak-<version>, edits the dependency and
the minimumReleaseAgeExclude entry, runs \`pnpm install --prefer-offline\` in the
profile with one bounded recovery retry (--fix-lockfile for a broken lockfile;
--no-frozen-lockfile with CI=true in the child pnpm environment for a
stale/outdated lockfile or non-TTY node_modules purge; release-age refusals
are never retried or bypassed), and verifies
<profile>/node_modules/dsh-tower/package.json.
It also detects legacy separate dsh-tower-ui/tower-ui profile remnants (a
package.json dependency, a dsh.profile.bundles entry and a legacy row in the
profile cordis.patch.yml), removes the editable shapes with backups and fails
closed with a PENDING LEGACY UI MIGRATION warning and exact remediation when a
remnant cannot be cleaned automatically.`

const PACKAGE = 'dsh-tower'
const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const DEPENDENCY_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies']

function usage(message) {
  const error = new UsageError(message)
  error.showUsage = true
  return error
}

function refuse(message) {
  return new Error(message)
}

/** The absolute profile directory, or a refusal that names what was passed. */
function profileDirectory(value) {
  const directory = path.resolve(value)
  let stats
  try {
    stats = fs.statSync(directory)
  } catch (error) {
    if (error?.code === 'ENOENT') throw refuse(`profile ${directory} does not exist`)
    throw refuse(`cannot read profile ${directory}: ${error?.message ?? error}`)
  }
  if (!stats.isDirectory()) throw refuse(`profile ${directory} is not a directory`)
  return directory
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw refuse(`cannot read ${file}: ${error?.message ?? error}`)
  }
}

/** A parsed dependency: which section, the current spec, and the manifest bytes. */
function readManifest(directory) {
  const file = path.join(directory, 'package.json')
  const text = readText(file)
  if (text === null) {
    throw refuse(`${file} not found: --profile must point at a DSH profile that has the plugin installed`)
  }
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw refuse(`${file} is not valid JSON: ${error?.message ?? error}`)
  }
  for (const section of DEPENDENCY_SECTIONS) {
    const spec = data?.[section]?.[PACKAGE]
    if (spec === undefined) continue
    if (typeof spec !== 'string' || spec.trim() === '') {
      throw refuse(`${file}: ${section}.${PACKAGE} is not a version string`)
    }
    return { file, text, data, section, spec }
  }
  throw refuse(
    `${file} has no ${PACKAGE} dependency: install the plugin first with \`dsh plugin --profile <name> add ${PACKAGE}\``,
  )
}

/**
 * Split a YAML scalar from a trailing comment ("2.9.12 # note"). Quotes are
 * respected, so a `#` inside a quoted range stays part of the value.
 */
function splitYamlComment(raw) {
  let quote = null
  for (let index = 0; index < raw.length; index += 1) {
    const character = raw[index]
    if (quote !== null) {
      if (character === quote) quote = null
      continue
    }
    if (character === "'" || character === '"') {
      quote = character
      continue
    }
    if (character === '#' && (index === 0 || /\s/.test(raw[index - 1]))) {
      return { value: raw.slice(0, index).trimEnd(), comment: raw.slice(index) }
    }
  }
  return { value: raw.trimEnd(), comment: '' }
}

function unquoteYaml(value) {
  if (value.length >= 2 && ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"')))) {
    return { quote: value[0], inner: value.slice(1, -1) }
  }
  if (/^['"]/.test(value) || /['"]$/.test(value)) {
    throw refuse(`unsupported quoted YAML value ${JSON.stringify(value)}; edit pnpm-workspace.yaml by hand`)
  }
  return { quote: '', inner: value }
}

/** True when a plain YAML line contains a comment marker (# at start or after whitespace). */
function plainCommentIndex(raw) {
  for (let index = 0; index < raw.length; index += 1) {
    if (raw[index] === '#' && (index === 0 || /\s/.test(raw[index - 1]))) return index
  }
  return -1
}

/**
 * Parse the minimumReleaseAgeExclude list once, keeping each item's physical
 * lines, exact prefix (indent, dash, spacing), quote style, whole version range
 * and comment. A list item is its dash line plus every following line indented
 * deeper than the dash (#335). Plain continuation lines fold to single spaces
 * for analysis; writers append to the last physical line only, so the rest of
 * the file keeps its bytes. Quoted single-line items and trailing comments on
 * one line stay editable; shapes that cannot be edited exactly are flagged
 * unsupported so every caller refuses instead of corrupting them.
 */
function exclusionList(file, text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const keyIndex = lines.findIndex((line) => /^minimumReleaseAgeExclude:\s*(?:#.*)?$/.test(line))
  if (keyIndex < 0) {
    const inline = lines.findIndex((line) => /^minimumReleaseAgeExclude\s*:/.test(line))
    if (inline >= 0) {
      throw refuse(file + ':' + (inline + 1) + ': minimumReleaseAgeExclude is not a plain YAML list; edit it by hand')
    }
    throw refuse(file + ' has no minimumReleaseAgeExclude list: the profile must exclude ' + PACKAGE + ' from the release-age wait')
  }
  const items = []
  let lastItemIndex = -1
  let indent = '  '
  let current = null

  const finalize = () => {
    if (current === null) return
    const item = current
    current = null
    lastItemIndex = Math.max(lastItemIndex, item.layoutEndIndex)
    indent = item.indent
    const rawFirst = item.valueRaw
    let range = ''
    let quote = ''
    let comment = ''
    if (!item.multiline) {
      const split = splitYamlComment(rawFirst)
      comment = split.comment
      const parsed = unquoteYaml(split.value)
      range = parsed.inner
      quote = parsed.quote
    } else {
      const partList = [rawFirst.trim(), ...item.continuations.map((entry) => entry.raw.trim())].filter((part) => part !== '')
      range = partList.join(' ')
      const trimmedFirst = rawFirst.trim()
      if (item.unsupported === null && (trimmedFirst.startsWith("'") || trimmedFirst.startsWith('"'))) {
        item.unsupported = 'multi-line quoted values cannot be edited safely'
        if (range.length >= 2 && range[0] === range[range.length - 1] && (range[0] === "'" || range[0] === '"')) {
          range = range.slice(1, -1)
        }
      }
      if (item.unsupported === null) {
        const raws = [rawFirst, ...item.continuations.map((entry) => entry.raw)]
        if (raws.some((raw) => plainCommentIndex(raw) >= 0)) {
          item.unsupported = 'a comment inside a multi-line value cannot be edited safely'
        } else if (item.continuations.some((entry) => /:\s/.test(entry.raw.trim()) || /^[\[\{]/.test(entry.raw.trim()))) {
          item.unsupported = 'nested mappings or flow collections cannot be edited safely'
        }
      }
    }
    const spec = /^((?:@[^/@\s]+\/)?[^@\s]+)@(.+)$/.exec(range)
    if (spec === null) return
    items.push({
      index: item.startIndex,
      endIndex: item.endIndex,
      layoutEndIndex: item.layoutEndIndex,
      name: spec[1],
      range,
      versions: spec[2]
        .split('||')
        .map((part) => part.trim())
        .filter((part) => part !== ''),
      prefix: item.indent + '-' + item.spacing,
      quote,
      comment,
      indent: item.indent,
      multiline: item.multiline,
      unsupported: item.unsupported,
    })
  }

  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') {
      if (current !== null) current.sawBlank = true
      continue
    }
    if (!/^\s/.test(line)) break
    const lead = /^(\s*)/.exec(line)[1].length
    if (current !== null && /^\s*#/.test(line)) {
      current.pendingComment = true
      current.layoutEndIndex = index
      continue
    }
    const item = /^(\s*)-(?:(\s+)(.*))?$/.exec(line)
    if (item !== null && (current === null || item[1].length <= current.indent.length)) {
      finalize()
      current = {
        startIndex: index,
        endIndex: index,
        layoutEndIndex: index,
        indent: item[1],
        spacing: item[2] === undefined ? ' ' : item[2],
        valueRaw: item[3] === undefined ? '' : item[3],
        multiline: false,
        continuations: [],
        sawBlank: false,
        pendingComment: false,
        unsupported: null,
      }
      continue
    }
    if (current === null) continue
    if (lead > current.indent.length) {
      if (current.sawBlank || current.pendingComment) {
        current.unsupported = current.unsupported === null ? 'blank or comment lines inside a multi-line item cannot be edited safely' : current.unsupported
      }
      if (item !== null) {
        current.unsupported = current.unsupported === null ? 'nested list items cannot be edited safely' : current.unsupported
      }
      current.multiline = true
      current.continuations.push({ index, raw: line })
      current.endIndex = index
      current.layoutEndIndex = index
      current.sawBlank = false
      current.pendingComment = false
      continue
    }
    finalize()
  }
  finalize()
  return { eol, lines, keyIndex, items, lastItemIndex, indent }
}

/**
 * Locate the single dsh-tower@... item under minimumReleaseAgeExclude.
 * Returns the whole entry (all physical lines and folded versions) or refuses
 * before any write when its shape cannot be edited exactly.
 */
function locateExclusion(file, text) {
  const list = exclusionList(file, text)
  const entries = list.items.filter((item) => item.name === PACKAGE)
  if (entries.length === 0) {
    throw refuse(
      file + ': minimumReleaseAgeExclude has no ' + PACKAGE + '@... entry; add one (the profile plugin install normally writes it) and retry',
    )
  }
  if (entries.length > 1) {
    throw refuse(file + ': minimumReleaseAgeExclude has ' + entries.length + ' ' + PACKAGE + ' entries; keep one and retry')
  }
  const entry = entries[0]
  if (entry.unsupported !== null) {
    throw refuse(file + ':' + (entry.index + 1) + ': cannot safely edit the ' + PACKAGE + ' minimumReleaseAgeExclude entry: ' + entry.unsupported + '; edit pnpm-workspace.yaml by hand')
  }
  return { eol: list.eol, lines: list.lines, text, entry, versions: entry.versions }
}

function trimLine(line) {
  return line.replace(/\s+$/, '')
}

function alternativeSuffix(range, version) {
  const base = range.replace(/\s+$/, '')
  return /\|\|$/.test(base) ? ' ' + version : ' || ' + version
}

function itemSnippet(lines, entry) {
  return lines
    .slice(entry.index, entry.endIndex + 1)
    .map((line) => trimLine(line))
    .join('\n')
}

function exclusionMismatch(file, name, detail) {
  return refuse(file + ': the ' + name + ' minimumReleaseAgeExclude edit did not verify (' + detail + '); refusing to write it')
}

/**
 * Append || version to an existing item: on the last continuation line for a
 * wrapped plain scalar, on the single line (before its comment) otherwise.
 */
function appendToExclusion(list, entry, version) {
  const next = [...list.lines]
  const suffix = alternativeSuffix(entry.range, version)
  if (entry.multiline) {
    next[entry.endIndex] = trimLine(next[entry.endIndex]) + suffix
  } else {
    const comment = entry.comment === '' ? '' : ' ' + entry.comment
    const after = entry.range.replace(/\s+$/, '') + suffix
    next[entry.index] = entry.prefix + entry.quote + after + entry.quote + comment
  }
  return next.join(list.eol)
}

/**
 * Re-read the edited text and fail closed unless the version is now exactly
 * one complete alternative, every earlier alternative is unchanged in order,
 * no other item changed, and only the item's last physical line moved.
 */
function verifyExclusionEdit(file, originalText, editedText, entry, version) {
  let before
  let after
  try {
    before = exclusionList(file, originalText)
    after = exclusionList(file, editedText)
  } catch (error) {
    throw exclusionMismatch(file, entry.name, error && error.message ? error.message : String(error))
  }
  if (after.lines.length !== before.lines.length) throw exclusionMismatch(file, entry.name, 'the line count changed')
  const changed = []
  for (let index = 0; index < before.lines.length; index += 1) {
    if (after.lines[index] !== before.lines[index]) changed.push(index)
  }
  if (changed.length !== 1 || changed[0] !== entry.endIndex) {
    throw exclusionMismatch(file, entry.name, 'expected only the last physical line of the entry to change')
  }
  const beforeEntry = before.items.find((item) => item.index === entry.index)
  const afterEntry = after.items.find((item) => item.index === entry.index)
  if (beforeEntry === undefined || afterEntry === undefined) throw exclusionMismatch(file, entry.name, 'the entry is no longer a package range')
  if (afterEntry.unsupported !== null) throw exclusionMismatch(file, entry.name, 'the edited entry is not a plain editable value')
  if (after.items.length !== before.items.length) throw exclusionMismatch(file, entry.name, 'the number of list entries changed')
  if (afterEntry.name !== beforeEntry.name) throw exclusionMismatch(file, entry.name, 'the package name changed')
  if (afterEntry.multiline !== beforeEntry.multiline) throw exclusionMismatch(file, entry.name, 'the entry shape changed')
  if (!beforeEntry.multiline && (afterEntry.quote !== beforeEntry.quote || afterEntry.comment !== beforeEntry.comment)) {
    throw exclusionMismatch(file, entry.name, 'the quote style or trailing comment changed')
  }
  if (beforeEntry.versions.includes(version)) throw exclusionMismatch(file, entry.name, 'the version was already present before the edit')
  const expected = [...beforeEntry.versions, version]
  if (JSON.stringify(afterEntry.versions) !== JSON.stringify(expected)) {
    throw exclusionMismatch(file, entry.name, 'expected alternatives ' + JSON.stringify(expected) + ', parsed ' + JSON.stringify(afterEntry.versions))
  }
  if (afterEntry.versions.filter((part) => part === version).length !== 1) {
    throw exclusionMismatch(file, entry.name, 'the new version is not exactly one complete alternative')
  }
  const expectedRange = beforeEntry.range.replace(/\s+$/, '') + alternativeSuffix(beforeEntry.range, version)
  if (afterEntry.range !== expectedRange) {
    throw exclusionMismatch(file, entry.name, 'the folded value is ' + JSON.stringify(afterEntry.range) + ', expected ' + JSON.stringify(expectedRange))
  }
  for (const item of before.items) {
    if (item.index === entry.index) continue
    const other = after.items.find((candidate) => candidate.index === item.index)
    if (other === undefined || other.name !== item.name || other.range !== item.range || JSON.stringify(other.versions) !== JSON.stringify(item.versions)) {
      throw exclusionMismatch(file, entry.name, 'another exclude entry changed')
    }
  }
  return afterEntry
}

/** Fail closed unless inserting one new line left every other byte and item intact. */
function verifyAddedExclusion(file, originalText, editedText, at, line, name, version) {
  let before
  let after
  try {
    before = exclusionList(file, originalText)
    after = exclusionList(file, editedText)
  } catch (error) {
    throw exclusionMismatch(file, name, error && error.message ? error.message : String(error))
  }
  const expectedLines = [...before.lines.slice(0, at), line, ...before.lines.slice(at)]
  if (expectedLines.length !== after.lines.length || expectedLines.some((candidate, index) => candidate !== after.lines[index])) {
    throw exclusionMismatch(file, name, 'the inserted line is not the only change')
  }
  if (after.items.length !== before.items.length + 1) throw exclusionMismatch(file, name, 'expected exactly one added entry')
  const added = after.items.find((item) => item.index === at)
  if (added === undefined || added.name !== name || added.range !== name + '@' + version || added.unsupported !== null || JSON.stringify(added.versions) !== JSON.stringify([version])) {
    throw exclusionMismatch(file, name, 'the inserted entry did not parse as exactly ' + name + '@' + version)
  }
  for (const item of before.items) {
    const shifted = item.index >= at ? item.index + 1 : item.index
    const other = after.items.find((candidate) => candidate.index === shifted)
    if (other === undefined || other.name !== item.name || other.range !== item.range || JSON.stringify(other.versions) !== JSON.stringify(item.versions)) {
      throw exclusionMismatch(file, name, 'another exclude entry changed')
    }
  }
}

/**
 * Add name@version to minimumReleaseAgeExclude: append || version to the
 * package's existing item (its last continuation line when wrapped) when there
 * is one, otherwise insert a new item after the last list entry. Returns the
 * candidate text without writing it, the exact snippet (with its indent, so it
 * can be pasted or printed verbatim) and whether it changed.
 */
function addExclusion(file, text, name, version) {
  const list = exclusionList(file, text)
  const matches = list.items.filter((item) => item.name === name)
  if (matches.length > 1) {
    return {
      text,
      changed: false,
      line: list.indent + '- ' + name + '@' + version,
      reason: name + ' has ' + matches.length + ' minimumReleaseAgeExclude entries; keep one and add ' + version + ' by hand',
    }
  }
  if (matches.length === 1) {
    const entry = matches[0]
    if (entry.unsupported !== null) {
      throw refuse(file + ':' + (entry.index + 1) + ': cannot safely edit the ' + name + ' minimumReleaseAgeExclude entry: ' + entry.unsupported + '; edit pnpm-workspace.yaml by hand')
    }
    if (entry.versions.includes(version)) {
      return { text, changed: false, line: itemSnippet(list.lines, entry), reason: 'already excluded' }
    }
    const edited = appendToExclusion(list, entry, version)
    verifyExclusionEdit(file, text, edited, entry, version)
    const parsed = exclusionList(file, edited)
    const changedEntry = parsed.items.find((item) => item.index === entry.index)
    if (changedEntry === undefined) throw exclusionMismatch(file, name, 'the edited entry disappeared')
    return { text: edited, changed: true, line: itemSnippet(parsed.lines, changedEntry), reason: '' }
  }
  const line = list.indent + '- ' + name + '@' + version
  const at = list.lastItemIndex >= 0 ? list.lastItemIndex + 1 : list.keyIndex + 1
  const lines = [...list.lines]
  lines.splice(at, 0, line)
  const edited = lines.join(list.eol)
  verifyAddedExclusion(file, text, edited, at, line, name, version)
  return { text: edited, changed: true, line, reason: '' }
}

/**
 * A failed install is retried at most once when pnpm says the lockfile or the
 * existing node_modules has a state that a single explicit repair can move:
 *
 *   - ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY / "Broken lockfile" (#308): a
 *     profile dependency moved on its own, so retry with --fix-lockfile
 *     exactly as before.
 *   - ERR_PNPM_OUTDATED_LOCKFILE (#416): pnpm-lock.yaml still names a stale
 *     root specifier such as the previous dsh-tower prerelease. Under CI=true
 *     pnpm turns on frozen-lockfile implicitly, so the retry passes
 *     --no-frozen-lockfile explicitly instead of relying on an environment
 *     override.
 *   - ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY (#416): pnpm refuses to
 *     purge/recreate node_modules without a TTY. The retry runs with CI=true in
 *     the child environment (pnpm's documented non-interactive switch) and
 *     --no-frozen-lockfile, because CI=true would otherwise imply a frozen
 *     lockfile and reject the new dsh-tower pin on the same retry.
 *
 * The #416 noninteractive retries also drop any inherited
 * npm_config_frozen_lockfile setting so the explicit CLI flag decides. A
 * release-age/resolution policy refusal is never classified as recoverable: it
 * is not retried and its flags never touch minimumReleaseAge.
 */
function isBrokenLockfile(output) {
  return /ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY/.test(output) || /Broken lockfile/i.test(output)
}

function isOutdatedLockfile(output) {
  return /ERR_PNPM_OUTDATED_LOCKFILE/.test(output) || /Cannot install with ["']?frozen-lockfile["']? because .*lockfile is not up to date/i.test(output)
}

function isNonTtyModulesRefusal(output) {
  return /ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY/.test(output) || /Aborted removal of modules directory due to no TTY/i.test(output)
}

/** Child-environment overrides for the one bounded retry; null removes an inherited key. */
const RETRY_ENVIRONMENT = Object.freeze({ CI: 'true', npm_config_frozen_lockfile: null })

/**
 * The one bounded recovery for a failed install, or null when the failure is
 * not a known recoverable state (including every release-age policy refusal).
 */
function recoveryFor(output) {
  if (policyViolation(output) !== null) return null
  if (isBrokenLockfile(output)) {
    return {
      kind: 'broken-lockfile',
      code: 'ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY',
      args: ['--fix-lockfile'],
      env: {},
      envOverrides: {},
      message: 'broken lockfile: pnpm-lock.yaml has no entry for a profile dependency; retrying the install once with --fix-lockfile',
    }
  }
  if (isOutdatedLockfile(output)) {
    return {
      kind: 'outdated-lockfile',
      code: 'ERR_PNPM_OUTDATED_LOCKFILE',
      args: ['--no-frozen-lockfile'],
      env: { CI: 'true' },
      envOverrides: RETRY_ENVIRONMENT,
      message: 'stale lockfile: pnpm-lock.yaml does not match the profile pin (ERR_PNPM_OUTDATED_LOCKFILE); retrying the install once with --no-frozen-lockfile',
    }
  }
  if (isNonTtyModulesRefusal(output)) {
    return {
      kind: 'non-tty-modules-purge',
      code: 'ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY',
      args: ['--no-frozen-lockfile'],
      env: { CI: 'true' },
      envOverrides: RETRY_ENVIRONMENT,
      message: 'non-TTY node_modules purge: pnpm refused to remove node_modules without a TTY (ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY); retrying the install once with --no-frozen-lockfile',
    }
  }
  return null
}

/**
 * True only when this bounded retry actually ran with CI=true in the pnpm
 * child environment. The #308 broken-lockfile retry keeps the inherited
 * environment (retry.env is empty), so reports must not claim CI=true for it.
 */
function retrySetsCI(retry) {
  return retry !== null && retry !== undefined && retry.env !== null && retry.env !== undefined && retry.env.CI === 'true'
}

const POLICY_CODES = [
  'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
  'ERR_PNPM_NO_MATURE_MATCHING_VERSION',
  'ERR_PNPM_MISSING_TIME',
]

/**
 * Recognise a release-age / resolution-policy refusal and return the packages
 * it names, in the order pnpm printed them. Real pnpm output (12.28.0):
 *
 *   Error: ERR_PNPM_NO_MATURE_MATCHING_VERSION
 *   ╰─▶ 3 versions do not meet the minimumReleaseAge constraint:
 *         @deepseek-ai/cosmokit@1.8.6 was published at ..., within the minimumReleaseAge cutoff (...)
 *   help: ... add them to minimumReleaseAgeExclude in pnpm-workspace.yaml ...
 */
function policyViolation(output) {
  const code = POLICY_CODES.find((candidate) => output.includes(candidate)) ?? null
  const mentionsPolicy = /minimumReleaseAge|minimum release age/i.test(output)
  if (code === null && !mentionsPolicy) return null
  const offenders = []
  const seen = new Set()
  const pattern = /((?:@[A-Za-z0-9._-]+\/)?[A-Za-z0-9._-]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/g
  for (const line of output.split(/\r?\n/)) {
    if (!mentionsPolicy && !/ERR_PNPM_(?:MINIMUM_RELEASE_AGE_VIOLATION|NO_MATURE_MATCHING_VERSION|MISSING_TIME)/.test(line)) {
      continue
    }
    if (!/was published|do not meet|constraint|exclude/i.test(line)) continue
    for (const match of line.matchAll(pattern)) {
      const name = match[1]
      const version = match[2]
      const key = `${name}@${version}`
      if (seen.has(key)) continue
      seen.add(key)
      offenders.push({ name, version, key })
    }
  }
  return { code, offenders }
}

function editExclusion(file, located, version) {
  const { entry } = located
  const originalText = located.text !== undefined ? located.text : located.lines.join(located.eol)
  if (entry.unsupported !== null) {
    throw refuse(file + ':' + (entry.index + 1) + ': cannot safely edit the ' + PACKAGE + ' minimumReleaseAgeExclude entry: ' + entry.unsupported + '; edit pnpm-workspace.yaml by hand')
  }
  if (located.versions.includes(version)) {
    return { text: originalText, changed: false, before: entry.range, after: entry.range }
  }
  const edited = appendToExclusion(located, entry, version)
  const verified = verifyExclusionEdit(file, originalText, edited, entry, version)
  return {
    text: edited,
    changed: true,
    before: entry.range,
    after: verified.range,
    beforeLines: located.lines.slice(entry.index, entry.endIndex + 1).map(trimLine),
    afterLines: edited.split(/\r?\n/).slice(entry.index, entry.endIndex + 1).map(trimLine),
    multiline: entry.multiline,
  }
}

/** Replace only the dependency value, so the rest of the manifest keeps its bytes. */
function editManifest(manifest, version) {
  if (manifest.spec === version) {
    return { text: manifest.text, changed: false }
  }
  const escaped = manifest.spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const pattern = new RegExp(`("${PACKAGE}"\\s*:\\s*)"${escaped}"`, 'g')
  const matches = [...manifest.text.matchAll(pattern)]
  if (matches.length !== 1) {
    throw refuse(
      `${manifest.file}: cannot safely rewrite ${manifest.section}.${PACKAGE} (found ${matches.length} matching specs); edit it by hand`,
    )
  }
  const text = manifest.text.replace(pattern, `$1"${version}"`)
  let data
  try {
    data = JSON.parse(text)
  } catch (error) {
    throw refuse(`${manifest.file}: the edit produced invalid JSON: ${error?.message ?? error}`)
  }
  if (data?.[manifest.section]?.[PACKAGE] !== version) {
    throw refuse(`${manifest.file}: the edit did not set ${manifest.section}.${PACKAGE} to ${version}`)
  }
  return { text, changed: true }
}

/**
 * Rewrite package.json when legacy separate-UI entries must be removed. The
 * target dsh-tower pin is written in the same edit, then the result is parsed
 * back and checked: the pin must equal the requested version and no legacy
 * dependency or bundle selection may remain.
 */
function editManifestWithLegacy(manifest, version, legacy) {
  const data = JSON.parse(manifest.text)
  const removed = stripLegacyManifest(data)
  if (!data[manifest.section] || typeof data[manifest.section] !== 'object') {
    throw refuse(`${manifest.file}: cannot safely rewrite ${manifest.section}.${PACKAGE} while cleaning legacy UI entries; edit it by hand`)
  }
  data[manifest.section][PACKAGE] = version
  const text = serializeManifest(data, manifest.text)
  let verified
  try {
    verified = JSON.parse(text)
  } catch (error) {
    throw refuse(`${manifest.file}: legacy UI cleanup produced invalid JSON: ${error?.message ?? error}`)
  }
  if (verified?.[manifest.section]?.[PACKAGE] !== version) {
    throw refuse(`${manifest.file}: legacy UI cleanup did not set ${manifest.section}.${PACKAGE} to ${version}`)
  }
  if (scanLegacyManifest(verified).total !== 0) {
    throw refuse(`${manifest.file}: legacy UI cleanup left a dsh-tower-ui/tower-ui dependency or bundle entry; edit it by hand`)
  }
  if (legacy.dependencies.length + legacy.bundles.length === 0 || removed.length === 0) {
    throw refuse(`${manifest.file}: legacy UI cleanup found no removable entries but was asked to rewrite the manifest`)
  }
  return { text, changed: text !== manifest.text, removed }
}

function legacyRecordLine(entry) {
  if (entry.kind === 'dependency') {
    return `package.json ${entry.section}.${entry.name} (${JSON.stringify(entry.spec)})`
  }
  return `package.json dsh.profile.bundles entry "${entry.name}"`
}

/** One-line legacy remainder description used by the plan and failure reports. */
function describeLegacyPatchRow(row) {
  return `cordis.patch.yml row ${row.label} at line ${row.line}`
}

function legacyPlanLines({ directory, version, legacyManifest, patchFile, patchCleanup, stalePackages }) {
  const lines = []
  lines.push('  PENDING LEGACY UI MIGRATION (#390) — the retired separate dsh-tower-ui/tower-ui bundle is still listed:')
  for (const dependency of legacyManifest.dependencies) {
    lines.push(`    - package.json ${dependency.section}.${dependency.name}: ${JSON.stringify(dependency.spec)}`)
  }
  for (const bundle of legacyManifest.bundles) {
    lines.push(`    - package.json dsh.profile.bundles entry "${bundle.name}"`)
  }
  for (const row of patchCleanup.legacyRows ?? []) {
    lines.push(`    - ${describeLegacyPatchRow(row)}`)
  }
  for (const entry of stalePackages) {
    lines.push(`    - stale installed package node_modules/${entry.name}`)
  }
  lines.push(`    - profile: ${directory}`)
  if (patchCleanup.pending.length > 0) {
    for (const pending of patchCleanup.pending) {
      const where = pending.line === null ? pending.text : `${patchFile}:${pending.line}`
      lines.push(`    - UNEDITABLE legacy reference at ${where}: ${pending.text} (${pending.reason})`)
    }
  }
  lines.push('  action: --apply removes the editable dependency, dsh.profile.bundles entry and cordis.patch.yml row with .bak backups,')
  lines.push('          prunes/moves any stale node_modules/dsh-tower-ui or tower-ui package, and verifies no legacy entry remains')
  lines.push('          before reporting success. The root dsh-tower Web UI owns the UI once the legacy row is gone; the')
  lines.push('          3.0.x compatibility window (remove before 3.1.0) no longer suppresses duplicate root registration.')
  lines.push('  exact remediation if it cannot be cleaned automatically: remove the legacy tower-ui / dsh-tower-ui row from the')
  lines.push(`    profile cordis.patch.yml by hand, or run \`pnpm remove dsh-tower-ui\` in the profile / \`dsh plugin --profile <name> remove dsh-tower-ui\`, then reload DSH and re-run:`)
  lines.push(`    node scripts/upgrade-profile.mjs --profile "${directory}" --version ${version} --apply`)
  lines.push('  keep only dsh-tower; no separate UI package is reintroduced.')
  return lines
}

function pendingLegacyMigrationError({ directory, version, patchFile, legacyManifest, patchCleanup, stalePackages }) {
  const lines = [
    'PENDING LEGACY UI MIGRATION — the retired separate dsh-tower-ui/tower-ui bundle could not be cleaned automatically; nothing was written and the migration is not reported as successful.',
    ...legacyPlanLines({ directory, version, legacyManifest, patchFile, patchCleanup, stalePackages }).map((line) => line.replace(/^  /, '')),
  ]
  return refuse(lines.join('\n'))
}

/** Fail closed unless the profile no longer lists any legacy separate-UI entry. */
function verifyLegacyCleanup(directory, manifestFile, patchFile) {
  const issues = []
  let data
  try {
    data = JSON.parse(readText(manifestFile) ?? '')
  } catch (error) {
    return [`${manifestFile}: cannot verify legacy UI cleanup: ${error && error.message ? error.message : String(error)}`]
  }
  const remnants = scanLegacyManifest(data)
  for (const dependency of remnants.dependencies) {
    issues.push(`${manifestFile}: still lists legacy ${dependency.section}.${dependency.name}`)
  }
  for (const bundle of remnants.bundles) {
    issues.push(`${manifestFile}: dsh.profile.bundles still lists legacy "${bundle.name}"`)
  }
  const patchText = readText(patchFile)
  if (patchText !== null) {
    const patch = inspectLegacyPatch(patchText)
    for (const row of patch.legacyRows) issues.push(`${patchFile}: still lists legacy row ${row.label}`)
    for (const pending of patch.pending) {
      issues.push(`${patchFile}${pending.line ? ':' + pending.line : ''}: still references legacy UI: ${pending.text}`)
    }
  }
  for (const entry of findStaleLegacyPackages(directory)) {
    issues.push(`${entry.path}: stale legacy package directory still present`)
  }
  return issues
}

/** The version in <profile>/node_modules/dsh-tower/package.json, or null. */
function installedVersion(directory) {
  const file = path.join(directory, 'node_modules', PACKAGE, 'package.json')
  const text = readText(file)
  if (text === null) return null
  try {
    const version = JSON.parse(text)?.version
    return typeof version === 'string' ? version : null
  } catch {
    return null
  }
}

const VERIFY_TIMEOUT_MS = 3000
const VERIFY_POLL_MS = 50

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * #328: after pnpm exits 0 the installed manifest can become visible a little
 * later. Poll for a bounded window before reporting that the version was not
 * verified; a missing or wrong manifest still fails at the deadline.
 */
function waitForInstalledVersion(directory, expected) {
  const deadline = Date.now() + VERIFY_TIMEOUT_MS
  const read = () => {
    try {
      return installedVersion(directory)
    } catch {
      // A transient Windows sharing error while pnpm is still writing the
      // manifest is a reason to poll again, not to declare the install failed.
      return null
    }
  }
  let version = read()
  while (version !== expected && Date.now() < deadline) {
    sleepSync(Math.min(VERIFY_POLL_MS, Math.max(1, deadline - Date.now())))
    version = read()
  }
  return version
}

function findOnPath(name) {
  const pathValue = process.env.PATH ?? process.env.Path ?? ''
  for (const directory of pathValue.split(path.delimiter)) {
    if (directory === '') continue
    const candidate = path.join(directory, name)
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

function resolvePnpm(explicit) {
  if (explicit !== undefined) {
    const command = path.resolve(explicit)
    if (!fs.existsSync(command)) throw refuse(`pnpm not found at ${command} (--pnpm)`)
    return command
  }
  const names =
    process.platform === 'win32' ? ['pnpm.exe', 'pnpm.cmd', 'pnpm.bat', 'pnpm'] : ['pnpm']
  for (const name of names) {
    const found = findOnPath(name)
    if (found !== null) return found
  }
  throw refuse('pnpm not found on PATH: install pnpm (Node ships Corepack: `corepack enable pnpm`) or pass --pnpm <file>')
}

/**
 * Build the pnpm child environment from the parent environment plus explicit
 * overrides. Keys match case-insensitively (Windows environment names are);
 * a null/undefined override removes any inherited spelling so the explicit
 * CLI flags, not an ambient npm_config_* override, decide the install.
 */
function childEnvironment(overrides = {}) {
  const replacement = new Map()
  const removed = new Set()
  for (const [key, value] of Object.entries(overrides)) {
    const lower = key.toLowerCase()
    if (value === null || value === undefined) {
      removed.add(lower)
      continue
    }
    replacement.set(lower, { key, value: String(value) })
  }
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (replacement.has(lower) || removed.has(lower)) continue
    env[key] = value
  }
  for (const entry of replacement.values()) env[entry.key] = entry.value
  return env
}

/**
 * Run `pnpm install --prefer-offline` (plus any fixed extra argv) in the
 * profile, capturing the output so a policy refusal or recovery state can be
 * read, then replaying it verbatim to this process's own stdout/stderr. No
 * shell string is built for POSIX and no user input is interpolated: a JS shim
 * runs under this Node, a Windows batch file runs under cmd.exe with
 * `windowsVerbatimArguments` and a quote pair that `cmd /s` strips once (so a
 * resolved path with spaces survives), and everything else is executed
 * directly with `shell: false`. The only argv passed is the fixed install
 * command below plus the literal recovery flags; envOverrides can only set
 * CI=true or remove an inherited frozen-lockfile setting.
 */
function runInstall(pnpm, directory, { extraArgs = [], envOverrides = {} } = {}) {
  const args = ['install', '--prefer-offline', ...extraArgs]
  const options = {
    cwd: directory,
    env: childEnvironment(envOverrides),
    shell: false,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  }
  const extension = path.extname(pnpm).toLowerCase()
  let result
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
    result = spawnSync(process.execPath, [pnpm, ...args], options)
  } else if (process.platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
    const line = `""${pnpm}" ${args.join(' ')}"`
    result = spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      ...options,
      windowsVerbatimArguments: true,
    })
  } else {
    result = spawnSync(pnpm, args, options)
  }
  const stdout = typeof result.stdout === 'string' ? result.stdout : ''
  const stderr = typeof result.stderr === 'string' ? result.stderr : ''
  if (stdout !== '') process.stdout.write(stdout)
  if (stderr !== '') process.stderr.write(stderr)
  const status = result.error ? (result.error.code ?? 'unknown') : result.status
  return {
    ok: result.error === undefined && result.status === 0,
    status,
    output: `${stdout}\n${stderr}`,
    error: result.error ?? null,
    argv: args,
  }
}

/**
 * Retry the install at most once when the first failure is a recoverable
 * lockfile/node_modules state (#308 broken lockfile; #416 stale root specifier
 * and non-TTY modules purge). The #308 broken-lockfile retry keeps
 * --fix-lockfile with the inherited pnpm environment; the #416 retries pass
 * --no-frozen-lockfile explicitly with a CI=true child environment. The retry
 * replays its output and leaves release-age policy refusals to the
 * non-retried policy path.
 */
function installWithRecovery(pnpm, directory) {
  const first = runInstall(pnpm, directory)
  if (first.ok) return { result: first, retried: false, retry: null }
  const recovery = recoveryFor(first.output)
  if (recovery === null) return { result: first, retried: false, retry: null }
  const noninteractive = recovery.env.CI === 'true'
  console.log('')
  console.log('  ' + recovery.message + (noninteractive ? ' (CI=true in the pnpm child environment)' : ''))
  const retry = { kind: recovery.kind, code: recovery.code, args: recovery.args, env: recovery.env }
  const second = runInstall(pnpm, directory, { extraArgs: recovery.args, envOverrides: recovery.envOverrides })
  return { result: second, retried: true, retry }
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

function byteCount(file) {
  return fs.statSync(file).size
}

/** Copy `file` to `<file>.bak-<version>` unless that backup already exists. */
function backUp(file, version) {
  const target = `${file}.bak-${version}`
  if (fs.existsSync(target)) {
    return { path: target, kept: true, hash: sha256(target), bytes: byteCount(target) }
  }
  fs.copyFileSync(file, target)
  const original = fs.readFileSync(file)
  const copy = fs.readFileSync(target)
  if (!original.equals(copy)) {
    throw refuse(`backup ${target} does not match ${file}; refusing to edit the profile`)
  }
  return { path: target, kept: false, hash: sha256(target), bytes: copy.length }
}

/** Write bytes in the same directory, then rename, so a crash cannot leave a half file. */
function writeBuffer(file, bytes) {
  const temporary = file + '.upgrade-' + process.pid + '.tmp'
  fs.writeFileSync(temporary, bytes)
  fs.renameSync(temporary, file)
}

function writeText(file, text) {
  writeBuffer(file, Buffer.from(text, 'utf8'))
}

/** The exact pre-run bytes of a profile file (or the fact that it was absent). */
function snapshotFile(file) {
  let bytes
  try {
    bytes = fs.readFileSync(file)
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { file, label: path.basename(file), exists: false, bytes: null, hash: 'absent', size: 0 }
    }
    throw refuse('cannot snapshot ' + file + ' before editing: ' + (error && error.message ? error.message : String(error)))
  }
  return {
    file,
    label: path.basename(file),
    exists: true,
    bytes,
    hash: crypto.createHash('sha256').update(bytes).digest('hex'),
    size: bytes.length,
  }
}

function describeSnapshot(snapshot) {
  if (!snapshot.exists) return snapshot.label + ' (absent before the run)'
  return snapshot.label + ' (' + snapshot.size + ' bytes, sha256 ' + snapshot.hash + ')'
}

/** Restore one snapshot atomically and read it back. */
function restoreSnapshot(snapshot) {
  let current = null
  try {
    current = fs.readFileSync(snapshot.file)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      return { snapshot, status: 'failed', reason: error && error.message ? error.message : String(error) }
    }
  }
  try {
    if (snapshot.exists) {
      if (current !== null && current.equals(snapshot.bytes)) return { snapshot, status: 'unchanged' }
      writeBuffer(snapshot.file, snapshot.bytes)
      const check = fs.readFileSync(snapshot.file)
      if (!check.equals(snapshot.bytes)) return { snapshot, status: 'failed', reason: 'read-back differs from the pre-run bytes' }
      return { snapshot, status: 'restored' }
    }
    if (current === null) return { snapshot, status: 'unchanged' }
    fs.unlinkSync(snapshot.file)
    if (fs.existsSync(snapshot.file)) return { snapshot, status: 'failed', reason: 'the file created by pnpm could not be removed' }
    return { snapshot, status: 'removed' }
  } catch (error) {
    return { snapshot, status: 'failed', reason: error && error.message ? error.message : String(error) }
  }
}

/** Put package.json, pnpm-workspace.yaml, pnpm-lock.yaml and any checked profile patch back byte for byte. */
function rollbackProfile(snapshots) {
  const outcomes = [snapshots.manifest, snapshots.workspace, snapshots.lockfile, snapshots.patch]
    .filter(Boolean)
    .map(restoreSnapshot)
  return { ok: outcomes.every((outcome) => outcome.status !== 'failed'), outcomes }
}

function reportRollback(rollback) {
  for (const outcome of rollback.outcomes) {
    const label = outcome.snapshot.label
    if (outcome.status === 'restored') {
      console.error('  restored: ' + describeSnapshot(outcome.snapshot))
    } else if (outcome.status === 'removed') {
      console.error('  removed: ' + label + ' (created during the failed run; it did not exist before)')
    } else if (outcome.status === 'unchanged') {
      if (outcome.snapshot.exists) {
        console.error('  unchanged: ' + label + ' (already has its pre-run bytes)')
      } else {
        console.error('  unchanged: ' + label + ' (still absent, as before the run)')
      }
    } else {
      console.error('  NOT RESTORED: ' + label + ': ' + outcome.reason)
    }
  }
}

function describeBackup(backup) {
  const kept = backup.kept ? ', existing backup kept' : ''
  return `${backup.path} (${backup.bytes} bytes, sha256 ${backup.hash}${kept})`
}

function rollbackHint(directory, backups, version) {
  return [
    `  roll back: copy ${path.basename(backups.manifest.path)} and ${path.basename(backups.workspace.path)} over the originals,`,
    ...(backups.patch ? [`             and ${path.basename(backups.patch.path)} over cordis.patch.yml,`] : []),
    `             then run \`pnpm install --prefer-offline\` in ${directory}`,
    `             (the backups are the pre-upgrade state for ${version}).`,
  ].join('\n')
}

/**
 * Work out the manual exclude advice for a policy refusal. Nothing is written:
 * a refused install is rolled back completely (#335). The lines are computed
 * against the restored workspace text; for dsh-tower the advice shows the full
 * explicit decision (the upgrade target plus the refused version) but the
 * script never leaves a dsh-tower exclude it added on its own.
 */
function planPolicyExclusions(workspaceFile, originalText, offenders, targetVersion) {
  let current = originalText
  const results = []
  for (const offender of offenders) {
    if (offender.name === PACKAGE) {
      let line = '  - ' + PACKAGE + '@' + offender.version
      let reason = ''
      try {
        const withTarget = addExclusion(workspaceFile, current, PACKAGE, targetVersion)
        const nextText = withTarget.changed ? withTarget.text : current
        const withOffender = addExclusion(workspaceFile, nextText, PACKAGE, offender.version)
        line = withOffender.line
        if (!withTarget.changed && !withOffender.changed && withOffender.reason !== 'already excluded') {
          reason = withOffender.reason
        }
      } catch (error) {
        reason = error && error.message ? error.message : String(error)
      }
      results.push({ ...offender, state: 'owned', line, reason })
      continue
    }
    let addition
    try {
      addition = addExclusion(workspaceFile, current, offender.name, offender.version)
    } catch (error) {
      results.push({
        ...offender,
        state: 'manual',
        line: '  - ' + offender.name + '@' + offender.version,
        reason: error && error.message ? error.message : String(error),
      })
      continue
    }
    if (addition.changed) {
      current = addition.text
      results.push({ ...offender, state: 'suggested', line: addition.line, reason: '' })
    } else if (addition.reason === 'already excluded') {
      results.push({ ...offender, state: 'already', line: addition.line, reason: '' })
    } else {
      results.push({ ...offender, state: 'manual', line: addition.line, reason: addition.reason })
    }
  }
  return results
}

function exhaustedRecoveryHint(directory, retry) {
  const modules = path.join(directory, 'node_modules')
  const lockfile = path.join(directory, 'pnpm-lock.yaml')
  if (retry.kind === 'non-tty-modules-purge') {
    return 'quit DSH, then either remove or move aside ' + modules + ' by hand or run pnpm from an interactive terminal so pnpm is allowed to recreate node_modules'
  }
  if (retry.kind === 'outdated-lockfile') {
    return 'update pnpm or clear any npm_config_frozen_lockfile override (PowerShell: Remove-Item Env:npm_config_frozen_lockfile -ErrorAction SilentlyContinue; bash: unset npm_config_frozen_lockfile), or regenerate ' + lockfile + ' by hand, so pnpm accepts --no-frozen-lockfile'
  }
  if (retry.kind === 'broken-lockfile') {
    return 'repair or regenerate ' + lockfile + ' so pnpm can resolve the missing entry with --fix-lockfile'
  }
  return 'fix the pnpm failure shown in its output above before retrying'
}

function reportInstallFailure({ directory, version, status, retry, policy, workspaceFile, originalWorkspaceText, changed, backups, rollback }) {
  const suffix = retry === null
    ? ''
    : ' after retrying with ' + retry.args.join(' ') +
      (retrySetsCI(retry) ? ' with CI=true in the pnpm child environment' : '')
  console.error('upgrade-profile: pnpm install failed (' + status + ')' + suffix + ' in ' + directory)
  if (rollback.ok) {
    console.error('  The profile files were restored to their pre-run state; the install did not finish.')
  } else {
    console.error('  The profile files could NOT be fully restored; the install did not finish. Restore them from the backups before retrying.')
  }
  for (const line of changed) console.error('  ' + (rollback.ok ? 'reverted: ' : 'attempted: ') + line)
  reportRollback(rollback)
  console.error('  backups: ' + describeBackup(backups.manifest))
  console.error('  backups: ' + describeBackup(backups.workspace))
  if (backups.patch) console.error('  backups: ' + describeBackup(backups.patch))
  console.error('  not verified: node_modules/' + PACKAGE + '/package.json')
  if (policy !== null) {
    if (retry !== null) {
      console.error('  The retry with ' + retry.args.join(' ') + (retrySetsCI(retry) ? ' and child environment CI=true' : '') + ' ran, but the resolver still refused a version; any lockfile repair it made was rolled back with the other profile files.')
    }
    const results = planPolicyExclusions(workspaceFile, originalWorkspaceText, policy.offenders, version)
    for (const entry of results) {
      const kind = entry.name === PACKAGE ? 'the package this script upgrades, not a foreign dependency' : 'foreign dependency, not ' + PACKAGE
      console.error('  offending package: ' + entry.name + '@' + entry.version + ' (' + kind + ')')
      if (entry.state === 'suggested') {
        console.error('  not written: the install was refused and the profile was restored; to allow ' + entry.name + '@' + entry.version + ', add this under minimumReleaseAgeExclude in ' + path.basename(workspaceFile) + ' by hand:')
        console.error(entry.line)
      } else if (entry.state === 'already') {
        console.error('  already excluded in ' + path.basename(workspaceFile) + ':')
        console.error(entry.line)
      } else if (entry.state === 'owned') {
        console.error('  explicit decision: ' + PACKAGE + ' is the package this script upgrades; excluding it stays a manual policy decision. Any exclude added for this run was rolled back, so nothing from this run is left in ' + path.basename(workspaceFile) + '.')
        console.error('  decide whether the profile policy allows ' + PACKAGE + '@' + entry.version + ', then add this under minimumReleaseAgeExclude by hand if it does:')
        console.error(entry.line)
        if (entry.reason) console.error('  (the suggested line could not be verified against the restored entry: ' + entry.reason + ')')
      } else {
        console.error('  add this line under minimumReleaseAgeExclude in ' + path.basename(workspaceFile) + ' by hand:')
        console.error(entry.line)
        if (entry.reason) console.error('  (not written automatically: ' + entry.reason + ')')
      }
    }
    if (results.length === 0) {
      console.error('  pnpm refused the resolution on its release-age policy; read the output above for the package it names.')
    }
    const manualExclude = results.some((entry) => entry.state === 'suggested' || entry.state === 'owned' || entry.state === 'manual')
    console.error('')
    console.error('  manual recovery' + (manualExclude ? ' (add the exclude line(s) above by hand first)' : '') + ':')
    let step = 1
    if (manualExclude) {
      console.error('    ' + step + '. add the printed exclude line(s) under minimumReleaseAgeExclude in ' + path.basename(workspaceFile) + ' (only if the profile policy allows them)')
      step += 1
    }
    console.error('    ' + step + '. re-run the upgrade: node scripts/upgrade-profile.mjs --profile "' + directory + '" --version ' + version + ' --apply')
    console.error('       (it re-applies the pin and the ' + PACKAGE + ' exclude, recovers a broken/stale/non-TTY install with one bounded recovery retry, and runs the install)')
    step += 1
    console.error('    ' + step + '. verify node_modules/' + PACKAGE + '/package.json reports ' + version)
    step += 1
    console.error('    ' + step + '. reload the Host, then check tower_mode.pluginVersion reads the same version')
    if (!rollback.ok) console.error(rollbackHint(directory, backups, version))
    return 1
  }
  if (retry !== null) {
    const flags = retry.args.join(' ')
    const ci = retrySetsCI(retry)
    const retryEnvironment = ci ? ' with CI=true in the pnpm child environment' : ''
    const powerShellEnv = ci ? "$env:CI = 'true'; " : ''
    const bashEnv = ci ? 'CI=true ' : ''
    console.error('  automatic recovery exhausted: the one bounded retry already ran pnpm install --prefer-offline ' + flags + retryEnvironment + ' after ' + retry.code + ', and it also failed (status ' + status + ').')
    console.error('  do not rerun this script unchanged as the only next step; the profile edits were rolled back and the same failure is expected until the condition below is fixed.')
    console.error('  manual recovery:')
    console.error('    1. ' + exhaustedRecoveryHint(directory, retry))
    console.error('    2. in "' + directory + '", run pnpm with the flags and environment the retry actually used:')
    console.error('         PowerShell: ' + powerShellEnv + 'pnpm install --prefer-offline ' + flags)
    console.error('         bash:       ' + bashEnv + 'pnpm install --prefer-offline ' + flags)
    console.error('       (the profile files were restored to their pre-run state; after a manual install succeeds, rerun this upgrade script to apply the pin and verify the version)')
    console.error('    3. verify node_modules/' + PACKAGE + '/package.json reports ' + version + ', then reload the Host and check tower_mode.pluginVersion')
    if (!rollback.ok) console.error(rollbackHint(directory, backups, version))
    return 1
  }
  console.error('  retry: node scripts/upgrade-profile.mjs --profile "' + directory + '" --version ' + version + ' --apply')
  if (!rollback.ok) console.error(rollbackHint(directory, backups, version))
  return 1
}

function printPlan({
  directory,
  version,
  manifest,
  manifestEdit,
  exclusionEdit,
  pnpm,
  apply,
  needsInstall,
  legacyManifest,
  patchFile,
  patchCleanup,
  stalePackages,
}) {
  const heading = apply ? 'upgrade-profile: applying the profile upgrade' : 'upgrade-profile: dry run (no files will be changed)'
  console.log(heading)
  console.log(`  profile:   ${directory}`)
  console.log(`  version:   ${version}`)
  console.log(`  package:   ${manifest.file}`)
  console.log(`  workspace: ${path.join(directory, 'pnpm-workspace.yaml')}`)
  console.log(`  pnpm:      ${pnpm}`)
  if (legacyManifest.total > 0 || patchCleanup.legacyRows.length > 0 || stalePackages.length > 0 || patchCleanup.pending.length > 0) {
    console.log('')
    for (const line of legacyPlanLines({ directory, version, legacyManifest, patchFile, patchCleanup, stalePackages })) console.log(line)
  }
  console.log('')
  console.log(`  1. back up package.json -> ${path.basename(manifest.file)}.bak-${version}`)
  console.log(`     back up pnpm-workspace.yaml -> pnpm-workspace.yaml.bak-${version}`)
  if (patchCleanup.changed) {
    console.log(`     back up cordis.patch.yml -> ${path.basename(patchFile)}.bak-${version}`)
  }
  if (manifestEdit.changed) {
    console.log(`  2. package.json ${manifest.section}.${PACKAGE}: "${manifest.spec}" -> "${version}"`)
    for (const removed of manifestEdit.legacyRemoved ?? []) {
      console.log(`     legacy migration: remove ${legacyRecordLine(removed)}`)
    }
  } else {
    console.log(`  2. package.json ${manifest.section}.${PACKAGE}: already "${version}" (unchanged)`)
  }
  if (exclusionEdit.changed) {
    console.log('  3. pnpm-workspace.yaml minimumReleaseAgeExclude:')
    if (exclusionEdit.multiline) {
      console.log('     before (the whole folded item):')
      for (const line of exclusionEdit.beforeLines) console.log('       ' + line)
      console.log('     -> after (appended to the last continuation line):')
      for (const line of exclusionEdit.afterLines) console.log('       ' + line)
    } else {
      console.log('       - ' + exclusionEdit.before)
      console.log('     ->')
      console.log('       - ' + exclusionEdit.after)
    }
  } else {
    console.log('  3. pnpm-workspace.yaml minimumReleaseAgeExclude: already contains || ' + version + ' (unchanged)')
  }
  if (patchCleanup.changed) {
    for (const row of patchCleanup.removed) {
      console.log(`     legacy migration: remove ${describeLegacyPatchRow(row)} from cordis.patch.yml`)
    }
  }
  if (stalePackages.length > 0) {
    for (const entry of stalePackages) {
      console.log(`     legacy migration: move stale node_modules/${entry.name} aside with a .bak-${version} backup`)
    }
  }
  if (needsInstall) {
    console.log('  4. pnpm install --prefer-offline   (cwd: ' + directory + ')')
    console.log('     one bounded retry recovers a broken lockfile (--fix-lockfile, inherited pnpm environment) or a')
    console.log('     stale/outdated lockfile / non-TTY node_modules purge (--no-frozen-lockfile, CI=true child pnpm).')
    console.log('     a release-age refusal is never retried or bypassed; it prints the offending package and the exact')
    console.log('     minimumReleaseAgeExclude line (never written for ' + PACKAGE + '). A refused install or failed verification')
    console.log('     restores the pre-run profile files.')
  } else {
    console.log('  4. pnpm install: not needed (the pin, the release-age exclusion and the installed version already agree;')
    console.log('     the legacy cleanup edits are verified without a package-manager change)')
  }
  console.log('  5. verify node_modules/' + PACKAGE + '/package.json reports ' + version + ', then reload the Host and check tower_mode.pluginVersion')
  console.log('')
}

async function main() {
  const options = parseArgs(process.argv.slice(2), {
    flags: { '--apply': 'apply', '--help': 'help' },
    values: { '--profile': 'profile', '--version': 'version', '--pnpm': 'pnpm' },
  })
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  if (typeof options.profile !== 'string') throw usage('--profile <dir> is required')
  if (typeof options.version !== 'string') throw usage('--version <version> is required')
  if (!VERSION.test(options.version)) {
    throw refuse(`--version must be an exact release version like 2.9.13, got ${JSON.stringify(options.version)}`)
  }

  const directory = profileDirectory(options.profile)
  const manifest = readManifest(directory)
  const workspaceFile = path.join(directory, 'pnpm-workspace.yaml')
  const workspaceText = readText(workspaceFile)
  if (workspaceText === null) {
    throw refuse(
      `${workspaceFile} not found: the profile needs a minimumReleaseAgeExclude entry for ${PACKAGE}`,
    )
  }
  const exclusion = locateExclusion(workspaceFile, workspaceText)

  const legacyManifest = scanLegacyManifest(manifest.data)
  const patchFile = path.join(directory, 'cordis.patch.yml')
  const patchText = readText(patchFile)
  const patchCleanup = patchText === null
    ? { original: null, text: null, changed: false, legacyRows: [], removed: [], pending: [] }
    : inspectLegacyPatch(patchText)
  const stalePackages = findStaleLegacyPackages(directory)
  if (patchCleanup.pending.length > 0) {
    throw pendingLegacyMigrationError({
      directory,
      version: options.version,
      patchFile,
      legacyManifest,
      patchCleanup,
      stalePackages,
    })
  }

  const manifestEdit = legacyManifest.total > 0
    ? editManifestWithLegacy(manifest, options.version, legacyManifest)
    : editManifest(manifest, options.version)
  if (legacyManifest.total > 0) manifestEdit.legacyRemoved = manifestEdit.removed
  const exclusionEdit = editExclusion(workspaceFile, exclusion, options.version)
  const installed = installedVersion(directory)
  const legacyWork = legacyManifest.total > 0 || patchCleanup.changed || stalePackages.length > 0
  const needsInstall = manifestEdit.changed || exclusionEdit.changed || installed !== options.version

  // The only true no-op: the pin, the release-age exclusion, the installed
  // bytes and the legacy UI migration state already agree, so there is nothing
  // an install or cleanup could improve.
  if (!manifestEdit.changed && !exclusionEdit.changed && !legacyWork && installed === options.version) {
    console.log(`upgrade-profile: nothing to do — ${PACKAGE} ${options.version} is already pinned, excluded and installed in ${directory}`)
    console.log(`  installed: node_modules/${PACKAGE}/package.json version ${installed}`)
    console.log(`  expected tower_mode.pluginVersion after reload: ${options.version}`)
    return 0
  }

  const pnpm = needsInstall ? resolvePnpm(options.pnpm) : '(not needed: installed version already verified)'
  printPlan({
    directory,
    version: options.version,
    manifest,
    manifestEdit,
    exclusionEdit,
    pnpm,
    apply: options.apply === true,
    needsInstall,
    legacyManifest,
    patchFile,
    patchCleanup,
    stalePackages,
  })

  if (options.apply !== true) {
    console.log('dry run: no files were changed; pass --apply to execute.')
    return 0
  }

  const patchChanged = patchCleanup.changed && patchText !== null
  let snapshots
  try {
    snapshots = {
      manifest: snapshotFile(manifest.file),
      workspace: snapshotFile(workspaceFile),
      lockfile: snapshotFile(path.join(directory, 'pnpm-lock.yaml')),
    }
    if (patchChanged) snapshots.patch = snapshotFile(patchFile)
  } catch (error) {
    throw refuse(
      'snapshot failed before any edit: ' + (error && error.message ? error.message : String(error)) +
        '\n  no profile file was changed. Check that --profile is readable and retry.',
    )
  }
  let backups
  try {
    backups = {
      manifest: backUp(manifest.file, options.version),
      workspace: backUp(workspaceFile, options.version),
    }
    if (patchChanged) backups.patch = backUp(patchFile, options.version)
  } catch (error) {
    throw refuse(
      'backup failed before any edit: ' + (error && error.message ? error.message : String(error)) +
        '\n  no profile file was changed. Check that --profile is writable and retry.',
    )
  }
  console.log('  backup: ' + describeBackup(backups.manifest))
  console.log('  backup: ' + describeBackup(backups.workspace))
  if (backups.patch) console.log('  backup: ' + describeBackup(backups.patch))
  console.log('')

  const changed = []
  const originalWorkspaceText = snapshots.workspace.exists ? snapshots.workspace.bytes.toString('utf8') : workspaceText
  try {
    if (manifestEdit.changed) {
      writeText(manifest.file, manifestEdit.text)
      changed.push('package.json ' + manifest.section + '.' + PACKAGE + ' "' + manifest.spec + '" -> "' + options.version + '"')
      for (const removed of manifestEdit.legacyRemoved ?? []) {
        changed.push('package.json legacy ' + legacyRecordLine(removed) + ' removed')
      }
    }
    if (exclusionEdit.changed) {
      writeText(workspaceFile, exclusionEdit.text)
      changed.push('pnpm-workspace.yaml minimumReleaseAgeExclude appended "|| ' + options.version + '"')
    }
    if (patchChanged) {
      writeText(patchFile, patchCleanup.text)
      for (const row of patchCleanup.removed) {
        changed.push('cordis.patch.yml legacy ' + describeLegacyPatchRow(row) + ' removed')
      }
    }
  } catch (error) {
    console.error('upgrade-profile: edit failed: ' + (error && error.message ? error.message : String(error)))
    const rollback = rollbackProfile(snapshots)
    if (rollback.ok) {
      console.error('  The profile files were restored to their pre-run state; the edit did not finish.')
    } else {
      console.error('  The profile files could NOT be fully restored; the edit did not finish.')
    }
    for (const line of changed) console.error('  ' + (rollback.ok ? 'reverted: ' : 'attempted: ') + line)
    reportRollback(rollback)
    console.error('  backups: ' + describeBackup(backups.manifest))
    console.error('  backups: ' + describeBackup(backups.workspace))
    if (backups.patch) console.error('  backups: ' + describeBackup(backups.patch))
    if (!rollback.ok) console.error(rollbackHint(directory, backups, options.version))
    return 1
  }

  let verified = installed
  if (needsInstall) {
    console.log('  running: pnpm install --prefer-offline (cwd: ' + directory + ')')
    const install = installWithRecovery(pnpm, directory)
    if (!install.result.ok) {
      const rollback = rollbackProfile(snapshots)
      return reportInstallFailure({
        directory,
        version: options.version,
        status: install.result.status,
        retry: install.retry,
        policy: policyViolation(install.result.output),
        workspaceFile,
        originalWorkspaceText,
        changed,
        backups,
        rollback,
      })
    }
    if (install.retry !== null) {
      const recoveryEnvironment = retrySetsCI(install.retry) ? ' (child environment CI=true)' : ''
      console.log('  install recovery: one bounded retry succeeded with pnpm ' + install.result.argv.join(' ') + recoveryEnvironment)
    }

    verified = waitForInstalledVersion(directory, options.version)
    if (verified !== options.version) {
      const recoveryEnvironment = retrySetsCI(install.retry) ? ', child environment CI=true' : ''
      const retriedNote = install.retry === null
        ? ''
        : ' (recovered with pnpm ' + install.result.argv.join(' ') + recoveryEnvironment + ')'
      console.error('upgrade-profile: pnpm install finished' + retriedNote + ', but after waiting up to ' + (VERIFY_TIMEOUT_MS / 1000) + 's node_modules/' + PACKAGE + '/package.json reports ' + (verified ?? 'nothing') + ', expected ' + options.version)
      const rollback = rollbackProfile(snapshots)
      if (rollback.ok) {
        console.error('  The profile files were restored to their pre-run state; the installed version was not verified.')
      } else {
        console.error('  The profile files could NOT be fully restored; the installed version was not verified.')
      }
      for (const line of changed) console.error('  ' + (rollback.ok ? 'reverted: ' : 'attempted: ') + line)
      reportRollback(rollback)
      console.error('  backups: ' + describeBackup(backups.manifest))
      console.error('  backups: ' + describeBackup(backups.workspace))
      if (backups.patch) console.error('  backups: ' + describeBackup(backups.patch))
      if (!rollback.ok) console.error(rollbackHint(directory, backups, options.version))
      return 1
    }
  }

  const remainingStale = findStaleLegacyPackages(directory)
  const movedPackages = []
  for (const entry of remainingStale) {
    try {
      movedPackages.push({ name: entry.name, from: entry.path, to: moveStaleLegacyPackage(entry, options.version) })
    } catch (error) {
      console.error('upgrade-profile: PENDING LEGACY UI MIGRATION — a stale legacy dsh-tower-ui/tower-ui package could not be moved aside from the profile:')
      console.error('  ' + entry.path + ': ' + (error && error.message ? error.message : String(error)))
      console.error(`  exact remediation: remove the legacy dsh-tower-ui/tower-ui package from ${directory} (for example \`pnpm remove dsh-tower-ui\` in the profile, or delete/move the stale node_modules entry after quitting DSH), then reload the profile.`)
      console.error(`  keep only dsh-tower; the profile was otherwise upgraded to ${options.version} and its backups remain in place.`)
      return 1
    }
  }

  const residualLegacy = verifyLegacyCleanup(directory, manifest.file, patchFile)
  if (residualLegacy.length > 0) {
    console.error('upgrade-profile: PENDING LEGACY UI MIGRATION — the retired separate dsh-tower-ui/tower-ui bundle is still referenced after the attempted cleanup; the migration is not reported as successful:')
    for (const issue of residualLegacy) console.error('  - ' + issue)
    console.error(`  exact remediation: remove the legacy dsh-tower-ui/tower-ui entries from ${directory} (the package.json dependency and dsh.profile.bundles entry, and the profile cordis.patch.yml row), or run \`pnpm remove dsh-tower-ui\` in the profile and \`dsh plugin --profile <name> remove dsh-tower-ui\`, then reload DSH and re-run:`)
    console.error(`    node scripts/upgrade-profile.mjs --profile "${directory}" --version ${options.version} --apply`)
    console.error('  keep only dsh-tower; no separate UI package is reintroduced.')
    return 1
  }

  console.log('')
  if (legacyManifest.total > 0 || patchCleanup.legacyRows.length > 0 || stalePackages.length > 0) {
    console.log('upgrade-profile: legacy UI migration complete — no legacy dsh-tower-ui/tower-ui dependency, dsh.profile.bundles entry or loader row remains.')
    for (const dependency of legacyManifest.dependencies) {
      console.log(`  removed: ${legacyRecordLine({ kind: 'dependency', ...dependency })}`)
    }
    for (const bundle of legacyManifest.bundles) {
      console.log(`  removed: ${legacyRecordLine({ kind: 'bundle', ...bundle })}`)
    }
    for (const row of patchCleanup.removed) {
      console.log(`  removed: ${describeLegacyPatchRow(row)}${backups.patch ? ' (backup ' + path.basename(backups.patch.path) + ')' : ''}`)
    }
    if (stalePackages.length > 0 && movedPackages.length === 0) {
      for (const entry of stalePackages) console.log(`  pruned by pnpm install: node_modules/${entry.name}`)
    }
    for (const moved of movedPackages) {
      console.log(`  moved stale legacy package: node_modules/${moved.name} -> ${path.relative(directory, moved.to).replace(/\\/g, '/')}`)
    }
    console.log('  root UI: dsh-tower owns the merged Web UI; reload DSH to activate it. The 3.0.x compatibility window that suppressed duplicate root registration ended with the legacy row removed (remove before 3.1.0).')
  }
  console.log('upgrade-profile: applied ' + PACKAGE + '@' + verified)
  console.log('  installed: node_modules/' + PACKAGE + '/package.json version ' + verified)
  console.log('  expected tower_mode.pluginVersion after reload: ' + verified)
  console.log('  next: reload the Host (/tower reload or restart DSH), then call tower_mode; pluginVersion must read the same value.')
  return 0
}

await runMain(import.meta.url, main, { errorPrefix: 'upgrade-profile', usage: USAGE })
