// Structured release evidence facts, claim parsing, validation and evaluation (#366).
//
// Pure filesystem-only core for scripts/release-evidence.mjs: no network, no
// writes. Kept out of the npm tarball with its CLI; the CLI header documents
// the release-prep flow.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseCompatibility, parseVersion } from '../../host/compatibility.js'
import { releasePlaceholderProblems } from '../check-docs.mjs'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

export const FACTS_SCHEMA = 'dsh-tower.release-evidence-facts'
export const FACTS_VERSION = 1
export const OFFLINE_GLOB = 'tests/*.test.mjs'
export const PROPERTY_GLOB = 'tests/property/*.prop.mjs'
/** The default shard runner's largest batch (`scripts/test-shards.mjs`). */
export const MAX_BATCH_FILES = 25
export const COMPATIBILITY_FILE = 'COMPATIBILITY.md'
export const EVIDENCE_FILE = 'tests/README.md'
export const SUPPORT_FILE = 'scripts/support.json'
export const PACK_MANIFEST_FILE = 'scripts/pack-manifest.txt'
const FACTS_LABEL = 'facts.json'
export const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const EVIDENCE_BLOCK = /^###\s+(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\s+release evidence\s+\((\d{4}-\d{2}-\d{2})\)\s*$/

export const USAGE = `usage:
  node scripts/release-evidence.mjs --check --facts <facts.json> [--root <dir>] [--json]
  node scripts/release-evidence.mjs --emit <facts.json> --shards-summary <summary.json> --shards-log <run.log> --property-log <property.log> [options]
  node scripts/release-evidence.mjs --render --facts <facts.json> [--root <dir>]

  --check                 validate the facts and compare the newest release claims
  --facts <file>          dev-only facts JSON (required by --check and --render)
  --emit <file>           write facts JSON from the measured outputs below
  --shards-summary <file> JSON written by scripts/test-shards.mjs --summary
  --shards-log <file>     raw offline shard run output (Node test summaries)
  --property-log <file>   raw \`node --test tests/property/*.prop.mjs\` output
  --version <x.y.z>       release version (default: package.json version)
  --verified-on <date>    measured verification date YYYY-MM-DD (optional)
  --mount-status <state>  measured mount smoke status; use "pass" to record a green smoke
  --mount-duration <text> measured free text from the mount smoke log, verbatim (optional)
  --mount-wall <text>     measured wall-clock free text, verbatim (optional)
  --render                print the canonical facts clause for the newest row
  --root <dir>            repository root (default: this package)
  --json                  print the check result as JSON
  --help                  print this text

The facts file is not committed. \`--emit\` refuses a non-green shard summary or
property log, non-zero cancelled/todo counts and arithmetic drift; it never
computes a wall-clock duration.`

// --- small helpers ---------------------------------------------------------

export const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
export const isCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const toCount = (value) => Number(String(value).replace(/,/g, ''))

export function readJsonFile(file, label) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`${label}: cannot read ${file}: ${error?.message ?? error}`)
  }
  try {
    return JSON.parse(text)
  } catch (error) {
    throw new Error(`${label}: ${file} is not valid JSON: ${error?.message ?? error}`)
  }
}

export function readTextFile(file, label) {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (error) {
    throw new Error(`${label}: cannot read ${file}: ${error?.message ?? error}`)
  }
}

/** Repository-relative POSIX paths for one glob, in stable sorted order. */
export function listMatchingFiles(root, glob) {
  return fs
    .globSync(glob, { cwd: root })
    .map((file) => file.split(path.sep).join('/'))
    .sort()
}

