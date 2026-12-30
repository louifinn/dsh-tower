import './helpers/ptc-stub.mjs'
// tower_interrupt and interrupt-before-send delivery: interrupt the exact child
// session, record the roster state, stay idempotent, and never let a non-tower
// actor stop agents.
// Run with: node --test tests/interrupt.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'

import { parseCordisPatch } from '../domain/component-surface.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'
import { SEND_DELIVERY_DEADLINE_MS } from '../tools/send.js'
import { INTERRUPT_WORK_DEADLINE_MS } from '../tools/interrupt.js'

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** The send block the bundled patch applies to the host row, as raw booleans. */
function shippedSendConfig() {
  const patch = parseCordisPatch(fs.readFileSync(path.join(rootDir, 'cordis.patch.yml'), 'utf8'))
  const host = patch.rows.find((row) => row.id === 'tower-host')
  const overrides = new Map((host?.configOverrides ?? []).map((override) => [override.key, override.value]))
  const value = overrides.get('send.interruptDefault')
  return { interruptDefault: value === 'true' }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-interrupt-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/**
 * Fake subagents with a controllable "running" set. Interrupting a child
 * removes it from the running set, like a real interrupted turn going idle.
 */
function fakeSubagents(options = {}) {
  let seq = 0
  const state = {
    running: new Set(),
    known: new Set(),
    activations: [],
    interrupts: [],
    sends: [],
    order: [],
  }
  const service = {
    ...state,
    list: () => ['spawn'],
    async startActivation(input) {
      seq += 1
      const childId = `child-${seq}`
      state.known.add(childId)
      state.activations.push({ ...input, childId })
      return {
        childId,
        // A pending activation keeps the roster row exactly as the spawn wrote
        // it, so a test can prove what one later write changes.
        result:
          options.pending === true
            ? new Promise(() => {})
            : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    async sendMessage(...args) {
      state.order.push('send')
      state.sends.push(args)
      return { ok: true }
    },
    async listDescendants() {
      // A stopped child still has a catalog row; only rows are evidence of
      // activity, and an empty list is never proof that a child stopped (#F73).
      const ids = new Set([...state.known, ...state.running])
      return [...ids].map((id) => ({ id, activity: state.running.has(id) ? 'running' : 'inactive' }))
    },
  }
  if (options.withInterrupt !== false) {
    service.interrupt = (id, interruptOptions) => {
      state.order.push('interrupt')
      state.interrupts.push({ id, options: interruptOptions })
      state.running.delete(id)
    }
  }
  return service
}

/** #265: every harness owns a watchdog interval, and `watchedRepos` is a
 * process-wide set. A timer left behind by an earlier test therefore keeps
 * sweeping later tests' repositories with the earlier fake catalog — which can
 * idle a live row underneath the test currently running. Dispose each harness
 * after its test so no watchdog outlives the catalog it was built for. */
const harnessCleanups = []
afterEach(() => {
  for (const cleanup of harnessCleanups.splice(0)) cleanup()
})

function makeCtx(options = {}) {
  const tools = new Map()
  const subagents = options.subagents ?? fakeSubagents()
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] }
  /** @type {Array<() => void>} */
  const cleanups = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      return undefined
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
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  harnessCleanups.push(() => {
    for (const cleanup of cleanups.splice(0)) cleanup()
  })
  return { ctx, tools, subagents }
}

function call(tools, name, args, agentId = 'tower-agent') {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  return tool.execute(args, { agent: { id: agentId }, signal: undefined })
}

/** Init + plan + spawn one worker; returns its roster name and child id. */
async function spawnWorker(repo, tools) {
  await call(tools, 'tower_init', { repoRoot: repo })
  await call(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Interrupt case', scope: ['src/**'], tasks: ['work'] }],
  })
  const spawned = await call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' })
  return { spawned, name: spawned.name, childId: spawned.agentId }
}

/** Make a pre-plan fixture a legacy non-plan mission (#446 keeps its behavior unchanged). */
async function legacyNonPlan(tower) {
  await tower.withStateLock(async (_paths, held) => {
    const draft = await tower.load()
    delete draft.plan
    delete draft.scheduler
    draft.revision += 1
    draft.updatedAt = Date.now()
    await tower.writeState(draft, held)
  })
}

/** Init + plan + record a worker directly (no activation, no worktree). */
async function rosterWorker(repo, tools, { name = 'worker-m1', agentId = 'agent-interrupt-worker' } = {}) {
  await call(tools, 'tower_init', { repoRoot: repo })
  await call(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title: 'Interrupt case', scope: ['src/**'], tasks: ['work'] }],
  })
  const tower = await Tower.open(repo)
  await legacyNonPlan(tower)
  await tower.recordSpawn({
    missionId: 'M1',
    name,
    role: 'worker',
    agentId,
    parentSessionId: 'tower-agent',
    cwd: null,
    branch: null,
  })
  return { name, childId: agentId }
}

/**
 * Persist one roster row's lifecycle state the way a lifecycle writer would.
 * R224 needs a row that reached `inactive` before the send starts; this writes
 * it through the real state lock and the token-checked state write.
 */
async function setRowState(tower, agentId, state) {
  await tower.withStateLock(async (_paths, held) => {
    const loaded = await tower.load()
    const row = loaded.roster.find((entry) => entry.agentId === agentId)
    assert.ok(row, `roster row for ${agentId}`)
    row.state = state
    loaded.revision += 1
    loaded.updatedAt = Date.now()
    await tower.writeState(loaded, held)
  })
}

/** Drop one roster row after the send classified it, so the wake reconcile fails. */
async function deleteRosterRow(tower, agentId) {
  await tower.withStateLock(async (_paths, held) => {
    const loaded = await tower.load()
    loaded.roster = loaded.roster.filter((entry) => entry.agentId !== agentId)
    loaded.revision += 1
    loaded.updatedAt = Date.now()
    await tower.writeState(loaded, held)
  })
}

function deferred() {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

/**
 * #296: wait for a call with real `setImmediate` turns rather than timers, so a
 * test that mocks `setTimeout` can still fail a call that never settles instead
 * of hanging the suite. On the pre-fix code the delivery never returned, so this
 * bound is what turns the regression red.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} what
 * @returns {Promise<T>}
 */
async function settleWithin(promise, ms, what) {
  let settled = null
  const tracked = promise.then(
    (value) => {
      settled = { value }
    },
    (error) => {
      settled = { error }
    },
  )
  const startedAt = Date.now()
  while (settled === null && Date.now() - startedAt < ms) {
    await new Promise((resolve) => setImmediate(resolve))
  }
  if (settled === null) throw new Error(`${what} did not settle within ${ms}ms`)
  await tracked
  if ('error' in settled) throw settled.error
  return settled.value
}

test('#287/R248 tower_interrupt: quiet delivers the stop without writing the interrupted state', async () => {
  const { root, repo } = seedRepo()
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    const tower = await Tower.open(repo)
    const { beginAttempt } = await import('../app/attempts.js')
    const attempt = await beginAttempt(tower, { missionId: 'M1', rosterName: name, agentId: childId })
    // An empty descendant list is not authoritative (#241/F73): the row is
    // neither proven running nor proven gone.
    subagents.listDescendants = async () => []

    const receipt = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'quiet stop' })
    assert.equal(receipt.ok, true)
    assert.equal(receipt.interrupted, false)
    assert.equal(receipt.requested, true)
    assert.equal(receipt.liveness.verdict, 'quiet')
    assert.match(receipt.note, /could not be confirmed/)
    // The stop is delivered to the catalog like the send path's turn stop...
    assert.equal(subagents.interrupts.length, 1)
    assert.equal(subagents.interrupts[0].id, childId)
    // ...but a weak read never becomes the terminal state or closes the attempt.
    const state = await tower.load()
    const row = state.roster.find((entry) => entry.agentId === childId)
    assert.equal(row.state, 'active')
    assert.equal(typeof row.turnInterruptedAt, 'number')
    assert.equal(row.turnInterruptReason, 'quiet stop')
    assert.equal(
      state.attempts.find((entry) => entry.attemptId === attempt.attemptId).state,
      'started',
      'the open attempt stays open',
    )
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    assert.ok(activity.some((line) => line.text.includes('turn interrupted (unconfirmed)')))
    const requestedRows = activity.filter((line) => line.type === 'interrupt.requested')
    assert.equal(requestedRows.length, 1, 'one stop request is recorded before any wait')
    assert.equal(requestedRows[0].name, name)
    assert.equal(requestedRows[0].reason, 'quiet stop')
    assert.equal(requestedRows[0].actor, 'tower')
  } finally {
    removeTemp(root)
  }
})

