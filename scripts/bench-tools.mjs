// #347 developer-only tool-latency benchmark harness.
//
// Opt-in by hand only: this entry point is never part of `npm test`, `npm run
// check`, a CI workflow or a normal gate chain. It builds deterministic local
// temporary git fixtures, drives the real registered Tower tool handlers with
// diagnostics.timing enabled and writes machine-readable JSON, human-readable
// Markdown and optionally the committed baseline format for later consumers.
//
// Usage:
//   node scripts/bench-tools.mjs --json bench-report.json --md bench-report.md
//   node scripts/bench-tools.mjs --fixtures injected-slow-disk --reps 3 --warmup 1 --md -
//
// See docs/reference/testing.md ("Tool-latency benchmark harness (#347)").
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { UsageError, parseArgs, runMain } from './lib/cli.mjs'
import { FIXTURE_IDS, SLOW_DISK_DELAY_MS, fixtureDefinition } from './bench/fixtures.mjs'
import {
  DEFAULT_REPETITIONS,
  DEFAULT_WARMUP,
  runBenchmark,
} from './bench/runner.mjs'
import {
  parseBaseline,
  renderMarkdown,
  serializeBaseline,
  serializeReport,
} from './bench/report.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const USAGE = `usage: node scripts/bench-tools.mjs [options]

Developer-only, opt-in tool-latency benchmark for the real registered Tower facade
(tower_script calls into generated tower.* methods) and their read concerns. Never part of npm test or the normal check chain.

  --json <path>       write the full report JSON
  --md <path>         write the Markdown report (use "-" for stdout)
  --baseline <path>   write the stable committed baseline format (no timestamps/environment)
  --fixtures <ids>    comma-separated subset of: ${FIXTURE_IDS.join(', ')}
                      (default: all six)
  --reps <n>          measured calls per row (default: ${DEFAULT_REPETITIONS})
  --warmup <n>        discarded warm-up calls per row (default: ${DEFAULT_WARMUP})
  --slow-disk-ms <n>  delay added per wrapped StorePort I/O in injected-slow-disk
                      (default: ${SLOW_DISK_DELAY_MS}; must be positive for the self-check to pass)
  --help              print this text

With no output flag the Markdown report is printed to stdout. The command exits 1
when the slow-disk injection self-check fails, coverage is incomplete, a call
throws, or a temporary fixture cannot be cleaned up. It never estimates or edits
a timing sample: every number is the timing envelope's measured durationMs.`

function usageFailure(message) {
  const error = new UsageError(message)
  error.showUsage = true
  return error
}

function normalizeOutput(value, flag) {
  const text = String(value ?? '').trim()
  if (text.length === 0) throw usageFailure(`${flag} needs a non-empty path`)
  return text
}

function normalizeFixtures(value) {
  const ids = String(value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  if (ids.length === 0) throw usageFailure(`--fixtures must list at least one of: ${FIXTURE_IDS.join(', ')}`)
  const seen = new Set()
  for (const id of ids) {
    try {
      fixtureDefinition(id)
    } catch {
      throw usageFailure(`--fixtures: unknown fixture ${JSON.stringify(id)}; expected one of: ${FIXTURE_IDS.join(', ')}`)
    }
    if (seen.has(id)) throw usageFailure(`--fixtures: ${id} was listed more than once`)
    seen.add(id)
  }
  return ids
}

function normalizeCount(value, flag, { allowZero = false } = {}) {
  const text = String(value ?? '').trim()
  if (!/^\d+$/.test(text)) throw usageFailure(`${flag} must be ${allowZero ? 'a non-negative' : 'a positive'} integer (got ${JSON.stringify(value)})`)
  const parsed = Number(text)
  if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
    throw usageFailure(`${flag} must be ${allowZero ? 'a non-negative' : 'a positive'} integer (got ${JSON.stringify(value)})`)
  }
  return parsed
}

/**
 * Parse CLI arguments after the script name. Accepts both `--flag value` and
 * `--flag=value`. Exported so the deterministic unit tests can pin the flags.
 * @param {string[]} argv
 */
