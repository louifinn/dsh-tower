// Per-agent exposure masks (ADR 0016, #329).
//
// ADR 0009's `{ when }` condition is resolved by the host once per model step
// and subtracts tools from the whole registry: every agent sees the same
// surface. A host that exposes a scoped `agent.ctx.tools.restrict` carries the
// same facts per agent instead: `deny` is every tower tool name minus the ones
// the #163 role contract and the #164 exposure gate allow for that agent. The
// mask is installed when the agent appears, dropped when it is disposed, and
// re-derived when a fact moves (a tower tool call resets the phase memo; a mode
// toggle is observed on the next pre-step). The window between a fact change
// and the reinstall is the price of a coarser mask, which ADR 0016 Q1 accepts.
//
// Capability detection, never a version check: an agent whose context exposes
// no `tools.restrict` keeps the host's `{ when }` surface (0.2.x, ADR 0009),
// and every failure fails OPEN — a throwing `restrict`, an unreadable agent
// list, a throwing probe. The worst case is the unconditional surface, never a
// hidden way out. No config key, no persisted state, no schema.
//
// F188, found on 0.3.0: a preset's own `restrict({ allow })` throws as soon as
// one name is not a restrictable inherited tool (`skill` is gone), the preset
// policy swallows the throw, and the #164 ladder deliberately abstains for
// preset agents — so the preset's allow-list (the #163 L0 contract) is applied
// here as well, on the agent's own scope. Without it the deny set shrinks to the
// three role-owned names and a child keeps the whole surface. Every derivation
// attempt is remembered in one bounded ledger, which is what the `tool-masks`
// doctor row reports; the preset layer's own narrowed list is reported beside it.
import { agentKey } from './mode-state.js'
import { presetAllowDrops, presetAllowFailures, presetForAgent, presetToolAllow } from './tool-profiles.js'

/**
 * @typedef {{ refresh: () => Promise<unknown>, reconcile: () => Promise<unknown>,
 *   dispose: () => void, ready: Promise<unknown>, size: () => number,
 *   report: () => ToolMaskReport }} ToolMasks
 */

/**
 * @typedef {{ installed: boolean, masked: number, attempts: { at: number,
 *   agent: string | null, preset: string | null, outcome: string,
 *   deny: string[] | null }[] }} ToolMaskReport
 */

/** One installation per context: `define()` calls `ensureToolMasks` per tool. */
const INSTALLATIONS = new WeakMap()

/** Why one derivation attempt did or did not install a mask (F188). */
const ATTEMPT_OUTCOMES = Object.freeze({
  'masked': 'a mask was installed',
  'unchanged': 'the live mask already had this deny set',
  'empty': 'nothing to subtract, so the agent keeps the whole surface',
  'missing-api': 'the host exposes no scoped tools.restrict (the 0.2.x surface)',
  'threw': 'restrict threw; the agent stays on the 0.2.x surface',
  'error': 'the derivation failed; the agent stays on the 0.2.x surface',
})
const ATTEMPT_LIMIT = 20

/** Inert result for a composition whose context cannot receive events. */
const INERT = /** @type {ToolMasks} */ (Object.freeze({
  refresh: async () => {},
  reconcile: async () => {},
  dispose: () => {},
  ready: Promise.resolve(),
  size: () => 0,
  report: () => ({ installed: false, masked: 0, attempts: [] }),
}))

const keyOf = (agent) => {
  try {
    return agentKey(agent)
  } catch {
    return null
  }
}

/**
 * Install the per-agent masks for one host context.
 *
 * `names` is either an array or a function returning the tower tool names (the
 * busy surface), so a registration that happens after installation is included
 * by the next derivation. `gate(name, { agent })` is the exposure gate (sync
 * boolean or a promise); `roleAllowed(agent, name)` is the role contract.
 * `presetOf(agent)` names the preset the agent runs under and
 * `allowList(preset)` is that preset's tower allow-list; together they are the
 * L0 contract the preset composition cannot deliver on 0.3.0 (F188). Both
 * default to the shipped table, so a call site only overrides them in a test.
 *
 * @param {{ ctx?: any, names?: string[] | (() => string[]), gate?: Function,
 *   roleAllowed?: Function, presetOf?: Function, allowList?: Function }} deps
 * @returns {ToolMasks}
 */
