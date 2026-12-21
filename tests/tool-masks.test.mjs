import './helpers/ptc-stub.mjs'
// Per-agent exposure masks (ADR 0016, #329).
//
// The mask is the strict complement of everything the #163 role contract and
// the #164 exposure gate allow: `deny = names − allowed` (Q2). These tests
// drive the seams the host actually has — install for existing agents (Q4),
// agent/created, agent/disposed, a tower tool call (refresh), and the mode
// toggle observed on the next pre-step — and every fail-open path (no
// `tools.restrict`, a throwing restrict, a throwing probe, no event context).
import test from 'node:test'
import assert from 'node:assert/strict'
import { ensureToolMasks, installToolMasks } from '../host/tool-masks.js'

const NAMES = ['tower_complete', 'tower_mission', 'tower_spawn']

/** Let the mask queue (microtasks plus the pre-step macrotask) settle. */
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * A fake agent whose scoped tools service records each `restrict({ deny })`
 * and the disposer it hands back. `restrict` may be replaced to model a host
 * that throws, or one that grows the API after the agent was created.
 */
function fakeAgent(id, { preset = null, restrict } = {}) {
  const calls = []
  const agent = {
    id,
    session: { header: { agentPreset: preset } },
    ctx: {
      tools: {
        restrict(filter) {
          const record = { filter, disposed: false }
          calls.push(record)
          if (typeof restrict === 'function') {
            const disposer = restrict(filter)
            record.dispose = () => {
              record.disposed = true
              if (typeof disposer === 'function') disposer()
            }
          } else {
            record.dispose = () => {
              record.disposed = true
            }
          }
          return () => record.dispose()
        },
      },
    },
    calls,
  }
  return agent
}

function harness({ roleAllowed, gate, agents = [], names = NAMES } = {}) {
  const handlers = new Map()
  const ctx = {
    agents: { list: () => agents },
    on(name, listener) {
      const list = handlers.get(name) ?? []
      list.push(listener)
      handlers.set(name, list)
      return () => {
        handlers.set(name, (handlers.get(name) ?? []).filter((entry) => entry !== listener))
      }
    },
  }
  const emit = (name, payload, next = () => {}) => (handlers.get(name) ?? []).map((listener) => listener(payload, next))
  const masks = installToolMasks({ ctx, names, gate, roleAllowed })
  return { ctx, agents, emit, masks, handlers }
}

test('mask installation derives the strict deny set from role and exposure (#329 Q2)', async () => {
  const agent = fakeAgent('m1')
  const { masks } = harness({
    agents: [agent],
    // #163: a survey agent may not complete a build mission.
    roleAllowed: (current, name) => !(name === 'tower_complete' && current.id === 'm1'),
    // #164: the exposure gate denies spawn while the phase is inactive.
    gate: (name) => name !== 'tower_spawn',
  })
  await masks.ready
  assert.equal(agent.calls.length, 1)
  assert.deepEqual(agent.calls[0].filter, { deny: ['tower_complete', 'tower_spawn'] }, 'deny is every busy name the agent may not see, in registration order')
  assert.equal(masks.size(), 1)
  masks.dispose()
})

test('an agent with an empty deny set gets no mask at all', async () => {
  const agent = fakeAgent('m2')
  const { masks } = harness({ agents: [agent] })
  await masks.ready
  assert.equal(agent.calls.length, 0)
  assert.equal(masks.size(), 0)
  masks.dispose()
})

test('an async exposure gate is awaited, not coerced to a boolean', async () => {
  const agent = fakeAgent('m3')
  const { masks } = harness({
    agents: [agent],
    gate: async (name) => name !== 'tower_mission',
  })
  await masks.ready
  assert.deepEqual(agent.calls[0]?.filter, { deny: ['tower_mission'] })
  masks.dispose()
})

test('role and exposure failures fail open: the name stays visible', async () => {
  const agent = fakeAgent('m4')
  const { masks } = harness({
    agents: [agent],
    roleAllowed: () => {
      throw new Error('role probe exploded')
    },
    gate: () => {
      throw new Error('gate exploded')
    },
  })
  await masks.ready
  assert.equal(agent.calls.length, 0, 'a throwing probe subtracts nothing')
  masks.dispose()
})

