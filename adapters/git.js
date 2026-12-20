import { TowerToolError } from '../domain/errors.js'
// Minimal git port: array arguments only, bounded output, no shell.
//
// Two rules keep Tower's Git semantics independent of whatever process spawned
// it. Both are load-bearing:
//
//   1. `BLOCKED_GIT_ENV` drops every variable that would redirect a git
//      invocation to another repository, index, object store, or config file.
//      `GIT_CONFIG_NOSYSTEM` deliberately stays in that set: letting a caller
//      hide the machine's system config would make Tower's view of filters,
//      ignores, hooks and line-ending policy differ from the checkout it was
//      asked about. Tower must obey the same config as the repository it
//      operates on, not a caller-chosen subset of it.
//
//   2. Because system config stays visible, a machine configured with
//      `core.autocrlf=true` (the Git for Windows default) would otherwise
//      materialize *converted* bytes whenever Tower writes a working tree: a
//      worktree checkout or a merge stores CRLF while the index and the commit
//      store LF. Such a checkout is clean only to a git configured the same
//      way. A collaborating git with conversion off — for example a DSH agent
//      whose environment carries `GIT_CONFIG_NOSYSTEM=1`, the very variable
//      this adapter strips — sees a line-ending-only modification of every
//      checked-out text file, and `git add -A` then commits those CRLF copies.
//      The mission branch diff acquires files nobody edited and the merge gate
//      reports a false `out-of-scope` (F58). Tower therefore turns conversion
//      off for exactly the commands that write a working tree (see
//      `WORKTREE_WRITE_COMMANDS` / `eolNeutralArgs`), so committed bytes are
//      materialized verbatim. The override has command scope: it wins over
//      repository/global/system `core.autocrlf` and over `GIT_CONFIG_COUNT`
//      injections, and it edits no config file.
//
//      Read-only commands keep the caller's setting on purpose. A checkout the
//      user's own `core.autocrlf=true` git created (CRLF worktree, LF index)
//      must still read as clean; canonical LF bytes are clean under either
//      setting, so a checkout Tower creates is valid for every reader.
import { execFile } from './vcs-git.js'
import { killProcessTree } from './process-tree.js'
import { callContext } from './call-context.js'
import { forgetRepoResolution, inspectRepoFactsByFs, lookupRepoResolution, rememberRepoResolution } from './repo-cache.js'
import { lookupWorktreeList, rememberWorktreeList, worktreeListStamp } from './worktree-cache.js'
import { lookupWorktreeChanges, rememberWorktreeChanges, worktreeChangeStamp } from './worktree-change-cache.js'
import { lookupRangeFact, rangeFactKey, rangeFactStamp, rangeUsesCommitIds, rememberRangeEntries, rememberRangeFact } from './range-cache.js'
import path from 'node:path'
// node:fs reaches this adapter only through the single fs boundary (#50).
import { fs } from './store-fs.js'

const GIT_TIMEOUT_MS = 15000
const MAX_BUFFER = 16 * 1024 * 1024
let configuredTimeoutMs = GIT_TIMEOUT_MS

/** @typedef {{ timeoutMs?: number, maxBuffer?: number, signal?: any, env?: Record<string, string>, __testAfterProbe?: (info: { kind: string, cwd: string, args?: string[] }) => any }} GitOptions */
/** @typedef {{ path: string, branch?: string, head?: string }} WorktreeEntry */
/**
 * One changed path as Git reports it. `path` is the current name; `origPath` is
 * the rename/copy source and null for every other status. Both sides are kept
 * because a rename that moves a file *into* scope still touched the source.
 * @typedef {{ status: string, path: string, origPath: string | null }} GitPathChange
 */

/** Override the default Git timeout from resolved Tower config. */
export function setGitTimeout(ms) {
  const value = Number(ms)
  if (Number.isFinite(value) && value >= 1000) configuredTimeoutMs = value
}

/** Process default retained for manual adapter use; Tower instances pass their own. */
export function configuredGitTimeout() {
  return configuredTimeoutMs
}

/**
 * Variables that would redirect a git command away from the repository Tower
 * resolved. They are stripped, never re-added: the isolation promise is that a
 * caller cannot swap the repository, index, object store, or config files
 * underneath Tower. `GIT_CONFIG_NOSYSTEM` is included because hiding system
 * config is also a redirect (it would change filters, ignores,
 * `safe.directory` checks and line-ending policy behind Tower's back). The
 * line-ending consequence of *obeying* system config is neutralized at the
 * checkout boundary instead — see `eolNeutralArgs`.
 */