export function installToolMasks({
  ctx,
  names,
  gate,
  roleAllowed,
  presetOf = (/** @type {any} */ agent) => presetForAgent(agent, ctx),
  allowList = presetToolAllow,
} = {}) {
  if (typeof ctx?.on !== 'function') return INERT

  /** @type {Map<string, { agent: any, deny: string[], dispose: () => void }>} */
  const masks = new Map()
  /** Tokens invalidated by a disposal: an in-flight derivation abandons. */
  const applying = new Map()
  const dead = new Set()
  const subscriptions = []
  /** @type {ToolMaskReport['attempts']} */
  const attempts = []
  let closed = false
  let queue = Promise.resolve()

  // Every mutation runs on one queue, so a refresh and an agent/created
  // derivation can never interleave a dispose with an install of the same key.
  const enqueue = (task) => {
    const run = queue.then(task, task)
    queue = run.then(() => {}, () => {})
    return run
  }

  const toolNames = () => {
    try {
      const value = typeof names === 'function' ? names() : names
      return Array.isArray(value) ? value.filter((name) => typeof name === 'string' && name.length > 0) : []
    } catch {
      return []
    }
  }

  const roleAllows = (agent, name) => {
    if (typeof roleAllowed !== 'function') return true
    try {
      return roleAllowed(agent, name) !== false
    } catch {
      return true
    }
  }

  const exposed = async (agent, name) => {
    if (typeof gate !== 'function') return true
    try {
      const verdict = gate(name, { agent })
      return (verdict && typeof verdict.then === 'function' ? await verdict : verdict) !== false
    } catch {
      return true
    }
  }

  const presetIdOf = (agent) => {
    if (typeof presetOf !== 'function') return null
    try {
      const value = presetOf(agent)
      return typeof value === 'string' && value.length > 0 ? value : null
    } catch {
      return null
    }
  }

  // F188: the preset's allow-list is the L0 contract. A preset Tower does not
  // ship leaves this null, and the role contract plus the ladder decide alone.
  const presetAllowed = (agent) => {
    if (typeof allowList !== 'function') return null
    const preset = presetIdOf(agent)
    if (preset === null) return null
    try {
      const value = allowList(preset)
      return Array.isArray(value) ? value : null
    } catch {
      return null
    }
  }

  const noteAttempt = (agent, deny, outcome) => {
    attempts.push({
      at: Date.now(),
      agent: keyOf(agent),
      preset: presetIdOf(agent),
      outcome,
      deny: Array.isArray(deny) ? [...deny] : null,
    })
    while (attempts.length > ATTEMPT_LIMIT) attempts.shift()
  }

  // Q2 strict: the deny set is every busy name the agent may NOT see, so a
  // name that no predicate mentions is denied rather than silently kept. A
  // shipped preset's allow-list intersects with the role contract (a narrower
  // allow-list cannot widen a role), and the ladder still subtracts whatever it
  // reports as hidden.
  const permitted = (agent, name, allowed) =>
    (allowed === null || allowed.includes(name)) && roleAllows(agent, name)

  const denyFor = async (agent) => {
    const allowed = presetAllowed(agent)
    const denied = []
    for (const name of toolNames()) {
      if (!permitted(agent, name, allowed)) denied.push(name)
      else if (!(await exposed(agent, name))) denied.push(name)
    }
    return denied
  }

  const sameDeny = (a, b) => a.length === b.length && a.every((name) => b.includes(name))

  const listAgents = () => {
    try {
      if (typeof ctx.agents?.list !== 'function') return { known: false, agents: [] }
      const agents = ctx.agents.list()
      return { known: true, agents: Array.isArray(agents) ? agents.filter(Boolean) : [] }
    } catch {
      return { known: false, agents: [] }
    }
  }

  const drop = (key, tombstone = false) => {
    applying.delete(key)
    if (tombstone) dead.add(key)
    const current = masks.get(key)
    if (!current) return
    masks.delete(key)
    try {
      current.dispose()
    } catch {
      // a disposer that throws cannot hold a mask in place
    }
  }

  const apply = async (agent) => {
    if (closed) return false
    const key = keyOf(agent)
    if (key === null || dead.has(key)) return false
    const tools = agent?.ctx?.tools
    if (typeof tools?.restrict !== 'function') {
      noteAttempt(agent, null, 'missing-api')
      drop(key) // a host without the API keeps its `{ when }` surface
      return false
    }
    const token = Symbol(key)
    applying.set(key, token)
    let deny = null
    try {
      deny = await denyFor(agent)
    } catch {
      deny = null
    }
    if (closed || applying.get(key) !== token) return false
    applying.delete(key)
    if (deny === null) {
      noteAttempt(agent, null, 'error')
      drop(key)
      return false
    }
    const current = masks.get(key)
    if (current && sameDeny(current.deny, deny)) {
      noteAttempt(agent, deny, 'unchanged')
      return true
    }
    // Disposing before installing keeps one layer per mask: two live
    // restrictions would double-count and leak a disposer.
    if (current) drop(key)
    if (deny.length === 0) {
      noteAttempt(agent, deny, 'empty')
      return true
    }
    try {
      const disposer = tools.restrict({ deny })
      masks.set(key, { agent, deny, dispose: typeof disposer === 'function' ? disposer : () => {} })
      noteAttempt(agent, deny, 'masked')
      return true
    } catch {
      noteAttempt(agent, deny, 'threw')
      // fail open: a throwing restrict leaves the agent on the 0.2.x surface
      return false
    }
  }

  const targets = () => {
    const live = listAgents()
    if (live.known) return live.agents
    return [...new Set([...masks.values()].map((mask) => mask.agent))]
  }

  // The literal refresh: every mask is disposed and the live agents get a new
  // derivation. A tower tool call is the one moment the phase memo reset, so
  // this is where a state-existence change becomes visible.
  const refresh = () => enqueue(async () => {
    if (closed) return
    const remembered = targets()
    for (const key of [...masks.keys()]) drop(key)
    const live = listAgents()
    for (const agent of live.known ? live.agents : remembered) await apply(agent)
  })

  // The cheap convergence: recompute in place and replace only a mask whose
  // deny set moved. Used by the pre-step mode-toggle seam, where a mode change
  // must be noticed without churning a layer on every step.
  const reconcile = () => enqueue(async () => {
    if (closed) return
    const live = listAgents()
    const seen = new Set()
    for (const agent of targets()) {
      const key = keyOf(agent)
      if (key !== null) seen.add(key)
      await apply(agent)
    }
    if (live.known) {
      for (const key of [...masks.keys()]) if (!seen.has(key)) drop(key)
    }
  })

  // Q4: cover the agents that already exist when the plugin is installed, then
  // follow the events for every later one.
  const ready = enqueue(async () => {
    if (closed) return
    const live = listAgents()
    if (!live.known) return
    for (const agent of live.agents) await apply(agent)
  })

  const on = (name, listener) => {
    try {
      const dispose = ctx.on(name, listener)
      subscriptions.push(typeof dispose === 'function' ? dispose : () => {})
    } catch {
      // a composition without the event is not an error; the other seams stay
    }
  }

  on('agent/created', (payload) => {
    const agent = payload?.agent
    if (!agent) return
    const key = keyOf(agent)
    if (key !== null) dead.delete(key)
    enqueue(() => apply(agent)).catch(() => {})
  })

  on('agent/disposed', (payload) => {
    const key = keyOf(payload?.agent)
    if (key !== null) drop(key, true)
  })

  // ADR 0016 Q4: a mode toggle is a fact change, but `/tower on|off` and
  // `mode-state.enterMode` live outside this module's fence. The next pre-step
  // observes the new mode bit (the ladder reads it live) and converges the
  // mask, at worst one step late — the coarser fidelity Q1 accepts. `next()` is
  // load-bearing: a waterfall listener that never calls it vetoes the step.
  on('agent/pre-step', (payload, next) => {
    if (payload?.agent) enqueue(() => apply(payload.agent)).catch(() => {})
    return typeof next === 'function' ? next() : undefined
  })

  const dispose = () => {
    closed = true
    for (const off of subscriptions.splice(0)) {
      try {
        off()
      } catch {
        // an unsubscribing failure cannot keep the masks alive
      }
    }
    for (const key of [...masks.keys()]) drop(key, true)
    applying.clear()
  }

  // F188: the bounded ledger the doctor row reads. It is a record of attempts,
  // not of live masks, so a host that keeps reinstalling into an empty deny set
  // is visible without reading any agent.
  const report = () => ({
    installed: true,
    masked: masks.size,
    attempts: attempts.map((entry) => ({ ...entry, deny: entry.deny === null ? null : [...entry.deny] })),
  })

  return { refresh, reconcile, dispose, ready, size: () => masks.size, report }
}

