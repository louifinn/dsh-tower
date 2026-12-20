// Structured release-evidence measurement parsers and facts emitter (#366).
//
// Parses the real Node test summaries from the offline shard and property logs
// and builds the dev-only facts JSON used by scripts/release-evidence.mjs.
import { parseVersion } from '../../host/compatibility.js'
import {
  EXACT_VERSION,
  FACTS_SCHEMA,
  FACTS_VERSION,
  ISO_DATE,
  MAX_BATCH_FILES,
  OFFLINE_GLOB,
  PROPERTY_GLOB,
  expectedBatchSizes,
  isCount,
  isObject,
  readTreeFacts,
  validateFactsAgainstTree,
} from './release-evidence.mjs'

// --- emitting facts from real measurement outputs --------------------------

/** Render the canonical row clause from validated facts. */
export function renderFactsClause(facts) {
  const tests = facts.tests
  const limit = tests.batchLimit ?? MAX_BATCH_FILES
  const sizes = Array.isArray(tests.batchSizes) ? tests.batchSizes : expectedBatchSizes(tests.files, limit)
  const property = facts.property
  const propertySkip = property.skip > 0 ? ` / ${property.skip} skip` : ''
  return [
    `Structured release facts: totals ${tests.total} tests: ${tests.pass} pass / ${tests.fail} fail / ${tests.skip} skip;`,
    `over all ${tests.files} \`tests/*.test.mjs\` files in ${tests.batches} sequential batches of at most ${limit} files (${sizes.join(', ')});`,
    `\`npm run test:property\`: ${property.total} cases in ${property.files} files, ${property.pass} pass / ${property.fail} fail${propertySkip};`,
    `pack:check: ${facts.pack.files} files.`,
  ].join(' ')
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g

/**
 * Parse Node's default test-runner summary blocks from a raw log. The spec
 * reporter prints `ℹ tests N`, `ℹ pass N`, `ℹ fail N`, `ℹ skipped N`,
 * `ℹ cancelled N`, `ℹ todo N`; TAP's `# tests N` form is accepted as well.
 */
export function parseNodeTestSummaryBlocks(text) {
  const lines = String(text ?? '').replace(ANSI, '').split(/\r?\n/)
  const blocks = []
  let current = null
  const keys = new Set(['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms'])
  for (const line of lines) {
    const match = /^(?:ℹ|#)\s*(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+(?:\.\d+)?)\s*$/.exec(line.trim())
    if (!match) continue
    const key = match[1]
    if (!keys.has(key)) continue
    if (key === 'tests') {
      if (current) blocks.push(current)
      current = {}
    }
    if (!current) continue
    current[key] = Number(match[2])
  }
  if (current) blocks.push(current)
  return blocks.filter((block) => block.tests !== undefined)
}

function normalizeBlock(block, label) {
  // Every field is required: a missing cancelled/todo line must not be read as
  // zero progress silently. Node's spec and TAP summaries print all six.
  for (const key of ['tests', 'pass', 'fail', 'skipped', 'cancelled', 'todo']) {
    if (!Number.isSafeInteger(block?.[key]) || block[key] < 0) {
      throw new Error(`${label}: a Node test summary block is missing ${key} (got ${JSON.stringify(block)})`)
    }
  }
  const normalized = {
    total: block.tests,
    pass: block.pass,
    fail: block.fail,
    skip: block.skipped,
    cancelled: block.cancelled,
    todo: block.todo,
  }
  if (normalized.cancelled !== 0 || normalized.todo !== 0) {
    throw new Error(
      `${label}: the run reports ${normalized.cancelled} cancelled and ${normalized.todo} todo tests; facts schema v1 records only a complete green run`,
    )
  }
  if (normalized.total !== normalized.pass + normalized.fail + normalized.skip) {
    throw new Error(
      `${label}: Node summary ${normalized.total} tests does not equal ${normalized.pass} pass + ${normalized.fail} fail + ${normalized.skip} skip`,
    )
  }
  return normalized
}

function sumBlocks(blocks) {
  const totals = { total: 0, pass: 0, skip: 0, fail: 0 }
  for (const block of blocks) {
    totals.total += block.total
    totals.pass += block.pass
    totals.skip += block.skip
    totals.fail += block.fail
  }
  return totals
}

/**
 * Sum the per-batch Node summaries from a `scripts/test-shards.mjs` run log.
 * The runner prints `test-shards: batch i/N (...)` before each child; the last
 * complete summary in each batch section is that child's final result. When
 * no runner headers are present, the exact expected number of blocks is used.
 */
export function parseShardLogTotals(text, expectedBatches) {
  const clean = String(text ?? '').replace(ANSI, '')
  const sections = []
  let current = null
  for (const line of clean.split(/\r?\n/)) {
    const start = /^test-shards: batch (\d+)\/(\d+) \(/.exec(line)
    if (start) {
      current = { index: Number(start[1]), total: Number(start[2]), lines: [] }
      sections.push(current)
      continue
    }
    if (current) current.lines.push(line)
  }
  let blocks = null
  if (sections.length === expectedBatches) {
    const perSection = sections.map((section) => parseNodeTestSummaryBlocks(section.lines.join('\n')))
    if (perSection.every((found) => found.length > 0)) {
      blocks = sections.map((section, position) => {
        if (section.index !== position + 1 || section.total !== expectedBatches) {
          throw new Error(`shards log: batch header ${section.index}/${section.total} is out of order at position ${position + 1}`)
        }
        return normalizeBlock(perSection[position][perSection[position].length - 1], `shards log batch ${section.index}`)
      })
    }
  }
  if (blocks === null) {
    // A redirected stdout/stderr pair may interleave the runner headers and
    // child summaries differently; fall back to the exact block count.
    const found = parseNodeTestSummaryBlocks(clean)
    if (found.length !== expectedBatches) {
      throw new Error(`shards log: expected ${expectedBatches} Node test summary blocks, found ${found.length}`)
    }
    blocks = found.map((block, index) => normalizeBlock(block, `shards log block ${index + 1}`))
  }
  const totals = sumBlocks(blocks)
  return { ...totals, batches: blocks.length }
}

/**
 * Read the property tier's totals from the raw `test:property` log. The final
 * Node summary block belongs to the outer runner; nested output stays ignored.
 */
export function parsePropertyLogTotals(text) {
  const blocks = parseNodeTestSummaryBlocks(text)
  if (blocks.length === 0) throw new Error('property log: no Node test summary block found')
  const totals = normalizeBlock(blocks[blocks.length - 1], 'property log')
  if (totals.fail !== 0) {
    throw new Error(`property log: ${totals.fail} property case(s) failed; facts record only a green run`)
  }
  return { total: totals.total, pass: totals.pass, skip: totals.skip, fail: totals.fail }
}

/**
 * Build facts from a shard summary object, raw shard/property logs and the tree.
 * Pure apart from reading tree files under root.
 */
export function buildFacts({
  root = packageRoot,
  version,
  shardsSummary,
  shardsLog,
  propertyLog,
  verifiedOn,
  mountSmoke,
} = {}) {
  const derived = readTreeFacts(root)
  const releaseVersion = version ?? derived.packageVersion
  if (typeof releaseVersion !== 'string' || !EXACT_VERSION.test(releaseVersion) || !parseVersion(releaseVersion)) {
    throw new Error(`release version ${JSON.stringify(releaseVersion)} is not an exact semver version`)
  }
  if (releaseVersion !== derived.packageVersion) {
    throw new Error(
      `release version ${releaseVersion} does not match package.json version ${derived.packageVersion}; bump package.json before emitting facts`,
    )
  }
  if (!isObject(shardsSummary)) throw new Error('shards summary: expected a JSON object from scripts/test-shards.mjs --summary')
  if (shardsSummary.version !== 1) throw new Error(`shards summary: expected version 1, actual ${JSON.stringify(shardsSummary.version)}`)
  if (shardsSummary.outcome !== 'green') {
    throw new Error(`shards summary: outcome expected "green", actual ${JSON.stringify(shardsSummary.outcome)}; only a plain green run can back a release claim`)
  }
  const totals = shardsSummary.totals ?? {}
  for (const key of ['files', 'batches', 'failedBatches', 'failedFiles', 'real', 'loadOnly', 'unparsedBatches']) {
    if (!isCount(totals[key])) throw new Error(`shards summary: totals.${key} expected a non-negative integer, actual ${JSON.stringify(totals[key])}`)
  }
  if (totals.failedBatches !== 0 || totals.failedFiles !== 0 || totals.real !== 0 || totals.loadOnly !== 0 || totals.unparsedBatches !== 0) {
    throw new Error('shards summary: the run records failed batches or files; only a plain green run can back a release claim')
  }
  if (!Array.isArray(shardsSummary.batches)) {
    throw new Error(`shards summary: batches expected an array, actual ${JSON.stringify(shardsSummary.batches)}`)
  }
  const batches = shardsSummary.batches
  if (batches.length !== totals.batches) {
    throw new Error(`shards summary: totals.batches is ${totals.batches}, but batches has ${batches.length} entries`)
  }
  // The command block is always written by scripts/test-shards.mjs; do not
  // guess the default batch size when a structured producer omitted it.
  const batchLimit = shardsSummary.command?.size
  if (!Number.isSafeInteger(batchLimit) || batchLimit < 1 || batchLimit > MAX_BATCH_FILES) {
    throw new Error(`shards summary: command.size expected an integer 1..${MAX_BATCH_FILES}, actual ${JSON.stringify(batchLimit)}`)
  }
  const flatten = batches.flatMap((batch) => (Array.isArray(batch?.files) ? batch.files : []))
  if (flatten.length !== derived.offlineFiles.length || flatten.some((file, index) => file !== derived.offlineFiles[index])) {
    throw new Error(
      `shards summary: the planned files do not equal the live ${OFFLINE_GLOB} set (${derived.offlineFiles.length} files); re-run the measurements`,
    )
  }
  if (totals.files !== derived.offlineFiles.length) {
    throw new Error(`shards summary: totals.files is ${totals.files}, but ${OFFLINE_GLOB} has ${derived.offlineFiles.length} files; re-run the measurements`)
  }
  if (batches.some((batch) => batch.ok !== true || batch.code !== 0)) {
    throw new Error('shards summary: at least one batch is not ok; only a green run can back a release claim')
  }
  const batchSizes = batches.map((batch) => batch.files.length)
  const expectedSizes = expectedBatchSizes(derived.offlineFiles.length, batchLimit)
  if (JSON.stringify(batchSizes) !== JSON.stringify(expectedSizes)) {
    throw new Error(
      `shards summary: batch sizes ${JSON.stringify(batchSizes)} do not match the shard runner plan ${JSON.stringify(expectedSizes)}`,
    )
  }
  const shardTotals = parseShardLogTotals(shardsLog, batches.length)
  if (shardTotals.fail !== 0) {
    throw new Error(`shards log: ${shardTotals.fail} test(s) failed; facts record only a green run`)
  }
  const property = parsePropertyLogTotals(propertyLog)
  if (derived.propertyFiles.length === 0) throw new Error(`${PROPERTY_GLOB} has no property files`)

  let smoke
  if (mountSmoke !== undefined) {
    if (!isObject(mountSmoke) || typeof mountSmoke.status !== 'string' || mountSmoke.status.trim() === '') {
      throw new Error('mount smoke: pass --mount-status pass (and the measured duration/wall text, if recorded)')
    }
    if (mountSmoke.status !== 'pass') {
      throw new Error(`mount smoke: status expected "pass" for release evidence, actual ${JSON.stringify(mountSmoke.status)}`)
    }
    smoke = { status: 'pass' }
    for (const key of ['duration', 'wall']) {
      if (mountSmoke[key] !== undefined) {
        if (typeof mountSmoke[key] !== 'string' || mountSmoke[key].trim() === '') {
          throw new Error(`mount smoke: ${key} must be the measured free text, got ${JSON.stringify(mountSmoke[key])}`)
        }
        smoke[key] = mountSmoke[key]
      }
    }
  }
  if (verifiedOn !== undefined && !ISO_DATE.test(String(verifiedOn))) {
    throw new Error(`verified-on expected YYYY-MM-DD, actual ${JSON.stringify(verifiedOn)}`)
  }

  const facts = {
    schema: FACTS_SCHEMA,
    schemaVersion: FACTS_VERSION,
    release: { version: releaseVersion, ...(verifiedOn !== undefined ? { verifiedOn } : {}) },
    tests: {
      total: shardTotals.total,
      pass: shardTotals.pass,
      skip: shardTotals.skip,
      fail: shardTotals.fail,
      files: derived.offlineFiles.length,
      batches: batches.length,
      batchLimit,
      batchSizes,
      fileList: derived.offlineFiles,
    },
    property: {
      total: property.total,
      pass: property.pass,
      skip: property.skip,
      fail: property.fail,
      files: derived.propertyFiles.length,
    },
    pack: { files: derived.packFiles.length },
    support: { node: derived.support.node, dsh: derived.support.dsh },
    ...(smoke ? { mountSmoke: smoke } : {}),
  }
  const validation = validateFactsAgainstTree(facts, root)
  if (validation.problems.length > 0) {
    throw new Error(`generated facts failed validation: ${validation.problems.join('; ')}`)
  }
  return facts
}

