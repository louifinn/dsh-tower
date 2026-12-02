// Cross-cutting tool observers (W5-A): the read-only views a tool handler needs
// but does not own. Ownership snapshots, roster activity observation, test
// discovery, batch receipt verification and the interrupt helper live here so
// the registration aggregator stays a table of register calls.
import path from 'node:path'
import crypto from 'node:crypto'
import { TowerToolError } from '../domain/errors.js'
import {
  PARENT_STATUS_OK,
  ROSTER_ACTIVITY,
  isRunningActivity,
} from '../domain/vocabulary.js'
import { ROSTER_INACTIVE_STATES } from '../domain/roster.js'
import { readOwnership } from './ownership.js'
import { readDiscoveryConfig, normalizeDiscovery, runDiscovery } from '../adapters/tests.js'
import { fsp } from '../adapters/store-fs.js'
import { callContext, withCallContext } from '../adapters/call-context.js'
import { componentEnabled, disabledReason } from './capability-registry.js'
import {
  OBSERVATION_DEADLINE_MS,
  asCancelled,
  assertNotCancelled,
  cancelledError,
  isCancelled,
} from './tool-deadline.js'

// The reader's own deadline is defined in `tool-deadline.js` (#286 Task E): the
// declared `tower_init` budget must count the same 20000ms per-parent term, and
// one constant in one module is what keeps the reader and the declaration from
// drifting. Re-exported here because the watchdog, the spawn pre-flight and the
// observation tests read it from the reader they exercise.
export { OBSERVATION_DEADLINE_MS }

// #240: the per-call facts every step of one tool call would otherwise resolve
// again. The frame is ambient (AsyncLocalStorage) because the layers that resolve
// a repository (`adapters/git.js`) and open a Tower (`host/tool-runtime.js`) are
// not all on the handler's call stack: authorization runs before the handler and
// its workspace-lock hook resolves the repository again. One frame per call lets
// both steps share the resolution, the Tower instance and the parsed state,
// without every layer threading a context argument through its public shape.
// These helpers live here, not in tool-runtime.js, because that file is close to
// the 800-line aggregate ceiling (scripts/architecture.mjs).
//
// The frame never carries `signal`: the pre-handler steps run in a frame without
// it, exactly as before #240, so the #245 cancellation phases are unchanged. The
// handler runs in a derived frame that adds the signal.

/** @param {string} tool */
export function createCallFrame(tool) {
  return { tool, towers: new Map(), repoResolutions: new Map() }
}

/**
 * Run the pre-handler part of one call (repository resolution, authorization,
 * workspace lock) in the frame.
 * @param {any} frame
 * @param {() => Promise<any>} fn
 */
export function withToolFrame(frame, fn) {
  return withCallContext(frame, fn)
}

/**
 * Run the handler in a derived frame that keeps the shared maps and adds the
 * ambient cancellation signal (#245).
 * @param {any} frame
 * @param {any} exec
 * @param {() => Promise<any>} fn
 */
export function withHandlerFrame(frame, exec, fn) {
  return withCallContext({ ...frame, signal: exec?.signal }, fn)
}

/**
 * Open (or reuse) the Tower for one repository within the current call. The
 * promise is memoised before it settles so concurrent steps share one open, and
 * a rejected open is dropped: a degraded authorization open must not turn the
 * handler's own attempt into a cached failure.
 * @param {(repoRoot: string) => Promise<any>} open
 * @param {string} repoRoot
 */
export function openTowerInCall(open, repoRoot) {
  const frame = callContext()
  const memo = frame?.towers instanceof Map ? frame.towers : null
  const key = memo && typeof repoRoot === 'string' && repoRoot.length > 0 ? path.resolve(repoRoot) : null
  if (key !== null) {
    const pending = memo.get(key)
    if (pending !== undefined) return pending
  }
  // #240: share one parsed state document only for the read-only inspector. A
  // two-phase write prepares against a revision and revalidates it after its git
  // work; letting another step on the same instance mutate that document in
  // place would erase the mismatch the guard exists to catch, so every other
  // tool keeps a fresh document per load.
  const readOnly = frame?.tool === 'tower_inspect'
  const opened = open(repoRoot).then((tower) => {
    if (tower !== null && typeof tower === 'object') tower.stateMemo = readOnly
    return tower
  })
  if (key === null) return opened
  memo.set(key, opened)
  opened.then(
    (tower) => {
      const root = typeof tower?.root === 'string' ? path.resolve(tower.root) : null
      if (root !== null && memo.get(key) === opened && !memo.has(root)) memo.set(root, opened)
    },
    () => {
      if (memo.get(key) === opened) memo.delete(key)
    },
  )
  return opened
}

