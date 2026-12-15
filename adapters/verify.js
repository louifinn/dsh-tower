// Reviewer verification adapter (#202): run the fixed read-only whitelist in a
// mission worktree without a shell.
//
// This is the only module that spawns the verification commands. It takes
// already-validated checks (tools/verify.js owns the shape and path rules) and
// always spawns an argument array with a Node executable — the host's own on
// plain Node, a plain `node` resolved from PATH on an Electron host (#325) — so
// a path containing a shell metacharacter can never become syntax. Output is
// capped in memory so one noisy run cannot inflate the receipt or the state file.
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { killProcessTree } from './process-tree.js'
import { fs } from './store-fs.js'
import { parseTap, testProcessEnv } from './tests.js'
import { spawn } from './vcs-git.js'
import { gitEnv } from './git.js'
import { executedTestCount, testRunVerdict } from '../domain/evidence.js'
import { redProofVerdict } from '../domain/evidence-red.js'
const OUTPUT_CAP = 64 * 1024
const SHARD_SIZE = 25
const SUMMARY_LIMIT = 240
// #325: per-test points are recorded in the receipt, bounded in count and in
// name length so a noisy run cannot inflate the state file. The recorder keeps
// the first 100 entries, so a result larger than that lists failures first.
const REPORTED_TEST_LIMIT = 500
const TEST_NAME_LIMIT = 200
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g
const SPEC_RESULT = /^(\s*)([✔✖﹣])\s+(.*)$/
const SPEC_SUMMARY = /^\s*ℹ\s+(?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\b/
function lastLine(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  return lines.length > 0 ? lines[lines.length - 1].slice(0, SUMMARY_LIMIT) : ''
}
function countOf(text, pattern) {
  const match = pattern.exec(String(text ?? ''))
  return match ? Number(match[1]) : null
}
/** @param {unknown} value */
function clipTestName(value) {
  return String(value ?? '').trim().slice(0, TEST_NAME_LIMIT)
}
/**
 * Normalize parsed test points into the recorded `{ name, ok, directive? }`
 * shape. A point that did not fail is `ok: true`; TAP SKIP/TODO points keep
 * their directive, matching parseTap's reading.
 * @param {any[]} points
 * @returns {{ name: string, ok: boolean, directive?: string }[]}
 */
function normalizeReportedTests(points) {
  /** @type {{ name: string, ok: boolean, directive?: string }[]} */
  const tests = []
  for (const point of points ?? []) {
    if (!point || typeof point !== 'object') continue
    const name = clipTestName(point.name)
    if (!name) continue
    /** @type {{ name: string, ok: boolean, directive?: string }} */
    const entry = { name, ok: point.ok !== false }
    if (typeof point.directive === 'string' && point.directive.trim()) {
      entry.directive = point.directive.trim().slice(0, 16)
    }
    tests.push(entry)
  }
  return tests
}
/**
 * Parse node --test's default spec reporter progress lines, e.g.
 * `  ✖ nested test (1.2ms)` or `﹣ skipped test (0.1ms) # SKIP`. Only the
 * progress section before the runner summary is read: what follows is the
 * repeated "failing tests:" detail, whose lines must not be counted twice.
 * @param {string} text
 */
function parseSpecReport(text) {
  /** @type {{ name: string, ok: boolean, directive?: string }[]} */
  const points = []
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '')
    if (SPEC_SUMMARY.test(line)) break
    const match = SPEC_RESULT.exec(line)
    if (!match) continue
    const symbol = match[2]
    let rest = match[3].trim()
    if (!rest) continue
    let directive = null
    const directiveMatch = /\s+#\s*(SKIP|TODO|PENDING)\b.*$/i.exec(rest)
    if (directiveMatch) {
      directive = directiveMatch[1].toUpperCase()
      rest = rest.slice(0, directiveMatch.index).trim()
    }
    // The reporter appends the duration as `(12.3ms)` (or `(1.2s)`).
    rest = rest.replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|s)\)\s*$/, '').trim()
    if (!rest || /^failing tests:\s*$/i.test(rest)) continue
    points.push({
      name: rest,
      // A ✖ carrying a SKIP/TODO directive is tolerated, like TAP's
      // `not ok N - name # TODO`.
      ok: symbol !== '✖' || directive !== null,
      directive: directive === 'PENDING' ? 'SKIP' : directive ?? undefined,
    })
  }
  return normalizeReportedTests(points)
}
/**
 * #325: read the per-test names and statuses node --test printed. The default
 * reporter on this host is spec (✔/✖/﹣ progress lines); TAP (`--test-reporter=tap`,
 * or a host whose default is TAP) is read with parseTap. Both are pure functions
 * of the child's stdout, so the receipt can say which test failed instead of
 * echoing the trailing `}` of an assertion dump.
 * @param {unknown} stdout
 * @returns {{ name: string, ok: boolean, directive?: string }[]}
 */