/** Non-empty manifest lines, the same count `npm pack` produced and reviewed. */
export function readPackManifest(root) {
  return readTextFile(path.join(root, PACK_MANIFEST_FILE), 'pack manifest')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

export function readTreeFacts(root) {
  const support = readJsonFile(path.join(root, SUPPORT_FILE), SUPPORT_FILE)
  const packageJson = readJsonFile(path.join(root, 'package.json'), 'package.json')
  return {
    offlineFiles: listMatchingFiles(root, OFFLINE_GLOB),
    propertyFiles: listMatchingFiles(root, PROPERTY_GLOB),
    packFiles: readPackManifest(root),
    support,
    packageVersion: packageJson?.version ?? null,
  }
}

// --- facts shape, arithmetic and tree agreement ----------------------------

function requireObject(problems, field, value) {
  if (isObject(value)) return true
  problems.push(`${FACTS_LABEL}: ${field} expected object, actual ${JSON.stringify(value)}`)
  return false
}

function requireCount(problems, field, value, { min = 0, max = Infinity } = {}) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max) return true
  const range = max === Infinity ? `integer >= ${min}` : `integer ${min}..${max}`
  problems.push(`${FACTS_LABEL}: ${field} expected ${range}, actual ${JSON.stringify(value)}`)
  return false
}

function requireText(problems, field, value) {
  if (typeof value === 'string' && value.trim() !== '') return true
  problems.push(`${FACTS_LABEL}: ${field} expected non-empty string, actual ${JSON.stringify(value)}`)
  return false
}

/** Expected batch sizes for the shard runner's plan: full batches, short last one. */
export function expectedBatchSizes(files, batchLimit = MAX_BATCH_FILES) {
  const batches = files > 0 ? Math.ceil(files / batchLimit) : 0
  return Array.from({ length: batches }, (_, index) => Math.min(batchLimit, files - index * batchLimit))
}

/**
 * Validate facts shape, arithmetic, batch rule and agreement with the tree.
 * @returns {{ problems: string[], shapeOk: boolean, derived: object|null }}
 */
