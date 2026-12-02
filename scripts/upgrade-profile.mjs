#!/usr/bin/env node
// Upgrade a DSH profile's pinned dsh-tower without the running plugin manager (#298).
//
// On 2.9.12 `plugin_manager({action:"remove_bundle", target:"dsh-tower"})` returns
// `bundle-in-use`: the check reads the live loader, and the `tower-host` row it
// means is loaded from the profile patch, so it is neither in the plugin list nor
// addressable (`set_plugin tower-host` -> unknown-plugin, `include:tower-host` ->
// unaddressable). Editing the overlay row does not clear it either. `install_bundle`
// then refuses the release as `already-installed`.
//
// What works — and what this script automates — is the profile edit itself:
// pin the dependency in <profile>/package.json, add the release to that package's
// `minimumReleaseAgeExclude` entry in <profile>/pnpm-workspace.yaml, run
// `pnpm install --prefer-offline`, then read the installed package version back.
//
// Dry-run is the default. `--apply` backs both files up first and never rolls
// back silently: if pnpm fails, the backups stay, the edits stay, and the report
// says exactly what changed and what was not verified. The script never talks to
// the running Host, never starts a server, and writes only inside --profile.
//
// Usage:
//   node scripts/upgrade-profile.mjs --profile <dir> --version <version> [--apply] [--pnpm <file>]
//
// `--pnpm` is the test/explicit-binary seam: a .js/.mjs/.cjs shim is run with the
// current Node, a .cmd/.bat goes through ComSpec on Windows, anything else is
// executed directly. Without it, pnpm is resolved from PATH.
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs, runMain, UsageError } from './lib/cli.mjs'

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
profile, and verifies <profile>/node_modules/dsh-tower/package.json.`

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

/**
 * Locate the `dsh-tower@...` list item under `minimumReleaseAgeExclude`.
 * Returns the line index and the pieces needed to rewrite exactly that line.
 */
function locateExclusion(file, text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const lines = text.split(/\r?\n/)
  const keyIndex = lines.findIndex((line) => /^minimumReleaseAgeExclude:\s*(?:#.*)?$/.test(line))
  if (keyIndex < 0) {
    const inline = lines.findIndex((line) => /^minimumReleaseAgeExclude\s*:/.test(line))
    if (inline >= 0) {
      throw refuse(`${file}:${inline + 1}: minimumReleaseAgeExclude is not a plain YAML list; edit it by hand`)
    }
    throw refuse(`${file} has no minimumReleaseAgeExclude list: the profile must exclude ${PACKAGE} from the release-age wait`)
  }
  const entries = []
  for (let index = keyIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') continue
    if (!/^\s/.test(line)) break
    const item = line.match(/^(\s*)-(\s+)(.*)$/)
    if (!item) continue
    const { value, comment } = splitYamlComment(item[3])
    const parsed = unquoteYaml(value)
    if (!parsed.inner.startsWith(`${PACKAGE}@`)) continue
    entries.push({ index, prefix: `${item[1]}-${item[2]}`, quote: parsed.quote, range: parsed.inner, comment })
  }
  if (entries.length === 0) {
    throw refuse(
      `${file}: minimumReleaseAgeExclude has no ${PACKAGE}@... entry; add one (the profile plugin install normally writes it) and retry`,
    )
  }
  if (entries.length > 1) {
    throw refuse(`${file}: minimumReleaseAgeExclude has ${entries.length} ${PACKAGE} entries; keep one and retry`)
  }
  const entry = entries[0]
  const versions = entry.range
    .slice(PACKAGE.length + 1)
    .split('||')
    .map((part) => part.trim())
  return { eol, lines, entry, versions }
}

function editExclusion(file, located, version) {
  const { entry } = located
  if (located.versions.includes(version)) {
    return { text: located.lines.join(located.eol), changed: false, before: entry.range, after: entry.range }
  }
  const after = `${entry.range} || ${version}`
  const suffix = entry.comment === '' ? '' : ` ${entry.comment}`
  located.lines[entry.index] = `${entry.prefix}${entry.quote}${after}${entry.quote}${suffix}`
  return { text: located.lines.join(located.eol), changed: true, before: entry.range, after }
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
 * Run `pnpm install --prefer-offline` in the profile. No shell string is built
 * for POSIX and no user input is interpolated: a JS shim runs under this Node,
 * a Windows batch file runs under cmd.exe with `windowsVerbatimArguments` and a
 * quote pair that `cmd /s` strips once (so a resolved path with spaces survives),
 * and everything else is executed directly with `shell: false`. The only argv
 * passed is the fixed install command.
 */
function runInstall(pnpm, directory) {
  const args = ['install', '--prefer-offline']
  const options = {
    cwd: directory,
    env: process.env,
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  }
  const extension = path.extname(pnpm).toLowerCase()
  if (extension === '.js' || extension === '.mjs' || extension === '.cjs') {
    execFileSync(process.execPath, [pnpm, ...args], options)
    return
  }
  if (process.platform === 'win32' && (extension === '.cmd' || extension === '.bat')) {
    const line = `""${pnpm}" ${args.join(' ')}"`
    execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', line], {
      ...options,
      windowsVerbatimArguments: true,
    })
    return
  }
  execFileSync(pnpm, args, options)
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

/** Write in the same directory, then rename, so a crash cannot leave a half file. */
function writeText(file, text) {
  const temporary = `${file}.upgrade-${process.pid}.tmp`
  fs.writeFileSync(temporary, text)
  fs.renameSync(temporary, file)
}

function describeBackup(backup) {
  const kept = backup.kept ? ', existing backup kept' : ''
  return `${backup.path} (${backup.bytes} bytes, sha256 ${backup.hash}${kept})`
}

function rollbackHint(directory, backups, version) {
  return [
    `  roll back: copy ${path.basename(backups.manifest.path)} and ${path.basename(backups.workspace.path)} over the originals,`,
    `             then run \`pnpm install --prefer-offline\` in ${directory}`,
    `             (the backups are the pre-upgrade state for ${version}).`,
  ].join('\n')
}

