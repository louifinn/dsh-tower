// #312: the scheduled stress lane.
//
// The required PR gate (`npm run check`, the three canonical legs) runs the
// offline suite on a quiet runner: when a timing-sensitive file fails there, it
// is either a real defect or a host problem, and the gate cannot tell which.
// This lane asks the opposite question on purpose — it runs the files the
// ledger already knows to be load-sensitive *concurrently*, so the load they
// need to misbehave is present every night instead of surfacing in a release
// PR. It is evidence, never a merge gate: it is scheduled and manual-dispatch
// only, and it is not one of the required contexts.
//
// Every file that fails under load is then re-run alone, one at a time. A file
// that passes alone is reported `load-sensitive` and does not fail the lane; a
// file that fails alone is `real` and does fail it. That one-step
// classification is deliberate: retrying until green is not resolution. A
// load-sensitive report means "fix the assertion budget or file it with
// evidence", and a real report means the same red the PR gate would show.
//
// The default file list is the union of the #302 and #312 ledgers, so a file
// only stops being exercised here when the ledger changes; `--files` exists for
// a local experiment, not for CI to narrow the lane. The inventory is checked
// before any child starts (#398): a missing or non-file entry is a configuration
// error naming the path, never a red to classify as `load-sensitive` or `real`.
// `tests/test-shards.test.mjs` pins the classifier with injected runs, and the
// scheduled job in .github/workflows/test.yml runs the real thing.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError, parseArgs, runMain } from './lib/cli.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** How many files the lane puts in flight at once (the point of the lane). */
export const DEFAULT_CONCURRENCY = 4
/** One file's budget; a loaded host can legitimately take minutes. */
export const DEFAULT_FILE_TIMEOUT_MS = 10 * 60 * 1000

/** A file that failed under load and still fails alone: a real defect. */
export const REAL = 'real'
/** A file that failed under load and passes alone: the lane's actual target. */
export const LOAD_SENSITIVE = 'load-sensitive'

/**
 * The known load-sensitive files: #302's ledger (six files the shard runner's
 * `--isolate` was built against) plus #312's wider timing-sensitive list. The
 * one that was a real red once (tests/doctor-ownership.test.mjs, F164) is
 * included on purpose: this lane must be able to report it as `real`, never
 * wave it through as load. Every entry must exist; the removed wait surface
 * took tests/wait.test.mjs with it (#357, ADR 0025), and #398 dropped the stale
 * entry and added the startup inventory check below.
 */
export const LOAD_SENSITIVE_FILES = [
  'tests/cancellation.test.mjs',
  'tests/concurrency.test.mjs',
  'tests/doctor-ownership.test.mjs',
  'tests/git-mutex-budget.test.mjs',
  'tests/lock-heartbeat.test.mjs',
  'tests/lock-kernel.test.mjs',
  'tests/preflight-budget.test.mjs',
  'tests/roster-watchdog.test.mjs',
  'tests/spawn-timeout.test.mjs',
  'tests/spawn.mock.test.mjs',
  'tests/turns.test.mjs',
]

export const USAGE = `usage: node scripts/stress.mjs [--concurrency <n>] [--files <a,b,c>] [--help]

  --concurrency <n>  files run concurrently under load (default: ${DEFAULT_CONCURRENCY})
  --files <a,b,c>    override the known load-sensitive file list (local experiments)
  --help             print this text

Runs the known load-sensitive files concurrently on purpose, re-runs each failure
alone, and classifies it load-sensitive (passes alone) or real (still fails).
Every listed file must exist before anything runs: a missing or non-file entry
is a configuration error naming the path, never a classified failure. Exit code
is 1 for a real failure or an invalid inventory, and 0 when only load-sensitive
failures remain. Scheduled-only evidence, never a PR gate;
see docs/reference/testing.md.`

function concurrencyError(value) {
  const error = new UsageError(`--concurrency must be a positive integer (got ${JSON.stringify(value)})`)
  error.showUsage = true
  return error
}

function filesError(value) {
  const error = new UsageError(`--files must be a comma-separated list of test files (got ${JSON.stringify(value)})`)
  error.showUsage = true
  return error
}

/**
 * Parse a concurrency value, rejecting zero, negatives, fractions and NaN.
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeConcurrency(value) {
  const concurrency = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw concurrencyError(value)
  return concurrency
}

/**
 * Parse a `--files` list. An empty entry is a usage error rather than a run
 * that silently skips a file.
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeFiles(value) {
  const files = String(value ?? '')
    .split(',')
    .map((file) => file.trim())
    .filter((file) => file !== '')
  if (files.length === 0) throw filesError(value)
  return files
}

/**
 * Parse the lane's arguments. `--concurrency=4` and `--files=a,b` are accepted
 * as well as the two-token form.
 *
 * @param {string[]} [argv] arguments after the script name
 * @returns {{ help: boolean, concurrency: number, files: string[] }}
 */
