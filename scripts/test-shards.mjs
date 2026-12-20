// Bounded local runner for the offline suite (F10).
//
// `npm test` expands `tests/*.test.mjs` and lets one `node --test` process run
// the whole set: on a loaded Windows host that means dozens of concurrent test
// processes competing with agent sessions, the antivirus scanner and the search
// indexer, and the resulting timeouts are reported against files the change
// never touched. This runner keeps the same file set and the same per-file
// isolation, but feeds the files to `node --test` in sequential batches, so at
// most `--size` files are live at once. A failing batch never stops the run:
// every batch runs, every batch is reported, and the exit code is 1 if any of
// them failed (a fail-fast would hide the full picture a loaded run needs).
//
// #302: a failing batch is ambiguous by construction — the same red can be a
// real defect or a timing assertion that only fails while the rest of the suite
// competes for the machine. `--isolate` re-runs the failing batch's failed
// files one process each and classifies every failure `real` (still fails
// alone) or `load-only` (passes alone). The exit code is driven by `real` only,
// while `load-only` is printed loudly and recorded in an optional JSON summary,
// so "green after isolate" never looks like a plain green run. Without
// `--isolate` behaviour is unchanged: same batches, same log, same exit code.
//
// CI keeps running `npm run check`; this is the constrained-machine path
// documented in tests/README.md, CONTRIBUTING.md and docs/reference/testing.md.
//
// The planning, accounting and classification functions are exported and
// side-effect free so tests/test-shards.test.mjs can pin the file set, the
// failure accounting and the classifier without spawning processes.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { UsageError, parseArgs, runMain } from './lib/cli.mjs'

export const DEFAULT_BATCH_SIZE = 25
/** The exact glob `npm test` expands; the runner must never drift from it. */
export const OFFLINE_TEST_GLOB = 'tests/*.test.mjs'
/** A failure that survives isolation: the file still fails when it runs alone. */
export const REAL = 'real'
/** A failure that passes when its file runs alone: load, not a defect. */
export const LOAD_ONLY = 'load-only'
/** The JSON summary format written by `--summary` (see tests/README.md). */
export const SUMMARY_VERSION = 1

export const USAGE = `usage: node scripts/test-shards.mjs [--size <files>] [--isolate] [--summary <path>] [-- <node --test args>]

  --size <files>   files per sequential batch (default: ${DEFAULT_BATCH_SIZE})
  --isolate        on a failed batch, re-run only its failed files one process
                   each and classify them real (fails alone) or load-only
                   (passes alone); only real failures fail the run
  --summary <path> write the run as JSON (with --isolate the default is
                   <git dir>/test-shards-<stamp>.json, never a tracked file)
  --help           print this text

Runs ${OFFLINE_TEST_GLOB} in sequential batches (the same file set as npm test),
prints a summary per batch plus a total, and exits 1 when a real failure remains.
Arguments after a bare "--" are forwarded to node --test, for example:
  node scripts/test-shards.mjs --size 10 -- --test-name-pattern state-lock

--isolate parses node --test's default reporter, so a forwarded --test-reporter
cannot be combined with it.`

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function batchSizeError(value) {
  const error = new UsageError(`--size must be a positive integer (got ${JSON.stringify(value)})`)
  // Same contract as cli.mjs argument failures: the usage block is printed.
  error.showUsage = true
  return error
}

function summaryPathError(value) {
  const error = new UsageError(`--summary must be a file path (got ${JSON.stringify(value)})`)
  error.showUsage = true
  return error
}

/**
 * Parse a batch size, rejecting zero, negatives, fractions and NaN.
 * @param {unknown} value
 * @returns {number}
 */
export function normalizeBatchSize(value) {
  const size = typeof value === 'number' ? value : Number(String(value ?? '').trim())
  if (!Number.isSafeInteger(size) || size < 1) throw batchSizeError(value)
  return size
}

/**
 * Validate a `--summary` destination. An empty value is a usage error rather
 * than a run that silently records nothing.
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSummaryPath(value) {
  const file = String(value ?? '').trim()
  if (file === '') throw summaryPathError(value)
  return file
}

/**
 * The file set `npm test` expands to, in a stable order. Node's own glob is
 * used on purpose: a hand-rolled filter can drift on separators, dotfiles, a
 * directory whose name happens to end in `.test.mjs`, or a renamed suffix, and
 * a silent skip is exactly the failure this runner must not have. Paths are
 * normalized to forward slashes for a platform-independent plan.
 *
 * @param {string} [root] repository root (a fixture directory in tests)
 * @returns {string[]} sorted, repository-relative paths
 */