test('tower_interrupt: interrupts the running child, records the roster and is idempotent', async () => {
  const { root, repo } = seedRepo()
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    subagents.running.add(childId)

    const first = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'runaway loop' })
    assert.equal(first.ok, true)
    assert.equal(first.interrupted, true)
    assert.equal(first.previousActivity, 'running')
    assert.equal(first.entry.state, 'interrupted')
    // #454: a plan-attempt-bound roster row is derived; the operator reason is
    // retained only in the durable fence/ownership audit, not copied here.
    assert.equal(first.entry.outcome, 'plan attempt stop recorded in the durable ownership audit')
    assert.equal(subagents.interrupts.length, 1)
    assert.equal(subagents.interrupts[0].id, childId)
    assert.equal(subagents.interrupts[0].options.kind, 'ancestor')
    assert.equal(subagents.interrupts[0].options.agent.id, 'tower-agent')

    const roster = await call(tools, 'tower_inspect', { view: 'roster', repoRoot: repo })
    const entry = roster.roster.find((candidate) => candidate.agentId === childId)
    assert.equal(entry.state, 'interrupted')
    assert.equal(entry.outcome, 'plan attempt stop recorded in the durable ownership audit')

    const status = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo })
    assert.ok(status.activity.some((line) => /interrupted: plan attempt stop recorded in the durable ownership audit/.test(line.text ?? '')))

    const tower = await Tower.open(repo)
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 30)
    const requestedRows = activity.filter((line) => line.type === 'interrupt.requested')
    assert.equal(requestedRows.length, 1, 'the request is evidence before the stop lands')
    // The row is written before the first wait, so a name-addressed call has no
    // agentId yet; the roster name is the target it can state.
    assert.equal(requestedRows[0].agentId, null)
    assert.equal(requestedRows[0].name, name)
    assert.equal(requestedRows[0].reason, 'plan attempt stop recorded in the durable ownership audit')
    assert.equal(requestedRows[0].actor, null)

    // Second call: the child is no longer running, so nothing is interrupted.
    const second = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'again' })
    assert.equal(second.interrupted, false)
    assert.match(second.reason, /not running/)
    assert.equal(subagents.interrupts.length, 1, 'an idle agent must not be interrupted twice')
  } finally {
    removeTemp(root)
  }
})

test('#319 tower_interrupt: a stop that never answers returns pending inside the budget with evidence', async (t) => {
  const { root, repo } = seedRepo()
  const { tools, subagents } = makeCtx()
  const { Tower: InjectedTower } = await import('../app/tower.js')
  const originalRecord = InjectedTower.prototype.recordInterrupt
  const release = deferred()
  InjectedTower.prototype.recordInterrupt = async () => {
    await release.promise
    return null
  }
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    // A row recorded directly stays active; the fake catalog reports it running
    // so the call takes the live path and hangs only on the state write.
    subagents.running.add(childId)
    // The budget clock is mocked only around the call: spawn timers are real.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'stuck child' })
    // Wait on real turns until the stop is delivered; the mocked clock has not
    // advanced, so the state write cannot have finished.
    const until = Date.now() + 10_000
    while (subagents.interrupts.length === 0 && Date.now() < until) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.equal(subagents.interrupts.length, 1, 'the stop is delivered before the hung write')
    t.mock.timers.tick(INTERRUPT_WORK_DEADLINE_MS)
    const receipt = await settleWithin(pending, 5_000, 'the pending interrupt receipt')

    assert.equal(receipt.ok, false)
    assert.equal(receipt.pending, true)
    assert.equal(receipt.interrupted, false)
    assert.equal(receipt.requested, true, 'the receipt says the stop was already delivered')
    assert.match(receipt.reason, new RegExp(`did not settle inside its ${INTERRUPT_WORK_DEADLINE_MS} ms work window`))
    assert.equal(receipt.details.phase, 'record')
    assert.match(receipt.nextAction, /stop was delivered/)
    // The hung write is the one that would have terminalised the row: it is still
    // active, and the caller is told to retry instead of being handed a timeout.
    const tower = await Tower.open(repo)
    assert.equal((await tower.load()).roster.find((row) => row.agentId === childId).state, 'active')
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    const requestedRows = activity.filter((line) => line.type === 'interrupt.requested')
    assert.equal(requestedRows.length, 1, 'exactly one evidence row was written before the wait')
    // The request was addressed by roster name, which is the target the row names.
    assert.equal(requestedRows[0].name, name)
    assert.match(requestedRows[0].text, /interrupt requested for worker-m1/)
    assert.equal(requestedRows[0].reason, 'stuck child')
    assert.equal(requestedRows[0].actor, 'tower')
  } finally {
    release.resolve()
    InjectedTower.prototype.recordInterrupt = originalRecord
    t.mock.timers.reset()
    removeTemp(root)
  }
})

test('#319 tower_interrupt: a catalog-gone row is retired instead of left active', async () => {
  const { root, repo } = seedRepo()
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    // A present-but-inactive descendant is authoritative evidence of absence
    // (#241/F73): the parent answered and that agent is no longer running.
    subagents.known.add(childId)
    const before = await Tower.open(repo)
    const revision = (await before.load()).revision

    const receipt = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'already dead' })
    assert.equal(receipt.ok, true)
    assert.equal(receipt.interrupted, false)
    assert.equal(receipt.retired, true)
    assert.equal(receipt.entry.state, 'retired')
    assert.equal(receipt.liveness.verdict, 'gone')

    const tower = await Tower.open(repo)
    const state = await tower.load()
    assert.equal(state.revision, revision + 1, 'one state write retired the row')
    const row = state.roster.find((entry) => entry.agentId === childId)
    assert.equal(row.state, 'retired')
    assert.equal(typeof row.retiredAt, 'number')
    assert.equal('stalled' in row, false)
    assert.equal('stalledAt' in row, false)
    const roster = await call(tools, 'tower_inspect', { view: 'roster', repoRoot: repo })
    const inspected = roster.roster.find((entry) => entry.agentId === childId)
    assert.equal(inspected.state, 'retired')
    assert.ok(!inspected.stalled, 'no stale flag is left behind')
    assert.ok(!inspected.stopping, 'no stopping residue is left behind')
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    assert.equal(activity.filter((line) => line.type === 'interrupt.requested').length, 1)
    assert.equal(activity.filter((line) => line.type === 'adopt' && line.text === `retired ${childId}`).length, 1)

    // A second call is idempotent: the row is already retired, so no write.
    const second = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'again' })
    assert.equal(second.interrupted, false)
    assert.equal(second.retired, false)
    assert.equal(second.entry.state, 'retired')
    assert.equal((await tower.load()).revision, revision + 1, 'a retired row is not rewritten')
  } finally {
    removeTemp(root)
  }
})

