import './helpers/ptc-stub.mjs'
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
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { Tower } from '../host/tower.js'
import { registerTowerTools } from './helpers/legacy-registry.mjs'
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
import { inboxView } from '../domain/collab/messages.js'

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
  withRepoRootCwd(tools)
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
    const results = {}
    for (const [index, cause] of causes.entries()) {
      const missionId = `M${index + 1}`
      const name = `worker-m${index + 1}`
      await spawnRow(tower, missionId, name, `agent-${index + 1}`)
      const started = await beginAttempt(tower, { missionId, rosterName: name })
      ids[cause] = started.attemptId
      const ended = await recordAttemptDeath(tower, { attemptId: started.attemptId, cause })
      results[cause] = ended
      assert.equal(ended.recorded, true)
    }

    const state = await tower.load()
    const log = activityText(tower)
    for (const [index, cause] of causes.entries()) {
      const mission = state.missions.find((entry) => entry.id === `M${index + 1}`)
      const row = state.roster.find((entry) => entry.name === `worker-m${index + 1}`)
      const name = `worker-m${index + 1}`
      const messages = deathMessages(state, ids[cause])
      if (['crash', 'timeout', 'quota', 'provider'].includes(cause)) {
        assert.equal(mission.status, 'blocked', `${cause} must not leave the mission active`)
        assert.match(mission.blockers[0], /^worker-died: /)
        assert.equal(row.state, 'failed')
        assert.equal(messages.length, 1, `${cause} still posts exactly one message`)
        assert.equal(messages[0].subject, `${name} died: ${cause}`, 'subject keeps the death template with the cause')
        assert.match(messages[0].body, new RegExp(`ended: ${cause}`))
        assert.match(log, new RegExp(`${name} died: ${cause}`), 'activity uses the same per-cause wording')
      } else if (cause === 'report') {
        // #333: the ordinary ending closes the attempt and settles the row, but
        // it is not a death and posts no notification.
        assert.equal(mission.status, 'active')
        assert.deepEqual(mission.blockers ?? [], [])
        assert.equal(row.state, 'inactive')
        assert.ok(results.report.message, 'ADR 0025: the ordinary ending emits its one subagent.settled notice')
        assert.equal(results.report.message.eventType, 'subagent.settled')
        assert.equal(results.report.message.from, 'tower-events')
        assert.match(results.report.message.subject, new RegExp(`^${name} settled: report$`))
        assert.equal(messages.length, 0, 'the ordinary ending is not a death message')
        assert.match(log, new RegExp(`${name} ended: report — attempt ${ids.report}`))
        assert.doesNotMatch(log, new RegExp(`${name} died: report`))
      } else if (cause === 'interrupted') {
        assert.equal(mission.status, 'active')
        assert.equal(row.state, 'interrupted')
        assert.equal(messages.length, 1, 'a deliberate interrupt is still one notification')
        assert.equal(messages[0].subject, `${name} interrupted`, 'an interrupt says interrupted, not died')
        assert.doesNotMatch(messages[0].subject, /died/)
        assert.match(messages[0].body, /ended: interrupted/)
        assert.match(log, new RegExp(`${name} interrupted — attempt ${ids.interrupted}`))
        assert.doesNotMatch(log, new RegExp(`${name} died: interrupted`))
      } else {
        // cancelled is a deliberate stop but not the ordinary ending: it keeps
        // the death template with its own cause.
        assert.equal(mission.status, 'active')
        assert.equal(row.state, 'failed')
        assert.equal(messages.length, 1, 'cancelled still posts exactly one message')
        assert.equal(messages[0].subject, `${name} died: cancelled`)
        assert.match(log, new RegExp(`${name} died: cancelled`))
      }
    }
    // Every ending produces exactly one automatic event + durable notice; the
    // four unexpected deaths also transition their mission to blocked.
    assert.equal(state.events.filter((event) => event.type === 'subagent.settled').length, 1)
    assert.equal(state.events.filter((event) => event.type === 'agent.died').length, 4)
    assert.equal(state.events.filter((event) => event.type === 'agent.inactive').length, 2)
    assert.equal(state.events.filter((event) => event.type === 'mission.blocked').length, 4)
    assert.equal(state.events.length, 11)
    assert.equal((state.messages ?? []).length, 11, 'one durable notice per event, no duplicates')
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