export function listOfflineTests(root = ROOT) {
  return fs
    .globSync(OFFLINE_TEST_GLOB, { cwd: root })
    .map((file) => file.split(path.sep).join('/'))
    .sort()
}

/**
 * Split an ordered list into sequential batches of at most `size` entries.
 * Concatenating the batches returns the input, in order, exactly once.
 *
 * @param {string[]} files
 * @param {number} [size]
 * @returns {string[][]}
 */
export function planBatches(files, size = DEFAULT_BATCH_SIZE) {
  const batchSize = normalizeBatchSize(size)
  const batches = []
  for (let index = 0; index < files.length; index += batchSize) {
    batches.push(files.slice(index, index + batchSize))
  }
  return batches
}

/**
 * The whole plan for one run: the `npm test` file set and its batches.
 * @param {{ root?: string, size?: number }} [options]
 * @returns {{ files: string[], batches: string[][] }}
 */
export function planShards({ root = ROOT, size = DEFAULT_BATCH_SIZE } = {}) {
  const files = listOfflineTests(root)
  return { files, batches: planBatches(files, size) }
}

/**
 * Parse the runner's own arguments and split off the forwarded `node --test`
 * arguments at the first bare `--`. `--size=10` and `--summary=path` are
 * accepted as well as the two-token form (npm users tend to write the former).
 *
 * @param {string[]} [argv] arguments after the script name
 * @returns {{ help: boolean, size: number, isolate: boolean, summary: string|null, forwarded: string[] }}
 */
export function parseCli(argv = []) {
  const split = argv.indexOf('--')
  const own = (split === -1 ? argv : argv.slice(0, split)).flatMap((arg) => {
    if (arg.startsWith('--size=')) return ['--size', arg.slice('--size='.length)]
    if (arg.startsWith('--summary=')) return ['--summary', arg.slice('--summary='.length)]
    return [arg]
  })
  const parsed = parseArgs(own, {
    flags: { '--help': 'help', '--isolate': 'isolate' },
    values: {
      '--size': { key: 'size', parse: normalizeBatchSize },
      '--summary': { key: 'summary', parse: normalizeSummaryPath },
    },
  })
  const forwarded = split === -1 ? [] : argv.slice(split + 1)
  const isolate = parsed.isolate === true
  if (isolate && forwarded.some((arg) => arg === '--test-reporter' || arg.startsWith('--test-reporter='))) {
    const error = new UsageError('--isolate parses the default node --test reporter; drop the forwarded --test-reporter')
    error.showUsage = true
    throw error
  }
  return {
    help: parsed.help === true,
    size: parsed.size ?? DEFAULT_BATCH_SIZE,
    isolate,
    summary: parsed.summary ?? null,
    forwarded,
  }
}

/**
 * Run one batch through `node --test`, streaming its output to this terminal.
 * The child gets the same flags `npm test` would get (Node's default per-file
 * concurrency), only the file list is smaller.
 *
 * `capture: true` mirrors the child's output to this terminal while keeping it
 * in `output`, so `--isolate` can name the failed files without changing what
 * a human sees in the log.
 *
 * @param {string[]} files
 * @param {string[]} [forwarded]
 * @param {{ root?: string, capture?: boolean }} [options]
 * @returns {Promise<{ code: number|null, signal: string|null, ms: number, output?: string }>}
 */
export function runNodeTest(files, forwarded = [], options = {}) {
  const started = Date.now()
  const capture = options.capture === true
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(process.execPath, ['--test', ...forwarded, ...files], {
        cwd: options.root ?? ROOT,
        stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
      })
    } catch (error) {
      resolve({ code: 1, signal: null, ms: Date.now() - started, error, ...(capture ? { output: '' } : {}) })
      return
    }
    let output = ''
    if (capture) {
      child.stdout.on('data', (chunk) => {
        output += chunk
        process.stdout.write(chunk)
      })
      child.stderr.on('data', (chunk) => {
        output += chunk
        process.stderr.write(chunk)
      })
    }
    const finish = (code, signal) => {
      resolve({
        code: code ?? 1,
        signal,
        ms: Date.now() - started,
        ...(capture ? { output } : {}),
      })
    }
    child.on('error', (error) => resolve({ code: 1, signal: null, ms: Date.now() - started, error, output }))
    child.on('close', finish)
  })
}

