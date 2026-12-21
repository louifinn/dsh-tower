import './helpers/ptc-stub.mjs'
// Plugin-level tests for the `/tower` command, the mode guard, the dynamic
// prompt section, goal pausing and `tower_mode`.
//
// These run the real `apply()` from the package root against a minimal mock
// Cordis context, so they exercise the exact code the Host loads without
// touching the live profile or any running session. Run with:
//   node --test "tests/*.test.mjs"
import { wrapToolWithRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { removeTemp } from './helpers/cleanup.mjs'

// Isolate the mode store before importing the plugin: index.js reads it at
// import time. Never write to the operator's real $DSH_HOME from a test.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-plugin-'))
process.env.DSH_HOME = home
test.after(() => removeTemp(home))

const { apply, applyFacadeOnly } = await import('./helpers/legacy-registry.mjs')
const { AUTHORIZATION_MATRIX } = await import('../host/authorization.js')
const { Tower } = await import('../host/tower.js')
const { configureRuntime } = await import('../host/config.js')
const { loadModes } = await import('../host/modeStore.js')
const { __testResetComponentRegistry, presetAvailable } = await import('../host/capability-registry.js')
const batch = await import('../host/capability-batch.js')
const board = await import('../host/capability-board.js')
const missionArchive = await import('../host/capability-archive.js')
const legacyImport = await import('../host/capability-import.js')
const leases = await import('../host/capability-leases.js')
const tests = await import('../host/capability-tests.js')
const hmr = await import('../host/capability-hmr.js')
const skills = await import('../skills.js')
const { validateJsonSchema } = await import('./schema-validator.mjs')
const { workspaceLockPath } = await import('../adapters/workspaceLock.js')

const CAPABILITY_MODULES = [
  ['tower-batch', batch],
  ['tower-board', board],
  ['tower-archive', missionArchive],
  ['tower-import', legacyImport],
  ['tower-leases', leases],
  ['tower-tests', tests],
  ['tower-hmr', hmr],
]

/**
 * Compose the mock profile the way the loader does: the mandatory host first,
 * then the optional component rows. `skip` turns one row off without touching
 * the others, which is the per-component fallback contract (#121).
 */
function compose(ctx, { skip = [], facadeOnly = false } = {}) {
  __testResetComponentRegistry()
  if (facadeOnly) {
    applyFacadeOnly(ctx, {})
    return
  }
  apply(ctx, {})
  for (const [id, module] of CAPABILITY_MODULES) {
    if (!skip.includes(id)) module.apply(ctx)
  }
  if (!skip.includes('tower-skills')) skills.apply(ctx)
}

function assertSchema(tool, value) {
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], `${tool.name}: ${violations.join('; ')}`)
}

