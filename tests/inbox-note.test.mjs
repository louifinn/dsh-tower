import './helpers/ptc-stub.mjs'
// #280: the child inbox note (docs/adr/0015-child-inbox-note.md).
//
// Proves the note appears on a child's next successful result, disappears after
// a real `tower_inbox` read, never reaches a tower caller, never rides on a
// refusal or a non-object result, stays inside its byte budget with three unread
// messages, and marks a broadcast. Run with: node --test tests/inbox-note.test.mjs
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { removeTemp } from './helpers/cleanup.mjs'

// index.js reads the mode store at import time; isolate it before the imports.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-inbox-note-'))
process.env.DSH_HOME = home
test.after(() => removeTemp(home))

const { registerTowerTools } = await import('./helpers/legacy-registry.mjs')
const { openTower } = await import('../host/tool-runtime.js')
const { inboxNoteFor, inboxNoteTool, recordInboxCall } = await import('../host/tool-inbox.js')
const { SCHEMAS, inboxNoteSchema } = await import('../domain/contracts/outputs.js')
const { validateJsonSchema } = await import('./schema-validator.mjs')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-inbox-note-repo-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

/** The define()-path mock context (no exposure gate, as in tool-schemas). */
function makeToolCtx() {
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
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools }
}

const towerExec = { agent: { id: 'tower-agent' } }
const childExec = { agent: { id: 'agent-worker-1', name: 'worker-1', role: 'worker' } }

async function callTool(tools, name, args, exec) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  const value = await tool.execute(args, exec)
  assert.deepEqual(validateJsonSchema(tool.output.schema, value), [], `${name} result satisfies its contract`)
  return value
}

/**
 * A real Tower repository with one planned build mission and one recorded worker
 * row, so a call from the child resolves to a non-tower actor.
 */
async function workspace() {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeToolCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  await callTool(tools, 'tower_init', { repoRoot: repo }, towerExec)
  await callTool(
    tools,
    'tower_plan',
    { repoRoot: repo, missions: [{ title: 'Build one', scope: ['README.md'], tasks: ['write it'] }] },
    towerExec,
  )
  const tower = await openTower(repo)
  await tower.recordSpawn({
    missionId: 'M1',
    name: 'worker-1',
    role: 'worker',
    agentId: 'agent-worker-1',
    parentSessionId: 'tower-agent',
    cwd: null,
    branch: null,
  })
  const steer = 'steer: stop after the current file'
  function queue(subject = steer, from = 'tower', to = 'worker-1') {
    return tower.recordMessage({ from, to, subject, body: 'read the note, then read the inbox' })
  }
  return { root, repo, tools, tower, steer, queue }
}

test('a child result carries the note on its next call, not on the first', async () => {
  const { root, repo, tools, steer, queue } = await workspace()
  try {
    const first = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, childExec)
    assert.equal(Object.hasOwn(first, 'inbox'), false, 'no unread mail, so no note')

    await queue()

    const statePath = path.join(repo, '.git', 'dsh-tower', 'state.json')
    const activityPath = path.join(repo, '.git', 'dsh-tower', 'activity.jsonl')
    const revisionBefore = JSON.parse(fs.readFileSync(statePath, 'utf8')).revision
    const activityBefore = fs.statSync(activityPath).size
    const second = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, childExec)
    assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).revision, revisionBefore, 'the note wrote no state')
    assert.equal(fs.statSync(activityPath).size, activityBefore, 'the note wrote no activity row')
    assert.equal(second.inbox.unread, 1)
    assert.equal(second.inbox.latest.length, 1)
    assert.equal(second.inbox.latest[0].from, 'tower')
    assert.equal(second.inbox.latest[0].subject, steer)
    assert.equal(Number.isInteger(second.inbox.latest[0].at), true, 'at is the recorded epoch ms')
    assert.equal(second.inbox.latest[0].broadcast, false)
    // The note is read-only: the message is still unread afterwards.
    const state = await (await openTower(repo)).load({ persist: false })
    const stored = (state.messages ?? []).find((message) => message.subject === steer)
    assert.ok(stored, 'the message is still stored')
    assert.equal((stored.readBy ?? []).includes('worker-1'), false, 'the note did not consume the mail')
  } finally {
    removeTemp(root)
  }
})

