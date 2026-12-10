// #265: a child death is a first-class fact.
//
// The attempt ledger existed before this file, but the death record it closes
// was implicit: no fixed shape, no mission transition outside the watchdog, and
// no test proving that an error swallowed by the spawn outcome path still ends
// with a durable record and one notification. These tests pin:
//
// 1. one death writes exactly one record (with `at`/`resumable`/`remedy`/
//    `partialOutputRef`), one `agent-died` message and one roster transition;
// 2. an unexpected ending blocks the mission with the `worker-died` remedy, while
//    `report` and deliberate stops settle without blocking;
// 3. `unknown` stays open with a remedy and a later classification closes it;
// 4. a catalog-confirmed disappearance is `crash` with `code:"catalog-confirmed"`;
// 5. a swallowed `recordSpawnOutcome` failure still produces the record and the
//    notification (the injectable seam the old guarantee relied on);
// 6. `tower_inspect` projects the attempt history and `tower_doctor` warns about a
//    death that was never recovered;
// 7. a restart keeps the record and never re-notifies.
//
// Run with: node --test tests/death-record.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from '../host/tool-registry.js'
import { __testResetComponentRegistry, registerComponent } from '../host/capability-registry.js'
import {
  beginAttempt,
  recordAttemptDeath,
  recordDeath,
  resolveObservedAttempts,
} from '../app/attempts.js'
import { activateAndRecordSpawn } from '../app/spawn-support.js'
import { reapStalledReservations } from '../app/roster.js'
import { assertStateSemantics } from '../domain/state/semantics.js'

const AGENT = { agent: { id: 'tower-agent' } }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-death-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  const home = path.join(root, 'home')
  fs.mkdirSync(repo)
  fs.mkdirSync(home)
  process.env.DSH_HOME = home
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo, home }
}

async function planned(prefix, titles) {
  const { root, repo, home } = seedRepo(prefix)
  const tower = await Tower.open(repo)
  await tower.init({ towerAgentId: 'tower-agent' })
  await tower.plan({ missions: titles.map((title) => ({ title, scope: ['src/**'] })) })
  return { root, repo, home, tower }
}

async function spawnRow(tower, missionId, name, agentId) {
  return tower.recordSpawn({
    missionId,
    name,
    role: 'worker',
    agentId,
    parentSessionId: 'tower-agent',
    cwd: null,
    branch: null,
  })
}

function deathMessages(state, attemptId = null) {
  return (state.messages ?? []).filter(
    (message) => message.kind === 'agent-died' && (attemptId === null || message.attemptId === attemptId),
  )
}

function attemptOf(state, attemptId) {
  return (state.attempts ?? []).find((attempt) => attempt.attemptId === attemptId)
}

function activityText(tower) {
  return fs.existsSync(tower.paths.activity) ? fs.readFileSync(tower.paths.activity, 'utf8') : ''
}

/** A minimal tower_inspect surface: the tool registry plus the mounted board. */
function makeTools() {
  __testResetComponentRegistry()
  registerComponent('tower-board')
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'subagents') {
        return { list: () => [], listDescendants: async () => [], sendMessage: async () => {}, interrupt: () => {} }
      }
      if (name === 'agentPresets') return { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }] }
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
  return { ctx, tools }
}

async function call(tools, name, args, exec = AGENT) {
  const definition = tools.get(name)
  assert.ok(definition, `${name} must be registered`)
  return definition.execute(args, exec)
}