export function parseCli(argv = []) {
  const expanded = argv.flatMap((arg) => {
    if (arg.startsWith('--concurrency=')) return ['--concurrency', arg.slice('--concurrency='.length)]
    if (arg.startsWith('--files=')) return ['--files', arg.slice('--files='.length)]
    return [arg]
  })
  const parsed = parseArgs(expanded, {
    flags: { '--help': 'help' },
    values: {
      '--concurrency': { key: 'concurrency', parse: normalizeConcurrency },
      '--files': { key: 'files', parse: normalizeFiles },
    },
  })
  return {
    help: parsed.help === true,
    concurrency: parsed.concurrency ?? DEFAULT_CONCURRENCY,
    files: parsed.files ?? [...LOAD_SENSITIVE_FILES],
  }
}

/** A stale or mistyped stress inventory: configuration, not a product failure. */
export class StressInventoryError extends Error {
  constructor(message) {
    super(message)
    this.name = 'StressInventoryError'
  }
}

/**
 * Refuse an inventory that names a file missing from `root` (or a path that is
 * not a regular file). This runs before any child starts, so a stale ledger
 * entry is a named configuration error and never enters the load/alone
 * classifier. Every bad entry is reported, not only the first.
 *
 * @param {string[]} files repository-relative test files
 * @param {{ root?: string }} [options]
 * @returns {string[]} the validated list, unchanged
 */
export function validateStressFiles(files, { root = ROOT } = {}) {
  const missing = []
  const notFiles = []
  for (const file of files) {
    let stat = null
    try {
      stat = fs.statSync(path.resolve(root, file))
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    }
    if (stat === null) missing.push(file)
    else if (!stat.isFile()) notFiles.push(file)
  }
  if (missing.length > 0 || notFiles.length > 0) {
    const problems = [
      ...missing.map((file) => `${file} (missing)`),
      ...notFiles.map((file) => `${file} (not a file)`),
    ]
    throw new StressInventoryError(
      `inventory lists unusable test file(s): ${problems.join(', ')}; ` +
        'fix LOAD_SENSITIVE_FILES or --files (nothing was run)',
    )
  }
  return files
}

/**
 * Run one file through its own `node --test` process and capture the output.
 * The lane never streams concurrent children (their output would interleave);
 * a failure's first lines are printed after the run instead.
 *
 * @param {string} file repository-relative test file
 * @param {{ root?: string, timeoutMs?: number }} [options]
 * @returns {Promise<{ file: string, code: number, signal: string|null, timedOut: boolean, ms: number, output: string }>}
 */
export function runTestFile(file, { root = ROOT, timeoutMs = DEFAULT_FILE_TIMEOUT_MS } = {}) {
  const started = Date.now()
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(process.execPath, ['--test', file], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({
        file,
        code: 1,
        signal: null,
        timedOut: false,
        ms: Date.now() - started,
        output: `stress: could not start ${file}: ${error?.message ?? error}`,
      })
      return
    }
    let output = ''
    let timedOut = false
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)
    const finish = (code, signal) => {
      clearTimeout(timer)
      resolve({
        file,
        code: code ?? 1,
        signal: signal ?? null,
        timedOut,
        ms: Date.now() - started,
        output,
      })
    }
    child.on('error', (error) => {
      output += `\nstress: ${error?.message ?? error}`
      finish(1, null)
    })
    child.on('close', finish)
  })
}

/**
 * Run `worker` over `items` with at most `concurrency` in flight, preserving
 * input order in the result array. This is the whole point of the lane: the
 * files compete with each other, not just with the host.
 *
 * @template T, R
 * @param {T[]} items
 * @param {{ concurrency: number, worker: (item: T, index: number) => Promise<R> }} options
 * @returns {Promise<R[]>}
 */