const BLOCKED_GIT_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX',
  'GIT_CEILING_DIRECTORIES',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_QUARANTINE_PATH',
])

/**
 * Git must not inherit a repository redirect from the DSH process environment.
 * @param {NodeJS.ProcessEnv} [source]
 * @returns {NodeJS.ProcessEnv}
 */
export function gitEnv(source = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {}
  for (const [key, value] of Object.entries(source)) {
    if (BLOCKED_GIT_ENV.has(key)) continue
    env[key] = value
  }
  return env
}

/**
 * Variables a caller may set for one command. `GIT_EDITOR` is the only one:
 * `git rebase --continue` runs the editor between replay steps, and a caller
 * that has already resolved the conflict must not block on it. Everything in
 * `BLOCKED_GIT_ENV` stays unreachable, so the repository-isolation promise is
 * unchanged.
 */
const CALLER_GIT_ENV = new Set(['GIT_EDITOR'])

/**
 * Keep only the explicitly allowed caller variables. Unknown keys are ignored
 * rather than rejected: the adapter's job is to preserve isolation, and a typo
 * must not turn into a surprising error from deep inside a rebase.
 * @param {Record<string, string> | undefined} source
 * @returns {Record<string, string>}
 */
export function callerGitEnv(source) {
  /** @type {Record<string, string>} */
  const env = {}
  if (!source) return env
  for (const [key, value] of Object.entries(source)) {
    if (CALLER_GIT_ENV.has(key) && typeof value === 'string') env[key] = value
  }
  return env
}

import { GitError } from '../domain/errors.js'
export { GitError }

/**
 * Subcommands that materialize committed content into a working tree: these
 * are the commands whose byte output depends on `core.autocrlf`, and running
 * them with conversion off is what keeps a Tower-created checkout valid for
 * every reader (F58, see the file header). `stash create` is a snapshot of the
 * worktree, not a checkout, so only `stash apply/pop` are listed below.
 * `clone` is deliberately absent: `git clone -c key=value` *writes* the value
 * into the new repository's config instead of scoping it to the command.
 */
const WORKTREE_WRITE_COMMANDS = new Set([
  'merge',
  'rebase',
  'checkout',
  'switch',
  'restore',
  'reset',
  'cherry-pick',
  'revert',
  'am',
  'apply',
  'pull',
])

/**
 * Prefix a working-tree-writing command with the command-scope override that
 * disables end-of-line translation. Read-only commands (`status`, `diff`,
 * `rev-parse`, ...) are returned untouched so they keep the caller's
 * conversion setting and a CRLF checkout made by the user's own git still
 * reads as clean (F58, see the file header).
 * @param {string[]} args
 * @returns {string[]}
 */
function eolNeutralArgs(args) {
  const [command, subcommand] = args
  const writesWorktree =
    WORKTREE_WRITE_COMMANDS.has(command) ||
    (command === 'worktree' && subcommand === 'add') ||
    (command === 'stash' && (subcommand === 'apply' || subcommand === 'pop'))
  return writesWorktree ? ['-c', 'core.autocrlf=false', ...args] : args
}

/**
 * Run one git command with bounded output and no shell, returning stdout
 * byte-for-byte. `-z` readers must never go through the display normalization
 * below: stripping or folding bytes would corrupt path names.
 * Working-tree writers are invoked with EOL conversion off; `args` itself (the
 * caller's view) is what errors report, so failure messages stay stable.
 *
 * #245: `options.signal` is the caller's cancellation. Aborting kills the git
 * child *and its descendants* — a pre-merge hook is a separate process, and
 * killing only git would leave the hook holding the checkout and the caller
 * waiting. The child's own "close" still settles the promise, so the directory
 * is quiescent before the caller reads HEAD; an aborted child is reported as
 * `cancelled`, never as a timeout, and never with a partial verdict.
 * @param {string} cwd
 * @param {string[]} args
 * @param {GitOptions} [options]
 * @returns {Promise<string>}
 */