test('agent/created installs and agent/disposed drops the one mask', async () => {
  const agent = fakeAgent('m5')
  const agents = []
  const { masks, emit } = harness({ agents, gate: (name) => name !== 'tower_spawn' })
  await masks.ready
  assert.equal(agent.calls.length, 0, 'the agent is not live yet')

  agents.push(agent)
  emit('agent/created', { agent })
  await tick()
  assert.equal(agent.calls.length, 1)
  assert.deepEqual(agent.calls[0].filter, { deny: ['tower_spawn'] })

  // The payload may carry a different object than the one we masked; the id is
  // the identity, and the recorded disposer runs exactly once.
  emit('agent/disposed', { agent: { id: 'm5' } })
  assert.equal(agent.calls[0].disposed, true)
  assert.equal(masks.size(), 0)

  // A disposed agent is dead: a later convergence cannot reinstall its mask.
  await masks.reconcile()
  assert.equal(agent.calls.length, 1)
  masks.dispose()
})

test('the mode toggle is recomputed on the next pre-step, one mask at a time', async () => {
  let modeOn = false
  const agent = fakeAgent('m6')
  const agents = [agent]
  const { masks, emit } = harness({
    agents,
    // The ladder only hides spawn while Tower mode is on.
    gate: (name) => !(modeOn && name === 'tower_spawn'),
  })
  await masks.ready
  assert.equal(agent.calls.length, 0)

  modeOn = true
  let nextCalls = 0
  const next = () => {
    nextCalls += 1
    return 'step-decision'
  }
  emit('agent/pre-step', { agent }, next)
  assert.equal(nextCalls, 1, 'a waterfall listener that never calls next() would veto the step')
  await tick()
  assert.equal(agent.calls.length, 1)
  assert.deepEqual(agent.calls[0].filter, { deny: ['tower_spawn'] })

  // Unchanged facts converge in place: no dispose/install churn per step.
  emit('agent/pre-step', { agent }, () => {})
  await tick()
  assert.equal(agent.calls.length, 1)
  assert.equal(agent.calls[0].disposed, false)
  masks.dispose()
})

test('refresh() after a tower tool call disposes and re-derives every mask', async () => {
  let hidden = 'tower_spawn'
  const agent = fakeAgent('m7')
  const agents = [agent]
  const { masks } = harness({ agents, gate: (name) => name !== hidden })
  await masks.ready
  assert.deepEqual(agent.calls[0].filter, { deny: ['tower_spawn'] })

  // The phase facts moved while the memo was reset by the call: the old mask
  // is disposed and the new facts produce a different deny set.
  hidden = 'tower_mission'
  await masks.refresh()
  assert.equal(agent.calls[0].disposed, true)
  assert.equal(agent.calls.length, 2)
  assert.deepEqual(agent.calls[1].filter, { deny: ['tower_mission'] })

  // Even with unchanged facts refresh replaces the layer (the memo was reset,
  // so a same-deny mask is rebuilt rather than trusted).
  await masks.refresh()
  assert.equal(agent.calls.length, 3)
  assert.equal(agent.calls[1].disposed, true)

  // An agent that disappeared from the live list loses its mask.
  agents.length = 0
  await masks.refresh()
  assert.equal(agent.calls[2].disposed, true)
  assert.equal(masks.size(), 0)
  masks.dispose()
})

test('a host without tools.restrict keeps the 0.2.x surface (#329 absent API)', async () => {
  const bare = { id: 'm8', session: { header: { agentPreset: null } }, ctx: { tools: {} } }
  const agents = [bare]
  const { masks, emit } = harness({ agents, gate: (name) => name !== 'tower_spawn' })
  await masks.ready
  assert.equal(masks.size(), 0)

  emit('agent/created', { agent: bare })
  await tick()
  assert.equal(masks.size(), 0, 'no API, no mask, no throw')

  // The API appearing later is picked up by the next refresh (capability
  // detection, never a version check).
  bare.ctx.tools.restrict = () => () => {}
  await masks.refresh()
  assert.equal(masks.size(), 1)
  masks.dispose()
})