function makeCtx(options = {}) {
  const tools = new Map()
  const guards = []
  const sections = []
  const commands = new Map()
  const effects = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    get(name) {
      if (name === 'goals') return options.goals
      if (name === 'agentPresets') return options.agentPresets
      if (name === 'subagents') return options.subagents
      if (name === 'userQuestions') return options.userQuestions
      return undefined
    },
    provide(name, value) {
      ctx[name] = value
      const dispose = () => {
        delete ctx[name]
      }
      effects.push(dispose)
      return dispose
    },
    inject(_deps, callback) {
      callback(ctx)
    },
    tools: {
      register(definition) {
        const wrapped = wrapToolWithRepoRootCwd(definition)
        tools.set(wrapped.name, wrapped)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
    systemPrompt: {
      section(definition) {
        sections.push(definition)
      },
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
    skills: {
      registerProvider() {
        return () => {}
      },
    },
  }
  return { ctx, tools, guards, sections, commands, effects }
}

function makeAgent(id, cwd = home) {
  const steered = []
  return {
    id,
    ...(cwd ? { session: { header: { cwd } } } : {}),
    steered,
    steer(message) {
      steered.push(message)
    },
  }
}

/** A throwaway git repository for the reporter paths (doctor/status). */
function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-plugin-repo-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  const run = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  run(['init'])
  run(['config', 'user.email', 'tower@test'])
  run(['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  run(['add', '-A'])
  run(['commit', '-m', 'seed'])
  return { root, repo }
}

async function callCommand(commands, agent, rawInput, attachments = []) {
  const definition = commands.get('tower')
  assert.ok(definition, 'the /tower command must be registered')
  return definition.handler({ agent, rawInput, attachments })
}

test('config surface: tools, command descriptor and unknown-key rejection', () => {
  const plain = makeCtx()
  apply(plain.ctx, {})
  assert.ok(plain.tools.has('tower_mode'), 'the read/write session tool is mounted')
  assert.ok(AUTHORIZATION_MATRIX.tower_mode, 'the matrix pins the session row')
  const command = plain.commands.get('tower')
  assert.equal(command.input.hint, '[on|off|reload|ack|tasks|takeover <reason>|base <branch>] [message]')
  assert.equal(command.input.attachments, true)

  const disabled = makeCtx()
  apply(disabled.ctx, { mode: { allowAgentControl: false } })
  assert.ok(disabled.tools.has('tower_mode'), 'the read-only session report stays mounted when writes are off')
  assert.ok(AUTHORIZATION_MATRIX.tower_mode, 'the matrix still pins the session row regardless of the profile gate')

  const controlled = makeCtx()
  apply(controlled.ctx, { allowAgentControl: true })
  assert.ok(controlled.tools.has('tower_mode'))

  assert.throws(() => apply(makeCtx().ctx, { allowAgentToggle: true }), /unknown key/i)
})

test('/tower command: every variant, steering and persistence', async () => {
  const { ctx, tools, commands } = makeCtx()
  apply(ctx, {})
  const agent = makeAgent('agent-cmd')

  const bare = await callCommand(commands, agent, '')
  assert.equal(bare.kind, 'success')
  assert.match(bare.text, /Tower mode ON/)
  assert.equal(agent.steered.length, 0, 'bare /tower carries no message')
  assert.equal((await tools.get('tower_mode').execute({}, { agent })).mode, 'on')

  const again = await callCommand(commands, agent, '')
  assert.match(again.text, /remains on/)

  const storeFile = path.join(home, 'tower-mode', 'modes.json')
  assert.ok(fs.existsSync(storeFile), 'mode must be persisted')
  const persisted = JSON.parse(fs.readFileSync(storeFile, 'utf8'))
  assert.equal(persisted.modes['agent-cmd'].on, true)
  assert.equal(persisted.modes['agent-cmd'].lastChange.by, 'user')
  assert.ok(loadModes().has('agent-cmd'))

  const onWithMessage = await callCommand(commands, agent, 'on 继续')
  assert.match(onWithMessage.text, /remains on/)
  assert.match(onWithMessage.text, /Carried your instruction: 继续/)
  const steeredMessage = agent.steered.at(-1)
  assert.equal(steeredMessage.role, 'user', 'steer must receive a complete UserMessage')
  assert.match(String(steeredMessage.id), /^[0-9a-f-]{36}$/)
  assert.deepEqual(steeredMessage.content, [{ type: 'text', text: '继续' }])
  assert.deepEqual(steeredMessage.source, { kind: 'user' })

  const plainText = await callCommand(commands, agent, '继续')
  assert.match(plainText.text, /Carried your instruction: 继续/)

  const offWithMessage = await callCommand(commands, agent, 'off 继续')
  assert.match(offWithMessage.text, /Tower mode OFF/)
  assert.match(offWithMessage.text, /Carried your instruction: 继续/)
  assert.equal((await tools.get('tower_mode').execute({}, { agent })).mode, 'off')
  assert.equal(loadModes().has('agent-cmd'), false, 'leaving the mode drops the persisted entry')

  const alreadyOff = await callCommand(commands, agent, 'off')
  assert.match(alreadyOff.text, /already off/)

  // `/tower <anything that is not on/off>` means "ensure on, carry this text".
  const freeText = await callCommand(commands, makeAgent('agent-cmd-free'), '继续实现 P7')
  assert.equal(freeText.kind, 'success')
  assert.match(freeText.text, /Carried your instruction: 继续实现 P7/)

  // Case-insensitive on/off token.
  const upper = await callCommand(commands, makeAgent('agent-cmd-upper'), 'ON 大扫除')
  assert.match(upper.text, /Tower mode ON|remains on/)
  assert.match(upper.text, /大扫除/)
})

test('/tower on with attachments forwards them in order', async () => {
  const { ctx, commands } = makeCtx()
  apply(ctx, {})
  const agent = makeAgent('agent-attach')
  const image = { type: 'image', attachment: { attachmentId: 'a1', mediaType: 'image/png', bytes: 1, width: 1, height: 1 } }
  const result = await callCommand(commands, agent, '', [image])
  assert.equal(result.kind, 'success')
  assert.match(result.text, /Carried your attachments/)
  const steeredMessage = agent.steered.at(-1)
  assert.equal(steeredMessage.role, 'user')
  assert.match(String(steeredMessage.id), /^[0-9a-f-]{36}$/)
  assert.deepEqual(steeredMessage.content, [image])
  assert.deepEqual(steeredMessage.source, { kind: 'user' })
})

test('regression: forwarded instruction is a complete UserMessage, never role-less', async () => {
  // A role-less `{content, source}` init inserted into the inbox produced the
  // 422 "messages[N]: missing field `role`" corruption on 2026-10-18.
  const { ctx, commands } = makeCtx()
  apply(ctx, {})
  const agent = makeAgent('agent-regression-role')
  await callCommand(commands, agent, '/tower 这是一条测试消息')
  const message = agent.steered.at(-1)
  assert.ok(message, 'the instruction must be forwarded')
  assert.equal(message.role, 'user')
  assert.ok(message.id, 'a complete UserMessage needs an identity')
  assert.ok(Array.isArray(message.content) && message.content.length > 0)
  assert.equal(typeof message.source, 'object')
  assert.equal(message.source.kind, 'user')
})

test('guard: denied tools while active, allowed again after /tower off', async () => {
  const { ctx, guards, commands } = makeCtx()
  apply(ctx, {})
  const guard = guards[0]
  assert.ok(guard, 'the guard must be installed')
  const agent = makeAgent('agent-guard')
  await callCommand(commands, agent, '')

  // #161: the deny set is every tool the foreign orchestration owners register
  // (domain/deny-owners.js derives it; tests/deny-surface.test.mjs keeps the
  // generated inventory honest), so the check here reads the same source.
  const { DEFAULT_DENY_TOOLS } = await import('../domain/deny-owners.js')
  for (const name of DEFAULT_DENY_TOOLS) {
    const reason = guard({ agent, name, arguments: {} })
    assert.equal(typeof reason, 'string', `${name} must be denied while active`)
    assert.match(reason, /tower mode/)
    assert.match(reason, /\/tower off/, `${name} refusal names a runnable next step`)
  }
  assert.match(guard({ agent, name: 'update_goal', arguments: { action: 'pause' } }), /update_goal is disabled/)
  // #238: a Tower-mode session denies both scopes — the session-local goal and
  // todo tools included, unlike a session blocked only by a workspace lock.
  for (const name of ['todo_write', 'create_goal', 'get_goal', 'update_goal']) {
    assert.match(guard({ agent, name, arguments: {} }), /is disabled while Tower mode is active/)
  }
  assert.equal(guard({ agent, name: 'tower_plan', arguments: {} }), undefined)
  assert.equal(guard({ agent: makeAgent('someone-else'), name: 'create_goal', arguments: {} }), undefined)

  await callCommand(commands, agent, 'off')
  assert.equal(guard({ agent, name: 'create_goal', arguments: {} }), undefined)
})

test('guard: the deny scope is the workspace, so a second session on the same checkout is denied (#161 D4)', async () => {
  const real = makeCtx()
  apply(real.ctx, {})
  const guard = real.guards[0]
  assert.ok(guard, 'the guard must be installed')

  const { repo } = makeRepo()
  const commonDir = path.join(repo, '.git')
  const lockFile = workspaceLockPath(commonDir)
  const teammate = makeAgent('teammate-other-session', repo)
  const teammateTool = { agent: teammate, name: 'send_message', arguments: {} }

  // No lock on the repository: a foreign session is not under Tower mode.
  assert.equal(guard(teammateTool), undefined, 'without a tower lock there is nothing to deny')

  // A held workspace lock puts every agent in the repository under Tower mode.
  fs.mkdirSync(path.dirname(lockFile), { recursive: true })
  fs.writeFileSync(lockFile, JSON.stringify({ token: 't-1', sessionId: 'tower-owner-session', agentId: 'tower-owner-session', pid: process.pid, at: Date.now() }))
  const reason = guard(teammateTool)
  assert.equal(typeof reason, 'string', 'a teammate on a locked checkout is denied')
  assert.match(reason, /send_message is disabled because this repository is under Tower mode/)
  assert.match(reason, /tower-owner-/, 'the holder is named (12-char session prefix)')
  assert.match(reason, /run \/tower off in that session first/)
  assert.match(reason, /\/tower takeover <reason>/)
  // #238: the lock scope is shorter than the Tower-mode scope — the four
  // session-local tools the reporter lost stay usable, orchestration does not.
  for (const name of ['todo_write', 'create_goal', 'get_goal', 'update_goal']) {
    assert.equal(guard({ agent: teammate, name, arguments: {} }), undefined, `${name} stays usable under a foreign lock`)
  }
  assert.match(guard({ agent: teammate, name: 'subagent', arguments: {} }), /subagent is disabled/)
  // A corrupt record fails closed: unknown owner, still under Tower mode.
  fs.writeFileSync(lockFile, '{not json')
  assert.match(guard(teammateTool), /under Tower mode \(another Tower session\)/)
  // Non-orchestration tools stay available to the second session.
  assert.equal(guard({ agent: teammate, name: 'read', arguments: {} }), undefined)
  assert.equal(guard({ agent: teammate, name: 'tower_inspect', arguments: {} }), undefined)
})

test('#238: a foreign-lock refusal names the holding session, its branch and root', async () => {
  const real = makeCtx()
  apply(real.ctx, {})
  const guard = real.guards[0]
  assert.ok(guard, 'the guard must be installed')
  const { modeState } = await import('../host/mode-state.js')
  const { repo, root } = makeRepo()
  const teammate = makeAgent('teammate-238-report', repo)
  const lockFile = workspaceLockPath(path.join(repo, '.git'))
  try {
    const at = Date.now() - 5000
    // The holding session is live in this process, so its entry carries the
    // branch it entered on; the root falls back to the locked repository.
    modeState.set('tower-holder-238', {
      on: true,
      branch: 'release/2.9.11',
      workspace: repo,
      lastChange: { by: 'user', action: 'on', reason: 'fixture', at },
      at,
    })
    fs.mkdirSync(path.dirname(lockFile), { recursive: true })
    fs.writeFileSync(lockFile, JSON.stringify({
      token: 't-238',
      sessionId: 'tower-holder-238',
      agentId: 'tower-holder-238',
      pid: process.pid,
      at,
    }))
    const reason = guard({ agent: teammate, name: 'subagent', arguments: {} })
    assert.equal(typeof reason, 'string')
    assert.match(reason, /session tower-holder\b/, 'the holder session is named')
    assert.match(reason, /branch release\/2\.9\.11/, 'the holder branch is named')
    assert.ok(reason.includes(repo), 'the holder root is named')
    assert.match(reason, /session-local tools \(/, 'the refusal states the scope that stays usable')
    assert.match(reason, /session-local tools \([^)]*get_goal[^)]*todo_write[^)]*\) stay available/)
    assert.match(reason, /run \/tower off in that session first/)
  } finally {
    modeState.delete('tower-holder-238')
    removeTemp(root)
  }
})

test('#238: an unreadable workspace lock still denies orchestration (fail closed)', async () => {
  const real = makeCtx()
  apply(real.ctx, {})
  const guard = real.guards[0]
  assert.ok(guard, 'the guard must be installed')
  const { repo, root } = makeRepo()
  const teammate = makeAgent('teammate-238-torn', repo)
  const lockFile = workspaceLockPath(path.join(repo, '.git'))
  try {
    // A directory where the record should be: the bytes cannot be read, so the
    // owner is unknown. The orchestration scope must stay denied.
    fs.mkdirSync(lockFile, { recursive: true })
    const reason = guard({ agent: teammate, name: 'subagent', arguments: {} })
    assert.equal(typeof reason, 'string', 'an unreadable lock must not become an allow')
    assert.match(reason, /under Tower mode/)
    assert.match(reason, /another Tower session/)
    // The session-local scope is not a bypass of the unreadable-lock check.
    assert.equal(guard({ agent: teammate, name: 'todo_write', arguments: {} }), undefined)
    assert.equal(guard({ agent: teammate, name: 'read', arguments: {} }), undefined)
  } finally {
    removeTemp(root)
  }
})

test('#238 N240.1: the refusal prints the lock start, never the latest heartbeat', async () => {
  const real = makeCtx()
  apply(real.ctx, {})
  const guard = real.guards[0]
  assert.ok(guard, 'the guard must be installed')
  const { modeState } = await import('../host/mode-state.js')
  const { repo, root } = makeRepo()
  const teammate = makeAgent('teammate-240-since', repo)
  const lockFile = workspaceLockPath(path.join(repo, '.git'))
  const started = Date.now() - 60 * 60 * 1000
  const heartbeat = Date.now() - 1000
  try {
    modeState.set('tower-holder-240', {
      on: true,
      branch: 'release/2.9.11',
      workspace: repo,
      lastChange: { by: 'user', action: 'on', reason: 'fixture', at: started },
      at: started,
    })
    fs.mkdirSync(path.dirname(lockFile), { recursive: true })
    // A long-held lock: the record's start is an hour old, its heartbeat one
    // second old. The refusal must print the start under "since".
    fs.writeFileSync(lockFile, JSON.stringify({
      token: 't-240',
      sessionId: 'tower-holder-240',
      agentId: 'tower-holder-240',
      pid: process.pid,
      since: started,
      at: heartbeat,
    }))
    const reason = guard({ agent: teammate, name: 'subagent', arguments: {} })
    assert.equal(typeof reason, 'string')
    assert.ok(reason.includes(`since ${new Date(started).toISOString()}`), reason)
    assert.ok(!reason.includes(`since ${new Date(heartbeat).toISOString()}`), 'the heartbeat must not be labelled as the start')
    assert.doesNotMatch(reason, /last active/, 'the start is known, so the heartbeat fallback label is not used')

    // A legacy record without `since` can only offer its heartbeat; it must be
    // labelled as activity, never as the start.
    fs.writeFileSync(lockFile, JSON.stringify({
      token: 't-240',
      sessionId: 'tower-holder-240',
      agentId: 'tower-holder-240',
      pid: process.pid,
      at: heartbeat,
    }))
    const legacy = guard({ agent: teammate, name: 'subagent', arguments: {} })
    assert.ok(legacy.includes(`last active ${new Date(heartbeat).toISOString()}`), legacy)
    assert.doesNotMatch(legacy, /\bsince\b/, 'a heartbeat is never printed as a start')
  } finally {
    modeState.delete('tower-holder-240')
    removeTemp(root)
  }
})

test('#238 N240.3: a workspace read that throws denies orchestration (fail closed)', async () => {
  const real = makeCtx()
  apply(real.ctx, {})
  const guard = real.guards[0]
  assert.ok(guard, 'the guard must be installed')
  // inspectWorkspaceLockSync turns a failed lock read into a corrupt record, so
  // the adapter-level suite owns that shape. The guard's own catch is for a read
  // that throws before a record can be classified; the nearest injectable seam
  // from this file is the session cwd access itself.
  const broken = {
    id: 'teammate-240-throw',
    get session() {
      throw new Error('workspace read failed (N240.3 fixture)')
    },
  }
  const reason = guard({ agent: broken, name: 'subagent', arguments: {} })
  assert.equal(typeof reason, 'string', 'a throwing read must not become an allow')
  assert.match(reason, /under Tower mode/)
  assert.match(reason, /another Tower session \(the workspace lock could not be read\)/)
  // The session-local scope never consults the lock, so it cannot be used to
  // reach the orchestration scope either.
  assert.equal(guard({ agent: broken, name: 'todo_write', arguments: {} }), undefined)
})

test('prompt section is dynamic per agent and mentions agent control by default', async () => {
  const plain = makeCtx()
  apply(plain.ctx, {})
  const section = plain.sections[0]
  assert.equal(section.name, 'tower:mode')
  assert.equal(section.order, 15000)
  const agent = makeAgent('agent-section')
  assert.equal(section.text({ agent }), '')
  await callCommand(plain.commands, agent, '')
  assert.match(section.text({ agent }), /Tower mode is active/)
  assert.match(section.text({ agent }), /tower_mode/)
  assert.equal(section.text({ agent: makeAgent('other') }), '')

  const disabled = makeCtx()
  apply(disabled.ctx, { mode: { allowAgentControl: false } })
  const disabledAgent = makeAgent('agent-disabled')
  await callCommand(disabled.commands, disabledAgent, '')
  assert.doesNotMatch(disabled.sections[0].text({ agent: disabledAgent }), /tower_mode/)

  const controlled = makeCtx()
  apply(controlled.ctx, { allowAgentControl: true })
  const agent2 = makeAgent('agent-section-2')
  await callCommand(controlled.commands, agent2, '')
  assert.match(controlled.sections[0].text({ agent: agent2 }), /tower_mode/)
})

test('entering pauses an active goal exactly once', async () => {
  const calls = []
  const goal = { id: 'G1', revision: 2, phase: 'active', objective: 'ship the tower' }
  const goals = {
    get(agent) {
      return agent.id === 'agent-goal' ? goal : undefined
    },
    pause(agent, ref) {
      calls.push({ agent: agent.id, ref })
      return { ...goal, revision: ref.revision + 1, phase: 'paused' }
    },
  }
  const { ctx, tools, commands } = makeCtx({ goals })
  apply(ctx, {})
  const agent = makeAgent('agent-goal')

  const entered = await callCommand(commands, agent, '')
  assert.deepEqual(calls, [{ agent: 'agent-goal', ref: { id: 'G1', revision: 2 } }])
  assert.match(entered.text, /A goal was paused on entry/)
  assert.match(entered.text, /ship the tower/)

  const view = await tools.get('tower_mode').execute({}, { agent })
  assert.equal(view.pausedGoal.id, 'G1')
  assert.equal(view.pausedGoal.revision, 3)
  assert.equal(view.pausedGoal.phase, 'paused')

  await callCommand(commands, agent, 'on')
  assert.equal(calls.length, 1, 're-entering must not pause the same goal twice')
})

test('a goal that is not active is left alone and reported', async () => {
  const calls = []
  const goals = {
    get() {
      return { id: 'G2', revision: 1, phase: 'paused', objective: 'later' }
    },
    pause(_agent, ref) {
      calls.push(ref)
      return { id: 'G2', revision: 2, phase: 'paused', objective: 'later' }
    },
  }
  const { ctx, commands } = makeCtx({ goals })
  apply(ctx, {})
  const result = await callCommand(commands, makeAgent('agent-goal-paused'), '')
  assert.equal(calls.length, 0)
  assert.doesNotMatch(result.text, /A goal was paused on entry/)
  assert.match(result.text, /goal is paused/)
})

test('tower_mode is gated by config and requires a reason', async () => {
  const { ctx, tools } = makeCtx()
  apply(ctx, { allowAgentControl: true })
  const control = tools.get('tower_mode')
  assert.ok(control)
  const agent = makeAgent('agent-control')

  await assert.rejects(() => control.execute({ active: true, reason: '   ' }, { agent }), /non-empty reason/)

  const entered = await control.execute({ active: true, reason: 'user asked for orchestration' }, { agent })
  assert.equal(entered.ok, true)
  assert.equal(entered.changed, true)
  assert.equal(entered.mode, 'on')
  assert.equal(entered.changedBy, 'agent')
  assert.equal((await tools.get('tower_mode').execute({}, { agent })).lastDisclosure, 'full')

  const again = await control.execute({ active: true, reason: 'still meant' }, { agent })
  assert.equal(again.changed, false)

  const exited = await control.execute({ active: false, reason: 'task is done' }, { agent })
  assert.equal(exited.changed, true)
  assert.equal(exited.mode, 'off')
  assert.equal((await tools.get('tower_mode').execute({}, { agent })).mode, 'off')

  // The read-only reporter must never fail when the mode is unknown.
  const anonymous = await tools.get('tower_mode').execute({}, { agent: undefined })
  assert.equal(anonymous.mode, 'unknown')
})

// #230: `tower_mode` is registered directly by the Host entry, not through
// define(), so its dispatch seam is the one in authorizeSessionCall. The DSH
// pipeline hands the body the parsed arguments as `exec.arguments` — the same
// object it passes as the first parameter — and that is what the seam reads: an
// undeclared top-level key is refused before the handler runs, while a declared
// call is untouched.
test('#230: tower_mode refuses an undeclared top-level key at dispatch', async () => {
  const { ctx, tools } = makeCtx()
  apply(ctx, { allowAgentControl: true })
  const agent = makeAgent('agent-argument-seam')
  const control = tools.get('tower_mode')
  const hostile = { active: true, reason: 'enter', takeoverBy: 'someone else' }
  await assert.rejects(
    () => control.execute(hostile, { agent, arguments: hostile }),
    (error) => {
      assert.equal(error.code, 'invalid-argument')
      assert.match(error.message, /"takeoverBy"/)
      assert.match(error.message, /tower_mode/)
      assert.ok(
        error.message.includes(
          JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version,
        ),
      )
      return true
    },
  )
  // The same call with only declared keys still enters, so the seam did not
  // change the behavior of a legitimate call.
  const declared = { active: true, reason: 'enter' }
  const entered = await control.execute(declared, { agent, arguments: declared })
  assert.equal(entered.mode, 'on')
  assert.equal(entered.changed, true)
})

test('session tools stay callable when the repository state is unreadable (F31)', async () => {
  const { root, repo } = makeRepo()
  try {
    // Wiring the session tools through the kernel must not make a corrupt
    // repository state turn the read-only mode report into an authorization
    // error: resolution falls back to the anonymous actor and the public rows
    // still decide. The report stays the diagnostic surface it was.
    fs.mkdirSync(path.join(repo, '.git', 'dsh-tower'), { recursive: true })
    fs.writeFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), '{not json')

    const { ctx, tools } = makeCtx()
    apply(ctx, { allowAgentControl: true })
    const agent = makeAgent('agent-corrupt-state', repo)

    const view = await tools.get('tower_mode').execute({}, { agent })
    assert.equal(view.mode, 'off')
    assert.equal(view.agentId, 'agent-corrupt-state')

    // Entering mode keys off the session, not the unreadable repository state.
    const entered = await tools.get('tower_mode').execute({ active: true, reason: 'diagnose a corrupt repo' }, { agent })
    assert.equal(entered.ok, true)
    assert.equal(entered.mode, 'on')
    assert.equal((await tools.get('tower_mode').execute({}, { agent })).mode, 'on')
  } finally {
    removeTemp(root)
  }
})