/**
 * Install the masks once per host context and hand the same record back to
 * every `define()`, so registration order cannot stack installations.
 *
 * @param {any} ctx
 * @param {{ names?: string[] | (() => string[]), gate?: Function, roleAllowed?: Function }} deps
 * @returns {ToolMasks}
 */
export function ensureToolMasks(ctx, deps) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return INERT
  const existing = INSTALLATIONS.get(ctx)
  if (existing) return existing
  const installed = installToolMasks({ ctx, ...deps })
  const record = {
    refresh: installed.refresh,
    reconcile: installed.reconcile,
    ready: installed.ready,
    report: installed.report,
    dispose: () => {
      INSTALLATIONS.delete(ctx)
      installed.dispose()
    },
    size: installed.size,
  }
  INSTALLATIONS.set(ctx, record)
  // R315 F249-1: the `agent/*` subscriptions and the per-agent restrict layers
  // outlive a `define()` call by design, so the installation needs the plugin
  // lifecycle, not a registration-order accident: HMR reloads the host entry
  // while the agents (and their scopes) stay alive, and a stale installation
  // would keep deriving masks from an old gate on top of the new one.
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => record.dispose())
  } catch {
    // A context without `effect` keeps the installation until its own disposal;
    // tests and embedders call `dispose()` directly.
  }
  return record
}