function gitRaw(cwd, args, options = {}) {
  return new Promise((resolve, reject) => {
    let settled = false
    let aborted = false
    /** @type {any} */
    let child = null
    /** @type {(() => void) | null} */
    let onAbort = null
    const signal = options.signal
    const finish = (error, stdout) => {
      if (settled) return
      settled = true
      if (onAbort) signal?.removeEventListener?.('abort', onAbort)
      if (error) reject(error)
      else resolve(String(stdout))
    }
    child = execFile(
      'git',
      eolNeutralArgs(args),
      {
        cwd,
        timeout: options.timeoutMs ?? configuredTimeoutMs,
        maxBuffer: options.maxBuffer ?? MAX_BUFFER,
        windowsHide: true,
        // The caller's allow-listed variables ride on top of the filtered
        // process environment; they can never re-add a blocked redirect.
        env: { ...gitEnv(), ...callerGitEnv(options.env) },
      },
      (error, stdout, stderr) => {
        if (error) {
          const cancelled = aborted || error.name === 'AbortError' || error.code === 'ABORT_ERR'
          // A cancelled child has no timeout verdict: the caller gave up, and
          // reporting `timedOut` would invite a retry of work that stopped for
          // another reason.
          const timedOut = !cancelled && (error.killed === true || error.signal === 'SIGTERM' || error.code === 'ETIMEDOUT')
          const bufferOverflow = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
          finish(
            new GitError(
              args,
              String(stderr || error.message || '').trim(),
              typeof error.code === 'number' ? error.code : undefined,
              {
                timedOut,
                bufferOverflow,
                ...(cancelled ? { cancelled: true } : {}),
                stdout: String(stdout ?? '').slice(0, 64 * 1024),
              },
            ),
          )
          return
        }
        finish(null, stdout)
      },
    )
    // Duck-typed `{ aborted }` stubs cannot be subscribed to; an already-aborted
    // one still kills the child we just spawned instead of waiting out its
    // budget.
    if (signal && typeof signal.addEventListener === 'function' && !signal.aborted) {
      onAbort = () => {
        aborted = true
        void killProcessTree(child)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    } else if (signal?.aborted) {
      aborted = true
      void killProcessTree(child)
    }
  })
}

/**
 * Deterministic test seam for Rework F293-4: lets a test mutate the
 * repository/workspace in the window between a Git probe settling and the
 * post-probe fingerprint validation. Production callers never supply it, so
 * it changes no behaviour outside tests.
 * @param {any} options
 * @param {string} kind
 * @param {string} cwd
 * @param {string[]} [args]
 */
async function invokeAfterProbe(options, kind, cwd, args) {
  const hook = options?.__testAfterProbe
  if (typeof hook === 'function') {
    await hook({ kind, cwd, args: args ? [...args] : undefined })
  }
}

/**
 * Run one git command with bounded output and no shell. Display-oriented
 * callers get CRLF folded and the trailing newline dropped; structured `-z`
 * readers call `gitRaw` instead.
 * @param {string} cwd
 * @param {string[]} args
 * @param {GitOptions} [options]
 * @returns {Promise<string>}
 */
export async function git(cwd, args, options = {}) {
  // #349: pure commit-range facts (merge-base, name-status, log, patch within
  // the memory cap) are cached against the resolved range ids and repository
  // config signature. Mutating and unrelated commands never enter this path.
  const cacheable = options.maxBuffer === undefined && !options.signal?.aborted ? rangeFactKey(args) : null
  // Rework F293-4: capture the validation fingerprint BEFORE starting the
  // probe. The answer is stored only when the post-probe fingerprint still
  // equals this capture, so a config/attribute/exclude edit during the probe
  // can never poison the next call with an old answer under the new stamp.
  let stampBefore = null
  if (cacheable !== null) {
    stampBefore = rangeFactStamp(cwd)
    const cached = lookupRangeFact(cwd, cacheable.key, { patch: cacheable.patch === true, stamp: stampBefore })
    if (cached !== null) return cached
  }
  const stdout = await gitRaw(cwd, args, options)
  const out = stdout.replace(/\r\n/g, '\n').trimEnd()
  if (cacheable !== null) {
    await invokeAfterProbe(options, 'range-fact', cwd, args)
    if (stampBefore !== null) {
      rememberRangeFact(cwd, cacheable.key, out, { patch: cacheable.patch === true, stampBefore })
    }
  }
  return out
}

/**
 * Run git when its failure is not an error (existence probes).
 * @param {string} cwd
 * @param {string[]} args
 * @param {GitOptions} [options]
 * @returns {Promise<string | null>}
 */
export async function tryGit(cwd, args, options) {
  try {
    return await git(cwd, args, options)
  } catch {
    return null
  }
}

/**
 * Split NUL-delimited output. The final NUL terminator is not an entry; every
 * other empty field is malformed and rejected by the callers.
 * @param {string} output
 * @returns {string[]}
 */
function nulFields(output) {
  const fields = output.split('\0')
  if (fields.length > 0 && fields[fields.length - 1] === '') fields.pop()
  return fields
}

/**
 * @param {string} tool
 * @param {string} output
 * @returns {never}
 */
function malformedGitOutput(tool, output) {
  throw new TypeError(`malformed git ${tool} output: ${JSON.stringify(output.slice(0, 240))}`)
}

/**
 * Parse `git status --porcelain=v1 -z`.
 *
 * Each entry is `XY <path>`. A rename or copy (`R`/`C` in either status
 * column) is followed by one extra field: the original path. Under `-z` Git
 * does not C-quote paths, so spaces, tabs, newlines and non-ASCII bytes arrive
 * verbatim; only NUL separates the fields.
 * @param {string} output
 * @returns {GitPathChange[]}
 */
export function parseWorktreeChanges(output) {
  if (typeof output !== 'string') throw new TypeError('git status output must be a string')
  const fields = nulFields(output)
  /** @type {GitPathChange[]} */
  const changes = []
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]
    // Status is exactly two columns, then one space, then the path. Checking
    // the separator (not indexOf) keeps a leading status space such as ` M`.
    if (entry.length < 4 || entry.charAt(2) !== ' ') malformedGitOutput('status --porcelain -z', entry)
    const status = entry.slice(0, 2)
    const path = entry.slice(3)
    if (path.length === 0) malformedGitOutput('status --porcelain -z', entry)
    const renamed = status[0] === 'R' || status[0] === 'C' || status[1] === 'R' || status[1] === 'C'
    let origPath = null
    if (renamed) {
      index += 1
      if (index >= fields.length || fields[index].length === 0) {
        malformedGitOutput('status --porcelain -z (rename source)', output)
      }
      origPath = fields[index]
    }
    changes.push({ status, path, origPath })
  }
  return changes
}