test('a throwing restrict leaves the agent unmasked and never breaks installation', async () => {
  const agent = fakeAgent('m9', {
    restrict: () => {
      throw new Error('restrict refused this scope')
    },
  })
  const agents = [agent]
  const { masks } = harness({ agents, gate: (name) => name !== 'tower_spawn' })
  await masks.ready
  assert.equal(masks.size(), 0)
  assert.equal(agent.calls.length, 1, 'the install was attempted and failed open')

  // Recoverable: the next derivation with a working API installs the mask.
  agent.ctx.tools.restrict = (filter) => {
    const record = { filter, disposed: false }
    agent.calls.push(record)
    return () => {
      record.disposed = true
    }
  }
  await masks.refresh()
  assert.equal(masks.size(), 1)
  masks.dispose()
})

test('dispose() removes subscriptions and every live mask', async () => {
  const one = fakeAgent('m10')
  const two = fakeAgent('m11')
  const agents = [one, two]
  const { masks, emit } = harness({ agents, gate: (name) => name !== 'tower_spawn' })
  await masks.ready
  assert.equal(masks.size(), 2)

  masks.dispose()
  assert.equal(one.calls[0].disposed, true)
  assert.equal(two.calls[0].disposed, true)
  assert.equal(masks.size(), 0)

  // The subscriptions are gone: a created agent after disposal is untouched
  // and a pre-step cannot reinstall a mask on a disposed installation.
  const later = fakeAgent('m12')
  agents.push(later)
  emit('agent/created', { agent: later })
  emit('agent/pre-step', { agent: later }, () => {})
  await masks.ready
  assert.equal(later.calls.length, 0)
})

test('a context without events yields an inert record instead of throwing', async () => {
  const masks = installToolMasks({ ctx: { tools: {} }, names: NAMES })
  assert.equal(masks.size(), 0)
  await masks.ready
  await masks.refresh()
  await masks.reconcile()
  masks.dispose()
})

test('names may be a function, so a later registration joins the next derivation', async () => {
  let names = ['tower_spawn']
  const agent = fakeAgent('m13')
  const { masks } = harness({
    agents: [agent],
    names: () => names,
    gate: (name) => name !== 'tower_mission',
  })
  await masks.ready
  assert.equal(agent.calls.length, 0)

  names = ['tower_mission', 'tower_spawn']
  await masks.reconcile()
  assert.deepEqual(agent.calls[0]?.filter, { deny: ['tower_mission'] })
  masks.dispose()
})

test('#315 R315 F249-1: the plugin lifecycle disposes the installation', async () => {
  const disposers = []
  const handlers = new Map()
  const agent = fakeAgent('m14')
  const ctx = {
    agents: { list: () => [agent] },
    on(name, listener) {
      const list = handlers.get(name) ?? []
      list.push(listener)
      handlers.set(name, list)
      return () => handlers.set(name, (handlers.get(name) ?? []).filter((entry) => entry !== listener))
    },
    effect(run) {
      const cleanup = run()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
  }
  const masks = ensureToolMasks(ctx, { names: NAMES, gate: (name) => name !== 'tower_spawn' })
  await masks.ready
  assert.deepEqual(agent.calls[0]?.filter, { deny: ['tower_spawn'] })
  assert.equal(disposers.length, 1, 'the installation registers exactly one lifecycle effect')

  // A reload unloads the plugin: the effect runs, the subscriptions go, the mask lifts.
  disposers[0]()
  assert.equal(agent.calls[0].disposed, true)
  assert.equal(masks.size(), 0)
  handlers.get('agent/created')?.forEach((listener) => listener({ agent }))
  await tick()
  assert.equal(agent.calls.length, 1, 'a reloaded-plugin event reaches no stale listener')
})

test('ensureToolMasks installs once per context and dispose() allows a reinstall', async () => {
  const ctx = { agents: { list: () => [] }, on: () => () => {} }
  const first = ensureToolMasks(ctx, { names: NAMES })
  assert.equal(ensureToolMasks(ctx, { names: NAMES }), first)
  first.dispose()
  const second = ensureToolMasks(ctx, { names: NAMES })
  assert.notEqual(second, first)
  second.dispose()
})