export function validateFactsAgainstTree(facts, root, factsLabel = FACTS_LABEL) {
  const shapeProblems = []
  const problems = []
  const push = (message) => shapeProblems.push(message.replaceAll(`${FACTS_LABEL}:`, `${factsLabel}:`))
  let derived = null
  try {
    derived = readTreeFacts(root)
  } catch (error) {
    shapeProblems.push(`${factsLabel}: ${error?.message ?? error}`)
  }
  if (!isObject(facts)) {
    shapeProblems.push(`${factsLabel}: expected a JSON object, actual ${JSON.stringify(facts)}`)
    return { problems: shapeProblems, shapeOk: false, derived }
  }
  if (facts.schema !== FACTS_SCHEMA) {
    push(`${FACTS_LABEL}: schema expected ${JSON.stringify(FACTS_SCHEMA)}, actual ${JSON.stringify(facts.schema)}`)
  }
  if (facts.schemaVersion !== FACTS_VERSION) {
    push(`${FACTS_LABEL}: schemaVersion expected ${FACTS_VERSION}, actual ${JSON.stringify(facts.schemaVersion)}`)
  }

  const releaseOk = requireObject(shapeProblems, 'release', facts.release)
  if (releaseOk) {
    if (requireText(shapeProblems, 'release.version', facts.release.version)) {
      if (!EXACT_VERSION.test(facts.release.version) || !parseVersion(facts.release.version)) {
        push(`${FACTS_LABEL}: release.version expected an exact semver version, actual ${JSON.stringify(facts.release.version)}`)
      }
    }
    if (facts.release.verifiedOn !== undefined && !ISO_DATE.test(String(facts.release.verifiedOn))) {
      push(`${FACTS_LABEL}: release.verifiedOn expected YYYY-MM-DD, actual ${JSON.stringify(facts.release.verifiedOn)}`)
    }
  }

  const tests = facts.tests
  const testsOk = requireObject(shapeProblems, 'tests', tests)
  let testsCountsValid = false
  let testsFilesValid = false
  if (testsOk) {
    testsCountsValid = Boolean(
      requireCount(shapeProblems, 'tests.total', tests.total) &&
        requireCount(shapeProblems, 'tests.pass', tests.pass) &&
        requireCount(shapeProblems, 'tests.skip', tests.skip) &&
        requireCount(shapeProblems, 'tests.fail', tests.fail),
    )
    testsFilesValid = requireCount(shapeProblems, 'tests.files', tests.files)
    requireCount(shapeProblems, 'tests.batches', tests.batches)
    // Schema v1 facts always carry the complete shard plan and file list: the
    // emitter writes them, and the gate must not silently skip a missing list
    // or batch plan.
    requireCount(shapeProblems, 'tests.batchLimit', tests.batchLimit, { min: 1, max: MAX_BATCH_FILES })
    if (!Array.isArray(tests.batchSizes) || tests.batchSizes.some((size) => !isCount(size) || size < 1)) {
      push(`${FACTS_LABEL}: tests.batchSizes expected an array of positive integers, actual ${JSON.stringify(tests.batchSizes)}`)
    }
    if (!Array.isArray(tests.fileList) || tests.fileList.some((file) => typeof file !== 'string')) {
      push(`${FACTS_LABEL}: tests.fileList expected an array of strings, actual ${JSON.stringify(tests.fileList)}`)
    }
  }

  const property = facts.property
  const propertyOk = requireObject(shapeProblems, 'property', property)
  let propertyCountsValid = false
  let propertyFilesValid = false
  if (propertyOk) {
    propertyCountsValid = Boolean(
      requireCount(shapeProblems, 'property.total', property.total) &&
        requireCount(shapeProblems, 'property.pass', property.pass) &&
        requireCount(shapeProblems, 'property.skip', property.skip) &&
        requireCount(shapeProblems, 'property.fail', property.fail),
    )
    propertyFilesValid = requireCount(shapeProblems, 'property.files', property.files)
  }

  const packOk = requireObject(shapeProblems, 'pack', facts.pack)
  if (packOk) requireCount(shapeProblems, 'pack.files', facts.pack.files)

  const supportOk = requireObject(shapeProblems, 'support', facts.support)
  if (supportOk) {
    requireText(shapeProblems, 'support.node', facts.support.node)
    requireText(shapeProblems, 'support.dsh', facts.support.dsh)
  }

  if (facts.mountSmoke !== undefined) {
    const smokeOk = requireObject(shapeProblems, 'mountSmoke', facts.mountSmoke)
    if (smokeOk) {
      requireText(shapeProblems, 'mountSmoke.status', facts.mountSmoke.status)
      if (facts.mountSmoke.status !== 'pass') {
        push(`${FACTS_LABEL}: mountSmoke.status expected "pass" for a green release claim, actual ${JSON.stringify(facts.mountSmoke.status)}`)
      }
      if (facts.mountSmoke.duration !== undefined) requireText(shapeProblems, 'mountSmoke.duration', facts.mountSmoke.duration)
      if (facts.mountSmoke.wall !== undefined) requireText(shapeProblems, 'mountSmoke.wall', facts.mountSmoke.wall)
    }
  }

  // Arithmetic: total = pass + skip + fail, and no failures in a release claim.
  if (testsOk && testsCountsValid) {
    const sum = tests.pass + tests.skip + tests.fail
    if (tests.total !== sum) {
      push(`${FACTS_LABEL}: tests.total expected ${sum} (pass + skip + fail), actual ${tests.total}`)
    }
    if (tests.fail !== 0) {
      push(`${FACTS_LABEL}: tests.fail expected 0 (a release claim records no failures), actual ${tests.fail}`)
    }
  }
  if (propertyOk && propertyCountsValid) {
    const sum = property.pass + property.skip + property.fail
    if (property.total !== sum) {
      push(`${FACTS_LABEL}: property.total expected ${sum} (pass + skip + fail), actual ${property.total}`)
    }
    if (property.fail !== 0) {
      push(`${FACTS_LABEL}: property.fail expected 0 (a release claim records no failures), actual ${property.fail}`)
    }
  }

  // Allowed sharding rule: the plan produced by scripts/test-shards.mjs, each
  // batch full up to batchLimit (at most 25) with only the last batch short.
  if (testsOk && testsFilesValid) {
    const limit = tests.batchLimit
    if (Number.isSafeInteger(limit) && limit >= 1 && limit <= MAX_BATCH_FILES) {
      const expectedBatches = tests.files > 0 ? Math.ceil(tests.files / limit) : 0
      if (tests.batches !== expectedBatches) {
        push(
          `${FACTS_LABEL}: tests.batches expected ${expectedBatches} (ceil(${tests.files} files / ${limit} per batch)), actual ${JSON.stringify(tests.batches)}`,
        )
      }
      if (Array.isArray(tests.batchSizes)) {
        const expected = expectedBatchSizes(tests.files, limit)
        if (JSON.stringify(tests.batchSizes) !== JSON.stringify(expected)) {
          push(
            `${FACTS_LABEL}: tests.batchSizes expected ${JSON.stringify(expected)} (full batches of at most ${limit}, short last batch), actual ${JSON.stringify(tests.batchSizes)}`,
          )
        }
      }
    }
  }

  if (!derived) return { problems: [...shapeProblems], shapeOk: false, derived }

  // Tree-derived facts.
  if (testsOk && testsFilesValid && tests.files !== derived.offlineFiles.length) {
    push(`${FACTS_LABEL}: tests.files expected ${derived.offlineFiles.length} from ${OFFLINE_GLOB}, actual ${tests.files}`)
  }
  if (testsOk && Array.isArray(tests.fileList)) {
    const expected = derived.offlineFiles
    const actual = tests.fileList
    const missing = expected.filter((file) => !actual.includes(file))
    const extra = actual.filter((file) => !expected.includes(file))
    if (actual.length !== facts.tests.files) {
      push(`${FACTS_LABEL}: tests.fileList expected ${facts.tests.files} entries to match tests.files, actual ${actual.length}`)
    }
    if (missing.length > 0 || extra.length > 0) {
      push(
        `${FACTS_LABEL}: tests.fileList expected the live ${OFFLINE_GLOB} set (${expected.length} files), actual ${actual.length}` +
          `${missing.length > 0 ? `; missing ${missing.join(', ')}` : ''}${extra.length > 0 ? `; extra ${extra.join(', ')}` : ''}`,
      )
    }
  }
  if (propertyOk && propertyFilesValid && property.files !== derived.propertyFiles.length) {
    push(`${FACTS_LABEL}: property.files expected ${derived.propertyFiles.length} from ${PROPERTY_GLOB}, actual ${property.files}`)
  }
  if (packOk && isCount(facts.pack.files) && facts.pack.files !== derived.packFiles.length) {
    push(`${FACTS_LABEL}: pack.files expected ${derived.packFiles.length} from ${PACK_MANIFEST_FILE}, actual ${facts.pack.files}`)
  }
  if (supportOk) {
    for (const key of ['node', 'dsh']) {
      if (typeof facts.support[key] === 'string' && facts.support[key] !== derived.support?.[key]) {
        push(
          `${FACTS_LABEL}: support.${key} expected ${JSON.stringify(derived.support?.[key])} from ${SUPPORT_FILE}, actual ${JSON.stringify(facts.support[key])}`,
        )
      }
    }
  }
  if (releaseOk && typeof facts.release?.version === 'string' && facts.release.version !== derived.packageVersion) {
    push(
      `${FACTS_LABEL}: release.version expected ${JSON.stringify(derived.packageVersion)} from package.json, actual ${JSON.stringify(facts.release.version)}`,
    )
  }

  problems.push(...shapeProblems)
  return { problems, shapeOk: shapeProblems.length === 0, derived }
}

