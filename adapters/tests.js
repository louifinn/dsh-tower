import { TowerToolError } from '../domain/errors.js'
// Tower test discovery (2.1): fail-closed admission evidence from the
// repository's own `package.json` `tower.testDiscovery` block.
//
// Trust boundary: every configured command executes repository-controlled code
// inside the mission worktree. Only enable discovery for repositories you
// trust (`tests.allowPackageDiscovery`, documented in the security guide).
// This module never touches the network and never mutates the state store.
//
// Contract (implemented exactly by the 2.1 plan):
//   readDiscoveryConfig(pkgJsonText) -> { configured, config, error }
//   normalizeDiscovery(config)       -> { version, ok, commands, error }
//   parseTap(stdout)                 -> { tests, ok, count, failed, topLevel, plan, error }
//   parseJsonArray(stdout)           -> { tests, ok, count, failed, error }
//   runDiscovery(options)            -> receipt (see below)
//
// Exit paths are intentionally split:
// - a test failure (nonzero exit, malformed output, timeout, oversize,
//   minCount/required shortfall) returns `ok: false` in the receipt;
// - an invalid discovery configuration (or invalid call arguments) throws a
//   plain `Error`, which the tool layer wraps as `tower:invalid-argument`.
import { spawn } from './vcs-git.js'
import { killProcessTree } from './process-tree.js'
import { createWriteStream } from './store-fs.js'
import crypto from 'node:crypto'
import { fsp } from './store-fs.js'
import path from 'node:path'

import { tryGit } from './git.js'
import { NO_TESTS_RAN_REASON, executedTestCount, outputTail, testRunVerdict } from '../domain/evidence.js'

export const DISCOVERY_FORMATS = ['node-tap', 'json-array']
export const DEFAULT_TIMEOUT_MS = 60000
export const DEFAULT_MAX_BYTES = 16 * 1024 * 1024