// #239: how many parent catalogs observeActivity reads at once. One parent read
// validates against its whole session log (seconds to tens of seconds on a
// large Host), so overlapping a few bounds the wall clock of a multi-parent
// observation without fanning out against the subagent service. A code
// constant, not a config key: it is a property of the reader, not an operator
// tuning knob.
const OBSERVATION_CONCURRENCY = 4

// #286: no single parent read may run unbounded. The Host validates a parent
// against its whole session log; a ~50 MB parent has taken more than the whole
// spawn budget before, and a read that never settles used to wedge adopt,
// spawn, the watchdog and the merge gate. Twenty seconds covers a healthy
// large-host read and keeps one dead parent from spending the caller's budget.
// A code constant, like the concurrency cap: it is a property of the reader.
// Defined next to the deadline table and re-exported above (see the import).

// #286: the watchdog's last-tick facts, read by the doctor row. Module state,
// not a tool result: the tick runs on a timer no tool handler owns.
/** @type {{ inFlight: boolean, last: null | Record<string, any> }} */
const observationTicks = { inFlight: false, last: null }

/** Mark one watchdog tick as started, so a health read can tell a slow tick from a dead one. */
export function beginObservationTick() {
  observationTicks.inFlight = true
}

/**
 * Record the facts of the watchdog tick that just finished.
 * @param {Record<string, any>} facts `at`, `durationMs`, `parents`, `timedOut`, `repos`, `skipped`, `failed`
 */
export function recordObservationTick(facts = {}) {
  observationTicks.inFlight = false
  observationTicks.last = { at: Date.now(), ...facts }
}

/** Read the watchdog counters without starting a tick. */
export function observationTickStatus() {
  return {
    inFlight: observationTicks.inFlight,
    last: observationTicks.last === null ? null : { ...observationTicks.last },
  }
}

/** Render a millisecond count compactly for the observation row. */
function milliseconds(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return 'an unknown duration'
  return `${Math.max(0, Math.round(ms))}ms`
}

/**
 * The `observation` doctor check over the roster watchdog's last-tick counters
 * (#286). A timed-out tick is a warning, never a pass: the tick did not read
 * every parent, so it could not confirm any absence. In-flight is reported as
 * state, not as health: the counters describe the last completed tick.
 * @param {{ inFlight?: boolean, last?: null | { durationMs?: number, parents?: number, timedOut?: number, repos?: number, skipped?: string | null, failed?: number } }} status
 */
export function observationTickCheck(status) {
  const id = 'observation'
  const last = status?.last
  if (!last) return { id, status: 'pass', detail: 'no roster-watchdog tick has completed in this process yet' }
  const timedOut = Number(last.timedOut) || 0
  const parents = Number(last.parents) || 0
  const detail = [
    `last tick ${milliseconds(last.durationMs)} read ${parents} parent catalog(s)`,
    `${timedOut} timed out`,
    ...(Number(last.repos) ? [`${Number(last.repos)} watched repo(s)`] : []),
    ...(Number(last.failed) ? [`${Number(last.failed)} failed`] : []),
    // `skipped: 'ok'` is the healthy tick's ordinary reason, not a skip the
    // operator can act on (#F163 N250.6): a fresh pass renders no skip line.
    ...(last.skipped && last.skipped !== 'ok' ? [`skipped: ${last.skipped}`] : []),
    ...(status?.inFlight ? ['a tick is running now'] : []),
  ].join('; ')
  if (timedOut > 0 || last.skipped === 'deadline' || last.skipped === 'observe-timeout') {
    return {
      id,
      status: 'warn',
      detail: `${detail}; the timed-out tick confirmed no absence and wrote nothing`,
      action:
        'a parent catalog read hit the watchdog deadline, so that tick confirmed no absence and wrote nothing; re-run the health check once the Host responds, and retire a row whose parent stays unreadable only through the adopt step with its retireUnreadable operator confirmation',
    }
  }
  return { id, status: 'pass', detail }
}

/**
 * Reject as soon as `signal` aborts, even when the read ignores the signal it
 * was handed. A Host that honors the signal settles either way; one that does
 * not must not keep the caller waiting (#286).
 * @param {Promise<any>} promise
 * @param {AbortSignal} [signal]
 */