// --- parsing claims out of the newest release prose ------------------------

const COUNT_WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20,
}

/** Parse a small count word ("eight") or a digit string; null when unknown. */
export function parseCountWord(value) {
  const text = String(value ?? '').toLowerCase()
  if (/^\d+$/.test(text)) return Number(text)
  return Object.prototype.hasOwnProperty.call(COUNT_WORDS, text) ? COUNT_WORDS[text] : null
}

function componentCounts(tail) {
  const counts = {}
  for (const match of tail.matchAll(/(\d[\d,]*)\s+(pass|fail|skip|skipped)\b/gi)) {
    const key = match[2].toLowerCase() === 'skipped' ? 'skip' : match[2].toLowerCase()
    if (!(key in counts)) counts[key] = toCount(match[1])
  }
  return counts
}

/**
 * Extract the numeric release claims from a COMPATIBILITY row or an evidence
 * block. Missing claims stay null so the caller can distinguish "not stated"
 * from a disagreeing number.
 */
export function extractReleaseClaims(text) {
  const source = String(text ?? '')
  const claims = { testsTotals: null, testsFiles: null, batches: null, property: null, pack: null }

  for (const match of source.matchAll(/\btotals?\s+(\d[\d,]*)\s+tests:\s*([^;\n]{0,160})/gi)) {
    const counts = componentCounts(match[2])
    if (counts.pass !== undefined && counts.fail !== undefined && counts.skip !== undefined) {
      claims.testsTotals = {
        total: toCount(match[1]),
        pass: counts.pass,
        fail: counts.fail,
        skip: counts.skip,
        index: match.index,
      }
      break
    }
  }
  const filesMatch = /(?:over\s+)?all\s+(\d[\d,]*)\s+`?tests\/\*\.test\.mjs`?\s+files/i.exec(source)
  if (filesMatch) claims.testsFiles = { files: toCount(filesMatch[1]), index: filesMatch.index }

  const batchesMatch =
    /\bin\s+([A-Za-z]+|\d+)\s+sequential\s+(?:node --test\s+)?batches\s+of\s+at\s+most\s+(\d+)\s+files(?:\s*\(([^)]*)\))?/i.exec(source)
  if (batchesMatch) {
    const batches = parseCountWord(batchesMatch[1])
    const batchLimit = Number(batchesMatch[2])
    let batchSizes = null
    if (batchesMatch[3] !== undefined) {
      const parts = batchesMatch[3].split(',').map((part) => part.trim())
      if (parts.length > 0 && parts.every((part) => /^\d+$/.test(part))) batchSizes = parts.map(Number)
    }
    if (batches !== null) claims.batches = { batches, batchLimit, batchSizes, index: batchesMatch.index }
  }

  const propertyMatch = /`?npm run test:property`?:\s*(\d[\d,]*)\s+cases?\s+in\s+(\d[\d,]*)\s+files?,\s*([^;\n.]{0,100})/i.exec(source)
  if (propertyMatch) {
    const counts = componentCounts(propertyMatch[3])
    if (counts.pass !== undefined && counts.fail !== undefined) {
      claims.property = {
        total: toCount(propertyMatch[1]),
        files: toCount(propertyMatch[2]),
        pass: counts.pass,
        fail: counts.fail,
        skip: counts.skip ?? 0,
        index: propertyMatch.index,
      }
    }
  }

  const packMatch = /pack:check\b[^.;\n]{0,100}?(\d[\d,]*)\s+files/gi.exec(source)
  if (packMatch) claims.pack = { files: toCount(packMatch[1]), index: packMatch.index }

  return claims
}