const MAX_COMMANDS = 20
const MAX_COMMAND_LENGTH = 4000
const COMMAND_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const PASS_STATUSES = new Set(['passed', 'pass', 'ok', 'success', 'succeeded', 'done', 'green'])
const FAIL_STATUSES = new Set(['failed', 'fail', 'error', 'errored', 'timeout', 'timed-out', 'blocked'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function normalizePositiveInteger(value, name) {
  if (!Number.isInteger(value) || value <= 0) throw new TowerToolError('invalid-argument', `${name} must be an integer > 0`)
  return value
}

function safeSegment(value) {
  return String(value).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 60) || 'command'
}

function stamp(date) {
  return date.toISOString().replace(/[-:.]/g, '')
}

/**
 * Read `tower.testDiscovery` from package.json text.
 * Returns `{ configured, config, error }`; `configured:false` only means the
 * repository did not opt in (compat), never that discovery succeeded.
 */
export function readDiscoveryConfig(pkgJsonText) {
  if (typeof pkgJsonText !== 'string' || pkgJsonText.trim().length === 0) {
    return { configured: false, config: null, error: 'package.json is empty' }
  }
  let pkg
  try {
    pkg = JSON.parse(pkgJsonText)
  } catch (error) {
    return { configured: false, config: null, error: `package.json is not valid JSON: ${error.message}` }
  }
  if (!isPlainObject(pkg)) {
    return { configured: false, config: null, error: 'package.json must contain a JSON object' }
  }
  const tower = isPlainObject(pkg.tower) ? pkg.tower : null
  const discovery = tower ? tower.testDiscovery : undefined
  if (discovery === undefined || discovery === null) {
    return { configured: false, config: null, error: null }
  }
  return { configured: true, config: discovery, error: null }
}

/**
 * Validate and normalize a `tower.testDiscovery` value (testDiscovery version 1):
 * `{ version: 1, commands: [{ id, command, format, minCount?, required? }] }`.
 * Returns `{ version, ok, commands, error }`; never throws.
 * Defaults: `minCount: 1` (zero discovery is rejected unless explicitly relaxed),
 * `required: []`. The normalized value is accepted again by this function.
 */
export function normalizeDiscovery(config) {
  const fail = (message) => ({ version: 1, ok: false, commands: [], error: message })
  if (!isPlainObject(config)) return fail('tower.testDiscovery must be an object')
  if (config.version !== 1) return fail('tower.testDiscovery.version must be one of: 1')
  if (!Array.isArray(config.commands)) return fail('tower.testDiscovery.commands must be a non-empty array')
  if (config.commands.length === 0) return fail('tower.testDiscovery.commands must be a non-empty array')
  if (config.commands.length > MAX_COMMANDS) {
    return fail(`tower.testDiscovery.commands must have at most ${MAX_COMMANDS} entries`)
  }

  const commands = []
  const ids = new Set()
  for (const [index, raw] of config.commands.entries()) {
    const where = `tower.testDiscovery.commands[${index}]`
    if (!isPlainObject(raw)) return fail(`${where} must be an object`)
    if (!nonEmptyString(raw.id)) return fail(`${where}.id must be a non-empty string`)
    const id = raw.id.trim()
    if (!COMMAND_ID_PATTERN.test(id)) {
      return fail(`${where}.id must match ${COMMAND_ID_PATTERN} (letters, digits, dot, dash, underscore)`)
    }
    if (ids.has(id)) return fail(`${where}.id must not duplicate command id "${id}"`)
    ids.add(id)
    if (!nonEmptyString(raw.command)) return fail(`${where}.command must be a non-empty string`)
    const command = raw.command.trim()
    if (command.length > MAX_COMMAND_LENGTH) {
      return fail(`${where}.command must be at most ${MAX_COMMAND_LENGTH} characters`)
    }
    if (!DISCOVERY_FORMATS.includes(raw.format)) {
      return fail(`${where}.format must be one of: ${DISCOVERY_FORMATS.join(', ')}`)
    }
    let minCount = 1
    if (raw.minCount !== undefined) {
      if (!Number.isInteger(raw.minCount) || raw.minCount < 0) {
        return fail(`${where}.minCount must be an integer >= 0`)
      }
      minCount = raw.minCount
    }
    const required = []
    if (raw.required !== undefined) {
      if (!Array.isArray(raw.required)) return fail(`${where}.required must be an array of test names`)
      for (const [requiredIndex, name] of raw.required.entries()) {
        if (!nonEmptyString(name)) {
          return fail(`${where}.required[${requiredIndex}] must be a non-empty string`)
        }
        const trimmed = name.trim()
        if (required.includes(trimmed)) {
          return fail(`${where}.required must not duplicate test name "${trimmed}"`)
        }
        required.push(trimmed)
      }
    }
    commands.push({ id, command, format: raw.format, minCount, required })
  }
  return { version: 1, ok: true, commands, error: null }
}

/**
 * Parse node-tap output. Counts every test point (nested `node --test` subtests
 * are included) while validating the top-level TAP plan against top-level
 * points only. Failures return `ok:false` plus an `error`; skip/TODO points are
 * tolerated the way TAP defines them.
 */
export function parseTap(stdout) {
  const text = typeof stdout === 'string' ? stdout : ''
  const points = []
  let plan = null
  let sawHeader = false
  let bailout = false

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, '')
    if (/^TAP version \d+\s*$/i.test(line)) {
      sawHeader = true
      continue
    }
    if (/^Bail out!/.test(line)) {
      bailout = true
      continue
    }
    // The `(?=\s|$)` lookahead keeps YAML diagnostics lines such as
    // `    ok: true` from being mistaken for test points.
    const point = /^(\s*)(not ok|ok)\b(?=\s|$)(?:\s+(\d+))?(?:\s*-\s*)?(.*)$/.exec(line)
    if (point) {
      const [, indent, marker, , rest] = point
      let name = rest.trim()
      let directive = null
      const directiveMatch = /\s+#\s*(SKIP|TODO)\b.*$/i.exec(name)
      if (directiveMatch) {
        directive = directiveMatch[1].toUpperCase()
        name = name.slice(0, directiveMatch.index).trim()
      }
      const rawOk = marker === 'ok'
      points.push({ name, ok: rawOk || directive !== null, rawOk, topLevel: indent.length === 0, directive })
      continue
    }
    const planMatch = /^(\s*)1\.\.(\d+)\s*(?:#.*)?$/.exec(line)
    if (planMatch && planMatch[1].length === 0) plan = Number(planMatch[2])
  }

  const tests = points.map((point) => {
    const entry = { name: point.name, ok: point.ok }
    if (point.directive) entry.directive = point.directive
    return entry
  })
  const topLevel = points.filter((point) => point.topLevel).length
  const failed = tests.filter((test) => !test.ok).length
  let error = null
  if (bailout) error = 'TAP bail out'
  else if (plan === null && points.length === 0) error = 'no TAP test points found'
  else if (plan !== null && plan !== topLevel) {
    error = `TAP plan says ${plan} but ${topLevel} top-level test point(s) were found`
  }
  return { tests, ok: error === null && failed === 0, count: tests.length, failed, topLevel, plan, error }
}