test('#122: the doctor view and tower_recover are registered for every configuration', () => {
  // Every valid profile shape: no config, and every optional row on or off.
  for (const skip of [[], ...CAPABILITY_MODULES.map(([id]) => [id])]) {
    const { ctx, tools } = makeCtx()
    compose(ctx, { skip })
    assert.ok(tools.has('tower_inspect'), `the doctor view survives rows off: ${skip.join(',') || 'none'}`)
    assert.ok(tools.has('tower_recover'), `tower_recover survives rows off: ${skip.join(',') || 'none'}`)
    assert.ok(tools.has('tower_inspect'), 'the dashboard/doctor views are never removed')
    assert.ok(tools.has('tower_plan'), 'planning is never removed')
    assert.ok(tools.has('tower_mode'), 'the mode reporter is never removed')
  }

  // The old safety-net keys are gone from the schema, so a profile that still
  // sets them is rejected instead of silently accepting a no-op (#122).
  for (const legacy of [{ tools: {} }, { tools: { exposeDoctor: false } }, { tools: { exposeRecovery: false } }]) {
    assert.throws(() => apply(makeCtx().ctx, legacy), /unknown key/i)
  }
})

test('F41: only the public doctor row may degrade on a config-resolution failure', async () => {
  // (a) The authorization matrix names the exception explicitly: exactly the
  // read-only doctor row opts into the degraded path. A new row must not be able
  // to inherit it silently.
  assert.deepEqual(AUTHORIZATION_MATRIX.tower_inspect.allow, ['tower', 'worker', 'reviewer', 'survey', 'unknown'])
  assert.equal(AUTHORIZATION_MATRIX.tower_inspect.configDiagnostic, true)
  const diagnosticRows = Object.entries(AUTHORIZATION_MATRIX)
    .filter(([, row]) => row.configDiagnostic === true)
    .map(([name]) => name)
  assert.deepEqual(diagnosticRows, ['tower_inspect'], 'only tower_inspect (doctor view) may degrade on a config failure')

  // (b) Through the real apply() host: an invalid profile must not make the
  // doctor unreachable. Before F41 the call was rejected in the tool-registry
  // open path (and the workspace hook would have resolved the profile first).
  const { ctx, tools } = makeCtx()
  apply(ctx, {})
  const { root, repo } = makeRepo()
  const agent = makeAgent('agent-f41')
  const stateFile = path.join(repo, '.git', 'dsh-tower', 'state.json')
  try {
    configureRuntime({})
    await tools.get('tower_init').execute({ repoRoot: repo }, { agent })
    await tools
      .get('tower_plan')
      .execute({ repoRoot: repo, missions: [{ title: 'F41 fixture', scope: ['src/**'] }] }, { agent })
    const stateBefore = fs.readFileSync(stateFile, 'utf8')
    // configureRuntime assigns the raw profile before validating it, so this
    // leaves the live profile unresolvable — the second F41 seam.
    assert.throws(() => configureRuntime({ allowAgentToggle: true }), /unknown key/i)
    let doctor
    try {
      doctor = await tools.get('tower_inspect').execute({ view: 'doctor', repoRoot: repo }, { agent })
    } finally {
      configureRuntime({})
    }
    assertSchema(tools.get('tower_inspect'), doctor)
    assert.equal(doctor.ok, false)
    assert.match(doctor.configError, /\[tower:config-unknown-key\]/)
    const config = doctor.checks.find((entry) => entry.id === 'config')
    assert.equal(config.status, 'fail')
    assert.match(config.detail, /unknown key/i)
    assert.equal(fs.readFileSync(stateFile, 'utf8'), stateBefore, 'the degraded diagnostic is read-only')
    // Restoring the profile restores the ordinary tools.
    const status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, { agent })
    assertSchema(tools.get('tower_inspect'), status)
    assert.equal(status.counts.planned, 1)
  } finally {
    configureRuntime({})
    removeTemp(root)
  }
})