/** Normalize one path printed by `node --test` to repository-relative POSIX. */
function outputPathToRelative(raw, root) {
  let value = String(raw ?? '').trim().replace(/^['"]|['"]$/g, '')
  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value)
    } catch {
      // Fall through with the raw value; the known-file match rejects it.
    }
  }
  const absolute = path.isAbsolute(value) ? value : path.resolve(root, value)
  return path.relative(root, absolute).split(path.sep).join('/')
}

/**
 * The files a failed batch is red for, parsed from `node --test`'s output.
 *
 * The default spec reporter prints one `test at <file>:<line>:<col>` line per
 * failing test — including a file that crashed at import or timed out — so the
 * location line is the primary signal. Two fallbacks cover the other shapes:
 * the `✖ <file>` summary line a file-level failure prints, and TAP's
 * `# Subtest: <file>` / `not ok N - <file>` pair when a TAP reporter was
 * forwarded. Only paths that are in the batch are returned; a path outside it
 * (a helper module named in a stack trace) never enters the classifier.
 *
 * An empty result means the batch failed without naming a file: the caller
 * must treat that as a real, unclassified failure (fail closed).
 *
 * @param {string} output captured batch output
 * @param {{ knownFiles?: string[], root?: string }} [options]
 * @returns {string[]} repository-relative paths, in batch order
 */
export function parseFailedFiles(output, { knownFiles = [], root = ROOT } = {}) {
  const known = knownFiles.map((file) => file.split(path.sep).join('/'))
  const knownSet = new Set(known)
  const found = new Set()
  const add = (raw) => {
    const file = outputPathToRelative(raw, root)
    if (knownSet.size === 0 || knownSet.has(file)) found.add(file)
  }
  const lines = String(output ?? '').split(/\r?\n/)
  for (const line of lines) {
    const at = /^\s*test at (.+?):(\d+):(\d+)\s*$/.exec(line)
    if (at) add(at[1])
  }
  for (const line of lines) {
    const spec = /^\s*✖\s+(.+?)(?:\s+\(\d+(?:\.\d+)?(?:ms|s)\))?\s*$/.exec(line)
    if (spec) add(spec[1])
    const tapHeader = /^\s*# Subtest: (.+?)\s*$/.exec(line)
    if (tapHeader && /\.test\.mjs$/.test(tapHeader[1])) add(tapHeader[1])
    const tapFailure = /^\s*not ok \d+ - (.+?)\s*$/.exec(line)
    if (tapFailure && /\.test\.mjs$/.test(tapFailure[1])) add(tapFailure[1])
  }
  if (known.length === 0) return [...found].sort()
  return known.filter((file) => found.has(file))
}