/**
 * Parse the `json-array` format: a JSON array of test entries. Entries may be
 * plain name strings or objects carrying `{ name|title|test, ok|pass|success|
 * status|exitCode }`.
 */
export function parseJsonArray(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : ''
  const fail = (error) => ({ tests: [], ok: false, count: 0, failed: 0, error })
  if (text.length === 0) return fail('empty output')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return fail(`output is not valid JSON: ${error.message}`)
  }
  if (!Array.isArray(parsed)) return fail('output must be a JSON array of tests')

  const tests = []
  for (const [index, entry] of parsed.entries()) {
    if (typeof entry === 'string') {
      const name = entry.trim()
      if (name.length === 0) return fail(`entries[${index}] must be a non-empty test name`)
      tests.push({ name, ok: true })
      continue
    }
    if (!isPlainObject(entry)) return fail(`entries[${index}] must be an object or a test name string`)
    const name = [entry.name, entry.title, entry.test].find(nonEmptyString)
    if (!name) return fail(`entries[${index}] has no non-empty name`)
    let ok
    if (typeof entry.ok === 'boolean') ok = entry.ok
    else if (typeof entry.pass === 'boolean') ok = entry.pass
    else if (typeof entry.success === 'boolean') ok = entry.success
    else if (typeof entry.status === 'string') {
      const status = entry.status.trim().toLowerCase()
      if (PASS_STATUSES.has(status)) ok = true
      else if (FAIL_STATUSES.has(status)) ok = false
    } else if (entry.exitCode !== undefined && entry.exitCode !== null) {
      ok = Number(entry.exitCode) === 0
    }
    if (ok === undefined) {
      return fail(`entries[${index}] must have a boolean ok/pass field or a pass/fail status`)
    }
    tests.push({ name: name.trim(), ok })
  }
  const failed = tests.filter((test) => !test.ok).length
  return { tests, ok: failed === 0, count: tests.length, failed, error: null }
}

/** Test discovery is repository-controlled code: do not hand it secrets. */
const TEST_ENV_ALLOW = new Set([
  'PATH',
  'Path',
  'PATHEXT',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'HOME',
  'USERPROFILE',
  'TMP',
  'TEMP',
  'TMPDIR',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'SHELL',
  'TERM',
  'APPDATA',
  'LOCALAPPDATA',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'NODE_PATH',
  // #320: the one Electron switch a test-class child needs. It is a fixed,
  // non-secret flag, and keeping it on the allow-list lets a caller-supplied
  // value survive the filter instead of being silently dropped.
  'ELECTRON_RUN_AS_NODE',
])

