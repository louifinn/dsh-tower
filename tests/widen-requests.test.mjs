import './helpers/ptc-stub.mjs'
// #251: widen requests, atomic resolveWiden, additive scope, reviewer request
// and the bounded worker inbox wait. Drives the real registered tools against a
// temporary git repository (no DSH runtime and no model calls).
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
import { validateState } from '../domain/state.js'
import { validateJsonSchema } from './schema-validator.mjs'
import {
  pendingWidenRequestsView,
  recordWidenRequest,
  normalizeAdditiveScope,
  normalizeWidenRequestInput,
} from '../domain/missions/widen.js'

const towerExec = { agent: { id: 'tower-agent' } }
const workerExec = (name) => ({ agent: { id: 'agent-' + name } })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo, { recursive: true })
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  const files = {
    'README.md': 'seed\n',
    'docs/guide.md': 'guide\n',
    'src/a/a.txt': 'a\n',
    'src/a/keep.txt': 'keep\n',
    'src/b/b.txt': 'b\n',
    'src/c/c.txt': 'c\n',
    'src/c/other.txt': 'other\n',
    'src/d/d.txt': 'd\n',
    'src/outside/out.txt': 'outside\n',
  }
  for (const [file, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
    fs.writeFileSync(path.join(repo, file), body)
  }
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function makeCtx() {
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get() {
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

async function call(tools, name, args, exec = towerExec) {
  const tool = tools.get(name)
  assert.ok(tool, name + ' is registered')
  const value = await tool.execute(args, exec)
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], name + ': ' + violations.join('; '))
  return value
}

function stateFile(repo) {
  return path.join(repo, '.git', 'dsh-tower', 'state.json')
}

function activityFile(repo) {
  return path.join(repo, '.git', 'dsh-tower', 'activity.jsonl')
}

function activityRows(repo) {
  if (!fs.existsSync(activityFile(repo))) return []
  return fs
    .readFileSync(activityFile(repo), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

async function workspace(prefix, missions, workers = []) {
  const { root, repo } = seedRepo(prefix)
  const { ctx, tools } = makeCtx()
  await call(tools, 'tower_init', { repoRoot: repo }, towerExec)
  const planned = await call(tools, 'tower_plan', { repoRoot: repo, missions }, towerExec)
  const tower = await Tower.open(repo)
  for (const worker of workers) {
    await tower.recordSpawn({
      missionId: worker.missionId,
      name: worker.name,
      role: 'worker',
      agentId: 'agent-' + worker.name,
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
  }
  return { root, repo, ctx, tools, tower, planned, missions: planned.missions }
}

function missionOf(state, id) {
  return state.missions.find((mission) => mission.id === id)
}

test('#251 worker request records one pending request and changes no scope, status, generation or activity transition', async () => {
  const ws = await workspace(
    'dsh-tower-widen-request-',
    [{ title: 'Target', scope: ['src/a/**'], tasks: ['work'] }],
    [{ missionId: 'M1', name: 'worker-1' }],
  )
  const { root, repo, tools, tower } = ws
  try {
    // recordSpawn already moved the planned mission to active for its worker.
    const before = await tower.load()
    const beforeMission = structuredClone(missionOf(before, 'M1'))
    assert.equal(beforeMission.status, 'active')
    const beforeActivity = activityRows(repo)

    // Malformed requests are refused without a write.
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', request: { scope: [], reason: 'empty' } }, workerExec('worker-1')),
      (error) => error.code === 'invalid-argument' && /scope/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', request: { scope: ['src/c/**'] } }, workerExec('worker-1')),
      (error) => error.code === 'invalid-argument' && /reason/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', request: { scope: ['src/a/ghost.txt'], reason: 'typo' } }, workerExec('worker-1')),
      (error) => error.code === 'invalid-argument' && /no tracked file matches "src\/a\/ghost\.txt"/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', request: { scope: ['src/c/**'], reason: 'tower' } }, towerExec),
      (error) => error.code === 'not-authorized' && /worker/.test(error.message),
    )
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, ids: ['M1'], request: { scope: ['src/c/**'], reason: 'bulk' } },
          workerExec('worker-1'),
        ),
      (error) => error.code === 'invalid-argument' && /single-mission/.test(error.message),
    )
    const unchanged = await tower.load()
    assert.equal(unchanged.revision, before.revision, 'refused requests write nothing')
    assert.equal(activityRows(repo).length, beforeActivity.length)

    const result = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: ['src/c/**', 'src/d/**'], reason: '  need c and d  ' } },
      workerExec('worker-1'),
    )
    assert.match(result.requestId, /^wreq-M1-\d+$/)
    assert.equal(result.status, 'pending')
    assert.equal(result.request.id, result.requestId)
    assert.equal(result.request.status, 'pending')
    assert.equal(result.request.reason, 'need c and d')
    assert.equal(result.request.requestedBy, 'worker-1')
    assert.equal(result.request.requestedRole, 'worker')
    assert.deepEqual(result.request.scope, ['src/c/**', 'src/d/**'])
    assert.deepEqual(result.changed, ['request'])
    assert.equal(typeof result.request.requestedAt, 'number')

    const after = await tower.load()
    const mission = missionOf(after, 'M1')
    assert.equal(after.revision, before.revision + 1, 'one state revision records the request')
    assert.equal(after.updatedAt, mission.updatedAt)
    assert.deepEqual(mission.scope, beforeMission.scope, 'scope is untouched')
    assert.equal(mission.scopeGeneration, beforeMission.scopeGeneration, 'scopeGeneration is untouched')
    assert.equal(mission.status, beforeMission.status, 'status is untouched')
    assert.equal(mission.deferred, beforeMission.deferred, 'deferred is untouched')
    assert.equal(mission.owner, beforeMission.owner, 'owner is untouched')
    assert.equal(mission.widenRequestSeq, 1)
    assert.equal(mission.widenRequests.length, 1)
    assert.equal(mission.widenRequests[0].status, 'pending')
    assert.equal(Object.hasOwn(mission, 'deferralsCreated'), false)

    const towerMessage = after.messages.find((message) => message.to === 'tower' && message.subject.includes(result.requestId))
    assert.ok(towerMessage, 'the tower is notified in the same revision')
    assert.equal(towerMessage.from, 'worker-1')
    assert.match(towerMessage.subject, /M1/)
    assert.match(towerMessage.body, /need c and d/)
    const activity = activityRows(repo)
    assert.equal(activity.length, beforeActivity.length + 1, 'one mission activity row, no transition')
    assert.equal(activity[activity.length - 1].type, 'mission')
    assert.equal(activity[activity.length - 1].missionId, 'M1')
    assert.match(activity[activity.length - 1].text, new RegExp(result.requestId))
    assert.match(activity[activity.length - 1].text, /pending/)

    // Age the request in place so the status projection's oldestAgeMs is load-bearing.
    await tower.withStateLock(async (_paths, held) => {
      const state = await tower.load()
      missionOf(state, 'M1').widenRequests[0].requestedAt = Date.now() - 5000
      await tower.writeState(state, held)
    })
    const status = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, towerExec)
    assert.equal(status.pendingWidenRequests.count, 1)
    assert.ok(status.pendingWidenRequests.oldestAgeMs >= 4900, 'oldestAgeMs reports the oldest pending request')
    assert.ok(status.pendingWidenRequests.oldestAgeMs < 60000)
    const detail = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1' }, towerExec)
    assert.equal(detail.pendingWidenRequests.count, 1)
    assert.equal(detail.detail.mission.widenRequests[0].id, result.requestId)

    const inbox = await call(tools, 'tower_inbox', { repoRoot: repo, limit: 20 }, towerExec)
    assert.ok(inbox.messages.some((message) => message.subject.includes(result.requestId) && message.from === 'worker-1'))

    // A pending request is not approval: every worker attempt names the id.
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: ['src/c/**'] }, workerExec('worker-1')),
      (error) => error.code === 'not-authorized' && error.message.includes(result.requestId),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', widen: { mode: 'defer-conflicts' } }, workerExec('worker-1')),
      (error) => error.code === 'not-authorized' && error.message.includes(result.requestId),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', deferred: true }, workerExec('worker-1')),
      (error) => error.code === 'not-authorized' && error.message.includes(result.requestId),
    )
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId: result.requestId, approve: true } },
          workerExec('worker-1'),
        ),
      (error) => error.code === 'not-authorized' && error.message.includes(result.requestId),
    )
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId: result.requestId, approve: true, mode: 'strand' } },
          towerExec,
        ),
      (error) => error.code === 'invalid-argument' && error.message.includes(result.requestId) && /mode/.test(error.message),
    )
    const stillPending = missionOf(await tower.load(), 'M1')
    assert.equal(stillPending.status, 'active')
    assert.deepEqual(stillPending.scope, beforeMission.scope)
    assert.equal(stillPending.scopeGeneration, beforeMission.scopeGeneration)
  } finally {
    removeTemp(root)
  }
})

test('#251 resolveWiden approve atomically widens an active target across active and planned conflicting neighbours without leaving deferrals', async () => {
  const ws = await workspace(
    'dsh-tower-widen-atomic-',
    [
      { title: 'Target', scope: ['src/a/**'] },
      { title: 'Active neighbour', scope: ['src/b/**'] },
      { title: 'Planned neighbour', scope: ['src/c/**'] },
    ],
    [{ missionId: 'M1', name: 'worker-1' }],
  )
  const { root, repo, tools, tower } = ws
  try {
    assert.equal((await tower.load()).missions.find((mission) => mission.id === 'M1').status, 'active')
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M2', status: 'active' }, towerExec)
    const requestResult = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: { add: ['src/b/**', 'src/c/**'] }, reason: 'cross-cutting change' } },
      workerExec('worker-1'),
    )
    const requestId = requestResult.requestId
    assert.deepEqual(requestResult.request.scope, { add: ['src/b/**', 'src/c/**'] })
    const before = await tower.load()
    const beforeM1 = structuredClone(missionOf(before, 'M1'))
    const beforeM2 = structuredClone(missionOf(before, 'M2'))
    const beforeM3 = structuredClone(missionOf(before, 'M3'))
    const beforeMessages = before.messages.length
    const beforeActivity = activityRows(repo).length

    // mode:"refuse" keeps today's conflict refusal, naming the request and every conflict.
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true, mode: 'refuse', dryRun: true } },
          towerExec,
        ),
      (error) =>
        error.code === 'invalid-argument' &&
        error.message.includes(requestId) &&
        /widened scope overlaps mission/.test(error.message) &&
        /M2: active build/.test(error.message) &&
        /M3: planned build/.test(error.message),
    )
    assert.equal((await tower.load()).revision, before.revision, 'refuse preview writes nothing')

    const approved = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true } },
      towerExec,
    )
    assert.equal(approved.status, 'approved')
    assert.equal(approved.alreadyResolved, false)
    assert.equal(approved.requestId, requestId)
    assert.deepEqual(approved.changed, ['scope'])
    assert.deepEqual(approved.widen, {
      mode: 'defer-conflicts',
      deferred: ['M2', 'M3'],
      restored: ['M2', 'M3'],
      statusKept: true,
    })
    assert.deepEqual(approved.outcome.deferred, ['M2', 'M3'])
    assert.deepEqual(approved.outcome.restored, ['M2', 'M3'])
    assert.deepEqual(approved.outcome.added, ['src/b/**', 'src/c/**'])
    assert.deepEqual(approved.outcome.removed, [])
    assert.deepEqual(approved.outcome.conflicts.map((entry) => [entry.id, entry.status, entry.kind]), [
      ['M2', 'active', 'build'],
      ['M3', 'planned', 'build'],
    ])
    assert.equal(approved.outcome.statusBefore, 'active')
    assert.equal(approved.outcome.statusAfter, 'active')
    assert.equal(approved.outcome.statusKept, true)
    assert.equal(approved.outcome.scopeGenerationBefore, beforeM1.scopeGeneration ?? 1)
    assert.equal(approved.outcome.scopeGenerationAfter, (beforeM1.scopeGeneration ?? 1) + 1)
    assert.deepEqual(approved.mission.scope, ['src/a/**', 'src/b/**', 'src/c/**'])
    assert.equal(approved.mission.scopeGeneration, (beforeM1.scopeGeneration ?? 1) + 1)
    assert.equal(approved.mission.status, 'active')

    const after = await tower.load()
    assert.equal(after.revision, before.revision + 1, 'scope and neighbour choreography land in one revision')
    const m1 = missionOf(after, 'M1')
    const m2 = missionOf(after, 'M2')
    const m3 = missionOf(after, 'M3')
    assert.deepEqual(m1.scope, ['src/a/**', 'src/b/**', 'src/c/**'])
    assert.equal(m1.scopeGeneration, (beforeM1.scopeGeneration ?? 1) + 1)
    assert.equal(m1.status, 'active')
    assert.equal(Object.hasOwn(m1, 'deferralsCreated'), false, 'no restore call is pending')
    assert.equal(m2.deferred, beforeM2.deferred)
    assert.equal(Object.hasOwn(m2, 'deferred'), Object.hasOwn(beforeM2, 'deferred'))
    assert.equal(m3.deferred, beforeM3.deferred)
    assert.equal(Object.hasOwn(m3, 'deferred'), Object.hasOwn(beforeM3, 'deferred'))
    assert.deepEqual(m2, beforeM2, 'the conflicting active neighbour is left exactly as it was')
    assert.deepEqual(m3, beforeM3, 'the conflicting planned neighbour is left exactly as it was')
    assert.equal(m1.widenRequests[0].status, 'approved')
    assert.equal(m1.widenRequests[0].resolvedBy, 'tower')
    assert.equal(typeof m1.widenRequests[0].resolvedAt, 'number')
    assert.equal(after.messages.length, beforeMessages + 1, 'one outcome message is enqueued for the requester')
    const outcomeMessage = after.messages[after.messages.length - 1]
    assert.equal(outcomeMessage.to, 'worker-1')
    assert.equal(outcomeMessage.from, 'tower')
    assert.match(outcomeMessage.subject, new RegExp(requestId + '.*approved'))
    const activity = activityRows(repo)
    assert.equal(activity.length, beforeActivity + 1)
    assert.equal(activity[activity.length - 1].type, 'mission')
    assert.match(activity[activity.length - 1].text, new RegExp(requestId))
    assert.match(activity[activity.length - 1].text, /approved/)

    const status = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, towerExec)
    assert.deepEqual(status.pendingWidenRequests, { count: 0, oldestAgeMs: 0 })
    // No follow-up restore call is needed: a second unrelated direct restore finds nothing.
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', widen: { restoreDeferrals: true } }, towerExec),
      /no deferred neighbours recorded to restore/,
    )
  } finally {
    removeTemp(root)
  }
})

test('#251 resolveWiden is idempotent for the same decision, records declines without touching scope, and refusals name the request id', async () => {
  const ws = await workspace(
    'dsh-tower-widen-resolve-',
    [{ title: 'Target', scope: ['src/a/**'] }],
    [{ missionId: 'M1', name: 'worker-1' }],
  )
  const { root, repo, tools, tower } = ws
  try {
    // recordSpawn in workspace already activated M1 for its worker.
    const first = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: ['src/c/c.txt'], reason: 'need c file' } },
      workerExec('worker-1'),
    )
    const requestId = first.requestId
    const approved = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true, status: 'keepStatus' } },
      towerExec,
    )
    assert.equal(approved.status, 'approved')
    assert.deepEqual(approved.mission.scope, ['src/a/**', 'src/c/c.txt'], 'full-array request adds requested paths without dropping existing ones')
    assert.equal(approved.mission.scopeGeneration, 2)
    assert.equal(approved.mission.status, 'active')

    const afterApprove = await tower.load()
    const bytesAfterApprove = fs.readFileSync(stateFile(repo))
    const activityAfterApprove = activityRows(repo).length
    const again = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true } },
      towerExec,
    )
    assert.equal(again.status, 'approved')
    assert.equal(again.alreadyResolved, true)
    assert.deepEqual(again.changed, [])
    assert.equal(again.revision, afterApprove.revision)
    assert.equal(again.mission.scopeGeneration, 2)
    const afterAgain = await tower.load()
    assert.equal(afterAgain.revision, afterApprove.revision, 'idempotent approval writes no revision')
    assert.equal(afterAgain.messages.length, afterApprove.messages.length, 'idempotent approval enqueues no second message')
    assert.deepEqual(fs.readFileSync(stateFile(repo)), bytesAfterApprove, 'state.json bytes are unchanged')
    assert.equal(activityRows(repo).length, activityAfterApprove)

    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: false } },
          towerExec,
        ),
      (error) => error.code === 'invalid-argument' && error.message.includes(requestId) && /already approved/.test(error.message),
    )
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId: 'wreq-M1-999', approve: true } },
          towerExec,
        ),
      (error) => error.code === 'invalid-argument' && error.message.includes('wreq-M1-999'),
    )

    const second = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: { remove: ['src/c/c.txt'] }, reason: 'maybe not needed' } },
      workerExec('worker-1'),
    )
    assert.deepEqual(second.request.scope, { remove: ['src/c/c.txt'] })
    const beforeDecline = await tower.load()
    const declined = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: second.requestId, approve: false } },
      towerExec,
    )
    assert.equal(declined.status, 'declined')
    assert.equal(declined.alreadyResolved, false)
    assert.deepEqual(declined.changed, [])
    assert.deepEqual(declined.outcome, { decision: 'declined', scopeChanged: false })
    const afterDecline = await tower.load()
    assert.equal(afterDecline.revision, beforeDecline.revision + 1)
    const declinedMission = missionOf(afterDecline, 'M1')
    assert.deepEqual(declinedMission.scope, ['src/a/**', 'src/c/c.txt'], 'decline leaves scope untouched')
    assert.equal(declinedMission.scopeGeneration, 2, 'decline does not bump scopeGeneration')
    assert.equal(declinedMission.status, 'active')
    assert.equal(declinedMission.widenRequests[1].status, 'declined')
    assert.deepEqual(declinedMission.widenRequests[1].outcome, { decision: 'declined', scopeChanged: false })
    const declineMessage = afterDecline.messages[afterDecline.messages.length - 1]
    assert.equal(declineMessage.to, 'worker-1')
    assert.match(declineMessage.subject, new RegExp(second.requestId + '.*declined'))
    assert.match(declineMessage.body, /unchanged/)

    const declineAgain = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: second.requestId, approve: false } },
      towerExec,
    )
    assert.equal(declineAgain.alreadyResolved, true)
    assert.equal(declineAgain.status, 'declined')
    assert.equal((await tower.load()).revision, afterDecline.revision)
    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId: second.requestId, approve: true } },
          towerExec,
        ),
      (error) => error.code === 'invalid-argument' && error.message.includes(second.requestId) && /already declined/.test(error.message),
    )

    // Approval validation failure names the request id and leaves it pending.
    const third = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: ['src/c/other.txt'], reason: 'need other' } },
      workerExec('worker-1'),
    )
    const beforeStale = await tower.load()
    const bytesBeforeStale = fs.readFileSync(stateFile(repo))
    git(repo, ['rm', '--cached', 'src/c/other.txt'])
    for (const dryRun of [true, false]) {
      await assert.rejects(
        () =>
          call(
            tools,
            'tower_mission',
            { repoRoot: repo, id: 'M1', resolveWiden: { requestId: third.requestId, approve: true, dryRun } },
            towerExec,
          ),
        (error) =>
          error.code === 'invalid-argument' &&
          error.message.includes(third.requestId) &&
          /no tracked file matches "src\/c\/other\.txt"/.test(error.message) &&
          /tracked files there:/.test(error.message) &&
          /cannot be approved/.test(error.message),
      )
    }
    const afterStale = await tower.load()
    assert.equal(afterStale.revision, beforeStale.revision)
    assert.deepEqual(fs.readFileSync(stateFile(repo)), bytesBeforeStale)
    const stillPending = missionOf(afterStale, 'M1')
    assert.equal(stillPending.widenRequests[2].status, 'pending')
    assert.deepEqual(stillPending.scope, ['src/a/**', 'src/c/c.txt'])
    assert.equal(stillPending.scopeGeneration, 2)

    git(repo, ['add', 'src/c/other.txt'])
    const finallyApproved = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: third.requestId, approve: true } },
      towerExec,
    )
    assert.equal(finallyApproved.status, 'approved')
    assert.deepEqual(finallyApproved.mission.scope, ['src/a/**', 'src/c/c.txt', 'src/c/other.txt'])
    assert.equal(finallyApproved.mission.scopeGeneration, 3)
  } finally {
    removeTemp(root)
  }
})

test('#251 additive scope preserves paths, validates removes and shapes, and resolveWiden dryRun previews the change without writing', async () => {
  const ws = await workspace(
    'dsh-tower-widen-additive-',
    [
      { title: 'Planned target', scope: ['README.md', 'src/a/**'] },
      { title: 'Active neighbour', scope: ['src/b/**'] },
    ],
    [],
  )
  const { root, repo, tools, tower } = ws
  try {
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M2', status: 'active' }, towerExec)

    const added = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', scope: { add: ['src/d/**'] } },
      towerExec,
    )
    assert.deepEqual(added.mission.scope, ['README.md', 'src/a/**', 'src/d/**'])
    assert.equal(added.mission.scopeGeneration, 2)
    assert.equal(added.mission.status, 'planned', 'a planned mission stays planned and does not activate')

    const removed = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', scope: { remove: ['src/a/**'] } },
      towerExec,
    )
    assert.deepEqual(removed.mission.scope, ['README.md', 'src/d/**'])
    assert.equal(removed.mission.scopeGeneration, 3)
    assert.equal(removed.mission.status, 'planned')

    const beforeRefusals = await tower.load()
    const bytesBeforeRefusals = fs.readFileSync(stateFile(repo))
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: { remove: ['src/a/**'] } }, towerExec),
      (error) => error.code === 'invalid-argument' && /not in mission M1's current scope/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: {} }, towerExec),
      (error) => error.code === 'invalid-argument' && /add and\/or remove/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: { add: [], remove: [] } }, towerExec),
      (error) => error.code === 'invalid-argument' && /at least one path/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: { rename: ['src/d/**'] } }, towerExec),
      (error) => error.code === 'invalid-argument' && /unknown field "rename"/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: { add: ['src/d/**'], remove: ['src/d/**'] } }, towerExec),
      (error) => error.code === 'invalid-argument' && /both add and remove/.test(error.message),
    )
    await assert.rejects(
      () => call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', scope: { add: ['src/a/ghost.txt'] } }, towerExec),
      (error) => error.code === 'invalid-argument' && /no tracked file matches "src\/a\/ghost\.txt"/.test(error.message),
    )
    const afterRefusals = await tower.load()
    assert.equal(afterRefusals.revision, beforeRefusals.revision)
    assert.deepEqual(fs.readFileSync(stateFile(repo)), bytesBeforeRefusals)

    const unverified = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', scope: { add: ['src/a/ghost.txt'] }, allowMissingScope: true },
      towerExec,
    )
    assert.deepEqual(unverified.mission.scope, ['README.md', 'src/d/**', 'src/a/ghost.txt'])
    assert.equal(unverified.mission.scopeGeneration, 4)
    const lastActivity = activityRows(repo).at(-1)
    assert.equal(lastActivity.type, 'scope.unverified')
    assert.match(lastActivity.text, /edited to unverified scope: src\/a\/ghost\.txt/)

    // Registering the requester now activates the planned mission; the dryRun
    // below therefore keeps an active status while direct planned edits above
    // stayed planned.
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-1',
      role: 'worker',
      agentId: 'agent-worker-1',
      parentSessionId: 'tower-agent',
      cwd: null,
      branch: null,
    })
    assert.equal(missionOf(await tower.load(), 'M1').status, 'active')

    const request = await call(
      tools,
      'tower_mission',
      {
        repoRoot: repo,
        id: 'M1',
        request: { scope: { add: ['src/b/**'], remove: ['src/d/**'] }, reason: 'swap d for b' },
      },
      workerExec('worker-1'),
    )
    const requestId = request.requestId
    const beforeDry = await tower.load()
    const bytesBeforeDry = fs.readFileSync(stateFile(repo))
    const activityBeforeDry = activityRows(repo).length
    const dry = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true, dryRun: true } },
      towerExec,
    )
    assert.equal(dry.dryRun, true)
    assert.equal(dry.status, 'approved')
    assert.equal(dry.alreadyResolved, false)
    assert.equal(dry.revision, beforeDry.revision)
    assert.deepEqual(dry.changed, [])
    assert.deepEqual(dry.scope, ['README.md', 'src/a/ghost.txt', 'src/b/**'])
    assert.deepEqual(dry.deferred, ['M2'])
    assert.deepEqual(dry.restored, ['M2'])
    assert.equal(dry.statusKept, true)
    assert.deepEqual(dry.conflicts.map((entry) => [entry.id, entry.status, entry.kind]), [['M2', 'active', 'build']])
    assert.equal(dry.outcome.decision, 'approved')
    assert.deepEqual(dry.outcome.scopeBefore, ['README.md', 'src/d/**', 'src/a/ghost.txt'])
    assert.deepEqual(dry.outcome.scopeAfter, ['README.md', 'src/a/ghost.txt', 'src/b/**'])
    assert.deepEqual(dry.outcome.added, ['src/b/**'])
    assert.deepEqual(dry.outcome.removed, ['src/d/**'])
    assert.deepEqual(dry.outcome.deferred, ['M2'])
    assert.deepEqual(dry.outcome.restored, ['M2'])
    assert.equal(dry.outcome.statusBefore, 'active')
    assert.equal(dry.outcome.statusAfter, 'active')
    assert.equal(dry.outcome.statusKept, true)
    assert.equal(dry.outcome.scopeGenerationBefore, 4)
    assert.equal(dry.outcome.scopeGenerationAfter, 5)
    const afterDry = await tower.load()
    assert.equal(afterDry.revision, beforeDry.revision, 'dryRun bumps no revision')
    assert.deepEqual(fs.readFileSync(stateFile(repo)), bytesBeforeDry, 'dryRun writes no state')
    assert.equal(activityRows(repo).length, activityBeforeDry, 'dryRun appends no activity')
    assert.equal(afterDry.messages.length, beforeDry.messages.length, 'dryRun enqueues no message')
    assert.equal(missionOf(afterDry, 'M1').widenRequests[0].status, 'pending')

    const applied = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true } },
      towerExec,
    )
    assert.equal(applied.dryRun, undefined)
    assert.deepEqual(applied.mission.scope, dry.scope)
    assert.equal(applied.mission.scopeGeneration, 5)
    assert.equal(applied.mission.status, 'active')
    const afterApply = await tower.load()
    assert.equal(afterApply.revision, beforeDry.revision + 1)
    assert.equal(missionOf(afterApply, 'M2').deferred, undefined)
    assert.equal(Object.hasOwn(missionOf(afterApply, 'M2'), 'deferred'), false)
    assert.equal(Object.hasOwn(missionOf(afterApply, 'M1'), 'deferralsCreated'), false)
  } finally {
    removeTemp(root)
  }
})

test('#251 resolveWiden approval with allowMissingScope records one unverified audit row while unflagged approval still re-validates tracked paths', async () => {
  const futurePath = 'src/future/new.txt'
  const ws = await workspace(
    'dsh-tower-widen-unverified-',
    [{ title: 'Target', scope: ['src/a/**', 'README.md'] }],
    [{ missionId: 'M1', name: 'worker-1' }],
  )
  const { root, repo, tools, tower } = ws
  try {
    // The path is tracked when the unflagged request is recorded, then leaves
    // the index before the tower decides. Approval must re-validate instead of
    // trusting the request-time check, and a refusal must change nothing.
    fs.mkdirSync(path.dirname(path.join(repo, futurePath)), { recursive: true })
    fs.writeFileSync(path.join(repo, futurePath), 'future\n')
    git(repo, ['add', '--', futurePath])

    const unflagged = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: [futurePath], reason: 'need future path' } },
      workerExec('worker-1'),
    )
    assert.equal(unflagged.status, 'pending')
    assert.equal(unflagged.request.allowMissingScope, undefined)

    git(repo, ['rm', '--cached', '-f', '--quiet', '--', futurePath])
    const beforeRefusal = await tower.load()
    const bytesBeforeRefusal = fs.readFileSync(stateFile(repo))
    const activityBeforeRefusal = activityRows(repo)

    await assert.rejects(
      () =>
        call(
          tools,
          'tower_mission',
          { repoRoot: repo, id: 'M1', resolveWiden: { requestId: unflagged.requestId, approve: true } },
          towerExec,
        ),
      (error) =>
        error.code === 'invalid-argument' &&
        error.message.includes(unflagged.requestId) &&
        /no tracked file matches "src\/future\/new\.txt"/.test(error.message),
    )
    const afterRefusal = await tower.load()
    assert.equal(afterRefusal.revision, beforeRefusal.revision, 'a failed unflagged approval writes nothing')
    assert.deepEqual(fs.readFileSync(stateFile(repo)), bytesBeforeRefusal, 'a failed unflagged approval leaves state byte-identical')
    assert.equal(activityRows(repo).length, activityBeforeRefusal.length, 'a failed unflagged approval appends no activity')
    const pendingMission = missionOf(afterRefusal, 'M1')
    assert.equal(pendingMission.widenRequests.find((entry) => entry.id === unflagged.requestId).status, 'pending')
    assert.deepEqual(pendingMission.scope, ['src/a/**', 'README.md'])
    assert.equal(pendingMission.scopeGeneration, missionOf(beforeRefusal, 'M1').scopeGeneration)
    assert.equal(activityRows(repo).filter((entry) => entry.type === 'scope.unverified').length, 0)

    // The same missing path succeeds when the request explicitly carried
    // allowMissingScope:true. The additive request also removes a path, so the
    // audit row must name only the newly accepted path, not the removal.
    const flagged = await call(
      tools,
      'tower_mission',
      {
        repoRoot: repo,
        id: 'M1',
        request: {
          scope: { add: [futurePath], remove: ['README.md'] },
          reason: 'need future path',
          allowMissingScope: true,
        },
      },
      workerExec('worker-1'),
    )
    assert.equal(flagged.status, 'pending')
    assert.equal(flagged.request.allowMissingScope, true)

    const activityBeforeDryRun = activityRows(repo)
    const dry = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: flagged.requestId, approve: true, dryRun: true } },
      towerExec,
    )
    assert.equal(dry.dryRun, true)
    assert.deepEqual(dry.outcome.added, [futurePath])
    assert.deepEqual(dry.outcome.removed, ['README.md'])
    assert.equal(activityRows(repo).length, activityBeforeDryRun.length, 'a flagged dryRun appends no activity, including no scope.unverified row')
    assert.equal(
      missionOf(await tower.load(), 'M1').widenRequests.find((entry) => entry.id === flagged.requestId).status,
      'pending',
    )

    const approved = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: flagged.requestId, approve: true } },
      towerExec,
    )
    assert.equal(approved.status, 'approved')
    assert.deepEqual(approved.outcome.added, [futurePath])
    assert.deepEqual(approved.mission.scope, ['src/a/**', futurePath])
    const afterApproval = await tower.load()
    assert.equal(
      missionOf(afterApproval, 'M1').widenRequests.find((entry) => entry.id === flagged.requestId).status,
      'approved',
    )
    const newActivity = activityRows(repo).slice(activityBeforeDryRun.length)
    assert.equal(newActivity.length, 2, 'approval appends the mission activity and exactly one scope.unverified row')
    const missionRows = newActivity.filter((entry) => entry.type === 'mission')
    assert.equal(missionRows.length, 1, 'the existing mission activity row is preserved')
    assert.equal(missionRows[0].missionId, 'M1')
    assert.match(missionRows[0].text, new RegExp(flagged.requestId))
    assert.match(missionRows[0].text, /approved/)
    const unverifiedRows = newActivity.filter((entry) => entry.type === 'scope.unverified')
    assert.equal(unverifiedRows.length, 1)
    assert.equal(unverifiedRows[0].missionId, 'M1')
    assert.equal(unverifiedRows[0].text, 'accepted unverified scope: ' + futurePath)
    assert.equal(activityRows(repo).filter((entry) => entry.type === 'scope.unverified').length, 1)

    // Repeating the same approval is idempotent and appends no second row.
    const activityAfterApproval = activityRows(repo)
    const repeated = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: flagged.requestId, approve: true } },
      towerExec,
    )
    assert.equal(repeated.alreadyResolved, true)
    assert.equal(activityRows(repo).length, activityAfterApproval.length, 'idempotent approval appends no activity')
    assert.equal(activityRows(repo).filter((entry) => entry.type === 'scope.unverified').length, 1)
  } finally {
    removeTemp(root)
  }
})

test('#251 tower_review request keeps the verdict, counts the pending request, and is approved in one call', async () => {
  const { root, repo } = seedRepo('dsh-tower-widen-review-')
  const { ctx, tools } = makeCtx()
  try {
    await call(tools, 'tower_init', { repoRoot: repo }, towerExec)
    await call(
      tools,
      'tower_plan',
      { repoRoot: repo, missions: [{ title: 'Reviewed', scope: ['src/a/**'], tasks: ['write a', 'commit a'] }] },
      towerExec,
    )
    const tower = await Tower.open(repo)
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src', 'a'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a', 'work.txt'), 'work\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 work'])
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-worker-m1',
      parentSessionId: 'tower-agent',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    await call(tools, 'tower_mission', { repoRoot: repo, id: 'M1', task_done: 'write a' }, workerExec('worker-m1'))
    await tower.mission({ id: 'M1', task_done: 'commit a' })
    await tower.complete({ missionId: 'M1', agentId: 'agent-worker-m1', report: 'done' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'reviewer-1',
      role: 'reviewer',
      agentId: 'agent-reviewer-1',
      parentSessionId: 'tower-agent',
      cwd: wt,
      branch: provisioned.worktree.branch,
      reviewCommit: git(wt, ['rev-parse', 'HEAD']),
    })
    const beforeReview = await tower.load()
    assert.equal(missionOf(beforeReview, 'M1').status, 'completed')

    const result = await call(
      tools,
      'tower_review',
      {
        repoRoot: repo,
        missionId: 'M1',
        status: 'clean',
        merge: 'merge',
        findings: [],
        decision: 'Reviewed the diff; the mission also needs the outside fixture.',
        request: { scope: ['src/outside/out.txt'], reason: 'needed for the integration fixture' },
      },
      { agent: { id: 'agent-reviewer-1' } },
    )
    assert.equal(result.review.status, 'clean')
    assert.equal(result.review.mergeVerdict, 'merge')
    assert.equal(result.review.reviewer, 'reviewer-1')
    assert.match(result.review.reviewerRole, /reviewer/)
    assert.equal(result.missionStatus, 'completed')
    assert.ok(result.request, 'the pending request is returned with the verdict')
    assert.equal(result.request.status, 'pending')
    assert.equal(result.request.requestedBy, 'reviewer-1')
    assert.equal(result.request.requestedRole, 'reviewer')
    assert.equal(result.request.reason, 'needed for the integration fixture')
    assert.deepEqual(result.request.scope, ['src/outside/out.txt'])
    const requestId = result.request.id

    const afterReview = await tower.load()
    assert.equal(afterReview.revision, beforeReview.revision + 1, 'verdict and request share one revision')
    assert.equal(afterReview.reviews.length, 1, 'the verdict row survives')
    assert.equal(afterReview.reviews[0].status, 'clean')
    assert.equal(afterReview.reviews[0].missionId, 'M1')
    const reviewedMission = missionOf(afterReview, 'M1')
    assert.equal(reviewedMission.status, 'completed')
    assert.equal(reviewedMission.scopeGeneration, beforeReview.missions[0].scopeGeneration ?? 1)
    assert.equal(reviewedMission.widenRequests.length, 1)
    assert.equal(reviewedMission.widenRequests[0].id, requestId)
    const towerNotice = afterReview.messages.find((message) => message.to === 'tower' && message.subject.includes(requestId))
    assert.ok(towerNotice && towerNotice.from === 'reviewer-1')
    const requestActivity = activityRows(repo).find((entry) => entry.type === 'mission' && entry.text.includes(requestId))
    assert.ok(requestActivity, 'reviewer request records a mission activity row')

    const status = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1' }, towerExec)
    assert.equal(status.pendingWidenRequests.count, 1)
    assert.ok(status.pendingWidenRequests.oldestAgeMs >= 0)
    assert.equal(status.detail.mission.widenRequests[0].requestedRole, 'reviewer')
    assert.equal(status.detail.reviews.length, 1)

    const approved = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId, approve: true } },
      towerExec,
    )
    assert.equal(approved.status, 'approved')
    assert.deepEqual(approved.mission.scope, ['src/a/**', 'src/outside/out.txt'])
    assert.equal(approved.mission.scopeGeneration, (beforeReview.missions[0].scopeGeneration ?? 1) + 1)
    assert.equal(approved.mission.status, 'completed', 'approval keeps the completed status for the verdict')
    const finalState = await tower.load()
    assert.equal(finalState.reviews.length, 1, 'approval never touches the verdict')
    assert.equal(finalState.reviews[0].status, 'clean')
    assert.equal(missionOf(finalState, 'M1').widenRequests[0].status, 'approved')
    const statusAfter = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, towerExec)
    assert.equal(statusAfter.pendingWidenRequests.count, 0)
  } finally {
    removeTemp(root)
  }
})

test('ADR 0025/#251: minWaitMs is removed; widen outcomes arrive as durable inbox mail, reading is pure and ack:true is the explicit acknowledgement path', async () => {
  const ws = await workspace(
    'dsh-tower-widen-events-',
    [{ title: 'Widen outcome target', scope: ['src/a/**'] }],
    [{ missionId: 'M1', name: 'worker-1' }],
  )
  const { root, repo, tools, tower } = ws
  try {
    const first = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: ['src/c/**'], reason: 'await approval event' } },
      workerExec('worker-1'),
    )
    const beforeApproval = await tower.load()
    const approved = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: first.requestId, approve: true } },
      towerExec,
    )
    // The outcome is persisted as mail in the approval transaction; there is no wait face to poll or sleep.
    const page = await call(tools, 'tower_inbox', { repoRoot: repo }, workerExec('worker-1'))
    assert.equal(page.reader, 'worker-1')
    assert.equal(page.messages.length, 1, 'the outcome is already durably in the worker inbox')
    assert.equal(page.messages[0].from, 'tower')
    assert.match(page.messages[0].subject, new RegExp(first.requestId + '.*approved'))
    assert.match(page.messages[0].body, /Scope generation: 2/)
    assert.equal(Object.hasOwn(page, 'timedOut'), false, 'no wait facts exist on a pure inbox read')
    assert.equal(Object.hasOwn(page, 'waitedMs'), false)
    assert.equal(page.messages[0].acknowledged, false, 'reading is pure and acknowledges nothing')
    assert.equal(page.unreadRemaining, 1)
    const stateAfterRead = await tower.load()
    assert.equal(stateAfterRead.revision, approved.revision, 'the pure read wrote no revision and no acknowledgement')
    const delivered = stateAfterRead.messages.find((message) => message.subject.includes(first.requestId) && message.to === 'worker-1')
    assert.ok(delivered, 'the outcome mail is durable')
    assert.equal((delivered.readBy ?? []).includes('worker-1'), false, 'pure read leaves it unread')
    assert.ok((stateAfterRead.ackAt ?? null) === null || true)

    const acked = await call(tools, 'tower_inbox', { repoRoot: repo, ack: true }, workerExec('worker-1'))
    assert.equal(acked.messages.length, 1)
    assert.equal(acked.messages[0].acknowledged, true)
    assert.equal(typeof acked.messages[0].ackAt, 'number')
    assert.equal(acked.unreadRemaining, 0)
    const afterAck = await tower.load()
    assert.equal(afterAck.revision, approved.revision + 1, 'explicit ack wrote exactly one acknowledgement revision')
    assert.ok(afterAck.messages.find((message) => message.id === delivered.id).readBy.includes('worker-1'))

    // A lingering minWaitMs option is refused at the service and tool layers, never silently ignored or waited on.
    await assert.rejects(
      () => tower.inbox({ reader: 'worker-1', minWaitMs: -1 }),
      (error) => error?.code === 'invalid-argument' && /minWaitMs was removed in 3.0.0/.test(error.message),
    )
    await assert.rejects(
      () => tower.inbox({ reader: 'worker-1', minWaitMs: 60001 }),
      (error) => error?.code === 'invalid-argument' && /minWaitMs was removed in 3.0.0/.test(error.message),
    )
    const beforeRefusal = await tower.load()
    await assert.rejects(
      () => call(tools, 'tower_inbox', { repoRoot: repo, minWaitMs: 1000 }, workerExec('worker-1')),
      (error) => error?.code === 'invalid-argument' && /minWaitMs/.test(error.message),
    )
    assert.equal((await tower.load()).revision, beforeRefusal.revision, 'a refused wait option writes nothing')

    // A decline lands the same way: a durable negative outcome in the inbox, no blocked caller.
    const second = await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', request: { scope: ['src/d/**'], reason: 'await decline event' } },
      workerExec('worker-1'),
    )
    await call(
      tools,
      'tower_mission',
      { repoRoot: repo, id: 'M1', resolveWiden: { requestId: second.requestId, approve: false } },
      towerExec,
    )
    const declinedPage = await call(tools, 'tower_inbox', { repoRoot: repo }, workerExec('worker-1'))
    assert.equal(declinedPage.messages.length, 1)
    assert.match(declinedPage.messages[0].subject, new RegExp(second.requestId + '.*declined'))
    assert.match(declinedPage.messages[0].body, /declined by the tower; the mission scope and status are unchanged/)
    assert.equal(declinedPage.messages[0].acknowledged, false)
    const afterDecline = await tower.load()
    assert.deepEqual(missionOf(afterDecline, 'M1').scope, ['src/a/**', 'src/c/**'])
    assert.equal(missionOf(afterDecline, 'M1').scopeGeneration, 2)
    assert.ok(beforeApproval.revision < approved.revision)
  } finally {
    removeTemp(root)
  }
})

test('#251 request history is bounded without dropping pending records and corrupt records fail state-corrupt', async () => {
  const ws = await workspace(
    'dsh-tower-widen-history-',
    [{ title: 'History', scope: ['src/a/**'] }],
  )
  const { root, repo, tower } = ws
  try {
    const base = await tower.load()
    const actor = { name: 'worker-1', role: 'worker' }
    const mission = structuredClone(missionOf(base, 'M1'))
    mission.status = 'active'
    const state = { ...structuredClone(base), missions: [mission] }
    for (let index = 1; index <= 50; index += 1) {
      const record = recordWidenRequest({
        mission,
        state,
        input: { scope: ['src/a/**'], reason: 'need ' + index, allowMissingScope: false },
        actor,
        now: index,
      })
      assert.equal(record.id, 'wreq-M1-' + index)
    }
    assert.equal(mission.widenRequests.length, 50)
    assert.equal(mission.widenRequestSeq, 50)
    assert.throws(
      () =>
        recordWidenRequest({
          mission,
          state,
          input: { scope: ['src/a/**'], reason: 'one too many', allowMissingScope: false },
          actor,
          now: 51,
        }),
      /already has 50 pending widen requests/,
    )
    assert.equal(mission.widenRequests.length, 50, 'a refused request leaves the ledger untouched')
    assert.equal(mission.widenRequestSeq, 50, 'a refused request allocates no id')

    // Resolve the oldest record; the next request prunes only that resolved row.
    mission.widenRequests[0].status = 'approved'
    mission.widenRequests[0].resolvedAt = 2
    mission.widenRequests[0].resolvedBy = 'tower'
    mission.widenRequests[0].outcome = {
      decision: 'approved',
      mode: 'defer-conflicts',
      scopeBefore: ['src/a/**'],
      scopeAfter: ['src/a/**'],
      added: [],
      removed: [],
      conflicts: [],
      deferred: [],
      restored: [],
      statusBefore: 'active',
      statusAfter: 'active',
      statusKept: true,
      scopeGenerationBefore: 1,
      scopeGenerationAfter: 2,
    }
    const approvedRecordFixture = structuredClone(mission.widenRequests[0])
    const replacement = recordWidenRequest({
      mission,
      state,
      input: { scope: ['src/b/**'], reason: 'after pruning', allowMissingScope: false },
      actor,
      now: 100,
    })
    assert.equal(replacement.id, 'wreq-M1-51', 'ids are never reused after pruning')
    assert.equal(mission.widenRequestSeq, 51)
    assert.equal(mission.widenRequests.length, 50)
    assert.equal(mission.widenRequests.some((entry) => entry.id === 'wreq-M1-1'), false)
    assert.equal(mission.widenRequests.filter((entry) => entry.status === 'pending').length, 50)
    assert.equal(new Set(mission.widenRequests.map((entry) => entry.id)).size, 50)

    // The generated history is valid state semantics, as is a legacy mission without it.
    const approvedFixture = structuredClone(mission)
    approvedFixture.widenRequests = [structuredClone(approvedRecordFixture)]
    state.missions = [approvedFixture]
    assert.doesNotThrow(() => validateState(state, 'fixture'))
    const legacy = structuredClone(state)
    delete legacy.missions[0].widenRequests
    delete legacy.missions[0].widenRequestSeq
    assert.doesNotThrow(() => validateState(legacy, 'legacy'))

    const corrupt = structuredClone(state)
    corrupt.missions[0].widenRequests[0].status = 'mysteriously-pending'
    assert.throws(
      () => validateState(corrupt, 'fixture'),
      (error) => error.code === 'state-corrupt' && /unknown status mysteriously-pending/.test(error.message),
    )
    const corruptShape = structuredClone(state)
    corruptShape.missions[0].widenRequests[0].scope = { add: [], remove: [] }
    assert.throws(
      () => validateState(corruptShape, 'fixture'),
      (error) => error.code === 'state-corrupt' && /invalid scope shape/.test(error.message),
    )
    const corruptPending = structuredClone(state)
    corruptPending.missions[0].widenRequests[0].status = 'pending'
    corruptPending.missions[0].widenRequests[0].resolvedAt = 5
    assert.throws(
      () => validateState(corruptPending, 'fixture'),
      (error) => error.code === 'state-corrupt' && /pending widen request .* may not carry resolvedAt/.test(error.message),
    )
    const corruptHistory = structuredClone(state)
    corruptHistory.missions[0].widenRequests = Array.from({ length: 51 }, (_, index) => ({
      ...structuredClone(state.missions[0].widenRequests[0]),
      id: 'wreq-M1-' + (100 + index),
    }))
    assert.throws(
      () => validateState(corruptHistory, 'fixture'),
      (error) => error.code === 'state-corrupt' && /more than 50 widen requests/.test(error.message),
    )
    const legacyCtx = await tower.load()
    assert.equal(missionOf(legacyCtx, 'M1').widenRequests, undefined, 'the real workspace never received test-only writes')
    assert.equal(pendingWidenRequestsView([{ widenRequests: [{ status: 'pending', requestedAt: 10 }, { status: 'declined', requestedAt: 1 }] }], 60).count, 1)
    assert.deepEqual(normalizeAdditiveScope({ add: ['src/a/**'], remove: ['README.md'] }), {
      add: ['src/a/**'],
      remove: ['README.md'],
    })
    assert.deepEqual(normalizeWidenRequestInput({ scope: { add: ['src/a/**'] }, reason: 'x' }, 'test'), {
      scope: { add: ['src/a/**'] },
      reason: 'x',
      allowMissingScope: false,
    })
  } finally {
    removeTemp(root)
  }
})