test('F48: a healthy tower_doctor takes the workspace lock; only a degraded config open skips it', async () => {
  // tower_doctor declares the config-diagnostic contract so it can report a
  // broken config (F41). That contract used to skip the lazy workspace hook for
  // every doctor call, so a healthy doctor was the one repository-scoped tool
  // that never acquired the advisory lock. F48 narrows the skip to the degraded
  // open, where the hook would only re-resolve the config that just failed.
  const { ctx, tools, commands } = makeCtx({ subagents: { name: 'f48-subagents' } })
  const healthy = makeRepo()
  const degraded = makeRepo()
  const storePath = path.join(healthy.root, 'modes')
  const healthyLock = workspaceLockPath(path.join(healthy.repo, '.git'))
  const degradedLock = workspaceLockPath(path.join(degraded.repo, '.git'))
  const healthyAgent = makeAgent('agent-f48-healthy')
  const degradedAgent = makeAgent('agent-f48-degraded')
  try {
    apply(ctx, { mode: { workspaceLock: true, workspaceLockScope: 'all', storePath } })
    await callCommand(commands, healthyAgent, '')
    await callCommand(commands, degradedAgent, '')
    await tools.get('tower_init').execute({ repoRoot: healthy.repo }, { agent: healthyAgent })
    await tools.get('tower_init').execute({ repoRoot: degraded.repo }, { agent: degradedAgent })
    assert.equal(fs.existsSync(healthyLock), false, 'tower_init must not acquire the workspace lock')

    // workspaceLockScope:"all" means this read-only tool is not exempt.
    const report = await tools.get('tower_inspect').execute({ view: 'doctor', repoRoot: healthy.repo }, { agent: healthyAgent })
    assertSchema(tools.get('tower_inspect'), report)
    assert.equal(report.ok, true)
    assert.ok(fs.existsSync(healthyLock), 'a healthy tower_doctor must acquire the workspace lock')
    const held = JSON.parse(fs.readFileSync(healthyLock, 'utf8'))
    assert.equal(held.sessionId, 'agent-f48-healthy')
    assert.equal(held.agentId, 'agent-f48-healthy')

    // Break the live profile the same way F41 does: the open path degrades to the
    // anonymous actor and the doctor handler reports the config failure.
    assert.throws(() => configureRuntime({ allowAgentToggle: true }), /unknown key/i)
    let fallback
    try {
      fallback = await tools.get('tower_inspect').execute({ view: 'doctor', repoRoot: degraded.repo }, { agent: degradedAgent })
    } finally {
      configureRuntime({})
    }
    assertSchema(tools.get('tower_inspect'), fallback)
    assert.equal(fallback.ok, false)
    assert.match(fallback.configError, /\[tower:config-unknown-key\]/)
    assert.equal(
      fs.existsSync(degradedLock),
      false,
      'the degraded diagnostic must skip the workspace hook and never acquire a lock',
    )
  } finally {
    configureRuntime({})
    removeTemp(healthy.root)
    removeTemp(degraded.root)
  }
})