/**
 * The environment a test-class child is allowed to inherit: repository-controlled
 * code never receives secrets or `GIT_*` redirects.
 *
 * #320: on an Electron host `process.execPath` is the application binary, so a
 * child spawned with it starts the app, prints no test output and exits `0`.
 * Tell it to run as Node instead. This is set after the filter on purpose: the
 * host process does not carry the variable itself, so filtering alone would
 * never deliver it. Both runners use this function — the discovery shell
 * (`spawnToFiles`) and every `tower_verify` child (`runProcess`).
 *
 * @param {NodeJS.ProcessEnv} [source]
 * @param {Record<string, string | undefined>} [versions]
 * @returns {NodeJS.ProcessEnv}
 */
export function testProcessEnv(source = process.env, versions = process.versions) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {}
  for (const [key, value] of Object.entries(source)) {
    if (!TEST_ENV_ALLOW.has(key)) continue
    env[key] = value
  }
  if (versions?.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/**
 * Platform shell for discovery commands (PowerShell 7 on Windows with a
 * `powershell` fallback, bash on POSIX). Exported so both branches are asserted
 * on every OS instead of only on the platform that happens to run CI (#86).
 */
export function shellSpec(platform = process.platform) {
  if (platform === 'win32') {
    const args = (command) => ['-NoProfile', '-NonInteractive', '-Command', command]
    return {
      file: 'pwsh',
      args,
      fallback: { file: 'powershell', args },
    }
  }
  return { file: 'bash', args: (command) => ['-lc', command], fallback: null }
}

function closeStreams(streams) {
  return Promise.all(
    streams.map(
      (stream) =>
        /** @type {Promise<void>} */
        (new Promise((resolve) => {
          if (stream.closed || stream.destroyed) {
            resolve()
            return
          }
          stream.once('close', resolve)
          stream.once('error', resolve)
          stream.end()
        })),
    ),
  )
}

/**
 * Default runner: execute one command with the platform shell, streaming both
 * outputs to the given files under a combined `maxBytes` cap. Resolves with
 * `{ exitCode, signal, timedOut, overflow, spawnError, durationMs }`.
 * Tests may inject their own `runner` with the same input/result shape.
 *
 * Once a run is stopped (abort or timeout) the promise settles on that fact
 * after this grace, rather than waiting for the shell's `close`: the OS kill is
 * asynchronous and, on Windows, a surviving grandchild can keep the shell's
 * exit pending for the command's whole lifetime (#245, #F170).
 */
const STOP_SETTLE_GRACE_MS = 1000

function spawnToFiles({ command, cwd, timeoutMs, maxBytes, stdoutPath, stderrPath, shell, signal }) {
  const started = Date.now()
  const stdout = createWriteStream(stdoutPath, { flags: 'w' })
  const stderr = createWriteStream(stderrPath, { flags: 'w' })
  for (const stream of [stdout, stderr]) stream.on('error', () => {})

  return new Promise((resolve) => {
    let settled = false
    /** @type {import('node:child_process').ChildProcess | null} */
    let child = null
    let timer = null
    let stdoutBytes = 0
    let stderrBytes = 0
    let overflow = false
    let timedOut = false
    let aborted = false
    let spawnError = null
    let lastCode = null
    let lastSignal = null
    let stopGrace = null

    const result = () => ({ exitCode: lastCode, signal: lastSignal, timedOut, overflow, aborted, spawnError, durationMs: Date.now() - started })
    const finish = () => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (stopGrace) clearTimeout(stopGrace)
      if (onAbort) signal?.removeEventListener?.('abort', onAbort)
      closeStreams([stdout, stderr]).then(() => resolve(result()))
    }
    const settle = () => finish()
    /** @type {(() => void) | null} */
    let onAbort = null
    const stop = (reason) => {
      if (reason === 'timeout') timedOut = true
      else if (reason === 'abort') aborted = true
      else overflow = true
      // F105: the shared helper runs taskkill /T while the pid is still openable
      // and only then falls back to a direct kill, so the discovery shell's
      // descendants die with it. Not awaited: the promise settles on the child's
      // own "close", exactly like the verify adapter.
      void killProcessTree(child)
      // #245 R233 F2 (#F170): "returns at abort" cannot depend on the shell
      // actually dying. On Windows a surviving grandchild keeps `close` pending
      // for the command's whole life, which is how a cancelled call waited out
      // its budget. Give the kill a moment to flush, then settle on the fact we
      // already know: the run was stopped.
      if (!stopGrace) {
        stopGrace = setTimeout(() => settle(), STOP_SETTLE_GRACE_MS)
        stopGrace.unref?.()
      }
    }
    // Each stream is capped independently at maxBytes (the configured
    // "captured stdout/stderr bytes per command" budget).
    const writeChunk = (stream, chunk, kind) => {
      if (overflow || settled) return
      const used = kind === 'stdout' ? stdoutBytes : stderrBytes
      const remaining = maxBytes - used
      if (remaining <= 0) {
        stop('overflow')
        return
      }
      if (chunk.length > remaining) {
        stream.write(chunk.subarray(0, remaining))
        if (kind === 'stdout') stdoutBytes = maxBytes
        else stderrBytes = maxBytes
        stop('overflow')
        return
      }
      stream.write(chunk)
      if (kind === 'stdout') stdoutBytes += chunk.length
      else stderrBytes += chunk.length
    }

    try {
      child = spawn(shell.file, shell.args(command), {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX: a process group lets a timeout kill grandchildren too.
        detached: process.platform !== 'win32',
        env: testProcessEnv(),
      })
    } catch (error) {
      spawnError = error
      settle()
      return
    }

    child.stdout?.on('data', (chunk) => writeChunk(stdout, chunk, 'stdout'))
    child.stderr?.on('data', (chunk) => writeChunk(stderr, chunk, 'stderr'))
    child.once('error', (error) => {
      spawnError = error
      settle()
    })
    child.once('close', (code, signal) => {
      lastCode = typeof code === 'number' ? code : null
      lastSignal = signal ?? null
      settle()
    })
    timer = setTimeout(() => stop('timeout'), timeoutMs)
    // #245: the caller's signal kills the discovery command like a timeout does;
    // the receipt stays an abort, never a bogus `passed`.
    if (signal && typeof signal.addEventListener === 'function' && !signal.aborted) {
      onAbort = () => {
        if (settled || aborted) return
        stop('abort')
      }
      signal.addEventListener('abort', onAbort, { once: true })
    } else if (signal?.aborted) {
      stop('abort')
    }
  })
}