test('tower_send: the shipped default delivers without interrupting the running recipient (#203)', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-default-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    subagents.running.add(childId)
    // The bundled patch is part of the deployment contract: a fresh profile runs
    // with this send block. It must not turn a plain tower_send into an interrupt.
    configureRuntime({ send: shippedSendConfig() })
    try {
      const sent = await call(tools, 'tower_send', {
        repoRoot: repo,
        to: name,
        subject: 'ordinary note',
        body: 'no need to stop',
      })
      assert.equal(subagents.interrupts.length, 0, 'the shipped default must not interrupt a running recipient')
      assert.deepEqual(subagents.order, ['send'], 'the message is delivered without an interrupt call')
      assert.deepEqual(sent.deliveries, [{ target: name, pushed: true, interrupted: false, woke: false }])

      // #244 negative: a plain tower_send writes no roster state. Let the
      // spawn's own outcome settle first so the comparison is not a race.
      await new Promise((resolve) => setTimeout(resolve, 20))
      const tower = await Tower.open(repo)
      const before = await tower.load()
      const beforeRow = before.roster.find((row) => row.agentId === childId)
      await call(tools, 'tower_send', {
        repoRoot: repo,
        to: name,
        subject: 'another note',
        body: 'still no interrupt',
      })
      const after = await tower.load()
      const afterRow = after.roster.find((row) => row.agentId === childId)
      assert.deepEqual(afterRow, beforeRow, 'a plain send leaves the roster row untouched')
      assert.equal(afterRow.turnInterruptedAt, undefined)
      assert.equal(afterRow.turnInterruptReason, undefined)
    } finally {
      configureRuntime({})
    }
  } finally {
    removeTemp(root)
  }
})

test('tower_send advertises the wake contract without undeclared parameters', () => {
  // #446 adds the optional bounded audit reason for plan-node manual registration.
  const { tools } = makeCtx()
  const send = tools.get('tower_send')
  assert.equal(send.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(send.parameters.properties).sort(), [
    'body',
    'consentRef',
    'interrupt',
    'reason',
    'scope',
    'subject',
    'to',
    'wake',
  ])
  assert.equal(send.parameters.properties.wake.type, 'boolean')
  assert.equal(send.parameters.properties.wake.description.includes('Default false'), true)
  assert.match(send.description, /wake:true/)
})

test('tower_send interrupt:true stops the running turn and keeps the roster row live (#244)', async () => {
  const { root, repo } = seedRepo('dsh-tower-interrupt-send-')
  const { tools, subagents } = makeCtx({ subagents: fakeSubagents({ pending: true }) })
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    subagents.running.add(childId)
    const tower = await Tower.open(repo)
    const before = await tower.load()
    const beforeRow = before.roster.find((row) => row.agentId === childId)
    const beforeMission = before.missions.find((mission) => mission.id === 'M1')
    assert.equal(beforeRow.state, 'active', 'a live turn starts from an active row')

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'stop current work',
      body: 'please switch tasks',
      interrupt: true,
    })
    assert.deepEqual(subagents.order, ['interrupt', 'send'], 'the interrupt must precede the delivery')
    assert.equal(subagents.sends.length, 1)
    assert.equal(subagents.sends[0][1], childId, 'sendMessage must target the child session id')
    const deliveredText = subagents.sends[0][2].map((block) => block.text).join('\n')
    assert.match(deliveredText, /\[tower inbox msg-1\] stop current work/)
    assert.match(deliveredText, /please switch tasks/)
    assert.deepEqual(sent.deliveries, [{ target: name, pushed: true, interrupted: true, woke: false }])

    const after = await tower.load()
    const row = after.roster.find((candidate) => candidate.agentId === childId)
    const mission = after.missions.find((candidate) => candidate.id === 'M1')
    // #244: interrupting a turn must never terminate ownership. Only
    // tower_interrupt records `interrupted`; this row stays live and owned.
    assert.equal(row.state, 'active', 'the roster row stays live after the turn interrupt')
    assert.notEqual(row.state, 'interrupted')
    assert.equal(row.outcome, undefined, 'a turn interrupt is not a roster outcome')
    assert.equal(typeof row.turnInterruptedAt, 'number', 'the turn stop is recorded on the row')
    // #454 R501: this plan-bound row keeps only the neutral derived outcome;
    // the message subject stays in the durable inbox, not the roster reason.
    assert.equal(row.turnInterruptReason, 'plan attempt stop recorded in the durable ownership audit')
    assert.equal(row.turnInterruptReason.includes('stop current work'), false)
    assert.ok(row.revision > beforeRow.revision, 'the turn interrupt write stamped a new row revision')
    assert.equal(mission.owner, beforeMission.owner, 'the mission owner is unchanged')
    assert.equal(mission.ownerGeneration, beforeMission.ownerGeneration, 'the ownership generation is unchanged')

    // The timestamp is where tower_inspect shows it: the roster table and the
    // bounded per-agent activity tail both carry the turn stop.
    const rosterAfterSend = await call(tools, 'tower_inspect', { view: 'roster', repoRoot: repo })
    const visible = rosterAfterSend.roster.find((entry) => entry.agentId === childId)
    assert.equal(visible.state, 'active')
    assert.equal(visible.turnInterruptedAt, row.turnInterruptedAt)
    const detail = await call(tools, 'tower_inspect', { view: 'roster', repoRoot: repo, agent: name })
    assert.ok(detail.activity.some((line) => /turn interrupted: plan attempt stop recorded in the durable ownership audit/.test(line.text ?? '')), 'the activity log names the interrupted turn with the neutral outcome')
    assert.equal(detail.activity.some((line) => /turn interrupted:.*stop current work/.test(line.text ?? '')), false, 'the interrupt activity never copies the message subject')

    // Without interrupt the message is delivered without stopping the turn.
    subagents.running.add(childId)
    await call(tools, 'tower_send', { repoRoot: repo, to: name, subject: 'queued', body: 'next step' })
    assert.deepEqual(subagents.order, ['interrupt', 'send', 'send'])
    assert.equal(subagents.interrupts.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('tower_send interruptDefault:true interrupts by default and an explicit interrupt:false wins', async () => {
  const { root, repo } = seedRepo('dsh-tower-interrupt-default-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    configureRuntime({ send: { interruptDefault: true } })
    try {
      subagents.running.add(childId)
      const defaulted = await call(tools, 'tower_send', {
        repoRoot: repo,
        to: name,
        subject: 'default interrupt',
        body: 'stop first',
      })
      assert.deepEqual(subagents.order, ['interrupt', 'send'])
      assert.equal(subagents.interrupts.length, 1)
      assert.deepEqual(defaulted.deliveries, [{ target: name, pushed: true, interrupted: true, woke: false }])

      subagents.running.add(childId)
      const explicit = await call(tools, 'tower_send', {
        repoRoot: repo,
        to: name,
        subject: 'queue only',
        body: 'no interrupt',
        interrupt: false,
      })
      assert.equal(explicit.deliveries[0].interrupted, false)
      assert.equal(subagents.interrupts.length, 1, 'an explicit interrupt:false still wins over the config default')
    } finally {
      configureRuntime({})
    }
  } finally {
    removeTemp(root)
  }
})

test('tower_send interrupt:true leaves the interrupted worker able to report completion (#244)', async () => {
  const { root, repo } = seedRepo('dsh-tower-interrupt-complete-')
  const { tools, subagents } = makeCtx({ subagents: fakeSubagents({ pending: true }) })
  try {
    const { spawned, name, childId } = await spawnWorker(repo, tools)
    subagents.running.add(childId)
    await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'take the new path',
      body: 'switch tasks',
      interrupt: true,
    })
    assert.equal(subagents.interrupts.length, 1)

    // The redirected worker is still the owner: read the delivered message,
    // commit, and report completion on the same mission.
    const pureInbox = await call(tools, 'tower_inbox', { repoRoot: repo }, childId)
    assert.equal(pureInbox.unreadRemaining, 1, 'ADR 0025: the pure read leaves the delivered message unread')
    const inbox = await call(tools, 'tower_inbox', { repoRoot: repo, ack: true }, childId)
    assert.equal(inbox.unreadRemaining, 0, 'explicit ack settles the delivered message')
    const worktree = spawned.worktree.path
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'src', 'after-interrupt.txt'), 'done\n')
    git(worktree, ['add', '-A'])
    git(worktree, ['commit', '-m', 'finish after the interrupt'])
    await call(tools, 'tower_mission', { repoRoot: repo, missionId: 'M1', task_done: 'work' }, childId)
    const completed = await call(
      tools,
      'tower_complete',
      { repoRoot: repo, missionId: 'M1', report: 'finished after tower_send interrupt:true' },
      childId,
    )
    assert.equal(completed.mission.status, 'completed')
    const tower = await Tower.open(repo)
    const row = (await tower.load()).roster.find((candidate) => candidate.agentId === childId)
    assert.notEqual(row.state, 'interrupted', 'completion must not be refused because of a turn interrupt')
  } finally {
    removeTemp(root)
  }
})