export function parseReportedTests(stdout) {
  const text = String(stdout ?? '').replace(ANSI_ESCAPE, '')
  if (!text.trim()) return []
  const isTap = /^TAP version \d+\s*$/im.test(text) || /^(?:not ok|ok)\s+\d+\b/m.test(text)
  if (isTap) return normalizeReportedTests(parseTap(text).tests)
  const spec = parseSpecReport(text)
  if (spec.length > 0) return spec
  return normalizeReportedTests(parseTap(text).tests)
}
/**
 * Bound the points a result carries. Order is preserved while everything fits
 * in the recorder's storage window; beyond it failures come first so a later
 * failing test cannot be sliced out of the receipt, and the total still travels
 * in `count`.
 * @param {{ name: string, ok: boolean, directive?: string }[]} tests
 */
function boundReportedTests(tests) {
  if (tests.length <= REPORTED_TEST_LIMIT && tests.length <= 100) return tests.slice()
  const failures = tests.filter((test) => !test.ok)
  const rest = tests.filter((test) => test.ok)
  return [...failures, ...rest].slice(0, REPORTED_TEST_LIMIT)
}
/**
 * The runner summary for a failing run: its own failure count plus the failing
 * test names parsed from the child's output, bounded to SUMMARY_LIMIT. Returns
 * null when no failing test name was parsed so the caller keeps its old detail.
 * @param {number} failed
 * @param {{ name?: unknown, ok?: unknown }[]} tests
 * @param {string} tail
 * @returns {string | null}
 */