test('mode.requireHumanAckOnFirstEntry blocks model entry until /tower ack', async () => {
  const { ctx, tools, commands } = makeCtx()
  apply(ctx, { mode: { allowAgentControl: true, requireHumanAckOnFirstEntry: true } })
  const agent = makeAgent('agent-ack')
  const control = tools.get('tower_mode')
  await assert.rejects(
    () => control.execute({ active: true, reason: 'model wants in' }, { agent }),
    /human acknowledgement/,
  )
  const ack = await callCommand(commands, agent, 'ack')
  assert.equal(ack.kind, 'success')
  const entered = await control.execute({ active: true, reason: 'after human ack' }, { agent })
  assert.equal(entered.mode, 'on')
})

test('mode tool outputs satisfy their declared schemas, including null fields', async () => {
  // DSH validates every successful tool value against output.schema, so a
  // nullable field declared as `type: 'object'` would fail in the real runtime.
  const { ctx, tools, commands } = makeCtx()
  apply(ctx, { allowAgentControl: true })
  const agent = makeAgent('agent-schema')
  const modeTool = tools.get('tower_mode')
  const controlTool = tools.get('tower_mode')

  const off = await modeTool.execute({}, { agent })
  assertSchema(modeTool, off)
  assert.equal(off.lastChange, null)
  assert.equal(off.pausedGoal, null)

  const anonymous = await modeTool.execute({}, {})
  assertSchema(modeTool, anonymous)
  assert.equal(anonymous.agentId, null)
  assert.equal(anonymous.mode, 'unknown')

  await callCommand(commands, agent, '')
  const on = await modeTool.execute({}, { agent })
  assertSchema(modeTool, on)
  assert.equal(on.mode, 'on')
  assert.equal(typeof on.lastChange, 'object')

  // Entering with no goals service leaves pausedGoal and goalNote null.
  const entered = await controlTool.execute({ active: true, reason: 'schema check' }, { agent })
  assertSchema(controlTool, entered)
  assert.equal(entered.pausedGoal, null)
  assert.equal(entered.goalNote, null)

  const exited = await controlTool.execute({ active: false, reason: 'schema check' }, { agent })
  assertSchema(controlTool, exited)

  const noAgent = await controlTool.execute({ active: false, reason: 'schema check' }, {})
  assertSchema(controlTool, noAgent)
  assert.equal(noAgent.ok, false)
})