/**
 * Parse `git diff --name-status -z`.
 *
 * Each entry is `<status>`, then the path. Rename/copy entries (`R<score>`,
 * `C<score>`) are followed by the original path and then the destination path.
 * `-z` output is unquoted, so paths keep spaces, punctuation and non-ASCII
 * characters exactly as Git stores them.
 * @param {string} output
 * @returns {GitPathChange[]}
 */
export function parseNameStatusChanges(output) {
  if (typeof output !== 'string') throw new TypeError('git diff output must be a string')
  const fields = nulFields(output)
  /** @type {GitPathChange[]} */
  const changes = []
  for (let index = 0; index < fields.length; index += 1) {
    const status = fields[index]
    if (!/^[ACDMRTUXB][0-9]*$/.test(status)) malformedGitOutput('diff --name-status -z', status)
    const renamed = status[0] === 'R' || status[0] === 'C'
    if (renamed) {
      if (index + 2 >= fields.length) malformedGitOutput('diff --name-status -z (rename pair)', output)
      index += 1
      const origPath = fields[index]
      index += 1
      const path = fields[index]
      if (!origPath || !path) malformedGitOutput('diff --name-status -z (rename pair)', output)
      changes.push({ status, path, origPath })
    } else {
      index += 1
      const path = fields[index]
      if (!path) malformedGitOutput('diff --name-status -z (path)', output)
      changes.push({ status, path, origPath: null })
    }
  }
  return changes
}

/**
 * Structured worktree changes for a checkout. Unlike `git()`, this preserves
 * rename sources and never normalizes path bytes.
 * @param {string} cwd
 * @param {GitOptions} [options]
 * @returns {Promise<GitPathChange[]>}
 */