function raceAbort(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('observation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

/** The per-parent deadline: the caller's override, else the reader constant. */
function observationDeadlineMs(options) {
  const requested = Number(options?.deadlineMs)
  return Number.isFinite(requested) && requested > 0 ? requested : OBSERVATION_DEADLINE_MS
}

export async function verifyBatchReceiptFiles(root, batch, args) {
  const problems = []
  const frozen = new Set(batch.receiptPaths ?? [])
  const declared = new Map()
  for (const [rawPath, rawHash] of Object.entries(args.receiptHashes ?? {})) {
    declared.set(String(rawPath), String(rawHash).trim().toLowerCase())
  }
  for (const entry of args.receipts ?? []) {
    if (entry && typeof entry.path === 'string' && typeof entry.hash === 'string') {
      declared.set(entry.path, entry.hash.trim().toLowerCase())
    }
  }
  for (const [rel, reported] of declared) {
    if (frozen.size > 0 && !frozen.has(rel)) continue
    let actual
    try {
      const abs = path.resolve(root, rel)
      const relative = path.relative(root, abs)
      if (relative.startsWith('..') || path.isAbsolute(relative)) throw new TowerToolError('invalid-argument', 'path escapes the repository')
      actual = crypto.createHash('sha256').update(await fsp.readFile(abs)).digest('hex')
    } catch (error) {
      problems.push({ code: 'batch-invalid', detail: `receipt "${rel}" cannot be read: ${String(error?.message ?? error)}` })
      continue
    }
    if (reported && reported !== actual) {
      problems.push({ code: 'batch-invalid', detail: `receipt "${rel}" hash ${reported.slice(0, 12)} does not match the file (${actual.slice(0, 12)})` })
    }
  }
  return problems
}

export async function interruptRosterAgent(ctx, tower, exec, input) {
  const startedAt = Date.now()
  const subagents = ctx.get('subagents')
  if (!subagents || typeof subagents.interrupt !== 'function') {
    throw new TowerToolError('spawn-unavailable', 'subagents service is unavailable; cannot interrupt')
  }
  const view = await tower.rosterView()
  const entry = view.roster.find(
    (row) =>
      (input.agentId !== undefined && row.agentId === String(input.agentId)) ||
      (input.to !== undefined && row.name === input.to),
  )
  if (!entry) throw new TowerToolError('invalid-argument', `unknown roster agent "${input.to ?? input.agentId}"`)
  // #245: the catalog read is a blocking phase. The caller's signal decides how
  // long it may run; a stale read must not be followed by an interrupt write.
  const cancelled = { tool: 'tower_interrupt', phase: 'catalog', startedAt }
  let observed
  try {
    observed = await observeActivity(ctx, tower, { signal: exec?.signal })
  } catch (error) {
    if (isCancelled(exec?.signal)) throw cancelledError({ ...cancelled, reason: error })
    throw asCancelled(error, cancelled)
  }
  const { activity } = observed
  assertNotCancelled(exec?.signal, cancelled)
  const previousActivity = activity[entry.agentId] ?? ROSTER_ACTIVITY.unknown
  if (!isRunningActivity(previousActivity)) {
    return { interrupted: false, reason: `agent is ${previousActivity}, not running`, entry }
  }
  subagents.interrupt(entry.agentId, { kind: 'ancestor', agent: exec.agent })
  const updated = await tower.recordInterrupt({
    agentId: entry.agentId,
    name: entry.name,
    reason: input.reason ?? 'interrupted by tower',
  })
  return { interrupted: true, previousActivity, entry: updated }
}

/** Read `package.json tower.testDiscovery` and run it for one mission worktree.
 * Returns `{configured:false}` when the repository has no discovery block.
 * #245: `options.signal` bounds the child process and a cancelled discovery
 * records no receipt — a cancelled run must never look like `passed`. */
export async function runMissionDiscovery(tower, mission, options = {}) {
  const startedAt = Date.now()
  const signal = options?.signal
  const cancelled = { tool: options?.tool ?? 'tower_test', phase: 'discovery', startedAt }
  // #121: test discovery is the tower-tests component. With the row off there is
  // no tower_test tool and no receipt; never execute repository code silently
  // because a config key still says admission complete/spawn.
  if (!componentEnabled('tower-tests')) {
    return { configured: false, disabledBy: 'tower-tests', reason: disabledReason('tower-tests') }
  }
  const testsConfig = tower.config.tests ?? {}
  // #136: there is no second switch. The `tower-tests` row decided above; the
  // only remaining reason to skip discovery is an explicit opt-out of repository
  // package discovery.
  if (testsConfig.allowPackageDiscovery === false) {
    return { configured: false, error: 'test discovery is disabled by tests.allowPackageDiscovery:false' }
  }
  const worktreePath = mission?.worktree?.path
  if (!worktreePath) return { configured: false, error: 'mission has no worktree' }
  let packageText
  try {
    packageText = await fsp.readFile(path.join(worktreePath, 'package.json'), 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { configured: false }
    throw error
  }
  const read = readDiscoveryConfig(packageText)
  if (!read.configured) {
    if (read.error) throw new TowerToolError('invalid-argument', `package.json test discovery is invalid: ${read.error}`)
    return { configured: false, error: null }
  }
  const normalized = normalizeDiscovery(read.config)
  if (!normalized.ok) {
    throw new TowerToolError('invalid-argument', `invalid tower.testDiscovery: ${normalized.error}`)
  }
  let receipt
  try {
    receipt = await runDiscovery({
      worktreePath,
      config: read.config,
      timeoutMs: Number(testsConfig.timeoutMs) || 60000,
      maxBytes: Number(testsConfig.maxBytes) || 16 * 1024 * 1024,
      missionId: mission.id,
      diagnosticsDir: path.join(tower.paths.dir, 'test-runs', `${mission.id}-${Date.now()}`),
      signal,
    })
  } catch (error) {
    // #245 R233 F2: the adapter kills the child and rethrows the abort reason
    // (which may be a plain Host Error). The phase is known here, so the caller
    // gets the catalogued `cancelled` instead of `tool-internal`. A duck-typed
    // `{ aborted }` stub that raised something else still classifies through
    // the aborted fact.
    if (isCancelled(signal)) throw cancelledError({ ...cancelled, reason: error })
    throw asCancelled(error, cancelled)
  }
  // A listenable signal is asserted too: the child may have closed without the
  // adapter observing the abort, and a receipt must never follow a cancellation.
  assertNotCancelled(signal, cancelled)
  const stored = await tower.recordTestRun({ missionId: mission.id, receipt })
  // #149 W4: the recorded receipt is the only evidence shape. Consumers read it
  // through domain/evidence.js; there is no separate `check` projection.
  return { configured: true, receipt: stored }
}

export async function ownershipView(_ctx, tower, exec) {
  const agentId = exec?.agent?.id !== undefined ? String(exec.agent.id) : null
  if (!agentId) return null
  try {
    const facts = await readOwnership(tower, { caller: agentId })
    return facts.snapshot
  } catch {
    return null
  }
}

/**
 * Observe catalog activity for the roster rows a caller decides about; read-only.
 *
 * #F73: reaching the catalog and receiving an empty descendant list is not
 * evidence that a roster child stopped: a just-spawned child, a catalog race,
 * or a momentarily empty parent list all produce `[]`. `parentStatus` keeps
 * its legacy meaning ("the parent catalog was reachable") because spawn
 * takeover uses it to choose between "parent unavailable" and "the child is
 * not in the live catalog" (both refusals). `parentAuthoritative` carries the
 * actual evidence bit: true only when the parent answered with at least one
 * descendant, so the watchdog can require it before trusting an absence.
 *
 * #239: reading one parent validates it against its whole session log, so a
 * bulk observation of a large roster is the dominant cost of the tools that
 * make it. Two reductions keep that cost proportional to the decision:
 *   - `options.missions` names the missions in play. Only their rows (and only
 *     the non-terminal ones — a row in an `ROSTER_INACTIVE_STATES` state can
 *     never be live again) contribute parents, so a decision about a mission
 *     with no live row reads no catalog at all. Omitted, every roster row is
 *     used exactly as before, which is what the bulk callers (status,
 *     preflight, tasks, watchdog, interrupt) need: a terminal row can still
 *     have a running child, and interrupt must see it.
 *   - parents are read with a small concurrency cap, not one at a time, so a
 *     roster with several live parents pays one round of latency rather than
 *     the sum of every parent. The cap is a code constant on purpose: it is a
 *     property of the reader, not an operator tuning knob.
 *
 * #286: every parent read is bounded by `deadlineMs` (default
 * `OBSERVATION_DEADLINE_MS`) through `AbortSignal.any([signal, timeout])` and a
 * race that settles even when the Host ignores the signal it was handed. A
 * timed-out parent is `unavailable: observe-timeout` and non-authoritative —
 * never an empty catalog, so no caller can mistake a dead read for evidence
 * that every child stopped. The returned `timedOut` count lets a caller refuse
 * to act on a partial observation.
 * @param {any} ctx
 * @param {any} tower
 * @param {{ signal?: AbortSignal | undefined, missions?: string[] | undefined, deadlineMs?: number | undefined }} [options]
 *   #237: `signal` is forwarded to every `listDescendants` read, so a bounded
 *   caller (the tower_spawn pre-flight) can cancel the remaining parents
 *   instead of waiting for a host that never answers. A cancelled or failed
 *   read keeps its "unavailable" status and is never reported as an empty
 *   catalog: absence of evidence stays absence of evidence.
 *   #286: `deadlineMs` bounds each parent read.
 * @returns {Promise<{ activity: Record<string, string>, parentStatus: Record<string, string>, parentAuthoritative: Record<string, boolean>, catalog: Record<string, { status: string, authoritative: boolean, descendants: number | null }>, parents: number, timedOut: number, deadlineMs: number }>}
 */
export async function observeActivity(ctx, tower, options = {}) {
  const signal = options?.signal
  const deadlineMs = observationDeadlineMs(options)
  const view = await tower.rosterView()
  const subagents = ctx.get('subagents')
  /** @type {Record<string, string>} */
  const activity = {}
  /** @type {Record<string, string>} */
  const parentStatus = {}
  /** @type {Record<string, boolean>} */
  const parentAuthoritative = {}
  /** @type {Record<string, { status: string, authoritative: boolean, descendants: number | null }>} */
  const catalog = {}
  const empty = { activity, parentStatus, parentAuthoritative, catalog, parents: 0, timedOut: 0, deadlineMs }
  if (!subagents) return empty
  const inPlay = options?.missions
  const rows = Array.isArray(inPlay)
    ? view.roster.filter(
        (entry) =>
          inPlay.includes(String(entry.missionId)) && !ROSTER_INACTIVE_STATES.includes(entry.state),
      )
    : view.roster
  const parents = [...new Set(rows.map((entry) => entry.parentSessionId).filter(Boolean))]
  let timedOut = 0
  // Each read can take tens of seconds on a large session log; four in flight is
  // enough to overlap the host's per-parent validation without turning a roster
  // read into an unbounded fan-out against the subagent service (#239).
  const concurrency = Math.min(OBSERVATION_CONCURRENCY, parents.length)
  let cursor = 0
  /** Record one parent outcome in the two maps the callers already read plus the per-parent catalog facts. */
  const record = (parent, status, authoritative, descendants) => {
    parentStatus[parent] = status
    parentAuthoritative[parent] = authoritative
    catalog[parent] = { status, authoritative, descendants }
  }
  const readParent = async (parent) => {
    if (signal?.aborted) {
      // Cancelled before this parent was read: it stays unknown, not empty.
      record(parent, 'unavailable: observation cancelled', false, null)
      return
    }
    // #286: the timeout is per parent and per attempt, created as the read
    // starts so waiting on the concurrency pool never spends the window.
    const timeout = AbortSignal.timeout(deadlineMs)
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
    try {
      const descendants = await raceAbort(
        Promise.resolve().then(() => subagents.listDescendants(parent, combined)),
        combined,
      )
      for (const row of descendants) activity[String(row.id)] = row.activity ?? ROSTER_ACTIVITY.unknown
      // An empty list is absence of evidence, not evidence of absence (#F73):
      // a live child whose catalog row is not visible yet must never be swept.
      record(parent, PARENT_STATUS_OK, descendants.length > 0, descendants.length)
    } catch (error) {
      if (signal?.aborted) {
        record(parent, 'unavailable: observation cancelled', false, null)
        return
      }
      if (timeout.aborted) {
        timedOut += 1
        record(parent, 'unavailable: observe-timeout', false, null)
        return
      }
      record(parent, `unavailable: ${String(error?.message ?? error)}`, false, null)
    }
  }
  const worker = async () => {
    while (cursor < parents.length) {
      const parent = parents[cursor]
      cursor += 1
      await readParent(parent)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return { activity, parentStatus, parentAuthoritative, catalog, parents: parents.length, timedOut, deadlineMs }
}