test('one death: one fixed-shape record, one notification, mission blocked, roster failed', async () => {
  const { root, repo, tower } = await planned('dsh-tower-death-one-', ['One death'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    const result = await recordDeath(tower, {
      attemptId: started.attemptId,
      cause: 'quota',
      code: 'insufficient-quota',
      message: 'quota exhausted',
      detail: '429 from the provider',
      partialOutputRef: 'outbox/worker-m1.log',
    })
    assert.equal(result.recorded, true)
    assert.equal(result.duplicate, undefined)

    let state = await tower.load()
    const attempt = attemptOf(state, started.attemptId)
    assert.equal(attempt.state, 'ended')
    assert.equal(attempt.cause, 'quota')
    assert.equal(attempt.code, 'insufficient-quota')
    assert.equal(typeof attempt.endedAt, 'number')
    assert.equal(attempt.at, attempt.endedAt)
    assert.equal(attempt.resumable, true)
    assert.match(attempt.remedy, /provider|replacement/)
    assert.equal(attempt.partialOutputRef, 'outbox/worker-m1.log')

    const mission = state.missions.find((entry) => entry.id === 'M1')
    assert.equal(mission.status, 'blocked')
    assert.match(mission.blockers[0], new RegExp(`^worker-died: attempt ${started.attemptId}`))
    assert.match(mission.blockers[0], /quota/)
    assert.match(mission.blockers[0], /spawn a replacement/)
    assert.match(mission.blockers[0], /clear_blockers:true/)

    const row = state.roster.find((entry) => entry.name === 'worker-m1')
    assert.equal(row.state, 'failed')

    const messages = deathMessages(state, started.attemptId)
    assert.equal(messages.length, 1)
    assert.match(messages[0].body, /attempt .* ended: quota/)
    assert.match(messages[0].body, /resume: possible/)
    assert.match(messages[0].body, /next: /)

    // Reporting the same attempt again is a no-op, never a second notification.
    const duplicate = await recordDeath(tower, { attemptId: started.attemptId, cause: 'quota' })
    assert.equal(duplicate.recorded, false)
    assert.equal(duplicate.duplicate, true)
    state = await tower.load()
    assert.equal(deathMessages(state, started.attemptId).length, 1)

    // A restart reads the same record and re-delivers nothing: the message was
    // persisted with the attempt, not derived from a live process.
    const reopened = await Tower.open(repo)
    const reloaded = await reopened.load()
    assert.equal(attemptOf(reloaded, started.attemptId).cause, 'quota')
    assert.equal(deathMessages(reloaded, started.attemptId).length, 1)
    assert.equal(reloaded.missions.find((entry) => entry.id === 'M1').status, 'blocked')
    assert.match(activityText(tower), /died: quota/)
  } finally {
    removeTemp(root)
  }
})

test('unexpected causes block; report and deliberate stops do not', async () => {
  const causes = ['crash', 'timeout', 'quota', 'provider', 'report', 'cancelled', 'interrupted']
  const { root, tower } = await planned('dsh-tower-death-causes-', causes.map((cause) => `case ${cause}`))
  try {
    const ids = {}
    for (const [index, cause] of causes.entries()) {
      const missionId = `M${index + 1}`
      const name = `worker-m${index + 1}`
      await spawnRow(tower, missionId, name, `agent-${index + 1}`)
      const started = await beginAttempt(tower, { missionId, rosterName: name })
      ids[cause] = started.attemptId
      const ended = await recordAttemptDeath(tower, { attemptId: started.attemptId, cause })
      assert.equal(ended.recorded, true)
    }

    const state = await tower.load()
    for (const [index, cause] of causes.entries()) {
      const mission = state.missions.find((entry) => entry.id === `M${index + 1}`)
      const row = state.roster.find((entry) => entry.name === `worker-m${index + 1}`)
      if (['crash', 'timeout', 'quota', 'provider'].includes(cause)) {
        assert.equal(mission.status, 'blocked', `${cause} must not leave the mission active`)
        assert.match(mission.blockers[0], /^worker-died: /)
        assert.equal(row.state, 'failed')
      } else if (cause === 'report') {
        assert.equal(mission.status, 'active')
        assert.deepEqual(mission.blockers ?? [], [])
        assert.equal(row.state, 'inactive')
      } else if (cause === 'interrupted') {
        assert.equal(mission.status, 'active')
        assert.equal(row.state, 'interrupted')
      } else {
        assert.equal(mission.status, 'active')
        assert.equal(row.state, 'failed')
      }
      assert.equal(deathMessages(state, ids[cause]).length, 1)
    }
  } finally {
    removeTemp(root)
  }
})

test('unknown is not an ending: it records the observation and leaves the attempt open', async () => {
  const { root, tower } = await planned('dsh-tower-death-unknown-', ['Unknown cause'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    const pending = await recordAttemptDeath(tower, {
      attemptId: started.attemptId,
      cause: 'unknown',
      detail: 'watchdog saw the child disappear but could not classify it',
    })
    assert.equal(pending.recorded, false)
    assert.equal(pending.pending, true)

    let state = await tower.load()
    assert.equal(attemptOf(state, started.attemptId).state, 'started')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active')
    assert.equal(deathMessages(state, started.attemptId).length, 0)
    assert.match(activityText(tower), /unclassified ending/)

    // The next authoritative classification closes it exactly once.
    const closed = await recordAttemptDeath(tower, {
      attemptId: started.attemptId,
      cause: 'crash',
      detail: 'catalog confirmed the child is gone',
    })
    assert.equal(closed.recorded, true)
    state = await tower.load()
    assert.equal(attemptOf(state, started.attemptId).cause, 'crash')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'blocked')
    assert.equal(deathMessages(state, started.attemptId).length, 1)
  } finally {
    removeTemp(root)
  }
})

test('a catalog-confirmed disappearance is crash with code catalog-confirmed', async () => {
  const { root, tower } = await planned('dsh-tower-death-catalog-', ['Catalog confirmed'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    const state = await tower.load()
    // The authoritative catalog says the row is gone: the roster row is deleted
    // and no activity entry claims the child is running.
    state.roster = state.roster.filter((row) => row.name !== 'worker-m1')
    const attempt = attemptOf(state, started.attemptId)
    attempt.startedAt = Date.now() - 120_000
    const resolved = resolveObservedAttempts(state, {
      authoritative: true,
      now: Date.now(),
      activity: {},
      detail: 'catalog list omitted the child',
    })
    assert.equal(resolved.length, 1)
    const ended = resolved[0].attempt
    assert.equal(ended.cause, 'crash')
    assert.equal(ended.code, 'catalog-confirmed')
    assert.equal(ended.resumable, true)
    assert.match(ended.remedy, /replacement/)
    assert.equal(resolved[0].message.kind, 'agent-died')
    assert.match(resolved[0].message.body, /catalog list omitted the child/)
  } finally {
    removeTemp(root)
  }
})

test('a swallowed outcome write still records the death and notifies the tower', async () => {
  const { root, repo, tower } = await planned('dsh-tower-death-swallowed-', ['Swallowed outcome'])
  try {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === 'M1')
    const subagents = {
      list: () => ['spawn'],
      async startActivation() {
        return {
          childId: 'child-1',
          result: Promise.resolve({ stopReason: 'completed', diagnostic: null }),
        }
      },
      async interrupt() {},
      async listDescendants() {
        return []
      },
    }
    const activated = await activateAndRecordSpawn({
      tower,
      subagents,
      provider: 'spawn',
      preset: 'tower-worker',
      name: 'worker-m1',
      exec: AGENT,
      briefing: 'do the work',
      cwd: repo,
      branch: null,
      review: null,
      mission,
      role: 'worker',
      config: tower.config,
      agentOptions: {},
      takeover: false,
      worktree: null,
      sandbox: null,
      provisioning: 'none',
      created: [],
      placement: { created: [], worktree: null, sandbox: null, provisioning: 'none', worktreeCreated: false, worktreeCreatedAt: null },
      signal: undefined,
      reach: () => {},
      assertLive: () => {},
      markStarted: () => {},
      recordSpawnSuccess: () => {},
      recordSpawnThrottle: () => {},
    })
    const opened = await tower.load()
    const attempt = opened.attempts.find((entry) => entry.missionId === 'M1' && entry.state === 'started')
    assert.ok(attempt, 'activation must leave an open attempt')
    const attemptId = attempt.attemptId

    // The injected failure stands in for the real class: the delayed outcome
    // write rejects and the caller intentionally swallows it (`.catch`).
    tower.recordSpawnOutcome = async () => {
      throw new Error('injected outcome write failure')
    }
    await activated.recordOutcome('failed', 'quota exhausted')

    const after = await tower.load()
    const record = attemptOf(after, attemptId)
    assert.equal(record.state, 'ended')
    assert.equal(record.cause, 'quota')
    assert.match(record.remedy, /provider|replacement/)
    const messages = deathMessages(after, attemptId)
    assert.equal(messages.length, 1)
    assert.match(messages[0].body, /ended: quota/)
    assert.equal(after.missions.find((entry) => entry.id === 'M1').status, 'blocked')
    assert.match(after.missions.find((entry) => entry.id === 'M1').blockers[0], /worker-died/)
    assert.match(activityText(tower), /died: quota/)
    // The failing outcome write must not leave its own "ledger write failed"
    // trace: the fallback closed the record successfully.
    assert.doesNotMatch(activityText(tower), /attempt ledger write failed/)
  } finally {
    removeTemp(root)
  }
})

test('a divergent at is rejected: the alias must equal endedAt', async () => {
  const { root, repo, tower } = await planned('dsh-tower-death-at-', ['Alias death'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    await recordDeath(tower, { attemptId: started.attemptId, cause: 'crash', detail: 'gone' })
    const state = await tower.load()
    const attempt = attemptOf(state, started.attemptId)
    assert.equal(attempt.at, attempt.endedAt, 'the writer keeps the alias equal')
    attempt.at = attempt.endedAt + 1
    assert.throws(
      () => assertStateSemantics(state, tower.paths.state),
      /has at !== endedAt/,
      'semantics must refuse an alias that drifted from the ending time',
    )
  } finally {
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('reaping a stalled reservation blocks an active mission like any timeout death', async () => {
  const { root, tower } = await planned('dsh-tower-death-reap-', ['Reaped reservation'])
  try {
    await tower.reserveRoster({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    // A reservation belongs to a mission the spawn already activated; the
    // `planned` helper leaves missions planned, so move it first.
    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      state.missions.find((entry) => entry.id === 'M1').status = 'active'
      await tower.writeState(state, held)
    })
    const result = await reapStalledReservations(tower, { now: Date.now() + 120_000 })
    assert.deepEqual(
      result.reaped.map((entry) => entry.name),
      ['worker-m1'],
      'a reservation with no child id past the grace window is reaped',
    )
    assert.deepEqual(result.attempts, [started.attemptId], 'the reap ends the started attempt')

    const state = await tower.load()
    const attempt = attemptOf(state, started.attemptId)
    assert.equal(attempt.state, 'ended')
    assert.equal(attempt.cause, 'timeout')
    assert.equal(attempt.remedy !== null && attempt.remedy !== undefined, true)
    assert.equal(
      state.missions.find((entry) => entry.id === 'M1').status,
      'blocked',
      'timeout is an unexpected cause: the active mission must be blocked in the same write',
    )
    assert.match(activityText(tower), /M1 blocked: worker-died/)
  } finally {
    __testResetComponentRegistry()
    removeTemp(root)
  }
})

test('tower_inspect projects attempt history and doctor warns about unrecovered death', async () => {
  const { root, repo, tower } = await planned('dsh-tower-death-inspect-', ['Inspect death'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    await recordDeath(tower, {
      attemptId: started.attemptId,
      cause: 'provider',
      detail: 'provider 503',
      partialOutputRef: 'outbox/worker-m1.log',
    })

    const { tools } = makeTools()
    const detail = await call(tools, 'tower_inspect', { view: 'status', repoRoot: repo, missionId: 'M1' })
    assert.ok(Array.isArray(detail.detail.attempts), 'mission detail must carry the attempt history')
    assert.equal(detail.detail.attempts.length, 1)
    const projected = detail.detail.attempts[0]
    assert.equal(projected.attemptId, started.attemptId)
    assert.equal(projected.cause, 'provider')
    assert.equal(projected.resumable, true)
    assert.equal(typeof projected.remedy, 'string')
    assert.equal(projected.partialOutputRef, 'outbox/worker-m1.log')

    const doctor = await call(tools, 'tower_inspect', { view: 'doctor', repoRoot: repo })
    const recovery = doctor.checks.find((check) => check.id === 'dead-attempts-recovery')
    assert.ok(recovery, 'doctor must report the dead-without-recovery check')
    assert.equal(recovery.status, 'warn')
    assert.match(recovery.detail, /worker-m1 on M1: provider/)
    assert.match(recovery.action, /tower_spawn/)
  } finally {
    __testResetComponentRegistry()
    removeTemp(root)
  }
})
