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
import { agentKey } from './mode-state.js'

/**
 * @typedef {{ refresh: () => Promise<unknown>, reconcile: () => Promise<unknown>,
 *   dispose: () => void, ready: Promise<unknown>, size: () => number }} ToolMasks
 */

/** One installation per context: `define()` calls `ensureToolMasks` per tool. */
const INSTALLATIONS = new WeakMap()

/** Inert result for a composition whose context cannot receive events. */
const INERT = /** @type {ToolMasks} */ (Object.freeze({
  refresh: async () => {},
  reconcile: async () => {},
  dispose: () => {},
  ready: Promise.resolve(),
  size: () => 0,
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
 *
 * @param {{ ctx?: any, names?: string[] | (() => string[]), gate?: Function, roleAllowed?: Function }} deps
 * @returns {ToolMasks}
 */
export function installToolMasks({ ctx, names, gate, roleAllowed } = {}) {
  if (typeof ctx?.on !== 'function') return INERT

  /** @type {Map<string, { agent: any, deny: string[], dispose: () => void }>} */
  const masks = new Map()
  /** Tokens invalidated by a disposal: an in-flight derivation abandons. */
  const applying = new Map()
  const dead = new Set()
  const subscriptions = []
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

  // Q2 strict: the deny set is every busy name the agent may NOT see, so a
  // name that no predicate mentions is denied rather than silently kept.
  const denyFor = async (agent) => {
    const denied = []
    for (const name of toolNames()) {
      if (!roleAllows(agent, name)) denied.push(name)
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
      drop(key)
      return false
    }
    const current = masks.get(key)
    if (current && sameDeny(current.deny, deny)) return true
    // Disposing before installing keeps one layer per mask: two live
    // restrictions would double-count and leak a disposer.
    if (current) drop(key)
    if (deny.length === 0) return true
    try {
      const disposer = tools.restrict({ deny })
      masks.set(key, { agent, deny, dispose: typeof disposer === 'function' ? disposer : () => {} })
      return true
    } catch {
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

  return { refresh, reconcile, dispose, ready, size: () => masks.size }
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