// F188: the one remedy, because the attempt ledger already names what failed.
const TOOL_MASK_ACTION =
  'run an environment health check after the next Tower tool call (the mask is re-derived without a config change); if the row still warns, restart DSH so the tool registration seam installs the mask again'

/**
 * The preset allow-list names this host could not restrict (#F188), rendered
 * for the row beside the mask attempts. Empty when no preset had to drop one.
 */
function allowDropsText() {
  const rows = presetAllowDrops()
  if (rows.length === 0) return ''
  const named = rows
    .slice(-3)
    .map((row) => `${row.preset} → ${row.dropped.join(', ')}`)
    .join(' | ')
  return `; preset allow-lists dropped ${named} (not restrictable on this host)`
}

/**
 * The dropped declared names the host ACTUALLY offered (#F189). Those are not
 * retired unknowns like `skill`: the preset policy dropped a live tool, so the
 * `tool-masks` row must warn rather than pass. Empty after the rc.2 fix,
 * because the inverted deny mask keeps every offered name the preset declares;
 * the guard makes a future regression visible in doctor too.
 */
function offeredDrops() {
  return presetAllowDrops().filter((row) => Array.isArray(row.offered) && row.offered.length > 0)
}

/** Render offered-name drops with preset and names for the warn detail. */
function offeredDropsText() {
  const rows = offeredDrops()
  if (rows.length === 0) return ''
  const named = rows
    .slice(-3)
    .map((row) => `${row.preset} → ${row.offered.join(', ')}`)
    .join(' | ')
  return `; preset allow-lists dropped declared tools the host offers: ${named}`
}

/**
 * The newest preset `restrict()` that threw instead of installing (#F188),
 * rendered for the row. Empty when every narrowed list was accepted.
 */