/** The newest COMPATIBILITY.md data row, with zero-based index and 1-based line. */
export function newestCompatibilityRow(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!/^\|/.test(line)) continue
    const parsed = parseCompatibility(line)[0]
    if (parsed) return { index, number: index + 1, line, row: parsed }
  }
  return null
}

/** The newest `### <version> release evidence (date)` block in tests/README.md. */
export function newestEvidenceBlock(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (let index = 0; index < lines.length; index += 1) {
    const match = EVIDENCE_BLOCK.exec(lines[index])
    if (!match) continue
    let end = lines.length
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      if (/^#{2,3}\s/.test(lines[cursor])) {
        end = cursor
        break
      }
    }
    const blockLines = lines.slice(index + 1, end)
    return {
      index,
      line: index + 1,
      startLine: index + 2,
      version: match[1],
      date: match[2],
      lines: blockLines,
      text: blockLines.join('\n'),
    }
  }
  return null
}

function lineAtOffset(text, startLine, offset) {
  const before = text.slice(0, offset)
  return startLine + (before.match(/\n/g)?.length ?? 0)
}

const EVIDENCE_MISSING = 'missing from the latest release evidence'
const ROW_MISSING = 'missing or unrecognized in the newest COMPATIBILITY row'

function compareField(problems, file, line, field, expected, actual, missingText = EVIDENCE_MISSING) {
  if (actual === undefined || actual === null) {
    problems.push(
      `${file}:${line}: ${field} expected ${JSON.stringify(expected)} from recorded facts, actual ${missingText}`,
    )
    return
  }
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    problems.push(
      `${file}:${line}: ${field} expected ${JSON.stringify(expected)} from recorded facts, actual ${JSON.stringify(actual)} in the latest release evidence`,
    )
  }
}