// #333: the ordinary ending is not a death. A child that reports back and
// leaves its roster row healthy and terminal still closes its attempt (the
// durable #265 record), but it posts no inbox message and does not move
// counts.pending. Only an abnormal ending needs the tower's attention.
test('ADR 0025/#333: a normal report ending on a healthy row emits one subagent.settled notice to the parent and stays pending until acked', async () => {
  const { root, tower } = await planned('dsh-tower-death-normal-report-', ['Normal report', 'Decision waiting'])
  try {
    // One real decision is already waiting in the store: the normal ending must
    // neither add a message nor change the pending count.
    await tower.reserveRoster({ missionId: 'M2', name: 'worker-m2', role: 'worker', parentSessionId: 'tower-agent' })
    await tower.recordMessage({ from: 'tower', to: 'worker-m2', subject: 'Choose the next step', body: 'this one needs a decision' })

    await tower.reserveRoster({ missionId: 'M1', name: 'worker-m1', role: 'worker', parentSessionId: 'tower-agent' })
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-m1', role: 'worker', agentId: 'child-1', parentSessionId: 'tower-agent' })
    const before = await tower.load()
    assert.equal((before.messages ?? []).length, 1, 'only the real decision message exists before the child finishes')

    await tower.recordSpawnOutcome({
      missionId: 'M1',
      name: 'worker-m1',
      state: 'inactive',
      detail: 'completed',
      attemptId: started.attemptId,
    })

    const state = await tower.load()
    const attempt = attemptOf(state, started.attemptId)
    assert.equal(attempt.state, 'ended', 'the ordinary ending is still a durable ledger record')
    assert.equal(attempt.cause, 'report')
    assert.equal(typeof attempt.at, 'number', 'the record keeps the fixed #265 ending shape')
    assert.equal(attempt.resumable, false)
    assert.equal(state.roster.find((entry) => entry.name === 'worker-m1').state, 'inactive')

    const later = deathMessages(state, started.attemptId)
    assert.equal(later.length, 0, 'an ordinary ending is not an agent-died message')
    assert.equal((state.messages ?? []).length, 2, 'the real decision plus one automatic settlement notice')
    const settlement = state.messages.find((message) => message.from === 'tower-events')
    assert.equal(settlement.eventType, 'subagent.settled')
    assert.equal(settlement.to, 'tower', 'the parent recorded on the roster row receives the settlement')
    assert.match(settlement.subject, /^worker-m1 settled: report$/)
    assert.equal(/died: report/.test(String(settlement.subject)), false)
    assert.doesNotMatch(activityText(tower), /died: report/, 'the ordinary ending is never called a death')

    const view = await tower.inbox({ reader: 'tower' })
    assert.deepEqual(view.counts, { pending: 2, deadLetter: 0, total: 2, ackable: 1, acknowledged: 0 }, 'the unread settlement notice is durable and pending until acknowledged')
    assert.equal(view.messages.length, 1, 'the pure read shows the new settlement notice without acknowledging it')
    assert.equal(view.messages[0].acknowledged, false)
    assert.equal((await tower.inbox({ reader: 'tower', ack: true })).messages[0].acknowledged, true, 'explicit ack settles it')
  } finally {
    removeTemp(root)
  }
})