export async function runPool(items, { concurrency, worker }) {
  const results = new Array(items.length)
  let next = 0
  const runners = Array.from({ length: Math.min(normalizeConcurrency(concurrency), items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

/** The first few non-empty output lines, for the failure report. */
export function firstOutputLines(output, limit = 12) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .slice(0, Math.max(1, limit))
}

/**
 * The lane itself: concurrent load run, then one sequential re-run per failure,
 * then the verdicts and the exit code. `runFile` is the test seam.
 *
 * @param {{
 *   files?: string[],
 *   concurrency?: number,
 *   root?: string,
 *   timeoutMs?: number,
 *   runFile?: (file: string, options: { root: string, timeoutMs: number }) => Promise<{
 *     file?: string, code?: number|null, signal?: string|null, timedOut?: boolean, ms?: number, output?: string,
 *   }>,
 *   log?: (line: string) => void,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   exitCode: number,
 *   files: string[],
 *   concurrency: number,
 *   passed: { file: string, ms: number }[],
 *   failures: { file: string, verdict: string, loadExitCode: number, loadDurationMs: number,
 *     loadTimedOut: boolean, aloneExitCode: number, aloneDurationMs: number, firstLines: string[] }[],
 * }>}
 */
export async function stressLane(options = {}) {
  const files = options.files ?? [...LOAD_SENSITIVE_FILES]
  const concurrency = normalizeConcurrency(options.concurrency ?? DEFAULT_CONCURRENCY)
  const root = options.root ?? ROOT
  const timeoutMs = options.timeoutMs ?? DEFAULT_FILE_TIMEOUT_MS
  const runFile = options.runFile ?? runTestFile
  const log = options.log ?? ((line) => console.log(line))

  // Validate the whole inventory before logging a run or starting a child: a
  // missing file is configuration drift, not something to classify as `real`.
  validateStressFiles(files, { root })

  log(`stress: ${files.length} known load-sensitive file(s) at concurrency ${concurrency}`)
  const loaded = await runPool(files, {
    concurrency,
    worker: (file) => runFile(file, { root, timeoutMs }),
  })

  const passed = []
  const failures = []
  for (const outcome of loaded) {
    const file = outcome?.file ?? ''
    const code = typeof outcome?.code === 'number' ? outcome.code : 1
    const ms = Number.isFinite(outcome?.ms) ? outcome.ms : 0
    if (code === 0) {
      passed.push({ file, ms })
      log(`stress: ok ${file} under load (${ms}ms)`)
      continue
    }
    // The classifier: one re-run, alone, after every concurrent child has
    // exited. A loaded host is no longer in the picture; a red here is real.
    log(`stress: ${file} failed under load (exit ${code}${outcome?.timedOut ? ', timed out' : ''}, ${ms}ms); re-running alone`)
    const alone = await runFile(file, { root, timeoutMs })
    const aloneCode = typeof alone?.code === 'number' ? alone.code : 1
    const aloneMs = Number.isFinite(alone?.ms) ? alone.ms : 0
    const verdict = aloneCode === 0 ? LOAD_SENSITIVE : REAL
    failures.push({
      file,
      verdict,
      loadExitCode: code,
      loadDurationMs: ms,
      loadTimedOut: outcome?.timedOut === true,
      aloneExitCode: aloneCode,
      aloneDurationMs: aloneMs,
      firstLines: firstOutputLines(alone?.output ?? outcome?.output),
    })
    log(
      verdict === LOAD_SENSITIVE
        ? `stress: ${file} LOAD-SENSITIVE — failed under load (exit ${code}), passes alone (${aloneMs}ms); ` +
            'does not fail the lane, but file or fix the budget'
        : `stress: ${file} !!! REAL — fails under load and alone (exit ${aloneCode}); ` +
            'the same red the PR gate would show',
    )
  }

  const real = failures.filter((failure) => failure.verdict === REAL)
  const loadSensitive = failures.filter((failure) => failure.verdict === LOAD_SENSITIVE)
  if (failures.length > 0) {
    log('')
    for (const failure of failures) {
      log(`stress: ${failure.file} — ${failure.verdict} (first lines of the alone run):`)
      for (const line of failure.firstLines) log(`  ${line}`)
    }
  }
  const exitCode = real.length === 0 ? 0 : 1
  log(
    `stress: ${files.length} file(s): ${passed.length} passed under load, ` +
      `${loadSensitive.length} load-sensitive, ${real.length} real; ` +
      `exit ${exitCode} (driven by real, not by load-sensitive)`,
  )
  return { ok: exitCode === 0, exitCode, files, concurrency, passed, failures }
}

/**
 * CLI entry: parse, run the lane, return the process exit code.
 *
 * @param {string[]} [argv] arguments after the script name
 * @param {{ runFile?: Function, log?: Function }} [deps] test seams
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const parsed = parseCli(argv)
  if (parsed.help) {
    console.log(USAGE)
    return 0
  }
  const result = await stressLane({
    files: parsed.files,
    concurrency: parsed.concurrency,
    ...(deps.runFile ? { runFile: deps.runFile } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  })
  return result.exitCode
}

runMain(import.meta.url, () => main(process.argv.slice(2)), {
  errorPrefix: 'stress',
  usage: USAGE,
})