test('ADR 0025: a pure tower_inbox read leaves the note unread; explicit ack:true clears it and tower_inbox never carries the note', async () => {
  const { root, repo, tools, queue } = await workspace()
  try {
    await queue()

    const pure = await callTool(tools, 'tower_inbox', { repoRoot: repo }, childExec)
    assert.equal(Object.hasOwn(pure, 'inbox'), false, 'tower_inbox is skipped')
    assert.equal(pure.messages.length, 1, 'the pure read returned the pending message')
    assert.equal(pure.messages[0].acknowledged, false, 'reading is pure: nothing was acknowledged')
    assert.equal(pure.unreadRemaining, 1, 'the message is still unread after a pure read')
    const stillUnread = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, childExec)
    assert.equal(stillUnread.inbox.unread, 1, 'a pure read did not consume the mail')

    const acked = await callTool(tools, 'tower_inbox', { repoRoot: repo, ack: true }, childExec)
    assert.equal(Object.hasOwn(acked, 'inbox'), false, 'tower_inbox ack never carries the note')
    assert.equal(acked.messages.length, 1, 'the explicit acknowledgement returns the unread page')
    assert.equal(acked.messages[0].acknowledged, true)
    assert.equal(acked.unreadRemaining, 0)
    const after = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, childExec)
    assert.equal(Object.hasOwn(after, 'inbox'), false, 'explicit ack:true consumed the mail')
  } finally {
    removeTemp(root)
  }
})

test('a tower caller with unread mail never gets the note', async () => {
  const { root, repo, tools, tower, queue } = await workspace()
  try {
    await queue('blocked: missing scope', 'worker-1', 'tower')
    const state = await tower.load()
    assert.equal(inboxNoteFor(state, 'tower')?.unread, 1, 'the tower really has unread mail')

    const value = await callTool(tools, 'tower_inspect', { repoRoot: repo, view: 'status' }, towerExec)
    assert.equal(Object.hasOwn(value, 'inbox'), false)
  } finally {
    removeTemp(root)
  }
})

test('the note is bounded: three unread stay under 300 bytes and truncate subjects', () => {
  const at = 1797000000000
  const state = {
    messages: [
      { id: 'msg-0', seq: 0, from: 'tower', to: 'worker-1', subject: 'dropped', at: at - 3000, readBy: [] },
      { id: 'msg-1', seq: 1, from: 'tower', to: 'worker-1', subject: 'a', at: at - 2000, readBy: [] },
      { id: 'msg-2', seq: 2, from: 'tower', to: 'worker-1', subject: 'b', at: at - 1000, readBy: [] },
      { id: 'msg-3', seq: 3, from: 'reviewer', to: 'worker-1', subject: 'x'.repeat(200), at, readBy: [] },
      { id: 'msg-4', seq: 4, from: 'tower', to: 'worker-1', subject: 'already read', at: at + 1000, readBy: ['worker-1'] },
    ],
  }
  const note = inboxNoteFor(state, 'worker-1')
  assert.equal(note.unread, 4, 'a consumed message does not count')
  assert.equal(note.latest.length, 3, 'the note names at most three')
  assert.equal(note.latest.some((entry) => entry.subject === 'dropped'), false, 'the oldest unread message is dropped by the bound')
  assert.deepEqual(note.latest.map((entry) => entry.from), ['reviewer', 'tower', 'tower'], 'newest first')
  assert.equal(note.latest[0].subject.length, 60, 'subjects truncate to 60 characters')
  assert.equal(note.latest[0].at, at)
  const bytes = Buffer.byteLength(JSON.stringify(note))
  assert.ok(bytes < 300, `the three-unread envelope is ${bytes} bytes`)
})

test('a non-string subject is rendered as text, never dropped', () => {
  const state = { messages: [{ id: 'msg-1', seq: 1, from: 'tower', to: 'worker-1', subject: 42, at: 10, readBy: [] }] }
  const note = inboxNoteFor(state, 'worker-1')
  assert.equal(note.latest[0].subject, '42')
})

