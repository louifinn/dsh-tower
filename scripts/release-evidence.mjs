// Structured release-evidence facts, emitter and gate (#366).
//
// The newest COMPATIBILITY.md row and the newest tests/README.md release
// evidence block used to be hand-transcribed prose: provisional markers and
// arithmetic drift passed every static gate. This dev-only helper (excluded
// from the npm tarball) turns the real release measurements into one small JSON
// facts file and verifies the newest claims against it.
//
//   --emit    reads the real `scripts/test-shards.mjs --summary` JSON and the
//             raw offline/property run logs (Node's `ℹ tests/pass/fail/skipped`
//             summaries), derives the offline file list/count, property file
//             count, pack count and support pin from the tree, and writes the
//             facts JSON. Durations are only ever recorded verbatim from the
//             caller's measured mount-smoke text; nothing here invents one.
//   --check   validates the facts arithmetic, compares them with the tree, and
//             compares every parsed numeric claim in the newest COMPATIBILITY.md
//             row (and any numeric claim in the newest evidence block) with the
//             facts. A mismatch names the file, line, field, expected and actual.
//   --render  prints the canonical clause that states the measured tests,
//             batch sizes, property cases/files and pack count in the row.
//
// The facts JSON is dev-only and deliberately not committed: its counts
// describe one release run and drift as soon as a test file or packed file
// lands. The placeholder guard for unfinished markers is always-on in
// scripts/check-docs.mjs (`docs:check`, `release:prepublish` and `npm run check`).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, runMain, UsageError } from './lib/cli.mjs'
import {
  COMPATIBILITY_FILE,
  EVIDENCE_FILE,
  evaluateReleaseEvidence,
  readJsonFile,
  readTextFile,
  validateFactsAgainstTree,
} from './lib/release-evidence.mjs'
import { buildFacts, renderFactsClause } from './lib/release-evidence-measure.mjs'

export * from './lib/release-evidence.mjs'
export * from './lib/release-evidence-measure.mjs'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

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

function usageError(message) {
  const error = new UsageError(message)
  error.showUsage = true
  return error
}

function readFacts(options) {
  if (!options.facts) throw usageError('--check and --render need --facts <file>')
  return readJsonFile(path.resolve(options.facts), 'facts')
}

export async function main(argv = process.argv.slice(2), { root: defaultRoot = packageRoot } = {}) {
  const options = parseArgs(argv, {
    initial: {
      root: defaultRoot,
      json: false,
      help: false,
      check: false,
      render: false,
      emit: null,
      facts: null,
      version: null,
      shardsSummary: null,
      shardsLog: null,
      propertyLog: null,
      verifiedOn: null,
      mountStatus: null,
      mountDuration: null,
      mountWall: null,
    },
    flags: { '--check': 'check', '--render': 'render', '--json': 'json', '--help': 'help' },
    values: {
      '--root': { key: 'root', parse: (value) => path.resolve(value) },
      '--emit': 'emit',
      '--facts': 'facts',
      '--version': 'version',
      '--shards-summary': 'shardsSummary',
      '--shards-log': 'shardsLog',
      '--property-log': 'propertyLog',
      '--verified-on': 'verifiedOn',
      '--mount-status': 'mountStatus',
      '--mount-duration': 'mountDuration',
      '--mount-wall': 'mountWall',
    },
  })
  if (options.help) {
    console.log(USAGE)
    return 0
  }
  const root = path.resolve(options.root)

  if (options.emit) {
    if (options.check || options.render || options.facts) {
      throw usageError('--emit writes a facts file from measurements; use it without --check, --render or --facts')
    }
    if (!options.shardsSummary || !options.shardsLog || !options.propertyLog) {
      throw usageError('--emit needs --shards-summary <file>, --shards-log <file> and --property-log <file>')
    }
    let mountSmoke
    if (options.mountStatus !== null || options.mountDuration !== null || options.mountWall !== null) {
      if (!options.mountStatus) {
        throw usageError('--mount-duration/--mount-wall need the measured --mount-status (use "pass" for a green smoke)')
      }
      mountSmoke = {
        status: options.mountStatus,
        ...(options.mountDuration !== null ? { duration: options.mountDuration } : {}),
        ...(options.mountWall !== null ? { wall: options.mountWall } : {}),
      }
    }
    const facts = buildFacts({
      root,
      version: options.version ?? undefined,
      shardsSummary: readJsonFile(path.resolve(options.shardsSummary), 'shards summary'),
      shardsLog: readTextFile(path.resolve(options.shardsLog), 'shards log'),
      propertyLog: readTextFile(path.resolve(options.propertyLog), 'property log'),
      verifiedOn: options.verifiedOn ?? undefined,
      mountSmoke,
    })
    const output = path.resolve(options.emit)
    fs.mkdirSync(path.dirname(output), { recursive: true })
    fs.writeFileSync(output, `${JSON.stringify(facts, null, 2)}\n`)
    console.log(
      `release evidence: wrote ${output} (v${facts.release.version}: ${facts.tests.total} tests in ${facts.tests.files} files / ${facts.tests.batches} batches, property ${facts.property.total} cases in ${facts.property.files} files, pack ${facts.pack.files} files)`,
    )
    return 0
  }

  if (options.render) {
    const facts = readFacts(options)
    const validation = validateFactsAgainstTree(facts, root)
    if (validation.problems.length > 0) {
      for (const problem of validation.problems) console.error(`release evidence: ${problem}`)
      return 1
    }
    console.log(renderFactsClause(facts))
    return 0
  }

  if (options.check || options.facts) {
    const facts = readFacts(options)
    const result = evaluateReleaseEvidence({ root, facts })
    if (options.json) console.log(JSON.stringify(result, null, 2))
    if (!result.ok) {
      for (const problem of result.problems) console.error(`release evidence: ${problem}`)
      return 1
    }
    if (!options.json) {
      const tests = facts.tests
      const property = facts.property
      console.log(
        `release evidence ok: v${facts.release.version} in ${COMPATIBILITY_FILE} and ${EVIDENCE_FILE}; ` +
          `tests ${tests.total} (${tests.pass} pass / ${tests.fail} fail / ${tests.skip} skip) in ${tests.files} files / ${tests.batches} batches; ` +
          `property ${property.total} cases in ${property.files} files; pack ${facts.pack.files} files; ` +
          `DSH ${facts.support.dsh} on Node ${facts.support.node}`,
      )
    }
    return 0
  }

  throw usageError('choose --check --facts <file>, --emit <file> ... or --render --facts <file>')
}

await runMain(import.meta.url, () => main(), { errorPrefix: 'release-evidence', usage: USAGE })