test('#296 tower_send: a target whose host never answers returns inside the delivery deadline', async (t) => {
  const { root, repo } = seedRepo('dsh-tower-send-deadline-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    subagents.known.add(childId)
    const tower = await Tower.open(repo)
    await setRowState(tower, childId, 'inactive')
    const started = deferred()
    const deliver = subagents.sendMessage.bind(subagents)
    subagents.sendMessage = async (...args) => {
      await deliver(...args)
      started.resolve()
      return new Promise(() => {})
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const pending = call(tools, 'tower_send', {
        repoRoot: repo,
        to: name,
        subject: 'wake the silent host',
        body: 'never answers',
        wake: true,
      })
      await started.promise
      t.mock.timers.tick(SEND_DELIVERY_DEADLINE_MS)
      const sent = await settleWithin(pending, 3000, 'tower_send with a never-answering target')
      assert.equal(sent.deliveries.length, 1)
      const [receipt] = sent.deliveries
      assert.equal(receipt.target, name)
      assert.equal(receipt.pushed, false)
      assert.equal(receipt.interrupted, false)
      assert.equal(receipt.woke, false, 'a timed-out delivery never claims a wake')
      assert.equal(receipt.delivered, false)
      assert.equal(receipt.timedOut, true)
      assert.match(receipt.reason, /did not answer within 20000 ms/)
      assert.equal(receipt.details.deadlineMs, SEND_DELIVERY_DEADLINE_MS)
      assert.equal(receipt.details.phase, 'deliver')
      assert.equal(typeof receipt.details.waitedMs, 'number')

      // The roster row is untouched: no wake repair happened.
      const state = await tower.load()
      const row = state.roster.find((entry) => entry.agentId === childId)
      assert.equal(row.state, 'inactive')
      assert.equal(row.wokeAt, undefined)

      // The message stays persisted, and its delivery receipt records the timeout.
      const message = state.messages.find((entry) => entry.id === sent.message.id)
      assert.equal(message.delivery.length, 1)
      assert.equal(message.delivery[0].timedOut, true)

      // Exactly one activity row makes the timeout visible without polling.
      const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
      const recorded = activity.filter((line) => line.type === 'send' && line.target === name)
      assert.equal(recorded.length, 1)
      assert.equal(recorded[0].phase, 'deliver')
      assert.equal(recorded[0].outcome, 'timeout')
      assert.equal(recorded[0].messageId, sent.message.id)
      assert.equal(recorded[0].deadlineMs, SEND_DELIVERY_DEADLINE_MS)
    } finally {
      t.mock.timers.reset()
    }
  } finally {
    removeTemp(root)
  }
})