export async function worktreeChanges(cwd, options) {
  // #349: a clean/unchanged checkout answers from the validated status cache;
  // any workspace, index or HEAD change makes the fingerprint differ and falls
  // back to a real `status --porcelain=v1 -z` probe.
  if (!options?.signal?.aborted) {
    const cached = lookupWorktreeChanges(cwd)
    if (cached !== null) return cached
  }
  // Rework F293-4: `--no-optional-locks` keeps this read-only probe from
  // rewriting the index stat cache (a status refresh would otherwise change
  // the pre-probe fingerprint and force a skip on every first probe). It does
  // not change the reported changes.
  const probeArgs = ['--no-optional-locks', 'status', '--porcelain=v1', '-z']
  if (options?.signal?.aborted) {
    return parseWorktreeChanges(await gitRaw(cwd, probeArgs, options))
  }
  // Rework F293-4: fingerprint BEFORE the probe and hand that pre-probe stamp
  // to the cache. `rememberWorktreeChanges` re-computes the stamp after the
  // probe and stores the answer only when both fingerprints are identical; a
  // workspace/index/HEAD/config change during the probe skips storage instead
  // of caching the old status under the new stamp. (A probe that still causes
  // an index stat refresh may legitimately be skipped; a later probe then sees
  // a stable before/after. Correctness beats a cache hit.)
  const stampBefore = worktreeChangeStamp(cwd)
  const entries = parseWorktreeChanges(await gitRaw(cwd, probeArgs, options))
  await invokeAfterProbe(options, 'worktree-changes', cwd, probeArgs)
  if (stampBefore !== null) rememberWorktreeChanges(cwd, stampBefore, entries)
  return entries
}

/**
 * Structured changes for a revision range (`base..tip`), with rename and copy
 * detection so both sides of a move are reported.
 * @param {string} cwd
 * @param {string} range
 * @param {GitOptions} [options]
 * @returns {Promise<GitPathChange[]>}
 */
export async function diffChanges(cwd, range, options) {
  if (typeof range !== 'string' || range.trim().length === 0) {
    throw new TypeError('diff range must be a non-empty string')
  }
  // #349: the structured change list for fixed commit ids is immutable; the
  // cache is validated against range/config and returns fresh entry copies.
  const cacheable =
    rangeUsesCommitIds(range) && options?.maxBuffer === undefined && !options?.signal?.aborted
  const key = `diff-changes\u0000${range}`
  // Rework F293-4: capture the config/attribute/exclude fingerprint BEFORE the
  // probe; `rememberRangeEntries` stores only when the post-probe fingerprint
  // is still identical, so a concurrent config edit cannot poison the cache.
  let stampBefore = null
  if (cacheable) {
    stampBefore = rangeFactStamp(cwd)
    const cached = lookupRangeFact(cwd, key, { stamp: stampBefore })
    if (Array.isArray(cached)) return cached.map((entry) => ({ ...entry }))
  }
  const probeArgs = ['diff', '--name-status', '-z', '--find-renames', '--find-copies', '--no-relative', '--no-ext-diff', range]
  const entries = parseNameStatusChanges(await gitRaw(cwd, probeArgs, options))
  if (cacheable) {
    await invokeAfterProbe(options, 'range-entries', cwd, probeArgs)
    if (stampBefore !== null) rememberRangeEntries(cwd, key, entries, { stampBefore })
  }
  return entries
}

/**
 * Resolve an absolute caller path to the repository root, its common git dir
 * (shared by all worktrees), and the current branch of that checkout.
 *
 * #240: the resolution costs three Git processes, and one tool call resolves the
 * same repository in several steps (authorization, the workspace lock, the
 * handler). Inside a tool call the result is memoised on the ambient call frame
 * (see `host/tool-runtime.js`), keyed by the resolved input path and aliased by
 * the resolved root, so the second step returns the first step's facts. A failed
 * resolution is dropped again: `ensureRepository` intentionally retries after
 * `git init`, and that retry must observe a real failure, not a cached one.
 * Outside a tool call (tests, embedders, direct adapter use) there is no frame
 * and every call resolves as before.
 * @param {string} repoRoot
 * @param {GitOptions} [options] test seam only (`__testAfterProbe`); production callers pass one argument
 * @returns {Promise<{ root: string, commonDir: string, branch: string | null }>}
 */