function printPlan({ directory, version, manifest, manifestEdit, exclusionEdit, pnpm, apply }) {
  const heading = apply ? 'upgrade-profile: applying the profile upgrade' : 'upgrade-profile: dry run (no files will be changed)'
  console.log(heading)
  console.log(`  profile:   ${directory}`)
  console.log(`  version:   ${version}`)
  console.log(`  package:   ${manifest.file}`)
  console.log(`  workspace: ${path.join(directory, 'pnpm-workspace.yaml')}`)
  console.log(`  pnpm:      ${pnpm}`)
  console.log('')
  console.log(`  1. back up package.json -> ${path.basename(manifest.file)}.bak-${version}`)
  console.log(`     back up pnpm-workspace.yaml -> pnpm-workspace.yaml.bak-${version}`)
  if (manifestEdit.changed) {
    console.log(`  2. package.json ${manifest.section}.${PACKAGE}: "${manifest.spec}" -> "${version}"`)
  } else {
    console.log(`  2. package.json ${manifest.section}.${PACKAGE}: already "${version}" (unchanged)`)
  }
  if (exclusionEdit.changed) {
    console.log(`  3. pnpm-workspace.yaml minimumReleaseAgeExclude:`)
    console.log(`       - ${exclusionEdit.before}`)
    console.log(`     ->`)
    console.log(`       - ${exclusionEdit.after}`)
  } else {
    console.log(`  3. pnpm-workspace.yaml minimumReleaseAgeExclude: already contains || ${version} (unchanged)`)
  }
  console.log(`  4. pnpm install --prefer-offline   (cwd: ${directory})`)
  console.log(`  5. verify node_modules/${PACKAGE}/package.json reports ${version}, then reload the Host and check tower_mode.pluginVersion`)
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

  const manifestEdit = editManifest(manifest, options.version)
  const exclusionEdit = editExclusion(workspaceFile, exclusion, options.version)
  const installed = installedVersion(directory)

  // The only true no-op: the pin, the release-age exclusion and the installed
  // bytes already agree, so there is nothing an install could improve.
  if (!manifestEdit.changed && !exclusionEdit.changed && installed === options.version) {
    console.log(`upgrade-profile: nothing to do — ${PACKAGE} ${options.version} is already pinned, excluded and installed in ${directory}`)
    console.log(`  installed: node_modules/${PACKAGE}/package.json version ${installed}`)
    console.log(`  expected tower_mode.pluginVersion after reload: ${options.version}`)
    return 0
  }

  const pnpm = resolvePnpm(options.pnpm)
  printPlan({
    directory,
    version: options.version,
    manifest,
    manifestEdit,
    exclusionEdit,
    pnpm,
    apply: options.apply === true,
  })

  if (options.apply !== true) {
    console.log('dry run: no files were changed; pass --apply to execute.')
    return 0
  }

  let backups
  try {
    backups = {
      manifest: backUp(manifest.file, options.version),
      workspace: backUp(workspaceFile, options.version),
    }
  } catch (error) {
    throw refuse(
      `backup failed before any edit: ${error?.message ?? error}\n` +
        `  no profile file was changed. Check that --profile is writable and retry.`,
    )
  }
  console.log(`  backup: ${describeBackup(backups.manifest)}`)
  console.log(`  backup: ${describeBackup(backups.workspace)}`)
  console.log('')

  const changed = []
  try {
    if (manifestEdit.changed) {
      writeText(manifest.file, manifestEdit.text)
      changed.push(`package.json ${manifest.section}.${PACKAGE} "${manifest.spec}" -> "${options.version}"`)
    }
    if (exclusionEdit.changed) {
      writeText(workspaceFile, exclusionEdit.text)
      changed.push(`pnpm-workspace.yaml minimumReleaseAgeExclude appended "|| ${options.version}"`)
    }
  } catch (error) {
    console.error(`upgrade-profile: edit failed: ${error?.message ?? error}`)
    console.error('  The profile files were not rolled back.')
    for (const line of changed) console.error(`  changed: ${line}`)
    console.error(`  backups: ${describeBackup(backups.manifest)}`)
    console.error(`  backups: ${describeBackup(backups.workspace)}`)
    console.error(rollbackHint(directory, backups, options.version))
    return 1
  }

  console.log(`  running: pnpm install --prefer-offline (cwd: ${directory})`)
  try {
    runInstall(pnpm, directory)
  } catch (error) {
    const status = error?.status ?? error?.code ?? 'unknown'
    console.error(`upgrade-profile: pnpm install failed (${status}) in ${directory}`)
    console.error('  The profile files were NOT rolled back; the install did not finish.')
    for (const line of changed) console.error(`  changed: ${line}`)
    console.error(`  backups: ${describeBackup(backups.manifest)}`)
    console.error(`  backups: ${describeBackup(backups.workspace)}`)
    console.error(`  not verified: node_modules/${PACKAGE}/package.json`)
    console.error(`  retry: node scripts/upgrade-profile.mjs --profile "${directory}" --version ${options.version} --apply`)
    console.error(rollbackHint(directory, backups, options.version))
    return 1
  }

  const verified = installedVersion(directory)
  if (verified !== options.version) {
    console.error(`upgrade-profile: pnpm install finished, but node_modules/${PACKAGE}/package.json reports ${verified ?? 'nothing'}, expected ${options.version}`)
    console.error('  The profile files were NOT rolled back.')
    for (const line of changed) console.error(`  changed: ${line}`)
    console.error(`  backups: ${describeBackup(backups.manifest)}`)
    console.error(`  backups: ${describeBackup(backups.workspace)}`)
    console.error(rollbackHint(directory, backups, options.version))
    return 1
  }

  console.log('')
  console.log(`upgrade-profile: applied ${PACKAGE}@${verified}`)
  console.log(`  installed: node_modules/${PACKAGE}/package.json version ${verified}`)
  console.log(`  expected tower_mode.pluginVersion after reload: ${verified}`)
  console.log('  next: reload the Host (/tower reload or restart DSH), then call tower_mode; pluginVersion must read the same value.')
  return 0
}

await runMain(import.meta.url, main, { errorPrefix: 'upgrade-profile', usage: USAGE })