test('mode state is provided as ctx.tower and is disposable', () => {
  const { ctx, effects } = makeCtx()
  apply(ctx, {})
  assert.ok(ctx.tower)
  assert.equal(typeof ctx.tower.get, 'function')
  ctx.tower.set('agent-x', { on: true, at: 1 })
  assert.equal(ctx.tower.get('agent-x').on, true)
  for (const dispose of effects.slice().reverse()) dispose()
  assert.equal(ctx.tower, undefined)
})

test('mode entry refuses when a required preset is missing (#64)', async () => {
  const { ctx, commands } = makeCtx({ agentPresets: { list: async () => [{ id: 'tower-worker' }] } })
  apply(ctx, { review: { mode: 'required' } })
  await assert.rejects(
    () => callCommand(commands, makeAgent('agent-preset-missing'), ''),
    (error) => {
      assert.equal(error.code, 'preset-missing')
      // #F79: the registry fallback is label-agnostic; the host passes the visible
      // plugin-page row as the rendered next step, and no internal preset id
      // reaches the operator on the planning/mode-entry path.
      assert.match(error.message, /Tower Reviewer preset/)
      assert.match(error.nextAction, /switch the Tower Reviewer preset row back on in the plugin page/)
      assert.doesNotMatch(`${error.message} ${error.nextAction}`, /tower-worker|tower-reviewer/)
      return true
    },
  )
  assert.equal(ctx.tower.get('agent-preset-missing'), undefined)
})

test('#121: turning one capability row off leaves a working Tower and is reported', async () => {
  const disabledTools = {
    'tower-batch': ['tower_batch'],
    'tower-import': ['tower_import'],
    'tower-leases': ['tower_resource'],
    'tower-tests': ['tower_test'],
    'tower-hmr': ['tower_reload'],
    'tower-skills': [],
  }
  for (const [id, owned] of Object.entries(disabledTools)) {
    const { ctx, tools } = makeCtx()
    compose(ctx, { skip: [id] })
    // Core surface still works.
    for (const name of ['tower_mode', 'tower_plan', 'tower_inspect', 'tower_inspect', 'tower_recover', 'tower_spawn']) {
      assert.ok(tools.has(name), `${id} off keeps ${name}`)
    }
    for (const name of owned) assert.equal(tools.has(name), false, `${id} off removes ${name}`)
    // The disabled capability is named by tower_doctor, not silently absent.
    const report = await tools.get('tower_inspect').execute({ view: 'doctor', repoRoot: makeRepo().repo }, { agent: makeAgent('agent-doctor') })
    assert.ok(
      report.components.disabled.some((entry) => entry.id === id && entry.reason === `disabled by component ${id}`),
      `${id} must be reported: ${JSON.stringify(report.components)}`,
    )
  }

  // The reviewer row is a preset component: its off state is reported too.
  const reviewer = makeCtx({ agentPresets: { list: async () => [{ id: 'tower-worker' }] } })
  compose(reviewer.ctx)
  const reviewerReport = await reviewer.tools
    .get('tower_inspect')
    .execute({ view: 'doctor', repoRoot: makeRepo().repo }, { agent: makeAgent('agent-doctor-reviewer') })
  assert.ok(
    reviewerReport.components.disabled.some(
      (entry) => entry.id === 'preset-tower-reviewer' && /disabled by component preset-tower-reviewer/.test(entry.reason),
    ),
    JSON.stringify(reviewerReport.components),
  )
})

test('#121: tower_doctor reports the full build surface, not the mounted subset', async () => {
  // The shipped default profile: the host plus the four capability rows that
  // ship on; tower-hmr is off, so 21 tools are actually registered after ADR
  // 0025 removed tower_wait. The all-on build surface is 22 tools.
  const { ctx, tools } = makeCtx()
  compose(ctx, { skip: ['tower-hmr'] })
  assert.equal(tools.size, 18, 'the bridged shipped profile mounts 16 historical handlers plus tower_script and tower_mode')
  assert.equal(tools.has('tower_reload'), false, 'tower-hmr is off')

  // The doctor's full-build concept budget is 3 (tower_script, tower_mode, optional tower_reload),
  // independent of which optional rows are mounted in this profile.
  const repo = makeRepo().repo
  // Bridge surface: 16 historical handlers + tower_script + tower_mode + tower_reload registered by compose.
  const report = await tools.get('tower_inspect').execute({ view: 'doctor' }, { agent: makeAgent('agent-doctor-surface', makeRepo().repo) })
  assert.equal(report.surface.tools, 19, 'the doctor reports the full registered surface, not just mounted optional rows')
  assert.match(report.surface.line, /tools: 19$/)
})