test('a broadcast counts and is marked', () => {
  const state = {
    messages: [
      { id: 'msg-1', seq: 1, from: 'tower', to: 'all', subject: 'all hands: freeze the base', at: 10, readBy: [] },
      { id: 'msg-2', seq: 2, from: 'tower', to: 'worker-2', subject: 'not yours', at: 20, readBy: [] },
      { id: 'msg-3', seq: 3, from: 'worker-1', to: 'all', subject: 'from me', at: 30, readBy: [] },
    ],
  }
  const note = inboxNoteFor(state, 'worker-1')
  assert.equal(note.unread, 1, 'only the broadcast to all is addressed to this caller')
  assert.equal(note.latest[0].broadcast, true)
  assert.equal(note.latest[0].subject, 'all hands: freeze the base')
})

test('the contract declares the note once, on every tool except tower_inbox', () => {
  for (const [name, schema] of Object.entries(SCHEMAS)) {
    if (name === 'inbox') {
      assert.equal(Object.hasOwn(schema.properties, 'inbox'), false, 'tower_inbox never declares the note')
      continue
    }
    assert.equal(schema.properties.inbox, inboxNoteSchema, `${name} declares the shared note schema`)
  }
  assert.deepEqual(Object.keys(inboxNoteSchema.properties).sort(), ['latest', 'unread'])
  assert.deepEqual([...inboxNoteSchema.required].sort(), ['latest', 'unread'])
})

test('the wrapper returns non-carriers byte-identical and never fails the call', async () => {
  const exec = { marker: 'unit' }
  recordInboxCall(exec, { actor: { name: 'worker-1', role: 'worker' }, tower: { load: async () => ({ messages: [] }) } })

  const array = [1, 2, 3]
  const arrayTool = { name: 'tower_probe', async execute() { return array } }
  const arrayResult = await inboxNoteTool(arrayTool).execute({}, exec)
  assert.equal(arrayResult, array)
  assert.equal(JSON.stringify(arrayResult), '[1,2,3]', 'an array result is untouched')

  const own = { inbox: { unread: 9 }, keep: true }
  const ownResult = await inboxNoteTool({ name: 'tower_probe', async execute() { return own } }).execute({}, exec)
  assert.equal(ownResult, own)
  assert.deepEqual(ownResult, { inbox: { unread: 9 }, keep: true }, 'an existing inbox key wins')

  const scalar = await inboxNoteTool({ name: 'tower_probe', async execute() { return 'ok' } }).execute({}, exec)
  assert.equal(scalar, 'ok')

  const throwingRead = inboxNoteTool({ name: 'tower_probe', async execute() { return { ok: true } } }, () => {
    throw new Error('the state read is down')
  })
  const survived = await throwingRead.execute({}, exec)
  assert.deepEqual(survived, { ok: true }, 'a failed read never fails the call and adds nothing')
})

test('a tower caller is skipped before the state read', async () => {
  const exec = { marker: 'tower-unit' }
  let loads = 0
  recordInboxCall(exec, {
    actor: { name: 'tower', role: 'tower' },
    tower: {
      load() {
        loads += 1
        throw new Error('the tower must not pay a state read for the note')
      },
    },
  })
  const value = await inboxNoteTool({ name: 'tower_probe', async execute() { return { ok: true } } }).execute({}, exec)
  assert.deepEqual(value, { ok: true })
  assert.equal(loads, 0, 'the role guard skips the read entirely, so deleting it reddens this test')
})

test('a thrown refusal is rethrown untouched, with no note field', async () => {
  const refusal = Object.assign(new Error('refused: not-authorized'), { code: 'not-authorized' })
  const tool = { name: 'tower_probe', async execute() { throw refusal } }
  await assert.rejects(inboxNoteTool(tool).execute({}, {}), (error) => {
    assert.equal(error, refusal)
    assert.equal(error.code, 'not-authorized')
    assert.equal(Object.hasOwn(error, 'inbox'), false)
    return true
  })
})