test('#296 tower_send: a broadcast still delivers the healthy targets after a hung one times out', async (t) => {
  const { root, repo } = seedRepo('dsh-tower-send-deadline-broadcast-')
  const { tools, subagents } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Hung case', scope: ['src/**'], tasks: ['work'] },
        { title: 'Healthy case', scope: ['lib/**'], tasks: ['work'] },
      ],
    })
    const tower = await Tower.open(repo)
    await legacyNonPlan(tower)
    await tower.recordSpawn({
      missionId: 'M1', name: 'worker-hung', role: 'worker', agentId: 'agent-hung',
      parentSessionId: 'tower-agent', cwd: null, branch: null,
    })
    await tower.recordSpawn({
      missionId: 'M2', name: 'worker-healthy', role: 'worker', agentId: 'agent-healthy',
      parentSessionId: 'tower-agent', cwd: null, branch: null,
    })
    await setRowState(tower, 'agent-hung', 'inactive')
    await setRowState(tower, 'agent-healthy', 'inactive')
    subagents.known.add('agent-hung')
    subagents.known.add('agent-healthy')
    const started = deferred()
    const deliver = subagents.sendMessage.bind(subagents)
    subagents.sendMessage = async (...args) => {
      if (args[1] === 'agent-hung') {
        await deliver(...args)
        started.resolve()
        return new Promise(() => {})
      }
      return deliver(...args)
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const pending = call(tools, 'tower_send', {
        repoRoot: repo,
        to: 'all',
        subject: 'wake both workers',
        body: 'one host is silent',
        wake: true,
      })
      await started.promise
      t.mock.timers.tick(SEND_DELIVERY_DEADLINE_MS)
      const sent = await settleWithin(pending, 3000, 'broadcast tower_send')
      assert.equal(sent.deliveries.length, 2)
      const hung = sent.deliveries.find((delivery) => delivery.target === 'worker-hung')
      const healthy = sent.deliveries.find((delivery) => delivery.target === 'worker-healthy')
      assert.ok(hung && healthy)
      assert.equal(hung.timedOut, true)
      assert.equal(hung.woke, false)
      assert.equal(hung.delivered, false)
      assert.equal(healthy.pushed, true, 'a hung target must not stop the broadcast')
      assert.equal(healthy.woke, true)
      assert.deepEqual(
        subagents.sends.map((args) => args[1]),
        ['agent-hung', 'agent-healthy'],
        'the loop still reached the second target',
      )

      const state = await tower.load()
      const hungRow = state.roster.find((row) => row.agentId === 'agent-hung')
      const healthyRow = state.roster.find((row) => row.agentId === 'agent-healthy')
      assert.equal(hungRow.state, 'inactive', 'the timed-out row is not repaired')
      assert.equal(hungRow.wokeAt, undefined)
      assert.equal(healthyRow.state, 'active')
      assert.equal(typeof healthyRow.wokeAt, 'number')
      const message = state.messages.find((entry) => entry.id === sent.message.id)
      assert.equal(message.delivery.length, 2)
      const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 30)
      assert.equal(activity.filter((line) => line.type === 'send' && line.outcome === 'timeout').length, 1)
    } finally {
      t.mock.timers.reset()
    }
  } finally {
    removeTemp(root)
  }
})

test('#296 R256 N256.1: a timeout receipt keeps the turn stop it already recorded', async (t) => {
  const { root, repo } = seedRepo('dsh-tower-send-deadline-interrupt-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    // A running turn: the catalog must observe activity, not just a known id (#F73).
    subagents.running.add(childId)
    const tower = await Tower.open(repo)
    const started = deferred()
    const deliver = subagents.sendMessage.bind(subagents)
    subagents.sendMessage = async (...args) => {
      await deliver(...args)
      started.resolve()
      return new Promise(() => {})
    }
    t.mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const pending = call(tools, 'tower_send', {
        repoRoot: repo,
        to: name,
        subject: 'stop the turn, then wait',
        body: 'never answers',
        interrupt: true,
      })
      await started.promise
      t.mock.timers.tick(SEND_DELIVERY_DEADLINE_MS)
      const sent = await settleWithin(pending, 3000, 'interrupting tower_send with a silent host')
      const [receipt] = sent.deliveries
      assert.equal(receipt.timedOut, true)
      assert.equal(receipt.interrupted, true, 'the receipt must report the turn stop it already recorded')
      assert.equal(receipt.woke, false)
      assert.match(receipt.reason, /turn stop requested before delivery was recorded/)
      const state = await tower.load()
      const row = state.roster.find((entry) => entry.agentId === childId)
      assert.equal(typeof row.turnInterruptedAt, 'number', 'the turn stop is on the row')
      assert.notEqual(row.state, 'interrupted', 'a turn stop never terminates the row')
    } finally {
      t.mock.timers.reset()
    }
  } finally {
    removeTemp(root)
  }
})

test('#296 tower_send: an abort during delivery returns cancelled with phase deliver', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-deadline-abort-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    subagents.known.add(childId)
    const tower = await Tower.open(repo)
    await setRowState(tower, childId, 'inactive')
    const started = deferred()
    const deliver = subagents.sendMessage.bind(subagents)
    subagents.sendMessage = async (...args) => {
      await deliver(...args)
      started.resolve()
      return new Promise(() => {})
    }
    const controller = new AbortController()
    const definition = tools.get('tower_send')
    const pending = definition.execute(
      { repoRoot: repo, to: name, subject: 'abandoned wake', body: 'the caller goes away', wake: true },
      { agent: { id: 'tower-agent' }, signal: controller.signal },
    )
    await started.promise
    // #296 R256 N256.2: leave a measurable gap so elapsedMs cannot be 0-by-luck.
    await new Promise((resolve) => setTimeout(resolve, 40))
    controller.abort(new Error('caller went away'))
    const error = await settleWithin(
      pending.then(
        () => null,
        (caught) => caught,
      ),
      3000,
      'aborted tower_send',
    )
    assert.ok(error && typeof error === 'object', 'the abort rejects the call')
    assert.equal(error.code, 'cancelled')
    assert.equal(error.details.cancelled, true)
    assert.equal(error.details.phase, 'deliver')
    assert.equal(error.details.deadlineMs, SEND_DELIVERY_DEADLINE_MS)
    assert.ok(
      error.details.elapsedMs >= error.details.waitedMs - 2,
      `elapsedMs ${error.details.elapsedMs} must measure from the delivery start, not from the cancellation (waitedMs ${error.details.waitedMs})`,
    )

    const state = await tower.load()
    const row = state.roster.find((entry) => entry.agentId === childId)
    assert.equal(row.state, 'inactive', 'the roster row is untouched by the aborted delivery')
    assert.equal(row.wokeAt, undefined)
    const message = state.messages.find((entry) => entry.subject === 'abandoned wake')
    assert.deepEqual(message.delivery, [], 'an aborted call records no delivery receipt')
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    const recorded = activity.filter((line) => line.type === 'send' && line.target === name)
    assert.equal(recorded.length, 1)
    assert.equal(recorded[0].phase, 'deliver')
    assert.equal(recorded[0].outcome, 'cancelled')
  } finally {
    removeTemp(root)
  }
})

test('#296 tower_send: the ordinary wake path keeps its receipt and writes no deliver row', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-deadline-success-')
  const { tools, subagents } = makeCtx()
  try {
    const { name } = await spawnWorker(repo, tools)
    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'ordinary wake',
      body: 'answer at once',
      wake: true,
    })
    assert.deepEqual(subagents.order, ['send'])
    // #446: waking a stopped worker on a plan node also returns its fresh manual attempt receipt.
    const { planAttemptId, planOwner, planRevision, inputDigest, ...wakeReceipt } = sent.deliveries[0]
    assert.deepEqual(wakeReceipt, { target: name, pushed: true, interrupted: false, woke: true })
    assert.match(planAttemptId, /^plan-attempt-\d+-M1-worker$/)
    assert.equal(planOwner, 'manual')
    assert.equal(planRevision, 1)
    assert.match(inputDigest, /^[0-9a-f]{64}$/)
    const tower = await Tower.open(repo)
    const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 20)
    assert.equal(
      activity.filter((line) => line.type === 'send').length,
      0,
      'a fast delivery records no deliver activity',
    )
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true starts a turn for a stopped agent and reports it', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-wake-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    assert.equal(subagents.running.size, 0, 'the spawned child starts idle for this test')
    const tower = await Tower.open(repo)
    const beforeRow = (await tower.load()).roster.find((row) => row.agentId === childId)

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake up',
      body: 'there is new work',
      wake: true,
    })
    assert.deepEqual(subagents.order, ['send'], 'wake delivers the persisted message to the idle child')
    assert.equal(subagents.sends.length, 1)
    assert.equal(subagents.sends[0][1], childId)
    const { planAttemptId, planOwner, planRevision, inputDigest, ...wakeReceipt } = sent.deliveries[0]
    assert.deepEqual(wakeReceipt, { target: name, pushed: true, interrupted: false, woke: true })
    assert.match(planAttemptId, /^plan-attempt-\d+-M1-worker$/)
    assert.equal(planOwner, 'manual')
    assert.equal(planRevision, 1)
    assert.match(inputDigest, /^[0-9a-f]{64}$/)

    // #243: a turn that was actually started is visible to liveness checks.
    const after = await tower.load()
    const row = after.roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'active', 'the woken row is reconciled to active')
    assert.equal(typeof row.wokeAt, 'number', 'the wake is stamped on the row')
    assert.ok(row.revision > beforeRow.revision, 'the reconcile write stamped a new row revision')
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true reconciles an interrupted roster row so the new turn is visible (#243)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-repair-interrupted-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    subagents.known.add(childId)
    const tower = await Tower.open(repo)
    await tower.recordInterrupt({ agentId: childId, reason: 'stale debugger' })
    const before = (await tower.load()).roster.find((row) => row.agentId === childId)
    assert.equal(before.state, 'interrupted')

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'resume the mission',
      body: 'continue with the repaired plan',
      wake: true,
    })
    assert.deepEqual(sent.deliveries, [{ target: name, pushed: true, interrupted: false, woke: true }])
    assert.deepEqual(subagents.order, ['send'])

    const after = await tower.load()
    const row = after.roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'active', 'the woken row is reconciled to active')
    assert.equal(row.wokeFrom, 'interrupted', 'the repair records the state it replaced')
    assert.equal(typeof row.wokeAt, 'number')
    assert.equal(row.outcome, undefined, 'the old interrupted outcome is cleared')
    assert.ok(row.revision > before.revision, 'the reconcile write stamped a new row revision')
    const view = await call(tools, 'tower_inspect', { view: 'roster', repoRoot: repo })
    assert.equal(view.roster.find((entry) => entry.agentId === childId).state, 'active')

    // The repaired row now counts as a live worker for spawn ownership checks
    // once the catalog also reports the started turn as running.
    subagents.running.add(childId)
    await assert.rejects(
      () => call(tools, 'tower_spawn', { repoRoot: repo, missionId: 'M1', role: 'worker' }),
      (error) => {
        assert.equal(error.code, 'invalid-transition', error.message)
        return true
      },
    )
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true reconciles a retired roster row so the new turn is visible (#243)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-repair-retired-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    subagents.known.add(childId)
    const tower = await Tower.open(repo)
    await tower.markRetired([childId])
    const before = (await tower.load()).roster.find((row) => row.agentId === childId)
    assert.equal(before.state, 'retired')
    assert.equal(typeof before.retiredAt, 'number')

    await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'one more job',
      body: 'start a new turn on the retired row',
      wake: true,
    })

    const row = (await tower.load()).roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'active')
    assert.equal(row.wokeFrom, 'retired')
    assert.equal(row.retiredAt, undefined, 'the terminal retirement timestamp is cleared')
    assert.equal(row.outcome, undefined)
    assert.equal(typeof row.wokeAt, 'number')
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true refusal leaves a terminal row terminal (#243)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-refuse-terminal-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    subagents.known.add(childId)
    const tower = await Tower.open(repo)
    await tower.recordInterrupt({ agentId: childId, reason: 'terminal for good' })
    subagents.sendMessage = async () => {
      throw Object.assign(
        new Error('subagent "agent-interrupt-worker" has no supported continuation state and cannot be resumed'),
        { code: 'NOT_RESUMABLE' },
      )
    }

    await assert.rejects(
      () =>
        call(tools, 'tower_send', {
          repoRoot: repo,
          to: name,
          subject: 'wake a terminal row',
          body: 'this must not start an untracked turn',
          wake: true,
        }),
      (error) => {
        assert.equal(error.code, 'agent-not-resumable', error.message)
        return true
      },
    )

    const row = (await tower.load()).roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'interrupted', 'a refused wake does not repair the row')
    assert.equal(row.wokeAt, undefined, 'a refused wake is not recorded as a started turn')
    assert.equal(row.outcome, 'terminal for good')
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true refuses an interrupted row when the catalog cannot observe it (#243 R224)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-unknown-interrupted-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    const tower = await Tower.open(repo)
    await tower.recordInterrupt({ agentId: childId, reason: 'terminal for good' })
    subagents.listDescendants = async () => {
      throw new Error('catalog offline')
    }

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake an unobservable terminal row',
      body: 'no invisible turn may start',
      wake: true,
    })
    assert.equal(sent.deliveries.length, 1)
    const [delivery] = sent.deliveries
    assert.equal(subagents.sends.length, 0, 'sendMessage was not called for the refused target')
    assert.equal(delivery.pushed, false, 'a refused wake must not deliver into an unobservable agent')
    assert.equal(delivery.woke, false, 'a refused wake never claims a started turn')
    assert.match(delivery.reason, /activity catalog unavailable \(catalog offline\)/)
    assert.match(delivery.reason, /the message is persisted in its inbox/)
    assert.match(delivery.reason, /wake:true was refused/)
    assert.match(delivery.reason, /could not be recorded/)
    assert.match(delivery.reason, /tower\.agent\.roster\(\{\}\) inside tower_script to check the row/)
    assert.doesNotMatch(delivery.reason, /\btower_inspect\b/, 'the refused-wake remedy names only the callable 3.0 roster read')
    assert.match(delivery.reason, /retry wake:true once the catalog answers/)

    const row = (await tower.load()).roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'interrupted', 'the refused wake leaves the terminal row terminal')
    assert.equal(row.wokeAt, undefined, 'the refused wake records no wake on the row')
    assert.equal(row.outcome, 'terminal for good')

    const inbox = await call(tools, 'tower_inbox', { repoRoot: repo }, childId)
    assert.ok(
      inbox.messages.some((message) => message.id === sent.message.id),
      'the message is persisted in the target inbox even though the wake was refused',
    )
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true refuses a retired row when the catalog returns no rows (#243 R224)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-unknown-retired-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    const tower = await Tower.open(repo)
    await tower.markRetired([childId])
    subagents.listDescendants = async () => []

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake an unobservable retired row',
      body: 'the catalog is empty',
      wake: true,
    })
    const [delivery] = sent.deliveries
    assert.equal(subagents.sends.length, 0, 'sendMessage was not called for the refused target')
    assert.equal(delivery.pushed, false, 'a refused wake must not deliver into an unobservable agent')
    assert.equal(delivery.woke, false, 'a refused wake never claims a started turn')
    assert.match(delivery.reason, /the activity catalog returned no descendants/)
    assert.match(delivery.reason, /the message is persisted in its inbox/)
    assert.match(delivery.reason, /wake:true was refused/)
    assert.match(delivery.reason, /could not be recorded/)

    const row = (await tower.load()).roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'retired')
    assert.equal(typeof row.retiredAt, 'number', 'the retirement timestamp survives the refused wake')
    assert.equal(row.wokeAt, undefined)

    const inbox = await call(tools, 'tower_inbox', { repoRoot: repo }, childId)
    assert.ok(inbox.messages.some((message) => message.id === sent.message.id))
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true refuses an inactive row when the catalog cannot observe it (#243 R224)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-unknown-inactive-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)
    const tower = await Tower.open(repo)
    await setRowState(tower, childId, 'inactive')
    subagents.listDescendants = async () => {
      throw new Error('catalog offline')
    }

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake an unobservable inactive row',
      body: 'the catalog cannot see it',
      wake: true,
    })
    const [delivery] = sent.deliveries
    assert.equal(subagents.sends.length, 0, 'sendMessage was not called for the refused target')
    assert.equal(delivery.pushed, false, 'a refused wake must not deliver into an unobservable agent')
    assert.match(delivery.reason, /wake:true was refused/)

    const row = (await tower.load()).roster.find((candidate) => candidate.agentId === childId)
    assert.equal(row.state, 'inactive', 'the refused wake leaves the inactive row untouched')
    assert.equal(row.wokeAt, undefined)

    const inbox = await call(tools, 'tower_inbox', { repoRoot: repo }, childId)
    assert.ok(inbox.messages.some((message) => message.id === sent.message.id))
  } finally {
    removeTemp(root)
  }
})

test('tower_send broadcast delivers the live target and refuses the terminal one, keeping both receipts (#243 R224)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-broadcast-refuse-')
  const { tools, subagents } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Live case', scope: ['src/**'], tasks: ['work'] },
        { title: 'Refused case', scope: ['lib/**'], tasks: ['work'] },
      ],
    })
    const tower = await Tower.open(repo)
    await legacyNonPlan(tower)
    await tower.recordSpawn({
      missionId: 'M1', name: 'worker-live', role: 'worker', agentId: 'agent-live',
      parentSessionId: 'tower-agent', cwd: null, branch: null,
    })
    await tower.recordSpawn({
      missionId: 'M2', name: 'worker-terminal', role: 'worker', agentId: 'agent-terminal',
      parentSessionId: 'tower-agent', cwd: null, branch: null,
    })
    await tower.recordInterrupt({ agentId: 'agent-terminal', reason: 'terminal for good' })
    subagents.listDescendants = async () => {
      throw new Error('catalog offline')
    }

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: 'all',
      subject: 'broadcast through an unobservable catalog',
      body: 'one live recipient, one terminal',
      wake: true,
    })
    assert.equal(sent.deliveries.length, 2)
    const live = sent.deliveries.find((delivery) => delivery.target === 'worker-live')
    const refused = sent.deliveries.find((delivery) => delivery.target === 'worker-terminal')
    assert.ok(live && refused)
    assert.equal(live.pushed, true, 'the live row still receives a plain wake delivery')
    assert.equal(live.woke, false, 'an unobservable catalog still never claims a wake for a live row')
    assert.equal(refused.pushed, false)
    assert.match(refused.reason, /wake:true was refused/)
    assert.deepEqual(subagents.sends.map((args) => args[1]), ['agent-live'], 'only the live target is delivered to')

    const message = (await tower.load()).messages.find((entry) => entry.id === sent.message.id)
    assert.equal(message.delivery.length, 2, 'recordDelivery recorded both targets')
    assert.deepEqual(message.delivery.map((delivery) => delivery.target).sort(), ['worker-live', 'worker-terminal'])
    assert.equal(message.delivery.filter((delivery) => delivery.pushed).length, 1)
  } finally {
    removeTemp(root)
  }
})

test('tower_send broadcast keeps its receipts when a per-target wake reconcile fails (#243 R224)', async () => {
  const { root, repo } = seedRepo('dsh-tower-wake-reconcile-receipt-')
  const { tools, subagents } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo })
    await call(tools, 'tower_plan', {
      repoRoot: repo,
      missions: [
        { title: 'Repaired case', scope: ['src/**'], tasks: ['work'] },
        { title: 'Lost case', scope: ['lib/**'], tasks: ['work'] },
      ],
    })
    const tower = await Tower.open(repo)
    await legacyNonPlan(tower)
    await tower.recordSpawn({
      missionId: 'M1', name: 'worker-repaired', role: 'worker', agentId: 'agent-repaired',
      parentSessionId: 'tower-agent', cwd: null, branch: null,
    })
    await tower.recordSpawn({
      missionId: 'M2', name: 'worker-lost', role: 'worker', agentId: 'agent-lost',
      parentSessionId: 'tower-agent', cwd: null, branch: null,
    })
    await setRowState(tower, 'agent-repaired', 'inactive')
    await setRowState(tower, 'agent-lost', 'inactive')
    subagents.known.add('agent-repaired')
    subagents.known.add('agent-lost')
    const deliver = subagents.sendMessage.bind(subagents)
    subagents.sendMessage = async (...args) => {
      // The recipient vanishes between the observed-stop classification and the
      // reconcile write, so the repair for this target fails.
      if (args[1] === 'agent-lost') await deleteRosterRow(tower, 'agent-lost')
      return deliver(...args)
    }

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: 'all',
      subject: 'wake both stopped rows',
      body: 'one reconcile will fail',
      wake: true,
    })
    assert.equal(sent.deliveries.length, 2, 'a reconcile failure must not throw out of the target loop')
    const repaired = sent.deliveries.find((delivery) => delivery.target === 'worker-repaired')
    const lost = sent.deliveries.find((delivery) => delivery.target === 'worker-lost')
    assert.ok(repaired && lost)
    assert.equal(repaired.pushed, true)
    assert.equal(repaired.woke, true)
    assert.equal(lost.pushed, true, 'the message did reach the second agent')
    assert.equal(lost.woke, false, 'no durable wake is claimed when the roster could not record it')
    assert.match(lost.reason, /could not be reconciled/)
    assert.match(lost.reason, /inspect the target row with tower\.agent\.roster\(\{\}\) inside tower_script/)
    assert.doesNotMatch(lost.reason, /\btower_inspect\b/, 'the reconcile-failure remedy names only the callable 3.0 roster read')

    const rows = (await tower.load()).roster
    assert.equal(rows.find((row) => row.agentId === 'agent-repaired').state, 'active')
    const message = (await tower.load()).messages.find((entry) => entry.id === sent.message.id)
    assert.equal(message.delivery.length, 2, 'recordDelivery recorded both targets')
  } finally {
    removeTemp(root)
  }
})

test('tower_send without wake keeps a stopped agent\'s message queued for its next turn', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-queue-')
  const { tools, subagents } = makeCtx()
  try {
    const { name } = await spawnWorker(repo, tools)
    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'for later',
      body: 'no need to start now',
    })
    assert.deepEqual(subagents.order, [])
    assert.deepEqual(sent.deliveries, [
      {
        target: name,
        pushed: false,
        interrupted: false,
        woke: false,
        reason:
          "not running; the message is persisted in its inbox for the agent's next turn — pass wake:true to start a turn now",
      },
    ])
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true fails honestly when the stopped agent cannot be resumed', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-wake-fail-')
  const { tools, subagents } = makeCtx()
  try {
    const { name } = await spawnWorker(repo, tools)
    subagents.sendMessage = async (...args) => {
      subagents.order.push('send')
      subagents.sends.push(args)
      throw Object.assign(
        new Error(`subagent "child-1" has no supported continuation state and cannot be resumed; choose a different target`),
        { code: 'NOT_RESUMABLE' },
      )
    }

    await assert.rejects(
      () =>
        call(tools, 'tower_send', {
          repoRoot: repo,
          to: name,
          subject: 'wake up',
          body: 'nobody is listening',
          wake: true,
        }),
      (error) => {
        assert.equal(error.code, 'agent-not-resumable', error.message)
        assert.match(error.message, /cannot be resumed/)
        assert.deepEqual(error.details.targets, [name])
        assert.match(error.details.messageId, /^msg-/)
        assert.doesNotMatch(error.nextAction, /omit wake:true/)
        assert.match(error.nextAction, /will not be read until that agent can be resumed/)
        return true
      },
    )
    assert.equal(subagents.sends.length, 1, 'the wake attempt still tried to deliver')
  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true never claims a wake when the activity catalog is unreadable', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-catalog-error-')
  const { tools, subagents } = makeCtx()
  try {
    // An explicitly active row: an unreadable catalog is absence of evidence
    // (#F73), but a plain wake delivery still reaches a live recipient. A
    // non-live row is the #243 R224 refusal case, covered separately.
    const { name } = await rosterWorker(repo, tools)
    subagents.listDescendants = async () => {
      throw new Error('catalog offline')
    }

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake through an unreadable catalog',
      body: 'the catalog cannot be observed',
      wake: true,
    })
    assert.equal(sent.deliveries.length, 1)
    const [delivery] = sent.deliveries
    assert.equal(delivery.pushed, true, 'the persisted message still reaches sendMessage')
    assert.equal(delivery.woke, false, 'an unreadable catalog must never be treated as stopped')
    assert.match(delivery.reason, /activity catalog unavailable \(catalog offline\)/)
    assert.match(delivery.reason, /cannot verify the recipient is stopped/)
    assert.match(delivery.reason, /no wake is claimed/)
    assert.equal(subagents.sends.length, 1)
  } finally {
    removeTemp(root)
  }
})

test('tower_send treats an empty activity catalog as unknown, never as stopped', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-catalog-empty-wake-')
  const { tools, subagents } = makeCtx()
  try {
    // An explicitly active row (see the unreadable-catalog case above).
    const { name } = await rosterWorker(repo, tools)
    subagents.listDescendants = async () => []

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake through an empty catalog',
      body: 'the catalog returned no rows',
      wake: true,
    })
    const [delivery] = sent.deliveries
    assert.equal(delivery.pushed, true)
    assert.equal(delivery.woke, false, 'an empty catalog is absence of evidence (#F73), not a stopped agent')
    assert.match(delivery.reason, /returned no descendants/)
    assert.match(delivery.reason, /no wake is claimed/)
    assert.equal(subagents.sends.length, 1)

    // Without wake the same unknown state must not be reported as "not running".
    const queued = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'queue through an empty catalog',
      body: 'no wake requested',
    })
    assert.equal(queued.deliveries[0].pushed, false)
    assert.match(queued.deliveries[0].reason, /activity is unknown/)
    assert.doesNotMatch(queued.deliveries[0].reason, /^not running/)
    assert.equal(subagents.sends.length, 1, 'a no-wake send must not deliver into an unobservable agent')
  } finally {
    removeTemp(root)
  }
})

test('tower_send reports an explicit interrupt when the activity catalog is empty', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-catalog-empty-interrupt-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    subagents.listDescendants = async () => []

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'stop now',
      body: 'explicit interrupt through an empty catalog',
      interrupt: true,
    })
    const [delivery] = sent.deliveries
    assert.equal(subagents.interrupts.length, 1, 'an explicit interrupt must not be silently skipped')
    assert.equal(subagents.interrupts[0].id, childId)
    assert.equal(delivery.pushed, true)
    assert.equal(delivery.interrupted, true, 'the receipt must report the interrupt that was applied')
    assert.match(delivery.reason, /returned no descendants/)
    assert.match(delivery.reason, /interrupt:true was requested explicitly and was applied/)

    // #295/R261: an empty catalog is a weak read (#287/R248), so the send may
    // apply the interrupt but cannot claim the turn stopped. A row that no
    // activation can retire keeps the ledger deterministic.
    const tower = await Tower.open(repo)
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-ledger',
      role: 'worker',
      agentId: 'agent-ledger',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
    let state = await tower.load()
    const opened = state.turns.find((turn) => turn.agentId === 'agent-ledger')
    assert.ok(opened, 'the spawn wrote one turn for the ledger row')
    assert.equal(opened.closedAt, null, 'a fresh spawn leaves its turn open')

    await call(tools, 'tower_send', {
      repoRoot: repo,
      to: 'worker-ledger',
      subject: 'stop now',
      body: 'the catalog returned no descendants',
      interrupt: true,
    })
    state = await tower.load()
    const row = state.roster.find((entry) => entry.agentId === 'agent-ledger')
    assert.ok(row.turnInterruptedAt >= opened.openedAt, 'the request is recorded on the row')
    assert.equal(
      state.turns.find((turn) => turn.agentId === 'agent-ledger').closedAt,
      null,
      'an unknown catalog read cannot close the turn',
    )

  } finally {
    removeTemp(root)
  }
})

test('tower_send wake:true failure never tells the caller to pass wake:true again', async () => {
  const { root, repo } = seedRepo('dsh-tower-send-wake-generic-fail-')
  const { tools, subagents } = makeCtx()
  try {
    const { name } = await spawnWorker(repo, tools)
    subagents.sendMessage = async () => {
      throw new Error('transport exploded')
    }

    const sent = await call(tools, 'tower_send', {
      repoRoot: repo,
      to: name,
      subject: 'wake up',
      body: 'the transport is down',
      wake: true,
    })
    const [delivery] = sent.deliveries
    assert.equal(delivery.pushed, false)
    assert.equal(delivery.woke, false)
    assert.match(delivery.reason, /transport exploded/)
    assert.match(delivery.reason, /wake:true was requested but could not start a turn/)
    assert.doesNotMatch(delivery.reason, /pass wake:true to start a turn now/)
  } finally {
    removeTemp(root)
  }
})

test('tower_interrupt: tower-only target validation and agentId alias', async () => {
  const { root, repo } = seedRepo('dsh-tower-interrupt-validate-')
  const { tools, subagents } = makeCtx()
  try {
    const { name, childId } = await rosterWorker(repo, tools)

    // A roster worker may not interrupt anyone.
    await assert.rejects(
      () => call(tools, 'tower_interrupt', { repoRoot: repo, to: name }, childId),
      (error) => {
        assert.equal(error.code, 'not-authorized', error.message)
        return true
      },
    )
    assert.equal(subagents.interrupts.length, 0)

    // Unknown or missing targets are argument errors, not internal failures.
    await assert.rejects(
      () => call(tools, 'tower_interrupt', { repoRoot: repo, to: 'ghost' }),
      (error) => {
        assert.equal(error.code, 'invalid-argument', error.message)
        assert.match(error.message, /unknown roster agent "ghost"/)
        return true
      },
    )
    await assert.rejects(
      () => call(tools, 'tower_interrupt', { repoRoot: repo }),
      (error) => {
        assert.equal(error.code, 'invalid-argument', error.message)
        return true
      },
    )

    // The agentId alias resolves the same child.
    subagents.running.add(childId)
    const byId = await call(tools, 'tower_interrupt', { repoRoot: repo, agentId: childId })
    assert.equal(byId.interrupted, true)
    assert.equal(subagents.interrupts.at(-1).id, childId)
  } finally {
    removeTemp(root)
  }
})

test('interrupt fails with spawn-unavailable when the subagents service cannot interrupt', async () => {
  const { root, repo } = seedRepo('dsh-tower-interrupt-unavailable-')
  const { tools } = makeCtx({ subagents: fakeSubagents({ withInterrupt: false }) })
  try {
    const { name } = await rosterWorker(repo, tools)
    await assert.rejects(
      () => call(tools, 'tower_interrupt', { repoRoot: repo, to: name }),
      (error) => {
        assert.equal(error.code, 'spawn-unavailable', error.message)
        return true
      },
    )
  } finally {
    removeTemp(root)
  }
})

// #265: a deliberate stop is a termination like any other, and it must not be
// silent: the open attempt ends as `interrupted`, the roster row follows, and
// exactly one tower message carries the cause.
test('#265: tower_interrupt ends the open attempt with cause interrupted and exactly one message', async () => {
  const { root, repo } = seedRepo('dsh-tower-interrupt-attempt-')
  // A pending activation keeps the row active (no outcome write races the
  // interrupt), so the interrupt is what ends the attempt.
  const { tools, subagents } = makeCtx({ subagents: fakeSubagents({ pending: true }) })
  try {
    const { name, childId } = await spawnWorker(repo, tools)
    subagents.running.add(childId)

    const first = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'runaway loop' })
    assert.equal(first.interrupted, true)

    const tower = await Tower.open(repo)
    const state = await tower.load()
    const attempt = state.attempts.find((entry) => entry.rosterName === name)
    assert.ok(attempt, 'the spawn wrote a started attempt before activation')
    assert.equal(attempt.agentId, childId, 'recordSpawn attached the child id to the attempt')
    assert.equal(attempt.state, 'ended')
    assert.equal(attempt.cause, 'interrupted', 'only tower_interrupt produces interrupted')
    assert.equal(typeof attempt.endedAt, 'number')
    const deaths = state.messages.filter((entry) => entry.kind === 'agent-died')
    assert.equal(deaths.length, 1)
    assert.equal(deaths[0].to, 'tower')
    assert.equal(deaths[0].attemptId, attempt.attemptId)
    assert.equal(deaths[0].cause, 'interrupted')

    // The second interrupt is refused before any write, so the message stays one.
    const second = await call(tools, 'tower_interrupt', { repoRoot: repo, to: name, reason: 'again' })
    assert.equal(second.interrupted, false)
    const after = await Tower.open(repo)
    const reloaded = await after.load()
    assert.equal(reloaded.messages.filter((entry) => entry.kind === 'agent-died').length, 1)
  } finally {
    removeTemp(root)
  }
})