/**
 * Compare extracted claims with facts. The newest COMPATIBILITY.md row is the
 * sole home of measured release totals, so it runs with `requireAll: true`:
 * every structured category must be present and recognized, or the gate fails
 * closed with expected versus missing/unrecognized. The newest tests/README.md
 * evidence block stays optional-by-presence (#229 keeps run-local figures out
 * of it): only recognized numeric claims it actually states are compared.
 */
function compareTestsClaims(problems, file, startLine, claims, facts, expectedSizes, { requireAll = false, missingText = EVIDENCE_MISSING } = {}) {
  const tests = facts.tests
  if (claims.testsTotals) {
    const line = lineAtOffset(claims._text, startLine, claims.testsTotals.index)
    for (const key of ['total', 'pass', 'fail', 'skip']) {
      compareField(problems, file, line, `tests.${key}`, tests[key], claims.testsTotals[key], missingText)
    }
  } else if (requireAll) {
    for (const key of ['total', 'pass', 'fail', 'skip']) {
      compareField(problems, file, startLine, `tests.${key}`, tests[key], undefined, missingText)
    }
  }
  if (claims.testsFiles) {
    const line = lineAtOffset(claims._text, startLine, claims.testsFiles.index)
    compareField(problems, file, line, 'tests.files', tests.files, claims.testsFiles.files, missingText)
  } else if (requireAll) {
    compareField(problems, file, startLine, 'tests.files', tests.files, undefined, missingText)
  }
  if (claims.batches) {
    const line = lineAtOffset(claims._text, startLine, claims.batches.index)
    compareField(problems, file, line, 'tests.batches', tests.batches, claims.batches.batches, missingText)
    compareField(problems, file, line, 'tests.batchLimit', tests.batchLimit, claims.batches.batchLimit, missingText)
    compareField(problems, file, line, 'tests.batchSizes', expectedSizes, claims.batches.batchSizes ?? undefined, missingText)
  } else if (requireAll) {
    compareField(problems, file, startLine, 'tests.batches', tests.batches, undefined, missingText)
    compareField(problems, file, startLine, 'tests.batchLimit', tests.batchLimit, undefined, missingText)
    compareField(problems, file, startLine, 'tests.batchSizes', expectedSizes, undefined, missingText)
  }
  if (claims.property) {
    const line = lineAtOffset(claims._text, startLine, claims.property.index)
    for (const key of ['total', 'files', 'pass', 'fail', 'skip']) {
      compareField(problems, file, line, `property.${key}`, facts.property[key], claims.property[key], missingText)
    }
  } else if (requireAll) {
    for (const key of ['total', 'files', 'pass', 'fail', 'skip']) {
      compareField(problems, file, startLine, `property.${key}`, facts.property[key], undefined, missingText)
    }
  }
  if (claims.pack) {
    const line = lineAtOffset(claims._text, startLine, claims.pack.index)
    compareField(problems, file, line, 'pack.files', facts.pack.files, claims.pack.files, missingText)
  } else if (requireAll) {
    compareField(problems, file, startLine, 'pack.files', facts.pack.files, undefined, missingText)
  }
}

