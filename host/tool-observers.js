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
import { asCancelled, assertNotCancelled, cancelledError, isCancelled } from './tool-deadline.js'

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
 * @param {any} ctx
 * @param {any} tower
 * @param {{ signal?: AbortSignal | undefined, missions?: string[] | undefined }} [options]
 *   #237: `signal` is forwarded to every `listDescendants` read, so a bounded
 *   caller (the tower_spawn pre-flight) can cancel the remaining parents
 *   instead of waiting for a host that never answers. A cancelled or failed
 *   read keeps its "unavailable" status and is never reported as an empty
 *   catalog: absence of evidence stays absence of evidence.
 * @returns {Promise<{ activity: Record<string, string>, parentStatus: Record<string, string>, parentAuthoritative: Record<string, boolean> }>}
 */
export async function observeActivity(ctx, tower, options = {}) {
  const signal = options?.signal
  const view = await tower.rosterView()
  const subagents = ctx.get('subagents')
  /** @type {Record<string, string>} */
  const activity = {}
  /** @type {Record<string, string>} */
  const parentStatus = {}
  /** @type {Record<string, boolean>} */
  const parentAuthoritative = {}
  if (!subagents) return { activity, parentStatus, parentAuthoritative }
  const inPlay = options?.missions
  const rows = Array.isArray(inPlay)
    ? view.roster.filter(
        (entry) =>
          inPlay.includes(String(entry.missionId)) && !ROSTER_INACTIVE_STATES.includes(entry.state),
      )
    : view.roster
  const parents = [...new Set(rows.map((entry) => entry.parentSessionId).filter(Boolean))]
  // Each read can take tens of seconds on a large session log; four in flight is
  // enough to overlap the host's per-parent validation without turning a roster
  // read into an unbounded fan-out against the subagent service (#239).
  const concurrency = Math.min(OBSERVATION_CONCURRENCY, parents.length)
  let cursor = 0
  const readParent = async (parent) => {
    if (signal?.aborted) {
      // Cancelled before this parent was read: it stays unknown, not empty.
      parentStatus[parent] = 'unavailable: observation cancelled'
      parentAuthoritative[parent] = false
      return
    }
    try {
      const descendants = await subagents.listDescendants(parent, signal)
      for (const row of descendants) activity[String(row.id)] = row.activity ?? ROSTER_ACTIVITY.unknown
      parentStatus[parent] = PARENT_STATUS_OK
      // An empty list is absence of evidence, not evidence of absence (#F73):
      // a live child whose catalog row is not visible yet must never be swept.
      parentAuthoritative[parent] = descendants.length > 0
    } catch (error) {
      parentStatus[parent] = `unavailable: ${String(error?.message ?? error)}`
      parentAuthoritative[parent] = false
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
  return { activity, parentStatus, parentAuthoritative }
}