function failedTestSummary(failed, tests, tail) {
  const names = []
  for (const test of tests ?? []) {
    if (!test || test.ok !== false) continue
    const name = clipTestName(test.name)
    if (name && !names.includes(name)) names.push(name)
  }
  if (names.length === 0) return null
  const prefix = `${failed} failed: `
  /** @param {string[]} shown */
  const render = (shown) => {
    const remaining = Math.max(0, names.length - shown.length, failed - shown.length)
    return `${prefix}${shown.join(', ')}${remaining > 0 ? ` (+${remaining} more)` : ''}${tail}`
  }
  /** @type {string[]} */
  const shown = []
  for (const name of names) {
    if (render([...shown, name]).length > SUMMARY_LIMIT) break
    shown.push(name)
  }
  if (shown.length > 0) return render(shown)
  // Even the first name does not fit beside the count (only possible with a
  // very long name): clip it rather than dropping the only identification.
  const remaining = Math.max(0, names.length - 1, failed - 1)
  const more = remaining > 0 ? ` (+${remaining} more)` : ''
  const available = Math.max(1, SUMMARY_LIMIT - prefix.length - more.length - tail.length)
  return `${prefix}${names[0].slice(0, available)}${more}${tail}`
}
/** The last line that is not just closing punctuation from an assertion dump. */
function lastDetailLine(text) {
  const lines = String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^[}\]>),;]+$/.test(lines[index])) continue
    return lines[index].slice(0, SUMMARY_LIMIT)
  }
  return ''
}
function summarize({ exitCode, timedOut, spawnError, truncated, timeoutMs, stdout, stderr, tests = [] }) {
  if (timedOut) return `timed out after ${timeoutMs}ms`
  if (spawnError) return `could not start the check: ${String(spawnError.message ?? spawnError).slice(0, SUMMARY_LIMIT)}`
  const passed = countOf(stdout, /# pass (\d+)/) ?? countOf(stdout, /ℹ pass (\d+)/)
  const failed = countOf(stdout, /# fail (\d+)/) ?? countOf(stdout, /ℹ fail (\d+)/)
  if (exitCode === 0 && passed !== null) {
    return `${passed} passed${failed ? `, ${failed} failed` : ''}${truncated ? ' [output truncated]' : ''}`
  }
  if (failed) {
    const tail = truncated ? ' [output truncated]' : ''
    // #325: name the failing tests from the parsed report instead of quoting
    // the last stderr line (the trailing `}` of an assertion dump).
    const named = failedTestSummary(failed, tests, tail)
    if (named) return named
    const detail = lastDetailLine(stderr) || lastDetailLine(stdout)
    return `${failed} failed${detail ? `: ${detail}` : ''}${tail}`
  }
  const detail = lastLine(stderr) || lastLine(stdout)
  const headline = `exit code ${exitCode === null ? 'unknown' : exitCode}`
  return `${headline}${detail ? `: ${detail}` : ''}${truncated ? ' [output truncated]' : ''}`
}
/** @param {NodeJS.ProcessEnv | Record<string, string | undefined> | undefined} env */
function envValue(env, name, platform) {
  if (!env || typeof env !== 'object') return undefined
  if (platform !== 'win32') return typeof env[name] === 'string' ? env[name] : undefined
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase())
  return key !== undefined && typeof env[key] === 'string' ? env[key] : undefined
}
/** PATH directories from the child environment, split for the target platform. */
function pathDirectories(env, platform) {
  if (!env || typeof env !== 'object') return []
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const keys = platform === 'win32'
    ? Object.keys(env).filter((key) => key.toLowerCase() === 'path')
    : ['PATH']
  const directories = []
  for (const key of keys) {
    const raw = env[key]
    if (typeof raw !== 'string') continue
    for (const piece of raw.split(platform === 'win32' ? ';' : ':')) {
      // A Windows PATH entry may be quoted. An empty entry means the cwd and a
      // relative entry resolves against the mission worktree the child runs
      // in; neither is a place to look for the verifier's runtime.
      const entry = piece.trim().replace(/^"(.*)"$/, '$1').trim()
      if (entry && pathApi.isAbsolute(entry)) directories.push(entry)
    }
  }
  return directories
}
/** Usual install locations searched after PATH on an Electron host. */
function fallbackNodeDirectories(env, platform) {
  const directories = []
  if (platform === 'win32') {
    for (const key of ['ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432']) {
      const base = envValue(env, key, platform)
      if (base) directories.push(path.win32.join(base, 'nodejs'))
    }
  } else {
    directories.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/local/opt/node/bin', '/usr/bin')
  }
  return directories
}
/** Whether `file` is a regular file and, on POSIX, executable. */
function isExecutableFile(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}
/**
 * Resolve the executable a Node-based verification check should spawn (#325).
 *
 * On a plain Node host `process.execPath` is already Node and is used as-is.
 * On an Electron host it is the application binary: even with
 * `ELECTRON_RUN_AS_NODE=1` the child is Electron's bundled Node, not the
 * machine's plain Node. Electron 44's bundled Node 24 on Windows fails
 * `fs.rmSync` with EPERM on a temp repo's read-only `.git/objects` files, so
 * every integration teardown failed there while passing under plain Node.
 * Prefer a real `node` executable from PATH (and the usual install locations),
 * never the `.bat`/`.cmd` shims on PATH; fall back to `process.execPath` when
 * the host has no plain Node installed, keeping the ELECTRON_RUN_AS_NODE path
 * working for a machine with only Electron.
 *
 * @param {{
 *   execPath?: string,
 *   versions?: Record<string, any>,
 *   env?: NodeJS.ProcessEnv,
 *   platform?: string,
 *   isExecutable?: (file: string, platform: string) => boolean,
 * }} [options]
 * @returns {{ file: string, source: 'host' | 'path' | 'fallback' }}
 */
export function resolveNodeExecutable(options = {}) {
  const execPath = typeof options.execPath === 'string' && options.execPath.length > 0 ? options.execPath : process.execPath
  const versions = options.versions ?? process.versions
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const isExecutable = options.isExecutable ?? isExecutableFile
  if (!versions?.electron) return { file: execPath, source: 'host' }
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const binary = platform === 'win32' ? 'node.exe' : 'node'
  /** @param {string} file */
  const normalize = (file) => {
    const normalized = pathApi.normalize(file)
    return platform === 'win32' ? normalized.toLowerCase() : normalized
  }
  const hostExecutable = normalize(execPath)
  const seen = new Set()
  for (const directory of [...pathDirectories(env, platform), ...fallbackNodeDirectories(env, platform)]) {
    const candidate = pathApi.join(directory, binary)
    const key = normalize(candidate)
    // Never pick the Electron binary back, even if it is named node.exe.
    if (seen.has(key) || key === hostExecutable) continue
    seen.add(key)
    if (isExecutable(candidate, platform)) return { file: candidate, source: 'path' }
  }
  return { file: execPath, source: 'fallback' }
}
/**
 * Run one command with no shell, capturing a bounded amount of both streams and
 * killing the whole process tree on timeout.
 *
 * `env` defaults to `testProcessEnv()`, the same filtered environment the
 * discovery runner uses. #320: that helper adds `ELECTRON_RUN_AS_NODE=1` when
 * this host is Electron. #325: the node-based checks (`runTests`, `runShard`,
 * `runTsc`) spawn the plain Node resolved by `resolveNodeExecutable`, so on an
 * Electron host they do not inherit Electron's bundled Node; when no plain Node
 * exists they still spawn `process.execPath` and rely on that variable to start
 * as Node instead of as a second app instance. Plain Node ignores the variable.
 *
 * @param {{ file: string, args: string[], cwd: string, timeoutMs: number, signal?: any, env?: NodeJS.ProcessEnv }} options
 */
function runProcess({ file, args, cwd, timeoutMs, signal, env = testProcessEnv() }) {
  const started = Date.now()
  return new Promise((resolve) => {
    let settled = false
    /** @type {import('node:child_process').ChildProcess | null} */
    let child = null
    let timer = null
    let stdout = ''
    let stderr = ''
    let truncated = false
    let timedOut = false
    let aborted = false
    let spawnError = null
    let exitCode = null
    let closeSignal = null
    /** @type {(() => void) | null} */
    let onAbort = null
    const finish = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (onAbort) signal?.removeEventListener?.('abort', onAbort)
      resolve({ exitCode, signal: closeSignal, timedOut, aborted, spawnError, truncated, stdout, stderr, durationMs: Date.now() - started })
    }
    const collect = (kind, chunk) => {
      const used = kind === 'stdout' ? stdout.length : stderr.length
      const remaining = OUTPUT_CAP - used
      if (remaining <= 0) {
        truncated = true
        return
      }
      const text = chunk.toString('utf8')
      const slice = text.length > remaining ? text.slice(0, remaining) : text
      if (text.length > remaining) truncated = true
      if (kind === 'stdout') stdout += slice
      else stderr += slice
    }
    try {
      child = spawn(file, args, {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
        env,
      })
    } catch (error) {
      spawnError = error
      finish()
      return
    }
    timer = setTimeout(() => {
      timedOut = true
      // Not awaited: the promise resolves on the child's own "close", and the
      // bounded taskkill attempt keeps the tree kill inside that window.
      void killProcessTree(child)
    }, timeoutMs)
    timer.unref?.()
    // #245: a cancelled caller kills the child like a timeout does, and the
    // result says `aborted` so no caller can record a verdict it did not reach.
    if (signal && typeof signal.addEventListener === 'function' && !signal.aborted) {
      onAbort = () => {
        if (settled) return
        aborted = true
        clearTimeout(timer)
        void killProcessTree(child)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    } else if (signal?.aborted) {
      aborted = true
      void killProcessTree(child)
    }
    child.stdout?.on('data', (chunk) => collect('stdout', chunk))
    child.stderr?.on('data', (chunk) => collect('stderr', chunk))
    child.on('error', (error) => {
      spawnError = error
      finish()
    })
    child.on('close', (code, sig) => {
      // A timed-out or cancelled run has no meaningful exit status: on POSIX the
      // group signal reports one, and on Windows TerminateProcess reports 1.
      // Recording either would look like the command ran to a verdict, so the
      // receipt stays null.
      if (!timedOut && !aborted) {
        exitCode = code
        closeSignal = sig ?? null
      }
      finish()
    })
  })
}
/** The TypeScript compiler shipped with the worktree's own dependencies. */
function tscEntry(worktreePath) {
  const modules = path.join(worktreePath, 'node_modules')
  // Never fall back to a global/npx typescript: a reviewer must not report a
  // green type check from a compiler version the mission never installed.
  if (!fs.existsSync(modules)) {
    return {
      error:
        "the mission worktree has no node_modules, so it cannot resolve its own typescript; install the repository dependencies, or run tower_spawn with spawn.nodeModules: 'link' so the worktree can resolve the baseline checkout's node_modules",
    }
  }
  try {
    const require = createRequire(path.join(worktreePath, 'package.json'))
    const entry = require.resolve('typescript', { paths: [modules] })
    const bin = path.join(path.dirname(entry), '..', 'bin', 'tsc')
    if (!fs.existsSync(bin)) return { error: `the resolved typescript package has no bin/tsc at ${bin}` }
    return { bin }
  } catch (error) {
    return {
      error:
        "typescript is not installed in this mission worktree's node_modules; install the repository dependencies, or run tower_spawn with spawn.nodeModules: 'link' so the worktree can resolve the baseline checkout's node_modules",
      detail: String(error?.message ?? error),
    }
  }
}
function baseResult(check, command, extra) {
  return { check, command, exitCode: null, durationMs: 0, summary: '', truncated: false, ...extra }
}
/** The summary a check reports when the caller cancelled it. */
const CANCELLED_CHECK_SUMMARY = 'cancelled by the caller before the check finished'
/**
 * #279/#320: the verdict of a test-class run, from the runner's own summary. A
 * zero exit that executed no test — or printed no summary at all, so the count
 * is unknown — is `inconclusive`, never `passed`; tsc and other non-test checks
 * keep the exit-code rule.
 * @param {{ exitCode: number | null, stdout: string }} run
 */
export function testRunStatus(run) {
  if (testRunVerdict({ exitCode: run.exitCode, executed: executedTestCount(run.stdout) }).inconclusive) {
    return 'inconclusive'
  }
  return run.exitCode === 0 ? 'passed' : 'failed'
}
/**
 * The summary for a test-class run. An inconclusive run would otherwise read
 * `0 passed`, which is exactly the false positive #279 reports; the runner's
 * output tail says what actually happened.
 * @param {any} run
 * @param {number} timeoutMs
 * @param {{ name?: unknown, ok?: unknown }[]} [tests] parsed points; read from `run.stdout` when omitted
 */
export function testSummary(run, timeoutMs, tests) {
  const verdict = testRunVerdict({ exitCode: run.exitCode, executed: executedTestCount(run.stdout) })
  if (!run.aborted && !run.timedOut && !run.spawnError && verdict.inconclusive) {
    const detail = lastLine(run.stderr) || lastLine(run.stdout)
    return `${verdict.reason}${detail ? `: ${detail}` : ''}${run.truncated ? ' [output truncated]' : ''}`
  }
  const parsed = Array.isArray(tests) ? tests : parseReportedTests(run.stdout)
  return summarize({ ...run, timeoutMs, tests: parsed })
}
/**
 * The test-class result facts shared by `runTests` and `runShard`: the parsed
 * per-test points (bounded, failures first past the storage window) and the
 * runner's own executed count when it printed a summary (#320: unknown stays
 * absent, never zero).
 * @param {any} run
 * @param {ReturnType<typeof parseReportedTests>} parsed
 */
function reportedTestFacts(run, parsed) {
  const count = executedTestCount(run.stdout)
  return {
    tests: boundReportedTests(parsed),
    ...(count === null ? {} : { count }),
  }
}
async function runTests(check, { worktreePath, timeoutMs, signal, nodeFile }) {
  const missing = check.files.filter((file) => !fs.existsSync(path.join(worktreePath, file)))
  const command = `node --test ${check.files.join(' ')}`
  if (missing.length > 0) {
    return baseResult(check.label, command, {
      status: 'failed',
      summary: `test file not found in the mission worktree: ${missing.join(', ')}`,
      tests: [],
    })
  }
  const run = await runProcess({
    file: nodeFile,
    args: ['--test', ...check.files],
    cwd: worktreePath,
    timeoutMs,
    signal,
  })
  const status = run.aborted ? 'cancelled' : run.timedOut ? 'timeout' : run.spawnError ? 'error' : testRunStatus(run)
  const parsed = parseReportedTests(run.stdout)
  return baseResult(check.label, command, {
    status,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    summary: run.aborted ? CANCELLED_CHECK_SUMMARY : testSummary(run, timeoutMs, parsed),
    truncated: run.truncated,
    ...reportedTestFacts(run, parsed),
  })
}
async function runTsc(check, { worktreePath, timeoutMs, signal, nodeFile }) {
  const resolved = tscEntry(worktreePath)
  const command = resolved.bin ? `node ${path.relative(worktreePath, resolved.bin).split(path.sep).join('/')} --noEmit` : 'node <typescript>/bin/tsc --noEmit'
  if (resolved.error || !resolved.bin) {
    return baseResult(check.label, command, {
      status: 'unavailable',
      summary: `${resolved.error}${resolved.detail ? ` (${resolved.detail})` : ''}`,
    })
  }
  const run = await runProcess({
    file: nodeFile,
    args: [resolved.bin, '--noEmit'],
    cwd: worktreePath,
    timeoutMs,
    signal,
  })
  const status = run.aborted ? 'cancelled' : run.timedOut ? 'timeout' : run.spawnError ? 'error' : run.exitCode === 0 ? 'passed' : 'failed'
  return baseResult(check.label, command, {
    status,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    summary: run.aborted ? CANCELLED_CHECK_SUMMARY : summarize({ ...run, timeoutMs }),
    truncated: run.truncated,
  })
}
async function runShard(check, { worktreePath, timeoutMs, signal, nodeFile }) {
  const files = fs.globSync('tests/*.test.mjs', { cwd: worktreePath }).map((file) => file.split(path.sep).join('/')).sort()
  const batches = []
  for (let index = 0; index < files.length; index += SHARD_SIZE) batches.push(files.slice(index, index + SHARD_SIZE))
  const batch = check.batch ?? 1
  const label = `shards:${batch}`
  if (batches.length === 0) {
    return baseResult(label, 'node --test', { status: 'failed', summary: 'no tests/*.test.mjs files found in the mission worktree' })
  }
  if (batch > batches.length) {
    return baseResult(label, 'node --test', {
      status: 'failed',
      summary: `shard batch ${batch} does not exist: the plan has ${batches.length} batch(es) of at most ${SHARD_SIZE} files`,
    })
  }
  const batchFiles = batches[batch - 1]
  const command = `node --test ${batchFiles.join(' ')}`
  const run = await runProcess({
    file: nodeFile,
    args: ['--test', ...batchFiles],
    cwd: worktreePath,
    timeoutMs,
    signal,
  })
  const status = run.aborted ? 'cancelled' : run.timedOut ? 'timeout' : run.spawnError ? 'error' : testRunStatus(run)
  const parsed = parseReportedTests(run.stdout)
  return baseResult(label, command, {
    status,
    exitCode: run.exitCode,
    durationMs: run.durationMs,
    summary: run.aborted
      ? CANCELLED_CHECK_SUMMARY
      : `shard batch ${batch}/${batches.length} of at most ${SHARD_SIZE} files: ${testSummary(run, timeoutMs, parsed)}`,
    truncated: run.truncated,
    ...reportedTestFacts(run, parsed),
  })
}
/** Cleanup git calls stay tiny and run even after a cancelled/timed-out check. */
const RED_CLEANUP_TIMEOUT_MS = 5000
/**
 * #342: prove one regression test red at the mission base and green at the tip.
 * The tip runs first in the mission worktree exactly like kind "tests"; the
 * base runs in a fresh detached temporary checkout of the mission base commit
 * with the tip's copy of the named test file written over it (the base may not
 * have the file at all). node_modules is linked best-effort for dependency
 * visibility. Both children and every git command share the check's wall-clock
 * deadline and cancellation signal; the temporary worktree is always removed
 * in finally and the mission worktree is never modified. Only a red verdict
 * from domain/evidence-red.js leaves outcome "red" for the recorder; a test that
 * also passes at base is "not-red" and stores no receipt.
 * @param {{ label: string, files: string[] }} check
 * @param {{ worktreePath: string, timeoutMs: number, signal?: any, nodeFile: string, baseCommit?: string, nodeModulesTarget?: string, repoRoot?: string }} options
 */
async function runRed(check, options) {
  const { worktreePath, timeoutMs, signal, nodeFile, baseCommit, nodeModulesTarget, repoRoot } = options
  const file = check.files[0]
  const started = Date.now()
  const deadline = started + timeoutMs
  // A small slice of the same per-check deadline is reserved for cleanup, so a
  // red check (including its temporary worktree) never outlives timeoutMs.
  const cleanupReserveMs = Math.min(RED_CLEANUP_TIMEOUT_MS, Math.floor(timeoutMs / 5))
  const remaining = () => deadline - cleanupReserveMs - Date.now()
  const cleanupLimit = () => Math.max(1, deadline - Date.now())
  const command = 'node --test ' + file + ' (at tip, then at base ' + (baseCommit || '(unresolved)') + ')'
  const finish = (status, summary, extra) => ({
    ...baseResult(check.label, command, { status, summary: String(summary).slice(0, SUMMARY_LIMIT), truncated: false, durationMs: Date.now() - started, ...extra }),
    kind: 'red',
    files: [file],
  })
  const errorRed = (outcome, reason) => ({ outcome, test: file, baseCommit: baseCommit || null, tipCommit: null, baseResult: null, tipResult: null, reason })
  if (!fs.existsSync(path.join(worktreePath, file))) {
    const summary = 'test file not found in the mission worktree: ' + file
    return finish('failed', summary, { tests: [], red: errorRed('tip-failed', summary) })
  }
  let tipBytes
  try {
    tipBytes = fs.readFileSync(path.join(worktreePath, file))
  } catch (error) {
    const summary = 'could not read the tip copy of ' + file + ': ' + String(error?.message ?? error)
    return finish('error', summary, { tests: [], red: errorRed('error', summary) })
  }
  if (typeof baseCommit !== 'string' || !/^[0-9a-f]{40}$/.test(baseCommit)) {
    const summary = 'mission records no base commit to check out for a red proof'
    return finish('error', summary, { tests: [], red: errorRed('error', summary) })
  }
  /** Bounded git helper: argument array, no shell, explicit sanitized environment. */
  const git = (args, cwd, limit, sig) => runProcess({ file: 'git', args, cwd, timeoutMs: Math.max(1, limit), signal: sig, env: gitEnv() })
  const head = await git(['rev-parse', '--verify', 'HEAD'], worktreePath, Math.min(Math.max(1, remaining()), 10000), signal)
  const tipCommit = head.exitCode === 0 && !head.timedOut && !head.aborted ? String(head.stdout).trim() : ''
  if (!/^[0-9a-f]{40}$/.test(tipCommit)) {
    const summary = 'could not read the mission worktree HEAD for the tip side of the red proof: ' + (lastLine(head.stderr) || lastLine(head.stdout) || 'git rev-parse failed')
    return finish('error', summary, { tests: [], red: errorRed('error', summary) })
  }
  const tipBudget = Math.max(1, remaining())
  const tipRaw = await runProcess({ file: nodeFile, args: ['--test', file], cwd: worktreePath, timeoutMs: tipBudget, signal })
  const tipStatus = tipRaw.aborted ? 'cancelled' : tipRaw.timedOut ? 'timeout' : tipRaw.spawnError ? 'error' : testRunStatus(tipRaw)
  const tipParsed = parseReportedTests(tipRaw.stdout)
  const tipCount = executedTestCount(tipRaw.stdout)
  const tipFact = {
    status: tipStatus,
    exitCode: tipRaw.exitCode ?? null,
    passed: tipStatus === 'passed',
    ...(Number.isInteger(tipCount) ? { count: tipCount } : {}),
    tests: tipParsed,
    summary: tipRaw.aborted ? CANCELLED_CHECK_SUMMARY : testSummary(tipRaw, tipBudget, tipParsed),
    truncated: tipRaw.truncated,
  }
  if (tipRaw.aborted) {
    return finish('cancelled', CANCELLED_CHECK_SUMMARY, { tests: boundReportedTests(tipParsed), red: { outcome: 'cancelled', test: file, baseCommit, tipCommit, baseResult: null, tipResult: { exitCode: tipFact.exitCode, status: tipStatus, passed: false, summary: tipFact.summary }, reason: 'cancelled by the caller' } })
  }
  /** @type {any} */
  let baseFact = null
  /** @type {{ status: string, summary: string } | null} */
  let setupFailure = null
  let moved = false
  let tempRoot = ''
  let checkout = ''
  let linkPath = ''
  try {
    if (signal?.aborted) baseFact = { status: 'cancelled', exitCode: null, passed: false, tests: [], summary: CANCELLED_CHECK_SUMMARY, truncated: false }
    else if (remaining() <= 0) baseFact = { status: 'timeout', exitCode: null, passed: false, tests: [], summary: 'timed out before the base run started', truncated: false }
    else {
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-red-'))
      checkout = path.join(tempRoot, 'base')
      const add = await git(['worktree', 'add', '--detach', checkout, baseCommit], worktreePath, remaining(), signal)
      if (add.timedOut || add.aborted || add.spawnError || add.exitCode !== 0) {
        const why = add.timedOut ? 'timed out creating the temporary base checkout' : add.aborted ? 'cancelled while creating the temporary base checkout' : 'could not create a clean detached checkout of base commit ' + baseCommit + ': ' + (lastLine(add.stderr) || lastLine(add.stdout) || 'git worktree add failed')
        setupFailure = { status: add.timedOut ? 'timeout' : add.aborted ? 'cancelled' : 'error', summary: why }
      } else {
        const dest = path.join(checkout, file)
        fs.mkdirSync(path.dirname(dest), { recursive: true })
        fs.writeFileSync(dest, tipBytes)
        const recorded = typeof nodeModulesTarget === 'string' && nodeModulesTarget ? nodeModulesTarget : ''
        const fallback = repoRoot ? path.join(repoRoot, 'node_modules') : ''
        const target = recorded && fs.existsSync(recorded) ? recorded : fallback && fs.existsSync(fallback) ? fallback : ''
        const linkDest = path.join(checkout, 'node_modules')
        if (target && !fs.existsSync(linkDest)) {
          try {
            fs.symlinkSync(path.resolve(target), linkDest, process.platform === 'win32' ? 'junction' : 'dir')
            linkPath = linkDest
          } catch {
            // Best effort only: a missing optional dependency makes the base run
            // inconclusive (load error), never red and never a false assertion.
          }
        }
        if (remaining() <= 0) baseFact = { status: 'timeout', exitCode: null, passed: false, tests: [], summary: 'timed out before the base run started', truncated: false }
        else {
          const baseBudget = Math.max(1, remaining())
          const raw = await runProcess({ file: nodeFile, args: ['--test', file], cwd: checkout, timeoutMs: baseBudget, signal })
          const status = raw.aborted ? 'cancelled' : raw.timedOut ? 'timeout' : raw.spawnError ? 'error' : testRunStatus(raw)
          const parsed = parseReportedTests(raw.stdout)
          const count = executedTestCount(raw.stdout)
          baseFact = { status, exitCode: raw.exitCode ?? null, passed: status === 'passed', ...(Number.isInteger(count) ? { count } : {}), tests: parsed, summary: raw.aborted ? CANCELLED_CHECK_SUMMARY : testSummary(raw, baseBudget, parsed), truncated: raw.truncated }
        }
        if (!setupFailure && !signal?.aborted) {
          // A tip that moved while the proof ran would bind the receipt to the
          // wrong commit, so the verdict is withheld as inconclusive.
          const after = await git(['rev-parse', '--verify', 'HEAD'], worktreePath, cleanupLimit(), undefined)
          const nowTip = after.exitCode === 0 ? String(after.stdout).trim() : ''
          if (nowTip && nowTip !== tipCommit) moved = true
        }
      }
    }
  } catch (error) {
    setupFailure = { status: 'error', summary: 'red-proof base checkout failed: ' + String(error?.message ?? error).slice(0, SUMMARY_LIMIT) }
  } finally {
    if (linkPath) {
      try { fs.unlinkSync(linkPath) } catch { try { fs.rmdirSync(linkPath) } catch { /* the temp dir removal below still owns the checkout */ } }
    }
    if (tempRoot) {
      if (checkout && fs.existsSync(checkout)) await git(['worktree', 'remove', '--force', checkout], worktreePath, cleanupLimit(), undefined)
      try { fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 }) } catch { /* best effort; prune below still clears stale metadata */ }
      await git(['worktree', 'prune'], worktreePath, cleanupLimit(), undefined)
    }
  }
  const testsOut = boundReportedTests(tipParsed)
  const common = { exitCode: tipFact.exitCode, durationMs: Date.now() - started, truncated: tipRaw.truncated || Boolean(baseFact?.truncated), tests: testsOut, ...(Number.isInteger(tipCount) ? { count: tipCount } : {}) }
  const makeRed = (outcome, reason, failed = []) => ({
    outcome,
    test: file,
    baseCommit,
    tipCommit,
    baseResult: baseFact ? { exitCode: baseFact.exitCode, status: baseFact.status, summary: baseFact.summary, failed } : null,
    tipResult: { exitCode: tipFact.exitCode, status: tipFact.status, passed: tipFact.status === 'passed', ...(Number.isInteger(tipFact.count) ? { count: tipFact.count } : {}), summary: tipFact.summary },
    ...(reason ? { reason } : {}),
  })
  if (setupFailure) {
    const outcome = setupFailure.status === 'timeout' ? 'timeout' : setupFailure.status === 'cancelled' ? 'cancelled' : 'error'
    return finish(setupFailure.status, setupFailure.summary, { ...common, errors: [setupFailure.summary], red: makeRed(outcome, setupFailure.summary) })
  }
  if (!baseFact || baseFact.status === 'cancelled') {
    return finish('cancelled', CANCELLED_CHECK_SUMMARY, { ...common, red: makeRed('cancelled', 'cancelled by the caller') })
  }
  if (moved) {
    const reason = 'the mission tip moved while the red proof ran; re-run at the current tip'
    return finish('inconclusive', 'inconclusive: ' + reason, { ...common, inconclusive: true, reason, errors: [reason], red: makeRed('inconclusive', reason) })
  }
  const verdict = redProofVerdict({ test: file, tip: { exitCode: tipFact.exitCode, status: tipFact.status, tests: tipParsed }, base: { exitCode: baseFact.exitCode, status: baseFact.status, tests: baseFact.tests } })
  if (verdict.outcome === 'red') {
    const passes = Number.isInteger(tipFact.count) ? tipFact.count : testsOut.filter((point) => point.ok).length
    const summary = 'red proof: base failed ' + verdict.failed.length + ' test(s) (' + verdict.failed.slice(0, 3).join(', ') + ') and tip passed ' + passes + ' test(s)'
    return finish('passed', summary, { ...common, red: makeRed('red', verdict.reason, verdict.failed) })
  }
  if (verdict.outcome === 'not-red') {
    return finish('not-red', 'not-red: ' + verdict.reason, { ...common, red: makeRed('not-red', verdict.reason) })
  }
  if (verdict.outcome === 'tip-failed') {
    return finish(tipFact.status, 'tip run did not pass: ' + tipFact.summary, { ...common, red: makeRed('tip-failed', verdict.reason) })
  }
  const status = baseFact.status === 'timeout' ? 'timeout' : baseFact.status === 'error' ? 'error' : 'inconclusive'
  const summary = 'inconclusive: ' + verdict.reason + ' (base: ' + baseFact.summary + '; tip: ' + tipFact.summary + ')'
  return finish(status, summary, { ...common, ...(status === 'inconclusive' ? { inconclusive: true, reason: verdict.reason } : {}), red: makeRed('inconclusive', verdict.reason) })
}
/**
 * Run the validated checks sequentially in one mission worktree. A failing check
 * never stops the next one: the reviewer needs the whole picture, and each
 * result is recorded independently.
 *
 * `nodeExecutable` overrides the resolved runtime; tests inject it to pin which
 * executable the checks spawn without needing a real Electron binary (#325).
 *
 * @param {{
 *   worktreePath: string,
 *   timeoutMs?: number,
 *   signal?: any,
 *   nodeExecutable?: string,
 *   baseCommit?: string,
 *   nodeModulesTarget?: string,
 *   repoRoot?: string,
 *   checks: ({ label: string } & ({ kind: 'tests', files: string[] } | { kind: 'red', files: string[] } | { kind: 'tsc' } | { kind: 'shards', batch?: number }))[],
 * }} options
 */