export async function resolveRepo(repoRoot, options = {}) {
  if (typeof repoRoot !== 'string' || repoRoot.trim().length === 0) {
    throw new TowerToolError('repo-invalid', 'a repository root is required')
  }
  if (!path.isAbsolute(repoRoot)) {
    throw new TowerToolError('repo-invalid', `the repository root must be an absolute path: ${repoRoot}`)
  }
  const frame = callContext()
  const memo = frame?.repoResolutions instanceof Map ? frame.repoResolutions : null
  const key = path.resolve(repoRoot)
  const pending = memo?.get(key)
  if (pending !== undefined) return pending
  // #349: a warm cross-call hit is re-validated from filesystem facts before it
  // answers (see ./repo-cache.js); a mismatch drops it and resolves through Git.
  const resolving = Promise.resolve()
    .then(async () => {
      const cached = lookupRepoResolution(key)
      if (cached !== null) return cached
      // Rework F293-4: fingerprint before the resolution probes; the cache
      // stores the answer only when the post-probe facts still match it and
      // carry the same pre-probe stamp.
      const stampBefore = inspectRepoFactsByFs(key)?.stamp ?? null
      const repo = await resolveRepoUncached(repoRoot)
      await invokeAfterProbe(options, 'repo-resolution', key)
      rememberRepoResolution(key, repo, stampBefore)
      return repo
    })
    .then(
      (repo) => {
        if (memo && memo.get(key) === resolving) {
          const root = path.resolve(repo.root)
          // A worktree path and the main checkout are the same repository: alias
          // both keys onto the one resolution.
          if (!memo.has(root)) memo.set(root, resolving)
        }
        return repo
      },
      (error) => {
        forgetRepoResolution(key)
        if (memo && memo.get(key) === resolving) memo.delete(key)
        throw error
      },
    )
  if (memo) memo.set(key, resolving)
  return resolving
}