function compareDocuments({ facts, root, factsLabel }) {
  const problems = []
  const expectedSizes = expectedBatchSizes(facts.tests.files, facts.tests.batchLimit ?? MAX_BATCH_FILES)

  // Newest COMPATIBILITY.md row: the live release claim.
  const compatibilityFile = path.join(root, COMPATIBILITY_FILE)
  if (!fs.existsSync(compatibilityFile)) {
    problems.push(`${COMPATIBILITY_FILE} is missing: it carries the newest release row`)
  } else {
    const compatText = fs.readFileSync(compatibilityFile, 'utf8')
    const located = newestCompatibilityRow(compatText)
    if (!located) {
      problems.push(`${COMPATIBILITY_FILE}: no version row; the newest row must record this release`)
    } else {
      const parsed = located.row
      compareField(problems, COMPATIBILITY_FILE, located.number, 'release.tag', `v${facts.release.version}`, parsed.commit)
      compareField(problems, COMPATIBILITY_FILE, located.number, 'support.dsh', facts.support.dsh, parsed.hostVersion)
      const actualNode = /Node\s+(>=\d+(?:\.\d+){0,2})/.exec(parsed.ran)?.[0] ?? null
      compareField(problems, COMPATIBILITY_FILE, located.number, 'support.node', `Node ${facts.support.node}`, actualNode)
      if (facts.release.verifiedOn !== undefined) {
        compareField(problems, COMPATIBILITY_FILE, located.number, 'release.verifiedOn', facts.release.verifiedOn, parsed.verifiedOn)
      }
      if (facts.mountSmoke) {
        for (const key of ['duration', 'wall']) {
          const text = facts.mountSmoke[key]
          if (text === undefined) continue
          const present = parsed.ran.includes(text)
          compareField(problems, COMPATIBILITY_FILE, located.number, `mountSmoke.${key}`, text, present ? text : undefined)
        }
      }
      const rowClaims = extractReleaseClaims(located.line)
      rowClaims._text = located.line
      compareTestsClaims(problems, COMPATIBILITY_FILE, located.number, rowClaims, facts, expectedSizes, {
        requireAll: true,
        missingText: ROW_MISSING,
      })
    }
  }

  // Newest tests/README.md release-evidence block. Older blocks are frozen and
  // this block is optional-by-presence: any recognized numeric claim it states
  // must equal the facts, but #229 keeps measured totals in the COMPATIBILITY
  // row, so absent categories are not errors here.
  const evidencePath = path.join(root, EVIDENCE_FILE)
  if (!fs.existsSync(evidencePath)) {
    problems.push(`${EVIDENCE_FILE} is missing: it is the one place release evidence lives`)
  } else {
    const evidence = newestEvidenceBlock(fs.readFileSync(evidencePath, 'utf8'))
    if (!evidence) {
      problems.push(`${EVIDENCE_FILE}: missing the newest "### <version> release evidence (YYYY-MM-DD)" block`)
    } else {
      compareField(problems, EVIDENCE_FILE, evidence.line, 'evidence.version', facts.release.version, evidence.version)
      if (facts.release.verifiedOn !== undefined) {
        compareField(problems, EVIDENCE_FILE, evidence.line, 'evidence.date', facts.release.verifiedOn, evidence.date)
      }
      const claims = extractReleaseClaims(evidence.text)
      claims._text = evidence.text
      compareTestsClaims(problems, EVIDENCE_FILE, evidence.startLine, claims, facts, expectedSizes, {
        requireAll: false,
      })
    }
  }
  return problems
}

/**
 * Evaluate one facts object against the tree and the newest release documents.
 * @returns {{ ok: boolean, problems: string[], parsed: object }}
 */
export function evaluateReleaseEvidence({ root = packageRoot, facts, factsLabel = FACTS_LABEL } = {}) {
  const validation = validateFactsAgainstTree(facts, root, factsLabel)
  const problems = [...validation.problems]
  let parsed = null
  if (validation.shapeOk) {
    problems.push(...compareDocuments({ facts, root, factsLabel }))
    const compat = fs.existsSync(path.join(root, COMPATIBILITY_FILE))
      ? newestCompatibilityRow(fs.readFileSync(path.join(root, COMPATIBILITY_FILE), 'utf8'))
      : null
    const evidence = fs.existsSync(path.join(root, EVIDENCE_FILE))
      ? newestEvidenceBlock(fs.readFileSync(path.join(root, EVIDENCE_FILE), 'utf8'))
      : null
    parsed = {
      tag: compat?.row.commit ?? null,
      rowLine: compat?.number ?? null,
      evidenceVersion: evidence?.version ?? null,
      evidenceLine: evidence?.line ?? null,
      offlineFiles: validation.derived?.offlineFiles.length ?? null,
      propertyFiles: validation.derived?.propertyFiles.length ?? null,
      packFiles: validation.derived?.packFiles.length ?? null,
    }
  }
  // A provisional marker in live release context fails this gate too; the same
  // guard always runs in scripts/check-docs.mjs (`docs:check`, `npm run check`,
  // `release:prepublish`).
  problems.push(...releasePlaceholderProblems(root))
  return { ok: problems.length === 0, problems, parsed }
}