function presetFailureText() {
  const rows = presetAllowFailures()
  if (rows.length === 0) return ''
  const newest = rows[rows.length - 1]
  return `; the preset ${newest.preset} restriction failed to install (${newest.reason})`
}

/**
 * The `tool-masks` doctor row (F188): read-only view of the record the tool
 * registration seam left behind. It reports and never installs, drops or fails
 * an environment — a host without a scoped `tools.restrict` has no mask to
 * install at all, and the ledger names every attempt that subtracted nothing.
 *
 * @param {any} ctx the host context the tools were registered on
 * @returns {{ id: string, status: string, detail: string, action?: string }}
 */
export function toolMaskCheck(ctx) {
  const id = 'tool-masks'
  let record
  try {
    record = INSTALLATIONS.get(ctx)
  } catch {
    record = undefined
  }
  const facts =
    typeof record?.report === 'function'
      ? record.report()
      : { installed: false, masked: 0, attempts: /** @type {ToolMaskReport['attempts']} */ ([]) }
  const offeredDrop = offeredDrops()
  const offeredText = offeredDropsText()
  if (!facts.installed) {
    const failures = presetAllowFailures()
    if (failures.length > 0) {
      return {
        id,
        status: 'warn',
        detail: `no Tower tool is registered in this composition${presetFailureText()}${allowDropsText()}${offeredText}`,
        action: TOOL_MASK_ACTION,
      }
    }
    if (offeredDrop.length > 0) {
      return {
        id,
        status: 'warn',
        detail: `no Tower tool is registered in this composition, so no per-agent mask is installed${allowDropsText()}${offeredText}`,
        action: TOOL_MASK_ACTION,
      }
    }
    return {
      id,
      status: 'pass',
      detail: `no Tower tool is registered in this composition, so no per-agent mask is installed${allowDropsText()}`,
    }
  }
  const attempts = facts.attempts
  const last = attempts.length > 0 ? attempts[attempts.length - 1] : null
  // A preset agent whose mask subtracts nothing (or whose install threw) keeps
  // the whole surface; that is the one state worth a warning.
  const leaks = attempts.filter(
    (entry) => entry.preset !== null && (entry.outcome === 'empty' || entry.outcome === 'threw' || entry.outcome === 'error'),
  )
  if (leaks.length > 0) {
    const newest = leaks[leaks.length - 1]
    const presets = [...new Set(leaks.map((entry) => entry.preset))].slice(0, 3).join(', ')
    return {
      id,
      status: 'warn',
      detail: `${leaks.length} mask installation attempt(s) left an agent under ${presets} without a mask (${ATTEMPT_OUTCOMES[newest.outcome] ?? newest.outcome}); the child keeps the whole Tower surface${presetFailureText()}${allowDropsText()}${offeredText}`,
      action: TOOL_MASK_ACTION,
    }
  }
  // F188: a preset layer that could not install is the silent-failure shape
  // this mission exists to remove, even when the agent-scope mask compensates.
  if (presetAllowFailures().length > 0) {
    return {
      id,
      status: 'warn',
      detail: `${facts.masked} agent(s) carry a mask, but a preset restriction failed to install${presetFailureText()}${allowDropsText()}${offeredText}`,
      action: TOOL_MASK_ACTION,
    }
  }
  const lastText =
    last === null
      ? 'no installation has been attempted yet'
      : `the last attempt ${ATTEMPT_OUTCOMES[last.outcome] ?? last.outcome}${
          last.deny === null ? '' : ` (${last.deny.length} name(s) for ${last.preset ?? 'the tower session'})`
        }`
  // F189: a dropped name the host actually offers is a live tool hidden from
  // the preset's children; that can never stay a pass, even while the live
  // masks look healthy.
  if (offeredDrop.length > 0) {
    return {
      id,
      status: 'warn',
      detail: `${facts.masked} agent(s) carry a mask; ${lastText}${allowDropsText()}${offeredText}`,
      action: TOOL_MASK_ACTION,
    }
  }
  return { id, status: 'pass', detail: `${facts.masked} agent(s) carry a mask; ${lastText}${allowDropsText()}` }
}