/** @param {string} repoRoot */
async function resolveRepoUncached(repoRoot) {
  let top
  try {
    top = await git(repoRoot, ['rev-parse', '--show-toplevel'])
  } catch (error) {
    throw new TowerToolError('repo-invalid', `not a git repository: ${repoRoot}`, { cause: error })
  }
  const root = path.resolve(top)
  let commonRaw
  try {
    commonRaw = await git(root, ['rev-parse', '--git-common-dir'])
  } catch (error) {
    throw new TowerToolError('repo-invalid', `not a git repository: ${root}`, { cause: error })
  }
  const commonDir = path.isAbsolute(commonRaw)
    ? path.resolve(commonRaw)
    : path.resolve(root, commonRaw)
  const branch = await tryGit(root, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return {
    root,
    commonDir,
    branch: branch && branch.trim() ? branch.trim() : null,
  }
}

/**
 * Synchronously best-effort resolve the common git dir of a working directory
 * (#161 D4): walk up for `.git` — a directory is its own common dir, a file is
 * a worktree pointer whose `gitdir:` line names the common dir. The mode guard
 * is a synchronous call, so it cannot spawn `git rev-parse`; the authoritative
 * resolution for every tool path stays `resolveRepo`. Returns null when no
 * `.git` is found on the way up.
 * @param {string} cwd
 * @returns {string | null}
 */
export function resolveCommonDirSync(cwd) {
  if (typeof cwd !== 'string' || cwd.trim().length === 0 || !path.isAbsolute(cwd)) return null
  let dir = path.resolve(cwd)
  if (fs.statSync(dir, { throwIfNoEntry: false })?.isFile() === true) dir = path.dirname(dir)
  while (true) {
    const dotGit = path.join(dir, '.git')
    const info = fs.statSync(dotGit, { throwIfNoEntry: false })
    if (info?.isDirectory()) return dotGit
    if (info?.isFile()) {
      try {
        const text = fs.readFileSync(dotGit, 'utf8')
        const match = /gitdir:\s*(\S+)/.exec(text)
        const target = match ? match[1].replace(/\/+$/, '') : ''
        if (!target) return null
        let gitDir = path.isAbsolute(target) ? path.resolve(target) : path.resolve(dir, target)
        // A worktree's gitdir is per-worktree; the common dir every Tower
        // record shares lives behind its `commondir` pointer (relative to
        // the gitdir it sits in), exactly as `git rev-parse
        // --git-common-dir` resolves it.
        const commonPointer = path.join(gitDir, 'commondir')
        if (fs.statSync(commonPointer, { throwIfNoEntry: false })?.isFile() === true) {
          const common = fs.readFileSync(commonPointer, 'utf8').trim()
          if (common) gitDir = path.resolve(gitDir, common)
        }
        return gitDir
      } catch {
        return null
      }
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/** @param {string} root @returns {Promise<boolean>} */
export async function hasAnyCommit(root) {
  const out = await tryGit(root, ['rev-list', '-n', '1', '--all'])
  return Boolean(out && out.trim())
}

/**
 * Whether the current HEAD resolves to a commit. Unlike hasAnyCommit (which
 * accepts any ref), an orphan/unborn checked-out branch is false even when
 * other branches contain commits.
 * @param {string} root @returns {Promise<boolean>}
 */
export async function hasHeadCommit(root) {
  const out = await tryGit(root, ['rev-parse', '--verify', 'HEAD'])
  return Boolean(out && out.trim())
}

/** @param {string} root @param {string} branch @returns {Promise<boolean>} */
export async function localBranchExists(root, branch) {
  const out = await tryGit(root, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`])
  return out !== null
}

/** @param {string} cwd @param {string} ref @returns {Promise<string>} */
export async function revParse(cwd, ref) {
  const out = await git(cwd, ['rev-parse', ref])
  return out.trim()
}

/** @param {string} cwd @param {string} branch @returns {Promise<boolean>} */
export async function branchExists(cwd, branch) {
  return (await localBranchExists(cwd, branch)) === true
}

/** @param {string} cwd @returns {Promise<string | null>} */
export async function currentBranch(cwd) {
  // #349: HEAD is a file in the git dir. Reading it fresh each call is both
  // faster than a Git process and live after an in-session symbolic-ref switch;
  // detached or unusual layouts keep the Git probe below.
  const facts = inspectRepoFactsByFs(cwd)
  if (facts !== null) return facts.branch
  const out = await tryGit(cwd, ['symbolic-ref', '--short', '-q', 'HEAD'])
  return out && out.trim() ? out.trim() : null
}

export async function addWorktree(cwd, { path: worktreePath, branch, commit }) {
  await git(cwd, ['worktree', 'add', '-b', branch, worktreePath, commit])
  return worktreePath
}

/** @param {string} cwd @param {GitOptions} [options] @returns {Promise<WorktreeEntry[]>} */
export async function listWorktrees(cwd, options) {
  // #349: a warm registry answer validated against the worktree/HEAD files on
  // disk costs no process (see ./worktree-cache.js); a changed registry,
  // locked worktree or unusual layout falls through to Git.
  let out = options?.signal?.aborted ? null : lookupWorktreeList(cwd)
  if (out === null) {
    // Rework F293-4: capture the registry fingerprint BEFORE the probe and
    // store only when the post-probe fingerprint still equals it; an add,
    // remove, lock or branch switch during the probe skips storage.
    const stampBefore = options?.signal?.aborted ? null : worktreeListStamp(cwd)
    const args = ['worktree', 'list', '--porcelain']
    out = await git(cwd, args, options)
    await invokeAfterProbe(options, 'worktree-list', cwd, args)
    if (stampBefore !== null) rememberWorktreeList(cwd, out, { stampBefore })
  }
  /** @type {WorktreeEntry[]} */
  const entries = []
  /** @type {WorktreeEntry | null} */
  let current = null
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) entries.push(current)
      current = { path: line.slice('worktree '.length) }
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '')
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length)
    }
  }
  if (current) entries.push(current)
  return entries
}

/** @param {string} cwd @returns {Promise<boolean>} */
export async function isClean(cwd) {
  const out = await git(cwd, ['status', '--porcelain'])
  return out.trim().length === 0
}

/** @param {string} cwd @returns {Promise<string | null>} */
export async function currentCommonDir(cwd) {
  const raw = await tryGit(cwd, ['rev-parse', '--git-common-dir'])
  if (raw === null) return null
  return path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(cwd, raw)
}

/** @param {string} cwd @param {string} fromRef @returns {Promise<number>} */
export async function countCommits(cwd, fromRef) {
  const out = await git(cwd, ['rev-list', '--count', `${fromRef}..HEAD`])
  return Number(out.trim() || 0)
}

/** @param {string} cwd @param {string} ancestor @param {string} descendant @returns {Promise<boolean>} */
export async function isAncestor(cwd, ancestor, descendant) {
  const out = await tryGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant])
  return out !== null
}