/**
 * The reason a cancelled run rejects with: a catalogued cancellation survives
 * with its tool/phase facts, and anything else becomes an AbortError.
 *
 * #245 R233 F2: the old version returned *any* Error reason, so a Host that
 * aborts with a plain Error reached classification as `tool-internal`. Only a
 * `TowerToolError` carries information worth preserving; the abort fact itself
 * must keep its own shape.
 * @param {any} signal
 * @returns {Error}
 */
function abortFailure(signal) {
  const reason = signal?.reason
  if (reason instanceof TowerToolError) return reason
  const error = new Error('test discovery was cancelled')
  error.name = 'AbortError'
  if (reason !== undefined) error.cause = reason
  return error
}

async function readFileOrEmpty(file) {
  try {
    return await fsp.readFile(file)
  } catch {
    return Buffer.alloc(0)
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

async function readTreeTip(worktreePath) {
  const tip = await tryGit(worktreePath, ['rev-parse', 'HEAD'])
  return tip && tip.trim() ? tip.trim() : null
}

async function resolveCommonDir(worktreePath) {
  const raw = await tryGit(worktreePath, ['rev-parse', '--git-common-dir'])
  if (!raw || !raw.trim()) return null
  return path.isAbsolute(raw.trim()) ? path.resolve(raw.trim()) : path.resolve(worktreePath, raw.trim())
}

async function resolveDiagnosticsDir({ worktreePath, diagnosticsDir, missionId }) {
  if (diagnosticsDir) {
    await fsp.mkdir(diagnosticsDir, { recursive: true })
    return diagnosticsDir
  }
  const now = new Date()
  const suffix = stamp(now)
  const mission = safeSegment(missionId ?? path.basename(worktreePath))
  const commonDir = await resolveCommonDir(worktreePath)
  if (commonDir) {
    const dir = path.join(commonDir, 'dsh-tower', 'test-runs', `${mission}-${suffix}`)
    await fsp.mkdir(dir, { recursive: true })
    return dir
  }
  const dir = path.join(worktreePath, '.tower-discovery-diagnostics', `${mission}-${suffix}`)
  await fsp.mkdir(dir, { recursive: true })
  return dir
}

function normalizeDiscoveryInput(config) {
  if (isPlainObject(config) && Object.prototype.hasOwnProperty.call(config, 'configured')) {
    if (config.error) throw new TowerToolError('invalid-argument', `test discovery configuration is invalid: ${config.error}`)
    if (config.configured === false) return { configured: false, config: null, error: null }
    return { configured: true, config: config.config, error: null }
  }
  if (config === undefined || config === null) return { configured: false, config: null, error: null }
  return { configured: true, config, error: null }
}

/**
 * Run the declared discovery commands inside `worktreePath` and return a
 * fail-closed receipt:
 *
 * {
 *   configured, ok, commands: [{
 *     id, format, command, exitCode,
 *     stdoutPath, stderrPath, stdoutSha256, stderrSha256,
 *     count, requiredMissing, error, ok, durationMs
 *   }],
 *   tests: [{ name, ok }], treeTip, treeTipAfter,
 *   startedAt, finishedAt, diagnosticsPath, receiptPath, error
 * }
 *
 * Options:
 * - `diagnosticsDir` overrides where the receipt/stdout/stderr are written.
 *   When omitted, diagnostics go under
 *   `<git-common-dir>/dsh-tower/test-runs/<worktree>-<stamp>/` (2.1 spec) and
 *   fall back to `<worktree>/.tower-discovery-diagnostics/<stamp>/` when the
 *   worktree is not a Git repository.
 * - `runner` replaces the default shell runner (same input/result shape);
 *   used by tests and by callers that already own process execution.
 * - `missionId` only labels the fallback diagnostics path.
 * - `signal` aborts the running command (the child is killed) and rejects with
 *   the abort reason; a cancelled discovery never produces a receipt.
 *
 * Invalid call arguments and invalid discovery configurations throw; test
 * failures never throw and are reported in the receipt.
 */
export async function runDiscovery(options = {}) {
  const {
    worktreePath,
    config,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    runner,
    diagnosticsDir,
    missionId,
    signal,
  } = options
  const startedAt = new Date().toISOString()

  if (!nonEmptyString(worktreePath)) throw new TowerToolError('invalid-argument', 'worktreePath is required')
  if (!path.isAbsolute(worktreePath)) throw new TowerToolError('invalid-argument', `worktreePath must be an absolute path: ${worktreePath}`)
  const effectiveTimeout = normalizePositiveInteger(timeoutMs, 'timeoutMs')
  const effectiveMaxBytes = normalizePositiveInteger(maxBytes, 'maxBytes')
  if (runner !== undefined && runner !== null && typeof runner !== 'function') {
    throw new TowerToolError('invalid-argument', 'runner must be a function')
  }
  if (diagnosticsDir !== undefined && diagnosticsDir !== null) {
    if (!nonEmptyString(diagnosticsDir) || !path.isAbsolute(diagnosticsDir)) {
      throw new TowerToolError('invalid-argument', `diagnosticsDir must be an absolute path: ${diagnosticsDir}`)
    }
  }

  const discovery = normalizeDiscoveryInput(config)
  const treeTip = await readTreeTip(worktreePath)
  const finishUnconfigured = (error) => ({
    configured: false,
    ok: false,
    commands: [],
    tests: [],
    treeTip,
    treeTipAfter: treeTip,
    startedAt,
    finishedAt: new Date().toISOString(),
    diagnosticsPath: null,
    receiptPath: null,
    error: error ?? 'test discovery is not configured',
  })

  if (!discovery.configured) return finishUnconfigured(discovery.error)
  const normalized = normalizeDiscovery(discovery.config)
  if (!normalized.ok) throw new TowerToolError('invalid-argument', `invalid tower.testDiscovery config: ${normalized.error}`)

  const dir = await resolveDiagnosticsDir({ worktreePath, diagnosticsDir, missionId })
  const commands = []
  const tests = []
  const failures = []
  const shell = shellSpec()

  // #246 R234 P2-1: `tests.timeoutMs` bounds one discovery *run*, not one
  // command. MAX_COMMANDS commands at the per-command ceiling used to spend up
  // to 20x the declared budget, so the Host wrapper fired TOOL_TIMEOUT on a run
  // Tower considered healthy. The budget starts with the first command (so the
  // first command still receives the configured value verbatim) and every
  // later command gets `min(configured, remaining)`; once it is spent the
  // remaining commands are recorded as not started and the receipt reports it.
  let budgetStartedAt = null

  for (const [index, command] of normalized.commands.entries()) {
    if (signal?.aborted) throw abortFailure(signal)
    const base = `${String(index + 1).padStart(2, '0')}-${safeSegment(command.id)}`
    const stdoutPath = path.join(dir, `${base}.stdout.log`)
    const stderrPath = path.join(dir, `${base}.stderr.log`)
    const remainingMs =
      budgetStartedAt === null ? effectiveTimeout : effectiveTimeout - (Date.now() - budgetStartedAt)
    if (remainingMs <= 0) {
      const spentError = `not started: the ${effectiveTimeout}ms test discovery run budget was spent`
      const empty = Buffer.alloc(0)
      await fsp.writeFile(stdoutPath, empty)
      await fsp.writeFile(stderrPath, empty)
      commands.push({
        id: command.id,
        format: command.format,
        command: command.command,
        exitCode: null,
        stdoutPath,
        stderrPath,
        stdoutSha256: sha256(empty),
        stderrSha256: sha256(empty),
        count: 0,
        requiredMissing: [],
        error: spentError,
        ok: false,
        durationMs: 0,
      })
      failures.push(`${command.id}: ${spentError}`)
      continue
    }
    const commandTimeout = Math.min(effectiveTimeout, remainingMs)
    if (budgetStartedAt === null) budgetStartedAt = Date.now()
    const runStarted = Date.now()

    let result
    try {
      const payload = {
        command: command.command,
        cwd: worktreePath,
        timeoutMs: commandTimeout,
        maxBytes: effectiveMaxBytes,
        stdoutPath,
        stderrPath,
        shell,
        signal,
      }
      if (runner) {
        result = await runner(payload)
      } else {
        result = await spawnToFiles(payload)
        if (result.spawnError?.code === 'ENOENT' && shell.fallback) {
          result = await spawnToFiles({ ...payload, shell: shell.fallback })
        }
      }
    } catch (error) {
      result = { exitCode: null, signal: null, timedOut: false, overflow: false, aborted: false, spawnError: error, durationMs: Date.now() - runStarted }
    }
    // An aborted command has no verdict: the caller was cancelled, so the
    // receipt must not claim the tests failed (or passed). The reason is
    // rethrown so a catalogued `cancelled` survives the adapter.
    if (result.aborted || signal?.aborted) throw abortFailure(signal)

    const stdout = await readFileOrEmpty(stdoutPath)
    const stderr = await readFileOrEmpty(stderrPath)
    let parsed = null
    let error = null
    let requiredMissing = []
    // #279: a command that exited 0 without executing a test is inconclusive,
    // not passing. The receipt keeps `exitCode` (0) and the tail of the output
    // so the reader can see the runner's own summary.
    let inconclusive = false
    let stdoutTail = null

    if (result.spawnError) {
      error = `spawn failed: ${result.spawnError.message}`
    } else if (result.timedOut) {
      // Keep the historic exact sentence when this command had the whole run
      // budget; a command shortened by an earlier command says so, because the
      // configured per-command value would otherwise be a lie.
      error =
        commandTimeout === effectiveTimeout
          ? `timed out after ${effectiveTimeout}ms`
          : `timed out after ${commandTimeout}ms (the ${effectiveTimeout}ms test discovery run budget was spent)`
    } else if (result.overflow) {
      error = `output exceeded ${effectiveMaxBytes} bytes`
    } else if (result.exitCode !== 0) {
      error = `exit code ${result.exitCode ?? 'unknown'}`
    } else {
      const text = stdout.toString('utf8')
      parsed = command.format === 'node-tap' ? parseTap(text) : parseJsonArray(text)
      requiredMissing = command.required.filter((name) => !parsed.tests.some((test) => test.name === name))
      // #320: a TAP stream without a final summary line is still the runner's
      // own parsed report of what ran — its plan and points — so #279's summary
      // rule does not apply to it. Every other run gets the verdict, including
      // raw output that printed no summary at all (the unknown case) and a
      // summary that reports zero tests.
      const summaryCount = command.format === 'node-tap' ? executedTestCount(text) : null
      const summarylessTap = command.format === 'node-tap' && summaryCount === null
      const verdict = testRunVerdict({
        exitCode: result.exitCode,
        executed: command.format === 'node-tap' ? (summaryCount ?? parsed.count) : parsed.count,
      })
      if (parsed.error) error = `malformed-output: ${parsed.error}`
      else if (parsed.failed > 0) error = `${parsed.failed} test(s) failed`
      else if (verdict.inconclusive && !summarylessTap) {
        error = verdict.reason
        inconclusive = true
        stdoutTail = outputTail(text) || null
      } else if (parsed.count < command.minCount) error = `found ${parsed.count} test(s), below minCount ${command.minCount}`
      else if (requiredMissing.length > 0) error = `missing required test(s): ${requiredMissing.join(', ')}`
    }

    if (parsed) tests.push(...parsed.tests)
    commands.push({
      id: command.id,
      format: command.format,
      command: command.command,
      exitCode: result.exitCode ?? null,
      stdoutPath,
      stderrPath,
      stdoutSha256: sha256(stdout),
      stderrSha256: sha256(stderr),
      count: parsed ? parsed.count : 0,
      requiredMissing,
      error,
      ok: error === null,
      ...(inconclusive ? { inconclusive: true, reason: NO_TESTS_RAN_REASON, ...(stdoutTail ? { stdoutTail } : {}) } : {}),
      durationMs: Date.now() - runStarted,
    })
    if (error) failures.push(`${command.id}: ${error}`)
  }

  const treeTipAfter = await readTreeTip(worktreePath)
  if (treeTip && treeTipAfter && treeTip !== treeTipAfter) {
    failures.push(`worktree HEAD moved during test discovery (${treeTip} -> ${treeTipAfter})`)
  }
  if (tests.length === 0) failures.push('test discovery produced zero tests')
  // #279: an inconclusive command (zero exit, zero executed tests) can never
  // describe itself as a pass. The rule is applied to the receipt too, so an
  // old or hand-built caller cannot record a green "0 tests" receipt.
  const inconclusive = commands.some((command) => command.inconclusive === true)

  const receiptPath = path.join(dir, 'receipt.json')
  const receipt = {
    configured: true,
    ok: failures.length === 0,
    commands,
    tests,
    treeTip,
    treeTipAfter,
    startedAt,
    finishedAt: new Date().toISOString(),
    diagnosticsPath: dir,
    receiptPath,
    ...(inconclusive ? { inconclusive: true, reason: NO_TESTS_RAN_REASON } : {}),
    error: failures.length > 0 ? failures.join('; ') : null,
  }
  await fsp.writeFile(receiptPath, JSON.stringify(receipt, null, 2), 'utf8')
  return receipt
}