test('#121: tower_status also names a disabled component', async () => {
  const { ctx, tools } = makeCtx()
  compose(ctx, { skip: ['tower-batch'] })
  const repo = makeRepo().repo
  const agent = makeAgent('agent-status-components')
  await tools.get('tower_init').execute({ repoRoot: repo }, { agent })
  const status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, { agent })
  assert.ok(
    status.components.disabled.some(
      (entry) => entry.id === 'tower-batch' && entry.reason === 'disabled by component tower-batch',
    ),
    JSON.stringify(status.components),
  )
})

test('#148: survey row availability comes from the real agent-presets service', async () => {
  const withPresets = (ids) => ({
    get: (name) => (name === 'agentPresets' ? { list: async () => ids.map((id) => ({ id })) } : undefined),
  })
  assert.equal(await presetAvailable(withPresets(['tower-worker', 'tower-survey']), 'tower-survey'), true)
  assert.equal(await presetAvailable(withPresets(['tower-worker']), 'tower-survey'), false)
  // No service, or a throwing service: unknown (null), never a silent "off".
  assert.equal(await presetAvailable({ get: () => undefined }, 'tower-survey'), null)
  const broken = { get: () => ({ list: async () => { throw new Error('unavailable') } }) }
  assert.equal(await presetAvailable(broken, 'tower-survey'), null)

  // The plan path goes through tool-registry's `components.available` probe:
  // the row absent refuses the survey, the row present plans it.
  const presets = [{ id: 'tower-worker' }]
  const profile = makeCtx({ agentPresets: { list: async () => presets } })
  compose(profile.ctx)
  const { root, repo } = makeRepo()
  try {
    const agent = makeAgent('agent-survey-probe')
    await profile.tools.get('tower_init').execute({ repoRoot: repo }, { agent })
    await assert.rejects(
      () =>
        profile.tools
          .get('tower_plan')
          .execute({ repoRoot: repo, missions: [{ title: 'Survey with the row absent', kind: 'survey' }] }, { agent }),
      (error) =>
        error.code === 'invalid-argument' &&
        /the capability this mission kind needs is turned off: survey missions cannot be planned; the other kinds still can/.test(error.message) &&
        // #F80: the row id is plugin-page plumbing; the refusal names the
        // capability and the visible remedy instead.
        !/tower-survey/.test(`${error.message} ${error.nextAction}`) &&
        /turn that capability back on in the plugin page/.test(String(error.nextAction)),
    )
    presets.push({ id: 'tower-survey' })
    const planned = await profile.tools
      .get('tower_plan')
      .execute({ repoRoot: repo, missions: [{ title: 'Survey with the row present', kind: 'survey' }] }, { agent })
    assert.equal(planned.missions[0].kind, 'survey')
  } finally {
    removeTemp(root)
  }
})

test('#154: model takeover asks the human and transfers an inactive owner', async () => {
  const asked = []
  const userQuestions = {
    async ask(request) {
      asked.push(request)
      return { answers: [{ id: 'tower-ownership', selected: ['Transfer ownership'] }] }
    },
  }
  const { ctx, tools, commands } = makeCtx({ userQuestions })
  compose(ctx)
  const { root, repo } = makeRepo()
  try {
    const owner = makeAgent('owner-a', repo)
    const next = makeAgent('owner-b', repo)
    await tools.get('tower_init').execute({ repoRoot: repo }, { agent: owner })
    await callCommand(commands, next, 'on')
    const result = await tools.get('tower_mode').execute(
      { active: 'takeover', authorization: 'ticket #163 test authorization', reason: 'previous session is gone' },
      { agent: next },
    )
    assert.equal(result.approved, true)
    assert.equal(result.transferred, true)
    assert.equal(result.owner, 'owner-b')
    assert.equal(asked.length, 1)
    assert.equal(asked[0].questions[0].id, 'tower-ownership')
    assert.match(asked[0].questions[0].detail, /Current owner: owner-a/)
    assert.match(asked[0].questions[0].detail, /Reason: previous session is gone/)
    const status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, { agent: next })
    assert.equal(status.ownership.owner, 'owner-b')
    assert.equal(status.ownership.sameOwner, true)
    // ADR 0025/R414: the approved ownership question is a real human.answer for
    // the new tower (its asking session). No agents service exists in this mock
    // context, so the wake is honestly notice-only (wake:null, no marker).
    const stored = await (await Tower.open(repo)).load()
    const answers = stored.events.filter((event) => event.type === 'human.answer')
    assert.equal(answers.length, 1)
    assert.equal(answers[0].recipient, 'tower')
    assert.equal(answers[0].recipientAgentId, 'owner-b')
    assert.equal(answers[0].answer, 'Transfer ownership')
    assert.equal(answers[0].questionId, 'tower-ownership')
    assert.equal(answers[0].wake, null)
    const notice = stored.messages.find((message) => message.id === answers[0].noticeId)
    assert.equal(notice.to, 'tower')
    assert.equal(notice.eventId, answers[0].id)
    assert.equal(notice.eventType, 'human.answer')
    assert.match(notice.body, /Transfer ownership/)
    assert.equal(stored.towerAgentId, 'owner-b')
  } finally {
    removeTemp(root)
  }
})

test('#154: takeover declines, cancellation and a live owner are non-destructive', async () => {
  const asked = []
  const userQuestions = {
    async ask() {
      asked.push(true)
      return { answers: [{ id: 'tower-ownership', selected: ['Keep current owner'] }] }
    },
  }
  const { ctx, tools, commands } = makeCtx({ userQuestions })
  compose(ctx)
  const { root, repo } = makeRepo()
  try {
    const owner = makeAgent('owner-refuse-a', repo)
    const next = makeAgent('owner-refuse-b', repo)
    await tools.get('tower_init').execute({ repoRoot: repo }, { agent: owner })
    await callCommand(commands, next, 'on')
    const declined = await tools.get('tower_mode').execute(
      { active: 'takeover', authorization: 'ticket #163 test authorization', reason: 'try' },
      { agent: next },
    )
    assert.equal(declined.approved, false)
    assert.equal(declined.transferred, false)
    let status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, { agent: next })
    assert.equal(status.ownership.owner, 'owner-refuse-a')

    // A cancelled dialog must end the turn, not transfer.
    const cancelCtx = makeCtx({
      userQuestions: {
        async ask() {
          const error = new Error('cancelled')
          error.code = 'ASK_CANCELLED'
          throw error
        },
      },
    })
    compose(cancelCtx.ctx)
    const cancelAgent = makeAgent('owner-cancel-b', repo)
    await callCommand(cancelCtx.commands, cancelAgent, 'on')
    let concluded = false
    const cancelled = await cancelCtx.tools.get('tower_mode').execute(
      { active: 'takeover', authorization: 'ticket #163 test authorization', reason: 'cancel' },
      { agent: cancelAgent, concludeTurn: () => { concluded = true } },
    )
    assert.equal(cancelled.cancelled, true)
    assert.equal(cancelled.approved, false)
    assert.equal(concluded, true)

    // A live owner refuses before the dialog is shown.
    await callCommand(commands, owner, 'on')
    asked.length = 0
    await assert.rejects(
      () => tools.get('tower_mode').execute({ active: 'takeover', authorization: 'ticket #163 test authorization', reason: 'live' }, { agent: next }),
      (error) => error.code === 'owner-live',
    )
    assert.equal(asked.length, 0, 'the human is not asked when the preconditions already fail')
    // ADR 0025/R414: a declined or cancelled dialog and a refused live-owner
    // attempt produce no human.answer event/notice/wake and transfer nothing.
    const stored = await (await Tower.open(repo)).load()
    assert.equal((stored.events ?? []).filter((event) => event.type === 'human.answer').length, 0)
    assert.equal((stored.messages ?? []).filter((message) => message.eventType === 'human.answer').length, 0)
    assert.equal(stored.towerAgentId, 'owner-refuse-a')
  } finally {
    removeTemp(root)
  }
})