export async function runVerification(options) {
  const worktreePath = options.worktreePath
  const timeoutMs = Number.isInteger(options.timeoutMs) ? Number(options.timeoutMs) : 120000
  const signal = options.signal
  const nodeFile = typeof options.nodeExecutable === 'string' && options.nodeExecutable.length > 0
    ? options.nodeExecutable
    : resolveNodeExecutable().file
  const results = []
  for (const check of options.checks ?? []) {
    // A cancelled caller runs no further command; the check that was running
    // already reported `cancelled`, and the caller reports the catalogued error.
    if (signal?.aborted) break
    if (check.kind === 'tests') results.push({ ...(await runTests(check, { worktreePath, timeoutMs, signal, nodeFile })), kind: 'tests', files: check.files })
    else if (check.kind === 'red') results.push({ ...(await runRed(check, { worktreePath, timeoutMs, signal, nodeFile, baseCommit: options.baseCommit, nodeModulesTarget: options.nodeModulesTarget, repoRoot: options.repoRoot })), kind: 'red', files: check.files })
    else if (check.kind === 'tsc') results.push({ ...(await runTsc(check, { worktreePath, timeoutMs, signal, nodeFile })), kind: 'tsc' })
    else if (check.kind === 'shards') results.push({ ...(await runShard(check, { worktreePath, timeoutMs, signal, nodeFile })), kind: 'shards', batch: check.batch ?? 1 })
    // The kind union is closed and validated in tools/verify.js, so this is an
    // invariant break, not a user error: fail loudly instead of recording a
    // result that would read like a normal check. The cast keeps the branch
    // reachable for the type checker, which narrows the declared union to never.
    else throw new Error(`runVerification received an unknown check kind: ${JSON.stringify(/** @type {{ kind?: unknown }} */ (check).kind)}`)
  }
  return results
}
export const VERIFY_SHARD_SIZE = SHARD_SIZE
export const VERIFY_OUTPUT_CAP = OUTPUT_CAP