export function parseCli(argv = []) {
  const expanded = argv.flatMap((arg) => {
    if (typeof arg !== 'string') return [arg]
    const match = /^(--(?:json|md|baseline|fixtures|reps|warmup|slow-disk-ms))=(.*)$/s.exec(arg)
    return match ? [match[1], match[2]] : [arg]
  })
  const parsed = parseArgs(expanded, {
    flags: { '--help': 'help', '-h': 'help' },
    values: {
      '--json': { key: 'json', parse: (value) => normalizeOutput(value, '--json') },
      '--md': { key: 'md', parse: (value) => normalizeOutput(value, '--md') },
      '--baseline': { key: 'baseline', parse: (value) => normalizeOutput(value, '--baseline') },
      '--fixtures': { key: 'fixtures', parse: normalizeFixtures },
      '--reps': { key: 'reps', parse: (value) => normalizeCount(value, '--reps') },
      '--warmup': { key: 'warmup', parse: (value) => normalizeCount(value, '--warmup', { allowZero: true }) },
      '--slow-disk-ms': {
        key: 'slowDiskDelayMs',
        parse: (value) => normalizeCount(value, '--slow-disk-ms', { allowZero: true }),
      },
    },
  })
  const json = parsed.json ?? null
  const md = parsed.md ?? null
  const baseline = parsed.baseline ?? null
  // Two different formats cannot share one destination file.
  const destinations = new Map()
  for (const [flag, target] of [['--json', json], ['--md', md], ['--baseline', baseline]]) {
    if (target === null || target === '-') continue
    const resolved = path.resolve(target)
    if (destinations.has(resolved)) {
      throw usageFailure(`${flag} and ${destinations.get(resolved)} resolve to the same output file: ${resolved}`)
    }
    destinations.set(resolved, flag)
  }
  return {
    help: parsed.help === true,
    json,
    md,
    baseline,
    fixtures: parsed.fixtures ?? [...FIXTURE_IDS],
    repetitions: parsed.reps ?? DEFAULT_REPETITIONS,
    warmup: parsed.warmup ?? DEFAULT_WARMUP,
    slowDiskDelayMs: parsed.slowDiskDelayMs ?? SLOW_DISK_DELAY_MS,
  }
}

/** Best-effort source commit/dirty metadata for the benchmark checkout. */
export function readSourceVersion(root = ROOT) {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    }).trim()
    const status = execFileSync('git', ['status', '--porcelain'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return { commit: /^[0-9a-f]{40}$/.test(commit) ? commit : null, dirty: status.trim().length > 0 }
  } catch {
    return { commit: null, dirty: null }
  }
}

function writeTextFile(target, text, flag, log) {
  const resolved = path.resolve(target)
  fs.mkdirSync(path.dirname(resolved), { recursive: true })
  fs.writeFileSync(resolved, text, 'utf8')
  log(`bench:tools: wrote ${flag} ${resolved}`)
}

async function run() {
  const cli = parseCli(process.argv.slice(2))
  if (cli.help) {
    console.log(USAGE)
    return 0
  }
  const { report, failures } = await runBenchmark({
    fixtures: cli.fixtures,
    repetitions: cli.repetitions,
    warmup: cli.warmup,
    slowDiskDelayMs: cli.slowDiskDelayMs,
    source: readSourceVersion(),
  })
  const markdown = renderMarkdown(report)
  // When stdout carries report data (`-` or the default Markdown), human
  // progress lines go to stderr so stdout stays a clean JSON/Markdown/baseline
  // document that can be piped or redirected.
  const stdoutData =
    cli.json === '-' ||
    cli.md === '-' ||
    cli.baseline === '-' ||
    (cli.json === null && cli.md === null && cli.baseline === null)
  const log = stdoutData ? (...args) => console.error(...args) : (...args) => console.log(...args)
  if (cli.json !== null && cli.json !== '-') writeTextFile(cli.json, serializeReport(report), '--json', log)
  else if (cli.json === '-') process.stdout.write(serializeReport(report))
  if (cli.md !== null && cli.md !== '-') writeTextFile(cli.md, markdown, '--md', log)
  else if (cli.md === '-' || (cli.json === null && cli.baseline === null && cli.md === null)) process.stdout.write(markdown)
  if (cli.baseline !== null && cli.baseline !== '-') writeTextFile(cli.baseline, serializeBaseline(report), '--baseline', log)
  else if (cli.baseline === '-') process.stdout.write(serializeBaseline(report))

  // Round-trip the baseline format through the parser in-process so a format
  // regression fails the producing run, not only a later consumer.
  parseBaseline(serializeBaseline(report))

  const sloSummary = report.rows
    .map((row) => `${row.fixture}/${row.tool}${row.view ? `[${row.view}]` : ''} p50=${row.stats.p50} p95=${row.stats.p95} p99=${row.stats.p99}`)
  log(`bench:tools: ${report.fixtures.length} fixture(s), ${report.rows.length} call-SLO row(s), ${report.blocking.length} blocking row(s)`)
  if (report.slowDisk) {
    log(
      `bench:tools: slow-disk self-check ${report.slowDisk.ok ? 'PASS' : 'FAIL'} (delay ${report.slowDisk.delayMs}ms, hits ${report.slowDisk.hits}, measured in-shim delay ${report.slowDisk.measuredDelayMs}ms)`,
    )
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`bench:tools: ${failure}`)
    console.error(`bench:tools: ${failures.length} harness failure(s)`)
    return 1
  }
  log(`bench:tools: coverage ok (${report.coverage.measuredTools.length} measured tools, ${report.coverage.na.length} N/A with reasons, ${report.coverage.inspectViews.measured.length}/${report.coverage.inspectViews.registered.length} read concerns measured)`)
  for (const line of sloSummary.slice(0, 3)) log(`bench:tools: ${line}`)
  return 0
}

await runMain(import.meta.url, run, { errorPrefix: 'bench:tools', usage: USAGE })
