// In-process Tower tool harness for the #347 latency benchmark.
//
// The harness registers the real Tower tools through the same public
// `registerTowerTools(ctx, { deps })` entry the plugin and the offline tests
// use, then executes the registered definition's `execute`. Nothing about the
// measured operation is stubbed: authorization, repository resolution, the
// workspace hook, the handler and the timing wrapper are the production code.
import { createDefaultDeps } from '../../adapters/default.js'
import { registerTowerTools as registerFacadeTools } from '../../host/tool-registry.js'
import { define as defineBenchTool, runtimeState as benchRuntimeState } from '../../host/tool-runtime.js'
import { __testResetComponentRegistry, registerComponent } from '../../host/capability-registry.js'
import { configureTiming, __testResetTiming } from '../../host/tool-timing.js'

/** The tower-role caller every benchmark call uses (same shape as tests/timing). */
export const TOWER_EXEC = Object.freeze({ agent: Object.freeze({ id: 'tower-bench' }) })

/**
 * The tower-role caller placed at one fixture repository. Since 3.0.0 there is
 * no `repoRoot` tool argument (#277): the session cwd is the only repository
 * identity, so the benchmark passes the fixture repo as the session cwd.
 * @param {string} repo
 */
export function towerExecFor(repo) {
  return { agent: { id: 'tower-bench', session: { header: { cwd: repo } } } }
}

/**
 * M323 benchmark compatibility: the fixture builders and existing CASES still
 * construct state through the historical Tower commands. The production plugin
 * registers only the facade; this script-local harness additionally defines the
 * collected internal command definitions so the historical perf rows remain
 * measurable. New 3.0 measurements must use tower_script (see CASES notes).
 */
function registerTowerTools(ctx, options) {
  const result = registerFacadeTools(ctx, options)
  const previous = benchRuntimeState.collectOnly
  benchRuntimeState.collectOnly = false
  try {
    for (const definition of [...benchRuntimeState.facadeHandlers.values()]) {
      if (!definition || definition.name === 'tower_script') continue
      try { defineBenchTool(ctx, definition) } catch { /* optional Host service absent in bench */ }
    }
  } finally {
    benchRuntimeState.collectOnly = previous
  }
  return result
}

/**
 * Register the real Tower surface against a minimal recording Cordis context.
 * Mirrors tests/perf-latency.test.mjs's fixture context.
 * `subagents` is the Host-boundary catalog service (ctx.get('subagents')). The
 * standalone harness has no live DSH process, so callers may pass a deterministic
 * in-process catalog (createSubagentsCatalog) for the roster view and the
 * doctor's "service mounted" probe; the Tower observation code is unchanged.
 * Every disposer returned by `ctx.effect` is retained in `disposers` and run
 * exactly once by the idempotent `dispose()`, so real registrations such as the
 * watchdog interval in host/tool-capabilities.js cannot keep ticking against a
 * fixture repository after the harness is done with it.
 * @param {Record<string, any>} deps
 * @param {{ timing?: boolean, subagents?: any }} [options]
 */
export function createBenchHarness(deps, { timing = false, subagents = null } = {}) {
  __testResetComponentRegistry()
  registerComponent('tower-board')
  const tools = new Map()
  const disposers = []
  let disposed = false
  const ctx = {
    // Standalone in-process Host advertisement required by the 3.0 floor.
    // tower_script executes through Tower's own isolated VM adapter; this
    // minimal service only records that the Host satisfies the PTC contract.
    ptcRuntime: {
      language: 'javascript',
      isolation: 'in-process',
      programFormat: 'function-body',
      resolve(request) { return { ...request } },
      async run(spec) { return { output: [], error: { kind: 'protocol', message: 'benchmark uses the Tower VM adapter' } } },
      async release() {},
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose !== 'function') return () => {}
      disposers.push(dispose)
      return dispose
    },
    get(name) {
      return name === 'subagents' ? subagents : undefined
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
      guard() {
        return () => {}
      },
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  registerTowerTools(ctx, { deps })
  configureTiming({ diagnostics: { timing: timing === true } })
  /**
   * Run every recorded disposer once, in registration order. Repeated calls are
   * safe no-ops. All disposers run even when one throws; the collected failures
   * are surfaced afterwards so a timer cannot be skipped by an earlier error.
   */
  function dispose() {
    if (disposed) return
    disposed = true
    const errors = []
    for (const disposer of disposers) {
      try {
        disposer()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, `bench harness: ${errors.length} disposers failed`)
  }
  const FACADE_TOOLS = new Set(['tower_script', 'tower_mode', 'tower_reload'])
  return { ctx, tools, registeredTools: [...tools.keys()].filter((name) => FACADE_TOOLS.has(name)).sort(), disposers, dispose }
}

/**
 * A deterministic in-process stand-in for the Host `subagents` catalog. It
 * answers `listDescendants(parent)` with the fixture's inactive roster rows
 * under that parent; no clock, process or network is involved.
 * @param {Array<{ agentId: string, parentSessionId: string, activity?: string }>} rows
 */
export function createSubagentsCatalog(rows = []) {
  const byParent = new Map()
  for (const row of rows) {
    if (!row || typeof row.agentId !== 'string' || typeof row.parentSessionId !== 'string') continue
    const list = byParent.get(row.parentSessionId) ?? []
    list.push({ id: row.agentId, activity: row.activity ?? 'inactive' })
    byParent.set(row.parentSessionId, list)
  }
  return {
    async listDescendants(parent) {
      return (byParent.get(String(parent)) ?? []).map((row) => ({ ...row }))
    },
  }
}

/**
 * Build a fresh default dependency set, optionally overriding the store port.
 * @param {{ store?: any }} [overrides]
 */
export function benchDeps(overrides = {}) {
  return createDefaultDeps(overrides)
}

/** Reset the process-local timing switch after a measurement run. */
export function resetBenchTiming() {
  __testResetTiming()
}

/**
 * Execute one registered tool definition and return its raw result. The
 * caller's session cwd names the repository; no `repoRoot` argument exists.
 * @param {Map<string, any>} tools
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {any} [exec]
 */
export async function callRegisteredTool(tools, name, args, exec = TOWER_EXEC) {
  const tool = tools.get(name)
  if (!tool || typeof tool.execute !== 'function') {
    throw new Error(`bench harness: ${name} is not registered`)
  }
  return await tool.execute(args, exec)
}

/**
 * Read the measured envelope sample. The #271 envelope at this commit exposes
 * exactly { requestedAt, completedAt, durationMs }; the sample is its measured
 * durationMs. A missing or malformed envelope is a harness failure, never a
 * reason to substitute another clock.
 * @param {any} result
 * @param {string} label
 * @returns {{ requestedAt: number, completedAt: number, durationMs: number }}
 */
export function readEnvelope(result, label) {
  const timing = result?.timing
  if (!timing || typeof timing !== 'object') {
    throw new Error(`bench harness: ${label} returned no timing envelope while diagnostics.timing is enabled`)
  }
  for (const key of ['requestedAt', 'completedAt', 'durationMs']) {
    if (!Number.isInteger(timing[key])) {
      throw new Error(`bench harness: ${label} timing.${key} is not an integer measured value (got ${JSON.stringify(timing[key])})`)
    }
  }
  if (timing.completedAt < timing.requestedAt || timing.durationMs !== timing.completedAt - timing.requestedAt) {
    throw new Error(`bench harness: ${label} timing envelope is inconsistent: ${JSON.stringify(timing)}`)
  }
  return timing
}