// #333: only a report that leaves the roster row healthy and terminal is
// ordinary. A report ending on a dead row is abnormal: it keeps the one
// cause-specific notification and still counts as pending.
test('#333: a report ending on a non-inactive row still posts one message and stays pending', async () => {
  const { root, tower } = await planned('dsh-tower-death-report-abnormal-', ['Unhealthy report'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    await tower.markMissing(['agent-1'])
    const ended = await recordAttemptDeath(tower, {
      attemptId: started.attemptId,
      cause: 'report',
      detail: 'reported back but its row was already missing',
    })
    assert.equal(ended.recorded, true)
    assert.ok(ended.message, 'a report on a non-inactive row is still a notification')
    assert.equal(ended.message.kind, 'agent-died')
    assert.equal(ended.message.cause, 'report')
    assert.equal(ended.message.subject, 'worker-m1 ended: report')

    const state = await tower.load()
    assert.equal(state.roster.find((entry) => entry.name === 'worker-m1').state, 'missing')
    assert.equal(state.missions.find((entry) => entry.id === 'M1').status, 'active', 'report never blocks the mission')
    assert.deepEqual(deathMessages(state, started.attemptId).map((message) => message.subject), ['worker-m1 ended: report'])
    assert.match(activityText(tower), /worker-m1 ended: report — attempt/)
    assert.doesNotMatch(activityText(tower), /died: report/)

    const view = inboxView(structuredClone(state.messages), { reader: 'observer' }, Date.now(), { roster: state.roster })
    // markMissing already emitted one agent.died notice for the roster transition;
    // the abnormal report ending is a second automatic event + notice.
    assert.equal(state.events.filter((event) => event.type === 'agent.died').length, 2)
    assert.deepEqual(view.payload.counts, { pending: 2, deadLetter: 0, total: 2, ackable: 0, acknowledged: 0 }, 'both the missing-row death and the abnormal report still ask')
  } finally {
    removeTemp(root)
  }
})

// R323 F257-1: an abnormal report ending (a report that left its roster row
// missing) is a real structured notification and must stay pending after a
// replacement retires that row. Settlement is derived from what the message is,
// never from the later replacement's timing.
test('#333: an abnormal report notification stays pending after a replacement retires its row', async () => {
  const { root, tower } = await planned('dsh-tower-death-report-replaced-', ['Abnormal report then replacement'])
  try {
    await spawnRow(tower, 'M1', 'worker-m1', 'agent-1')
    const started = await beginAttempt(tower, { missionId: 'M1', rosterName: 'worker-m1' })
    await tower.markMissing(['agent-1'])
    const ended = await recordAttemptDeath(tower, {
      attemptId: started.attemptId,
      cause: 'report',
      detail: 'reported back but its row was already missing',
    })
    assert.equal(ended.recorded, true)
    assert.ok(ended.message, 'a report on a missing row is abnormal and still posts one notification')
    assert.equal(ended.message.kind, 'agent-died')
    assert.equal(ended.message.cause, 'report')
    assert.equal(ended.message.subject, 'worker-m1 ended: report')

    // Advance past the report's timestamp so the replacement's outcomeAt is
    // strictly later: that is the timing the false settlement rule relied on.
    while (Date.now() <= ended.message.at) await new Promise((resolve) => setTimeout(resolve, 1))
    await spawnRow(tower, 'M1', 'worker-m2', 'agent-2')

    const state = await tower.load()
    const row = state.roster.find((entry) => entry.name === 'worker-m1')
    assert.equal(row.state, 'retired', 'the replacement retires the old row')
    assert.match(String(row.outcome), /^replaced by worker-m2\b/)
    assert.ok(row.outcomeAt > ended.message.at, 'the replacement happened after the report was written')
    assert.equal(deathMessages(state, started.attemptId).length, 1, 'the notification is neither rewritten nor removed')

    const before = inboxView(structuredClone(state.messages), { reader: 'observer' }, Date.now(), { roster: state.roster })
    assert.deepEqual(
      before.payload.counts,
      { pending: 2, deadLetter: 0, total: 2, ackable: 0, acknowledged: 0 },
      'the still-unread missing-row death and abnormal report keep counting after the replacement',
    )

    const pureRead = await tower.inbox({ reader: 'tower' })
    assert.equal(pureRead.messages.some((message) => message.id === ended.message.id), true, 'the tower sees the abnormal report')
    assert.equal(pureRead.messages[0].id, ended.message.id, 'the newest notice is the abnormal report')
    assert.equal(pureRead.messages.every((message) => message.ackAt === null && !message.acknowledged), true, 'a pure read acknowledges nothing')
    assert.equal(pureRead.counts.pending, 2, 'both notices still pending after a pure read')
    const read = await tower.inbox({ reader: 'tower', ack: true })
    assert.equal(read.messages.length, 2, 'explicit ack returns the acknowledged unread page')
    assert.equal(read.messages[0].id, ended.message.id)
    assert.equal(read.messages.every((message) => typeof message.ackAt === 'number' && message.acknowledged), true, 'explicit ack acknowledges the notifications')
    assert.equal(read.counts.pending, 0, 'acknowledgement, not replacement timing, settles them')

    const after = await tower.load()
    const settled = inboxView(after.messages, { reader: 'observer' }, Date.now(), { roster: after.roster })
    assert.equal(settled.payload.counts.pending, 0, 'once acknowledged the report is no longer pending')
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
    assert.match(recovery.action, /tower\.agent\.spawn\(\{ missionId, role: "worker" \}\) inside tower_script/)
    assert.doesNotMatch(recovery.action, /\btower_spawn\b|\btower_mission\b/, 'the recovery row names only callable 3.0 facade paths')
  } finally {
    __testResetComponentRegistry()
    removeTemp(root)
  }
})