test('#154: human /tower takeover works without the model control gate', async () => {
  const { ctx, tools, commands } = makeCtx({ userQuestions: { ask: async () => ({ answers: [] }) } })
  apply(ctx, { mode: { allowAgentControl: false } })
  const { root, repo } = makeRepo()
  try {
    const owner = makeAgent('owner-human-a', repo)
    const next = makeAgent('owner-human-b', repo)
    await tools.get('tower_init').execute({ repoRoot: repo }, { agent: owner })
    assert.equal(tools.has('tower_mode'), true, 'reads stay available when writes are gated')
    await assert.rejects(
      () => tools.get('tower_mode').execute({ active: false, reason: 'gated' }, { agent: next }),
      (error) => error.code === 'not-authorized' && /allowAgentControl/.test(error.message),
    )
    const result = await callCommand(commands, next, 'takeover recovering a finished session')
    assert.equal(result.kind, 'success', result.text)
    assert.match(result.text, /ownership transferred from owner-human-a to owner-human-b/)
    const status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, { agent: next })
    assert.equal(status.ownership.owner, 'owner-human-b')
  } finally {
    removeTemp(root)
  }
})

test('#121: tower-tests off still rejects gates.requireTests true', async () => {
  const { ctx, commands } = makeCtx()
  compose(ctx, { skip: ['tower-tests'] })
  apply(ctx, { gates: { requireTests: true } })
  await assert.rejects(
    () => callCommand(commands, makeAgent('agent-tests-off'), ''),
    /Test evidence capability is switched off/,
  )
})

test('#121: review.mode required with the reviewer row off is locked with an explanation', async () => {
  const { ctx, commands } = makeCtx({ agentPresets: { list: async () => [{ id: 'tower-worker' }] } })
  compose(ctx)
  apply(ctx, { review: { mode: 'required' } })
  await assert.rejects(
    () => callCommand(commands, makeAgent('agent-reviewer-off'), ''),
    (error) => {
      assert.equal(error.code, 'preset-missing')
      assert.match(error.message, /Tower Reviewer preset/)
      assert.match(error.message, /review before merging is set to required/)
      assert.match(error.nextAction, /switch the Tower Reviewer preset row back on in the plugin page/)
      assert.doesNotMatch(`${error.message} ${error.nextAction}`, /tower-worker|tower-reviewer/)
      return true
    },
  )
})

test('#M66: the removed review.requireReview alias is rejected by config resolution', async () => {
  const { resolveTowerConfig } = await import('../host/config.js')
  assert.throws(
    () => resolveTowerConfig({ review: { requireReview: true } }),
    (error) => {
      assert.equal(error.code, 'config-unknown-key')
      assert.match(error.message, /review\.requireReview/)
      assert.match(error.message, /removed on 2026-11-11/)
      assert.match(error.message, /review\.mode/)
      return true
    },
  )
})

test('the retired tests.enabled switch is rejected by config resolution (#136)', async () => {
  const { resolveTowerConfig } = await import('../host/config.js')
  assert.throws(
    () => resolveTowerConfig({ gates: { requireTests: true }, tests: { enabled: false } }),
    (error) => {
      assert.equal(error.code, 'config-unknown-key')
      assert.match(error.message, /tests\.enabled/)
      return true
    },
  )
})

test('gates.requireTests with the tower-tests row off is refused at mode entry (#136)', async () => {
  __testResetComponentRegistry()
  const { ctx, commands } = makeCtx()
  apply(ctx, { gates: { requireTests: true } })
  await assert.rejects(
    () => callCommand(commands, makeAgent('agent-tests-row-off'), ''),
    (error) => {
      assert.equal(error.code, 'config-invalid')
      assert.match(error.message, /Test evidence/)
      assert.match(error.message, /stop requiring test evidence/)
      return true
    },
  )
})

test('skills provider registration is disposed with the plugin (#139)', () => {
  const { ctx, effects } = makeCtx()
  const providers = new Set()
  // The catalog the host exposes: registering returns a disposer, and only a
  // registered provider can serve skills.
  ctx.skills = {
    registerProvider(factory) {
      providers.add(factory)
      return () => providers.delete(factory)
    },
  }
  __testResetComponentRegistry()
  skills.apply(ctx)
  assert.equal(providers.size, 1, 'the catalog serves the tower provider while applied')
  // Unload the plugin the way the host does: run every collected disposer.
  for (const dispose of effects.splice(0).reverse()) dispose()
  assert.equal(providers.size, 0, 'after unload the catalog no longer serves the provider')
})

test('/tower re-validates runtime preconditions on mode entry only (#142)', async () => {
  const agent = makeAgent('agent-m142-on')
  const first = makeCtx()
  apply(first.ctx, {})
  assert.match((await callCommand(first.commands, agent, '')).text, /Tower mode ON/)

  // A later plugin load with `gates.requireTests:true` while the tower-tests row is
  // off, with the session already in Tower mode: precisely the broken state a human
  // must still be able to leave (or keep instructing) from the harness.
  __testResetComponentRegistry()
  const broken = makeCtx()
  apply(broken.ctx, { gates: { requireTests: true } })
  for (const [id, module] of CAPABILITY_MODULES) {
    if (id !== 'tower-tests') module.apply(broken.ctx)
  }

  const forwarded = await callCommand(broken.commands, agent, '继续')
  assert.equal(forwarded.kind, 'success')
  assert.match(forwarded.text, /remains on/)
  assert.match(forwarded.text, /Carried your instruction: 继续/)
  assert.equal(agent.steered.length >= 1, true, 'the instruction still reaches the agent')

  const off = await callCommand(broken.commands, agent, 'off')
  assert.equal(off.kind, 'success')
  assert.match(off.text, /Tower mode OFF/)

  // Entering is still guarded: the same broken profile refuses to switch on.
  for (const rawInput of ['on', '继续实现 P7']) {
    await assert.rejects(
      () => callCommand(broken.commands, agent, rawInput),
      (error) => {
        assert.equal(error.code, 'config-invalid')
        assert.match(error.message, /Test evidence/)
        return true
      },
      `entering with "${rawInput}" must re-validate`,
    )
  }
})