/** The first few non-empty lines of a run, for the summary's `firstLines`. */
export function firstOutputLines(output, limit = 12) {
  return String(output ?? '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== '')
    .slice(0, Math.max(1, limit))
}

/** The command string recorded for one isolated file (argv, not the node path). */
export function isolatedCommand(file, forwarded = []) {
  return ['node', '--test', ...forwarded, file].join(' ')
}

/**
 * Classify one failed batch: re-run each failed file alone and decide whether
 * its red is real or only present under load.
 *
 * `runFile` is the test seam; production omits it and the default spawns
 * `node --test <file>` with the same forwarded arguments. A spawn failure is
 * counted as `real` (fail closed): the file did not prove itself green alone.
 *
 * @param {{
 *   files: string[],
 *   output?: string,
 *   root?: string,
 *   forwarded?: string[],
 *   runFile?: (file: string, options: { root: string, forwarded: string[] }) => Promise<{ code?: number|null, ms?: number, output?: string }>,
 *   log?: (line: string) => void,
 * }} options
 * @returns {Promise<{ failures: {
 *   file: string, verdict: string, isolatedDurationMs: number|null,
 *   isolatedCommand: string, exitCode: number, firstLines: string[],
 * }[], unparsed: boolean }>}
 */
export async function isolateFailures({
  files,
  output = '',
  root = ROOT,
  forwarded = [],
  runFile,
  log = () => {},
}) {
  const failedFiles = parseFailedFiles(output, { knownFiles: files, root })
  if (failedFiles.length === 0) return { failures: [], unparsed: true }
  const runOne = async (file) => {
    const outcome = runFile
      ? await runFile(file, { root, forwarded })
      : await runNodeTest([file], forwarded, { root, capture: true })
    return {
      exitCode: typeof outcome?.code === 'number' ? outcome.code : 1,
      ms: Number.isFinite(outcome?.ms) ? outcome.ms : null,
      output: outcome?.output,
    }
  }
  const failures = []
  for (const file of failedFiles) {
    log(`test-shards: isolate ${file}`)
    const first = await runOne(file)
    let verdict = first.exitCode === 0 ? LOAD_ONLY : REAL
    let attempts = 1
    let confirmation = null
    // A loaded machine can fail a healthy file once; before calling a red real,
    // ask the same command again. Only a second failure keeps REAL (fail closed
    // in the other direction: a file that never goes green alone is still real).
    if (verdict === REAL) {
      attempts += 1
      const second = await runOne(file)
      confirmation = { exitCode: second.exitCode, durationMs: second.ms }
      if (second.exitCode === 0) {
        verdict = LOAD_ONLY
        log(`test-shards: ${file} failed once and passed on the confirmation run; classified load-only`)
      }
    }
    failures.push({
      file,
      verdict,
      attempts,
      confirmed: verdict === REAL,
      confirmation,
      isolatedDurationMs: first.ms,
      isolatedCommand: isolatedCommand(file, forwarded),
      exitCode: first.exitCode,
      firstLines: firstOutputLines(first.output),
    })
  }
  return { failures, unparsed: false }
}

/** Classify the totals of an isolation pass: exit 1 only for real (or unparsed). */
export function isolateExitCode({ real = [], loadOnly = [], unparsed = 0 } = {}) {
  return real.length > 0 || unparsed > 0 ? 1 : 0
}

/**
 * Run every batch in order, never stopping after a failure.
 *
 * With `isolate: true` a failed batch is classified by `isolateBatch` (the
 * default re-runs the parsed failed files one process each); the exit code then
 * follows `real` failures and unclassified batch failures, while `load-only`
 * failures are reported but do not fail the run.
 *
 * @param {{ files?: string[], batches: string[][] }} plan
 * @param {{
 *   isolate?: boolean,
 *   runBatch?: (files: string[], index: number) => Promise<{ code?: number|null, signal?: string|null, ms?: number, output?: string }>,
 *   isolateBatch?: (files: string[], outcome: { output?: string }, index: number) => Promise<{ failures: object[], unparsed: boolean }>,
 *   isolateOptions?: { root?: string, forwarded?: string[] },
 *   log?: (line: string) => void,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   exitCode: number,
 *   batches: { index: number, files: string[], code: number, signal: string|null, ms: number, ok: boolean, failures?: object[], unparsed?: boolean }[],
 *   failed: object[],
 *   total: { files: number, batches: number, failed: number },
 *   isolation?: { applied: boolean, failures: object[], real: object[], loadOnly: object[], unparsed: number },
 * }>}
 */
export async function runShards(plan, options = {}) {
  const log = options.log ?? ((line) => console.log(line))
  const runBatch = options.runBatch ?? ((files) => runNodeTest(files))
  const isolate = options.isolate === true
  const isolateBatch =
    options.isolateBatch ??
    ((files, outcome) =>
      isolateFailures({
        files,
        output: outcome?.output ?? '',
        ...(options.isolateOptions ?? {}),
        log,
      }))
  const files = Array.isArray(plan.files)
    ? plan.files.length
    : plan.batches.reduce((sum, batch) => sum + batch.length, 0)
  const results = []
  for (let index = 0; index < plan.batches.length; index += 1) {
    const batchFiles = plan.batches[index]
    log(`test-shards: batch ${index + 1}/${plan.batches.length} (${batchFiles.length} files)`)
    const started = Date.now()
    const outcome = await runBatch(batchFiles, index + 1)
    const code = typeof outcome?.code === 'number' ? outcome.code : 1
    const ms = Number.isFinite(outcome?.ms) ? outcome.ms : Date.now() - started
    const result = { index: index + 1, files: batchFiles, code, signal: outcome?.signal ?? null, ms, ok: code === 0 }
    results.push(result)
    log(`test-shards: batch ${result.index}/${plan.batches.length} ${result.ok ? 'passed' : 'FAILED'} in ${ms}ms`)
    if (isolate && !result.ok) {
      const classified = await isolateBatch(batchFiles, outcome, result.index)
      const failures = Array.isArray(classified?.failures) ? classified.failures : []
      result.failures = failures
      result.unparsed = classified?.unparsed === true || failures.length === 0
      for (const failure of failures) {
        if (failure.verdict === REAL) {
          log(
            `test-shards: REAL ${failure.file} — fails alone (exit ${failure.exitCode}, ` +
              `${failure.isolatedDurationMs ?? '?'}ms); ${failure.isolatedCommand}`,
          )
        } else {
          log(
            `test-shards: !!! LOAD-ONLY ${failure.file} — passes alone (${failure.isolatedDurationMs ?? '?'}ms); ` +
              `recorded as load, NOT a gate failure`,
          )
        }
      }
      if (result.unparsed && failures.length === 0) {
        log(
          `test-shards: !!! batch ${result.index} failed without naming a test file; ` +
            'counted as REAL (fail closed)',
        )
      }
    }
  }
  const failed = results.filter((result) => !result.ok)
  log(
    `test-shards: ${results.length} batch(es), ${files} file(s), ${failed.length} failed` +
      (failed.length > 0 ? `: batch ${failed.map((result) => `${result.index} (exit ${result.code})`).join(', ')}` : ''),
  )

  let isolation
  let exitCode = failed.length === 0 ? 0 : 1
  if (isolate) {
    const failures = results.flatMap((result) => result.failures ?? [])
    const real = failures.filter((failure) => failure.verdict === REAL)
    const loadOnly = failures.filter((failure) => failure.verdict === LOAD_ONLY)
    const unparsed = results.filter((result) => result.unparsed === true).length
    isolation = { applied: true, failures, real, loadOnly, unparsed }
    exitCode = isolateExitCode({ real, loadOnly, unparsed })
    log(
      `test-shards: isolate: ${real.length} real, ${loadOnly.length} load-only` +
        (unparsed > 0 ? `, ${unparsed} unparsed batch(es) counted as real` : '') +
        `; exit code driven by real (${exitCode})`,
    )
  }
  return {
    ok: exitCode === 0,
    exitCode,
    batches: results,
    failed,
    total: { files, batches: results.length, failed: failed.length },
    ...(isolation ? { isolation } : {}),
  }
}

/**
 * The git directory of `root`: a normal checkout's `.git/`, or the per-worktree
 * admin directory a `.git` file points at. Summary files live here so a run
 * never leaves an untracked file in the working tree — and so a worktree (where
 * `.git` is a file, not a directory) still works. No git process is spawned.
 *
 * @param {string} root
 * @returns {string}
 */
export function resolveGitDir(root) {
  const dotGit = path.join(root, '.git')
  try {
    const stat = fs.statSync(dotGit)
    if (stat.isDirectory()) return dotGit
    if (stat.isFile()) {
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'))
      if (match) return path.resolve(root, match[1])
    }
  } catch {
    // Not a git checkout: fall through to the temp directory.
  }
  return os.tmpdir()
}

/**
 * The default `--isolate` summary destination: inside the git directory, never
 * a tracked path, with a sortable timestamp.
 *
 * @param {string} [root]
 * @param {Date} [now]
 * @returns {string}
 */
export function defaultSummaryPath(root = ROOT, now = new Date()) {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return path.join(resolveGitDir(root), `test-shards-${stamp}.json`)
}

/**
 * Serialize one run for a later reader. `outcome` is the field that separates
 * the three greens: `green`, `green-after-isolate` (every batch red was
 * load-only) and `red`.
 *
 * @param {ReturnType<typeof runShards> extends Promise<infer T> ? T : never} result
 * @param {{ isolate?: boolean, size?: number, forwarded?: string[], root?: string, now?: Date }} [options]
 * @returns {object}
 */
export function buildSummary(result, { isolate = false, size = DEFAULT_BATCH_SIZE, forwarded = [], root = ROOT, now = new Date() } = {}) {
  const isolation = result?.isolation ?? null
  const real = isolation?.real ?? []
  const loadOnly = isolation?.loadOnly ?? []
  const unparsed = isolation?.unparsed ?? 0
  const failedBatches = result?.total?.failed ?? 0
  let outcome = 'green'
  if (isolate) {
    if (real.length > 0 || unparsed > 0) outcome = 'red'
    else if (loadOnly.length > 0) outcome = 'green-after-isolate'
  } else if (failedBatches > 0) {
    outcome = 'red'
  }
  return {
    version: SUMMARY_VERSION,
    generatedAt: now.toISOString(),
    outcome,
    root,
    command: { size, isolate, forwarded: [...forwarded] },
    totals: {
      files: result?.total?.files ?? 0,
      batches: result?.total?.batches ?? 0,
      failedBatches,
      failedFiles: real.length + loadOnly.length,
      real: real.length,
      loadOnly: loadOnly.length,
      unparsedBatches: unparsed,
    },
    batches: (result?.batches ?? []).map((batch) => ({
      index: batch.index,
      files: batch.files,
      code: batch.code,
      signal: batch.signal,
      ms: batch.ms,
      ok: batch.ok,
      failures: (batch.failures ?? []).map((failure) => ({
        file: failure.file,
        verdict: failure.verdict,
        isolatedDurationMs: failure.isolatedDurationMs,
        isolatedCommand: failure.isolatedCommand,
        exitCode: failure.exitCode,
        firstLines: failure.firstLines ?? [],
        attempts: failure.attempts ?? 1,
        confirmed: failure.confirmed ?? false,
        ...(failure.confirmation ? { confirmation: failure.confirmation } : {}),
      })),
      ...(batch.unparsed === true ? { unparsed: true } : {}),
    })),
    isolated: (isolation?.failures ?? []).map((failure) => ({
      file: failure.file,
      verdict: failure.verdict,
      isolatedDurationMs: failure.isolatedDurationMs,
      isolatedCommand: failure.isolatedCommand,
      exitCode: failure.exitCode,
      firstLines: failure.firstLines ?? [],
      attempts: failure.attempts ?? 1,
      confirmed: failure.confirmed ?? false,
      ...(failure.confirmation ? { confirmation: failure.confirmation } : {}),
    })),
  }
}

/**
 * Write the JSON summary, creating its parent directory. Returns the path.
 * @param {object} summary
 * @param {string} file
 * @returns {string}
 */
export function writeSummary(summary, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`)
  return file
}

/**
 * CLI entry: parse, plan, run, write the summary when asked, return the process
 * exit code.
 *
 * @param {string[]} [argv] arguments after the script name
 * @param {{
 *   root?: string,
 *   cwd?: string,
 *   log?: (line: string) => void,
 *   runShards?: typeof runShards,
 *   runBatch?: (files: string[], index: number) => Promise<{ code?: number|null, ms?: number, output?: string }>,
 *   isolateBatch?: (files: string[], outcome: { output?: string }, index: number) => Promise<{ failures: object[], unparsed: boolean }>,
 *   summaryPath?: string,
 * }} [deps] test seams; production omits them
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), deps = {}) {
  const root = deps.root ?? ROOT
  const parsed = parseCli(argv)
  if (parsed.help) {
    console.log(USAGE)
    return 0
  }
  const plan = planShards({ root, size: parsed.size })
  if (plan.files.length === 0) {
    console.error(`test-shards: no ${OFFLINE_TEST_GLOB} files under ${root}`)
    return 1
  }
  const log = deps.log ?? ((line) => console.log(line))
  const isolate = parsed.isolate
  log(
    `test-shards: ${plan.files.length} files in ${plan.batches.length} sequential batch(es) of at most ${parsed.size}` +
      (isolate ? ' (isolate: on)' : ''),
  )
  const run = deps.runShards ?? runShards
  const result = await run(plan, {
    log,
    isolate,
    isolateOptions: { root, forwarded: parsed.forwarded },
    runBatch:
      deps.runBatch ?? ((batchFiles) => runNodeTest(batchFiles, parsed.forwarded, { root, capture: isolate })),
    ...(deps.isolateBatch ? { isolateBatch: deps.isolateBatch } : {}),
  })
  const summaryPath =
    deps.summaryPath ??
    (parsed.summary
      ? path.resolve(deps.cwd ?? process.cwd(), parsed.summary)
      : isolate
        ? defaultSummaryPath(root)
        : null)
  if (summaryPath) {
    const summary = buildSummary(result, {
      isolate,
      size: parsed.size,
      forwarded: parsed.forwarded,
      root,
    })
    try {
      writeSummary(summary, summaryPath)
    } catch (error) {
      console.error(`test-shards: cannot write the summary at ${summaryPath}: ${error?.message ?? error}`)
      return 1
    }
    log(`test-shards: summary: ${summaryPath}`)
  }
  return result.exitCode
}

runMain(import.meta.url, () => main(process.argv.slice(2)), {
  errorPrefix: 'test-shards',
  usage: USAGE,
})
