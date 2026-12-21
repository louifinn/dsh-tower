import './helpers/ptc-stub.mjs'
// #275 human-authorized autoGitInit at the session cwd (#274/#277 cwd-only).
//
// Real temporary Git repositories and the real registered tool surface with a
// fake Host userQuestions service. Covers the decision table, dialog copy,
// approval/decline/unavailable outcomes, audit/state record, marker lifecycle
// and retry, canonical cwd handling (an explicit repoRoot is refused since
// 3.0.0) and doctor's unchanged surface.
import test, { after, afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

// Isolate Git identity/default-branch config and DSH state in one temp home.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-auth-home-'))
const gitconfig = path.join(home, '.gitconfig')
process.env.DSH_HOME = home
process.env.HOME = home
process.env.USERPROFILE = home
process.env.XDG_CONFIG_HOME = path.join(home, '.config')

const { registerTowerTools } = await import('./helpers/legacy-registry.mjs')
const { __testResetToolSurface } = await import('../host/tool-runtime.js')
const { __testResetComponentRegistry } = await import('../host/capability-registry.js')
const { __testResetRepoIdentity } = await import('../host/tool-repo.js')
const { __testResetGitInitAuthorization } = await import('../host/git-init-authorization.js')
const { configureRuntime } = await import('../host/config.js')
const { modeState } = await import('../host/mode-state.js')
const { Tower } = await import('../host/tower.js')
const { runDoctor } = await import('../host/doctor.js')
const { initAuthorizationMarkerPath, writeInitAuthorizationMarker } = await import('../adapters/git-init.js')

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env } }).trim()
}

function canon(value) {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return path.resolve(value)
  }
}

function makePlain(prefix = 'dsh-tower-init-auth-', files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const plain = path.join(root, 'plain')
  fs.mkdirSync(plain)
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(plain, relative)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, content)
  }
  return { root, plain, canonical: canon(plain) }
}

function makeGitRepo(prefix = 'dsh-tower-init-auth-repo-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo, canonical: canon(repo) }
}

function snapshotTree(dir, base = dir, out = {}) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name)
    const rel = path.relative(base, full).split(path.sep).join('/')
    if (entry.isDirectory()) {
      out[rel] = '<dir>'
      snapshotTree(full, base, out)
    } else if (entry.isFile()) {
      out[rel] = fs.readFileSync(full, 'utf8')
    }
  }
  return out
}

function approve(request) {
  return { answers: [{ id: request.questions[0].id, selected: ['Initialize anyway'] }] }
}

function questionService(handler) {
  const asked = []
  return {
    asked,
    service: {
      async ask(request) {
        asked.push(request)
        return await handler(request, asked.length)
      },
    },
  }
}

function makeCtx(options = {}) {
  __testResetToolSurface()
  __testResetComponentRegistry()
  const tools = new Map()
  const events = []
  const subagents = {
    list: () => ['spawn'],
    async startActivation() {
      return { childId: 'child-1', result: Promise.resolve({ stopReason: 'completed', output: [], diagnostic: null }) }
    },
    async sendMessage() {},
    async listDescendants() {
      return []
    },
    interrupt() {},
  }
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }] }
  const ctx = {
    emit(name, payload) {
      events.push({ name, payload })
    },
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'userQuestions') return options.userQuestions
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      if (name === 'agents') return options.agents
      return undefined
    },
    provide() {},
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
  return { ctx, tools, events }
}

function execFor(id, cwd, options = {}) {
  const header = { cwd }
  if (options.agentPreset) header.agentPreset = options.agentPreset
  const session = { header, ...(options.sessionId ? { id: options.sessionId } : {}) }
  return {
    agent: { id, session },
    signal: options.signal,
    ...(options.turnId !== undefined ? { turnId: options.turnId } : {}),
  }
}

async function call(tools, name, args, exec) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} is registered`)
  return await tool.execute(args, exec)
}

async function expectError(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

function initActivityLines(commonDir) {
  const file = path.join(commonDir, 'dsh-tower', 'activity.jsonl')
  if (!fs.existsSync(file)) return []
  return fs
    .readFileSync(file, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((entry) => entry.type === 'init')
}

beforeEach(() => {
  __testResetToolSurface()
  __testResetComponentRegistry()
  __testResetRepoIdentity()
  __testResetGitInitAuthorization()
  modeState.clear()
  configureRuntime({})
  fs.rmSync(gitconfig, { force: true })
})

afterEach(() => {
  configureRuntime({})
  modeState.clear()
})

after(() => removeTemp(home))

test('#275 approval: dialog precedes git init/lock, bootstraps an empty-commit repo, records state+activity+event, removes marker', async () => {
  const { root, plain, canonical } = makePlain('dsh-tower-init-auth-approve-', {
    'notes.txt': 'keep me\n',
    'sub/todo.md': 'todo\n',
  })
  const signal = new AbortController().signal
  let observed = null
  const { asked, service } = questionService(async (request) => {
    observed = {
      request,
      gitAbsent: !fs.existsSync(path.join(plain, '.git')),
      towerDirAbsent: !fs.existsSync(path.join(plain, '.git', 'dsh-tower')),
      worktreeTowerDirAbsent: !fs.existsSync(path.join(plain, 'dsh-tower')),
      lock: modeState.get('tower-a')?.lock ?? null,
    }
    return approve(request)
  })
  modeState.set('tower-a', { on: true })
  configureRuntime({ init: { autoGitInit: true }, mode: { workspaceLock: true } })
  const rootAgent = {
    id: 'tower-a', status: 'idle', calls: [],
    followup(message) { this.calls.push({ delivery: 'followup', message }) },
    steer() { throw new Error('an idle tower must not be steered') },
  }
  const { tools, events } = makeCtx({ userQuestions: service, agents: { get: (id) => (id === rootAgent.id ? rootAgent : undefined) } })
  const exec = execFor('tower-a', plain, { signal, sessionId: 'session-1' })
  try {
    const result = await call(tools, 'tower_init', { auto_git_init: true }, exec)
    assert.ok(observed, 'the dialog was asked')
    assert.equal(observed.gitAbsent, true, 'no .git exists while the human decides')
    assert.equal(observed.towerDirAbsent, true, 'no Tower state dir exists while the human decides')
    assert.equal(observed.worktreeTowerDirAbsent, true)
    assert.equal(observed.lock, null, 'no workspace lock is held while waiting for the human')
    assert.equal(modeState.get('tower-a')?.lock, undefined, 'tower_init never acquires the workspace lock around the dialog')
    assert.equal(asked.length, 1)

    const request = observed.request
    assert.equal(request.agent, exec.agent)
    assert.equal(request.signal, signal)
    assert.equal(request.questions.length, 1)
    const question = request.questions[0]
    assert.equal(question.id, 'tower-git-init-authorization')
    assert.deepEqual(question.options.map((option) => [option.id, option.label]), [
      ['initialize', 'Initialize anyway'],
      ['cancel', 'Cancel'],
    ])
    assert.ok(question.question.includes(canonical), 'question names the canonical cwd')
    for (const expected of [
      canonical,
      'not a Git repository',
      '2 existing file(s)',
      'untracked',
      'mission worktrees',
      `git init at ${canonical}`,
      'empty initial commit',
      'tower_init',
    ]) {
      assert.ok(question.detail.includes(expected), `dialog detail names "${expected}": ${question.detail}`)
    }

    assert.equal(result.created, true)
    assert.equal(canon(result.repoRoot), canonical)
    // The bootstrap commit starts at revision 0; the recorded wake-attempt marker is one following transaction.
    assert.equal(result.revision, 1)
    const authorization = result.authorization
    assert.ok(authorization, 'result carries the authorization summary')
    assert.ok(Number.isFinite(authorization.at) && authorization.at > 0)
    assert.equal(authorization.method, 'userQuestions')
    assert.equal(authorization.channel, 'userQuestions')
    assert.equal(authorization.cwd, canonical)
    assert.equal(authorization.gitInit, true)
    assert.equal(authorization.answer, 'initialize')
    assert.equal(authorization.sessionId, 'session-1')
    assert.equal(authorization.actorId, 'tower-a')
    assert.match(authorization.headCommit, /^[0-9a-f]{40}$/)

    const commonDir = path.join(canonical, '.git')
    const head = git(plain, ['rev-parse', 'HEAD'])
    assert.equal(authorization.headCommit, head, 'recorded headCommit is the repository initial commit')
    assert.equal(git(plain, ['rev-list', '--count', 'HEAD']), '1', 'exactly one empty initial commit')
    assert.equal(git(plain, ['log', '-1', '--format=%s']), 'tower: initial empty commit')
    assert.equal(git(plain, ['ls-tree', '-r', '--name-only', 'HEAD']), '', 'existing files are not committed')
    assert.equal(git(plain, ['log', '-1', '--format=%an <%ae>']), 'dsh-tower <dsh-tower@localhost>', 'fixed fallback identity when Git has none configured')
    assert.deepEqual(git(plain, ['status', '--porcelain']).split('\n').filter(Boolean).sort(), ['?? notes.txt', '?? sub/'])
    assert.equal(fs.readFileSync(path.join(plain, 'notes.txt'), 'utf8'), 'keep me\n', 'existing files stay untouched')
    assert.equal(fs.readFileSync(path.join(plain, 'sub', 'todo.md'), 'utf8'), 'todo\n')

    const tower = await Tower.open(plain)
    const state = await tower.load()
    assert.equal(state.revision, result.revision, 'the returned revision includes the wake-attempt marker write')
    assert.equal(state.schemaVersion, 5)
    assert.deepEqual(state.authorization, authorization)
    // ADR 0025/R414: the approved bootstrap dialog is a real human.answer for
    // the newly recorded tower, committed with the initial state and followed
    // by one best-effort idle followup whose attempt marker is persisted.
    const answers = (state.events ?? []).filter((event) => event.type === 'human.answer')
    assert.equal(answers.length, 1)
    assert.equal(answers[0].recipient, 'tower')
    assert.equal(answers[0].recipientAgentId, 'tower-a')
    assert.equal(answers[0].questionId, 'tower-git-init-authorization')
    assert.equal(answers[0].answer, 'Initialize anyway')
    assert.equal(answers[0].wake.attempted, true)
    assert.equal(answers[0].wake.delivery, 'followup')
    const answerNotice = state.messages.find((message) => message.id === answers[0].noticeId)
    assert.equal(answerNotice.to, 'tower')
    assert.equal(answerNotice.from, 'tower-events')
    assert.equal(answerNotice.eventId, answers[0].id)
    assert.equal(answerNotice.eventType, 'human.answer')
    assert.match(answerNotice.body, /Initialize anyway/)
    assert.equal(rootAgent.calls.length, 1)
    assert.equal(rootAgent.calls[0].message.source.kind, 'tower-events')
    assert.equal(rootAgent.calls[0].message.source.summary.includes('event human.answer'), true)
    assert.equal(canon(state.repoRoot), canonical)
    assert.equal(canon(state.commonDir), canon(commonDir))
    assert.equal(fs.existsSync(initAuthorizationMarkerPath(commonDir)), false, 'marker removed after success')
    assert.equal(
      fs.readdirSync(path.join(commonDir, 'dsh-tower')).some((name) => name.includes('tmp') || name.includes('init-authorization')),
      false,
      'no marker or temp file remains',
    )

    const initLines = initActivityLines(commonDir)
    assert.equal(initLines.length, 1, 'one init activity line records the authorized initialization')
    assert.match(initLines[0].text, /authorized git init via userQuestions by tower-a/)
    assert.ok(initLines[0].text.includes(canonical))
    assert.ok(initLines[0].text.includes(head.slice(0, 12)))

    const initEvents = events.filter((entry) => entry.name === 'tower/init')
    assert.equal(initEvents.length, 1)
    assert.deepEqual(initEvents[0].payload.value.authorization, authorization, 'existing tower/init event carries the authorization summary')
    assert.equal(events.some((entry) => /auth/i.test(entry.name) && entry.name !== 'tower/init'), false, 'no new authorization event name')
  } finally {
    removeTemp(root)
  }
})

test('#275 identity: custom user.name/email + init.defaultBranch respected, per-field and fixed fallback, headCommit exact', async () => {
  // Fallback identity + untouched default branch.
  const fallback = makePlain('dsh-tower-init-auth-fallback-', { 'file.txt': 'x\n' })
  configureRuntime({ init: { autoGitInit: true } })
  try {
    const { service } = questionService(approve)
    const { tools } = makeCtx({ userQuestions: service })
    const result = await call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-fallback', fallback.plain, { signal: new AbortController().signal }))
    assert.equal(git(fallback.plain, ['log', '-1', '--format=%an|%ae']), 'dsh-tower|dsh-tower@localhost')
    const branch = git(fallback.plain, ['symbolic-ref', '--short', 'HEAD'])
    assert.equal(result.base, branch)
    assert.equal(result.authorization.headCommit, git(fallback.plain, ['rev-parse', 'HEAD']))
    assert.equal(git(fallback.plain, ['rev-list', '--count', 'HEAD']), '1')
  } finally {
    removeTemp(fallback.root)
  }

  // Configured identity and default branch in the user's global Git config.
  fs.writeFileSync(gitconfig, '[user]\n\tname = Ada Lovelace\n\temail = ada@example.test\n[init]\n\tdefaultBranch = trunk\n')
  const custom = makePlain('dsh-tower-init-auth-custom-', { 'existing.md': 'stay\n' })
  try {
    const { service, asked } = questionService(approve)
    const { tools } = makeCtx({ userQuestions: service })
    const result = await call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-custom', custom.plain, { signal: new AbortController().signal }))
    assert.equal(asked.length, 1)
    assert.equal(git(custom.plain, ['symbolic-ref', '--short', 'HEAD']), 'trunk', 'git init respects init.defaultBranch')
    assert.equal(result.base, 'trunk')
    assert.equal(git(custom.plain, ['log', '-1', '--format=%an|%ae']), 'Ada Lovelace|ada@example.test')
    assert.equal(result.authorization.headCommit, git(custom.plain, ['rev-parse', 'HEAD']))
    assert.equal(git(custom.plain, ['rev-list', '--count', 'HEAD']), '1')
    assert.equal(git(custom.plain, ['ls-tree', '-r', '--name-only', 'HEAD']), '')
    assert.match(git(custom.plain, ['status', '--porcelain']), /\?\? existing\.md/)
  } finally {
    fs.rmSync(gitconfig, { force: true })
    removeTemp(custom.root)
  }

  // Only one identity field configured: the missing field uses the fixed fallback.
  fs.writeFileSync(gitconfig, '[user]\n\tname = Grace Hopper\n')
  const partial = makePlain('dsh-tower-init-auth-partial-')
  try {
    const { service } = questionService(approve)
    const { tools } = makeCtx({ userQuestions: service })
    await call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-partial', partial.plain, { signal: new AbortController().signal }))
    assert.equal(git(partial.plain, ['log', '-1', '--format=%an|%ae']), 'Grace Hopper|dsh-tower@localhost')
  } finally {
    removeTemp(partial.root)
  }
})

test('#275 policy: init.autoGitInit is the master switch; auto_git_init:true cannot override it and false always narrows without prompting', async () => {
  const { root, plain } = makePlain('dsh-tower-init-auth-policy-', { 'notes.txt': 'keep\n' })
  const { asked, service } = questionService(approve)
  const { tools } = makeCtx({ userQuestions: service })
  const exec = execFor('tower-policy', plain, { signal: new AbortController().signal })
  const before = snapshotTree(plain)
  try {
    configureRuntime({})
    await expectError(() => call(tools, 'tower_init', { auto_git_init: true }, exec), 'repo-invalid', /not a Git repository.*init\.autoGitInit|init\.autoGitInit.*not enabled/i)
    assert.equal(asked.length, 0, 'disabled config: no dialog even when the call asks for auto_git_init:true')
    assert.deepEqual(snapshotTree(plain), before)
    assert.equal(fs.existsSync(path.join(plain, '.git')), false)

    configureRuntime({ init: { autoGitInit: true } })
    await expectError(() => call(tools, 'tower_init', { auto_git_init: false }, exec), 'repo-invalid', /auto_git_init:false|explicitly disabled/i)
    await expectError(() => call(tools, 'tower_init', { autoGitInit: false }, exec), 'repo-invalid', /auto_git_init:false|explicitly disabled/i)
    assert.equal(asked.length, 0, 'call-level false narrows the enabled policy without a dialog')
    assert.deepEqual(snapshotTree(plain), before)
    assert.equal(fs.existsSync(path.join(plain, '.git')), false)
  } finally {
    removeTemp(root)
  }
})

test('#275 declines/cancels/unanswered/unavailable: catalogued errors, zero side effects, same-turn fail-fast, later-turn re-ask', async () => {
  const { root, plain } = makePlain('dsh-tower-init-auth-decline-', { 'notes.txt': 'keep\n' })
  let mode = 'cancel-label'
  const { asked, service } = questionService((request) => {
    if (mode === 'cancel-label') return { answers: [{ id: request.questions[0].id, selected: ['Cancel'] }] }
    if (mode === 'cancel-id') return { answers: [{ id: request.questions[0].id, selected: ['cancel'] }] }
    if (mode === 'other') return { answers: [{ id: request.questions[0].id, selected: ['Keep current state'] }] }
    if (mode === 'custom') return { answers: [{ id: request.questions[0].id, selected: ['Initialize anyway'], custom: 'do not' }] }
    if (mode === 'multi') return { answers: [{ id: request.questions[0].id, selected: ['Initialize anyway', 'Cancel'] }] }
    if (mode === 'empty-selected') return { answers: [{ id: request.questions[0].id, selected: [] }] }
    if (mode === 'empty') return { answers: [] }
    if (mode === 'no-answer') return undefined
    if (mode === 'ask-cancelled') {
      const error = new Error('cancelled')
      error.cause = { code: 'ASK_CANCELLED' }
      throw error
    }
    if (mode === 'timeout') {
      const error = new Error('timed out')
      error.code = 'ASK_TIMED_OUT'
      throw error
    }
    if (mode === 'ask-error') throw new Error('userQuestions transport failed')
    return approve(request)
  })
  configureRuntime({ init: { autoGitInit: true } })
  const { tools } = makeCtx({ userQuestions: service })
  const before = snapshotTree(plain)
  try {
    for (const [label, value, pattern] of [
      ['cancel-label', 'cancel-label', /cancelled|not authorized/i],
      ['cancel-id', 'cancel-id', /cancelled|not authorized/i],
      ['other', 'other', /declined|not authorized/i],
      ['custom', 'custom', /cancelled|declined|not authorized/i],
      ['multi', 'multi', /cancelled|declined|not authorized/i],
      ['empty-selected', 'empty-selected', /declined|not authorized/i],
      ['empty', 'empty', /no answer|not authorized/i],
      ['no-answer', 'no-answer', /no answer|not authorized/i],
      ['ask-cancelled', 'ask-cancelled', /cancelled|not authorized/i],
      ['timeout', 'timeout', /no answer|not authorized/i],
    ]) {
      mode = value
      await expectError(
        () => call(tools, 'tower_init', { auto_git_init: true }, execFor(`tower-${label}`, plain, { signal: new AbortController().signal })),
        'approval-declined',
        pattern,
      )
      assert.deepEqual(snapshotTree(plain), before, `${label}: zero side effects`)
      assert.equal(fs.existsSync(path.join(plain, '.git')), false, `${label}: no .git`)
    }
    assert.equal(asked.length, 10, 'each declined attempt asked exactly once')

    mode = 'ask-error'
    const askedBeforeFailure = asked.length
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-ask-error', plain, { signal: new AbortController().signal })),
      'approval-unavailable',
      /userQuestions|failed/i,
    )
    assert.equal(asked.length, askedBeforeFailure + 1)
    assert.deepEqual(snapshotTree(plain), before)

    // No userQuestions service, or a service without ask(): fail closed.
    const withoutService = makeCtx({})
    await expectError(
      () => call(withoutService.tools, 'tower_init', { auto_git_init: true }, execFor('tower-no-service', plain, { signal: new AbortController().signal })),
      'approval-unavailable',
      /userQuestions/i,
    )
    const withoutAsk = makeCtx({ userQuestions: {} })
    await expectError(
      () => call(withoutAsk.tools, 'tower_init', { auto_git_init: true }, execFor('tower-no-ask', plain, { signal: new AbortController().signal })),
      'approval-unavailable',
      /userQuestions/i,
    )
    assert.deepEqual(snapshotTree(plain), before, 'unavailable channel leaves zero side effects')

    // Same-turn fail-fast: even a service that would now approve is not asked
    // again for the same turn signal; a fresh signal (later turn) asks again.
    const sameTurnSignal = new AbortController().signal
    mode = 'cancel-label'
    const askedBeforeSameTurn = asked.length
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-same-turn', plain, { signal: sameTurnSignal })),
      'approval-declined',
      /cancelled|declined/i,
    )
    assert.equal(asked.length, askedBeforeSameTurn + 1)
    mode = 'approve'
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-same-turn', plain, { signal: sameTurnSignal })),
      'approval-declined',
      /already declined|fails fast|without asking/i,
    )
    assert.equal(asked.length, askedBeforeSameTurn + 1, 'same turn repeat never re-dials the dialog')
    assert.equal(fs.existsSync(path.join(plain, '.git')), false)
    const later = await call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-same-turn', plain, { signal: new AbortController().signal }))
    assert.equal(later.created, true, 'a later turn may ask again and approve')
    assert.equal(asked.length, askedBeforeSameTurn + 2)
    assert.equal(fs.existsSync(path.join(plain, '.git')), true)

    // A later turn identified by an explicit turn id also re-asks.
    const second = makePlain('dsh-tower-init-auth-turn-', { 'notes.txt': 'keep\n' })
    try {
      mode = 'cancel-label'
      const beforeTurnId = asked.length
      await expectError(
        () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-turn-id', second.plain, { turnId: 'turn-1' })),
        'approval-declined',
        /cancelled|declined/i,
      )
      await expectError(
        () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-turn-id', second.plain, { turnId: 'turn-1' })),
        'approval-declined',
        /already declined|fails fast|without asking/i,
      )
      assert.equal(asked.length, beforeTurnId + 1)
      mode = 'approve'
      const done = await call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-turn-id', second.plain, { turnId: 'turn-2' }))
      assert.equal(done.created, true)
      assert.equal(asked.length, beforeTurnId + 2)
    } finally {
      removeTemp(second.root)
    }
  } finally {
    removeTemp(root)
  }
})

test('#275 git-init succeeds/tower-init fails: repo+marker kept, no state; a new session retries without re-prompt and folds the marker', async () => {
  const { root, plain, canonical } = makePlain('dsh-tower-init-auth-retry-', { 'notes.txt': 'notes\n' })
  const { asked, service } = questionService(approve)
  configureRuntime({ init: { autoGitInit: true } })
  const { tools } = makeCtx({ userQuestions: service })
  const commonDir = path.join(canonical, '.git')
  const markerFile = initAuthorizationMarkerPath(commonDir)
  try {
    const exec = execFor('tower-first', plain, { signal: new AbortController().signal, sessionId: 'session-first' })
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true, base: 'missing-branch' }, exec),
      'invalid-argument',
      /does not exist locally/,
    )
    assert.equal(asked.length, 1)
    assert.equal(fs.existsSync(path.join(plain, '.git')), true, 'initialized repository is kept')
    assert.equal(fs.existsSync(markerFile), true, 'authorized marker survives the failed tower_init')
    assert.equal(fs.existsSync(path.join(plain, 'dsh-tower')), false, 'marker is under the git common dir, never in the worktree')
    assert.equal(fs.existsSync(path.join(commonDir, 'dsh-tower', 'state.json')), false, 'no Tower state was created')
    assert.equal(fs.existsSync(path.join(commonDir, 'dsh-tower', 'activity.jsonl')), false, 'no activity was written')
    if (process.platform !== 'win32') assert.equal(fs.statSync(markerFile).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(path.dirname(markerFile)), ['init-authorization.json'], 'atomic write leaves no temp file')

    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    const head = git(plain, ['rev-parse', 'HEAD'])
    assert.equal(marker.cwd, canonical)
    assert.equal(marker.method, 'userQuestions')
    assert.equal(marker.channel, 'userQuestions')
    assert.equal(marker.gitInit, true)
    assert.equal(marker.answer, 'initialize')
    assert.equal(marker.sessionId, 'session-first')
    assert.equal(marker.actorId, 'tower-first')
    assert.equal(marker.headCommit, head)
    assert.ok(Number.isFinite(marker.at) && marker.at > 0)
    assert.equal(git(plain, ['rev-list', '--count', 'HEAD']), '1')
    assert.equal(git(plain, ['ls-tree', '-r', '--name-only', 'HEAD']), '')
    assert.equal(git(plain, ['log', '-1', '--format=%s']), 'tower: initial empty commit')
    assert.equal(fs.readFileSync(path.join(plain, 'notes.txt'), 'utf8'), 'notes\n')

    // New session, new agent and no userQuestions service at all: the retry
    // must not prompt; it sees the Git root with commits and folds the marker.
    const retry = makeCtx({})
    const result = await call(retry.tools, 'tower_init', {}, execFor('tower-retry', plain, { signal: new AbortController().signal, sessionId: 'session-retry' }))
    assert.equal(asked.length, 1, 'retry never re-prompts')
    assert.equal(result.created, true)
    assert.deepEqual(result.authorization, marker)
    const state = await (await Tower.open(plain)).load()
    assert.deepEqual(state.authorization, marker)
    assert.equal(state.towerAgentId, 'tower-retry')
    assert.equal(git(plain, ['rev-parse', 'HEAD']), head, 'retry creates no second commit')
    assert.equal(fs.existsSync(markerFile), false, 'marker removed once state records it')
    const initLines = initActivityLines(commonDir)
    assert.equal(initLines.length, 1)
    assert.match(initLines[0].text, /authorized git init via userQuestions by tower-first/)
    assert.ok(initLines[0].text.includes(head.slice(0, 12)))
    assert.ok(initLines[0].text.includes(canonical))
  } finally {
    removeTemp(root)
  }
})

test('#275 pending marker: folded into an existing state once; untrusted when from another cwd or malformed, never prompting', async () => {
  // Existing legacy state with a matching pending marker (e.g. state landed but
  // marker deletion failed): the next tower_init folds it and removes it.
  const seeded = makeGitRepo('dsh-tower-init-auth-fold-')
  const markerRecord = {
    at: 1767225600000,
    method: 'userQuestions',
    channel: 'userQuestions',
    cwd: seeded.canonical,
    gitInit: true,
    answer: 'initialize',
    sessionId: 'session-fold',
    actorId: 'tower-fold',
    headCommit: git(seeded.repo, ['rev-parse', 'HEAD']),
  }
  const { tools } = makeCtx({})
  try {
    await call(tools, 'tower_init', {}, execFor('tower-legacy', seeded.repo))
    const before = await (await Tower.open(seeded.repo)).load()
    assert.equal(before.authorization, undefined)
    const commonDir = path.join(seeded.canonical, '.git')
    await writeInitAuthorizationMarker(commonDir, markerRecord)
    const folded = await call(tools, 'tower_init', {}, execFor('tower-legacy', seeded.repo))
    assert.equal(folded.created, false)
    assert.equal(folded.revision, before.revision + 1)
    assert.deepEqual(folded.authorization, markerRecord)
    const after = await (await Tower.open(seeded.repo)).load()
    assert.deepEqual(after.authorization, markerRecord)
    assert.equal(fs.existsSync(initAuthorizationMarkerPath(commonDir)), false)
    const foldLines = initActivityLines(commonDir).filter((entry) => /authorized git init/.test(entry.text))
    assert.equal(foldLines.length, 1)
    assert.match(foldLines[0].text, /authorized git init via userQuestions by tower-fold/)
    // Already recorded identically: a later normal init is quiet and idempotent.
    await writeInitAuthorizationMarker(commonDir, markerRecord)
    const again = await call(tools, 'tower_init', {}, execFor('tower-legacy', seeded.repo))
    assert.equal(again.revision, after.revision)
    assert.equal(fs.existsSync(initAuthorizationMarkerPath(commonDir)), false, 'matching marker cleaned up without another revision')
  } finally {
    removeTemp(seeded.root)
  }

  // A valid-shaped marker recorded for a different cwd is never trusted.
  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-auth-other-'))
  const otherDir = path.join(otherRoot, 'other')
  fs.mkdirSync(otherDir)
  const foreignTarget = makeGitRepo('dsh-tower-init-auth-untrusted-')
  try {
    const markerFile = initAuthorizationMarkerPath(path.join(foreignTarget.canonical, '.git'))
    const forged = { ...markerRecord, cwd: canon(otherDir), actorId: 'tower-other', sessionId: 'session-other' }
    await writeInitAuthorizationMarker(path.join(foreignTarget.canonical, '.git'), forged)
    const result = await call(tools, 'tower_init', {}, execFor('tower-legacy', foreignTarget.repo))
    assert.equal(result.created, true)
    assert.equal('authorization' in result, false, 'marker for another cwd is not folded into the result')
    const state = await (await Tower.open(foreignTarget.repo)).load()
    assert.equal(state.authorization, undefined, 'state records no authorization from another cwd')
    assert.equal(fs.existsSync(markerFile), true, 'foreign marker is left untouched, neither trusted nor consumed')
    assert.equal(initActivityLines(path.join(foreignTarget.canonical, '.git')).some((entry) => /authorized git init/.test(entry.text)), false)

    // A malformed marker naming this cwd is also not trusted.
    fs.writeFileSync(markerFile, JSON.stringify({ ...forged, cwd: foreignTarget.canonical, answer: 'yes' }))
    const second = await call(tools, 'tower_init', {}, execFor('tower-legacy', foreignTarget.repo))
    assert.equal(second.created, false)
    assert.equal('authorization' in second, false)
    assert.equal((await (await Tower.open(foreignTarget.repo)).load()).authorization, undefined)
    assert.equal(fs.existsSync(markerFile), true)
  } finally {
    removeTemp(otherRoot)
    removeTemp(foreignTarget.root)
  }
})

test('#275 decision table: Git root with commits is normal init with no prompt; subdir, linked worktree, broken .git, foreign repo and unborn/orphan HEAD refuse before any prompt/init', async () => {
  const { asked, service } = questionService(approve)
  configureRuntime({ init: { autoGitInit: true } })
  const { tools } = makeCtx({ userQuestions: service })
  const roots = []
  try {
    // Git repository root with commits: normal tower_init, no authorization prompt.
    const normal = makeGitRepo('dsh-tower-init-auth-normal-')
    roots.push(normal.root)
    const initialized = await call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-normal', normal.repo, { signal: new AbortController().signal }))
    assert.equal(initialized.created, true)
    assert.equal('authorization' in initialized, false)
    assert.equal((await (await Tower.open(normal.repo)).load()).authorization, undefined)
    assert.equal(asked.length, 0, 'a Git root with commits never prompts')

    // Subdirectory of a repository root.
    const subRepo = makeGitRepo('dsh-tower-init-auth-subdir-')
    roots.push(subRepo.root)
    const subdir = path.join(subRepo.repo, 'src')
    fs.mkdirSync(subdir)
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-subdir', subdir, { signal: new AbortController().signal })),
      'repo-invalid',
      /subdirectory|repository root/i,
    )
    assert.equal(fs.existsSync(path.join(subdir, '.git')), false)
    assert.equal(fs.existsSync(path.join(subRepo.canonical, '.git', 'dsh-tower', 'state.json')), false)

    // Linked worktree used as the main session.
    const worktree = path.join(subRepo.root, 'linked-wt')
    git(subRepo.repo, ['worktree', 'add', '-b', 'linked-check', worktree])
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-worktree', worktree, { signal: new AbortController().signal })),
      'repo-invalid',
      /linked worktree|main checkout/i,
    )
    assert.equal(fs.existsSync(path.join(subRepo.canonical, '.git', 'dsh-tower', 'state.json')), false)

    // Broken .git directory (missing HEAD/objects): never treated as non-Git.
    const brokenDir = makePlain('dsh-tower-init-auth-brokendir-', { 'keep.txt': 'x\n' })
    roots.push(brokenDir.root)
    fs.mkdirSync(path.join(brokenDir.plain, '.git'))
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-broken-dir', brokenDir.plain, { signal: new AbortController().signal })),
      'repo-invalid',
      /broken|HEAD|repair/i,
    )
    assert.equal(fs.existsSync(path.join(brokenDir.plain, '.git', 'objects')), false, 'git init never ran over the broken .git directory')
    assert.equal(fs.existsSync(path.join(brokenDir.plain, '.git', 'HEAD')), false)

    // Broken .git pointer file to a missing gitdir.
    const brokenFile = makePlain('dsh-tower-init-auth-brokenfile-', { 'keep.txt': 'x\n' })
    roots.push(brokenFile.root)
    const pointer = path.join(brokenFile.plain, '.git')
    fs.writeFileSync(pointer, 'gitdir: ../missing-gitdir\n')
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-broken-file', brokenFile.plain, { signal: new AbortController().signal })),
      'repo-invalid',
      /broken|gitdir|repair/i,
    )
    assert.equal(fs.readFileSync(pointer, 'utf8'), 'gitdir: ../missing-gitdir\n', 'broken pointer is untouched')

    // Git repository with unborn HEAD.
    const unbornRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-auth-unborn-'))
    roots.push(unbornRoot)
    const unborn = path.join(unbornRoot, 'repo')
    fs.mkdirSync(unborn)
    git(unborn, ['init'])
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-unborn', unborn, { signal: new AbortController().signal })),
      'repo-invalid',
      /make an initial commit first|unborn HEAD/i,
    )
    assert.throws(() => git(unborn, ['rev-parse', '--verify', 'HEAD']))
    assert.equal(fs.existsSync(path.join(unborn, '.git', 'dsh-tower', 'state.json')), false)

    // Orphan current HEAD with commits still on another branch.
    const orphanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-auth-orphan-'))
    roots.push(orphanRoot)
    const orphan = path.join(orphanRoot, 'repo')
    fs.mkdirSync(orphan)
    git(orphan, ['init'])
    git(orphan, ['config', 'user.email', 'tower@test'])
    git(orphan, ['config', 'user.name', 'Tower Test'])
    fs.writeFileSync(path.join(orphan, 'README.md'), 'seed\n')
    git(orphan, ['add', '-A'])
    git(orphan, ['commit', '-m', 'seed'])
    git(orphan, ['checkout', '--orphan', 'orphan-branch'])
    assert.notEqual(git(orphan, ['rev-list', '--count', '--all']), '0')
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-orphan', orphan, { signal: new AbortController().signal })),
      'repo-invalid',
      /make an initial commit first|unborn HEAD/i,
    )
    assert.throws(() => git(orphan, ['rev-parse', '--verify', 'HEAD']))

    // #277: explicit repoRoot is an undeclared key, refused with the 3.0.0 migration
    // message from a non-Git cwd, before any prompt, git init or state write.
    const plainCwd = makePlain('dsh-tower-init-auth-explicit-')
    roots.push(plainCwd.root)
    await expectError(
      () => call(tools, 'tower_init', { repoRoot: normal.repo, auto_git_init: true }, execFor('tower-explicit', plainCwd.plain, { signal: new AbortController().signal })),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    assert.equal(fs.existsSync(path.join(plainCwd.plain, '.git')), false)

    // Foreign repository carrying another repository's state is refused before prompt.
    const foreign = makeGitRepo('dsh-tower-init-auth-foreign-')
    roots.push(foreign.root)
    fs.mkdirSync(path.join(foreign.canonical, '.git', 'dsh-tower'), { recursive: true })
    const copiedState = path.join(foreign.canonical, '.git', 'dsh-tower', 'state.json')
    fs.copyFileSync(path.join(normal.canonical, '.git', 'dsh-tower', 'state.json'), copiedState)
    const copiedBefore = fs.readFileSync(copiedState, 'utf8')
    await expectError(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('tower-foreign', foreign.repo, { signal: new AbortController().signal })),
      'repo-invalid',
      /belongs to repository|commonDir|Tower state/i,
    )
    assert.equal(fs.readFileSync(copiedState, 'utf8'), copiedBefore, 'foreign state untouched')
    assert.equal(fs.existsSync(initAuthorizationMarkerPath(path.join(foreign.canonical, '.git'))), false)

    assert.equal(asked.length, 0, 'none of these rows opened an authorization dialog')
  } finally {
    for (const root of roots) removeTemp(root)
  }
})

test('#275/#277 cwd-only init: a junction cwd is canonicalized and recorded canonically; repoRoot is refused before any prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-init-auth-canonical-'))
  const plain = path.join(root, 'plain')
  const alias = path.join(root, 'alias')
  const other = makeGitRepo('dsh-tower-init-auth-canonical-other-')
  fs.mkdirSync(plain)
  fs.writeFileSync(path.join(plain, 'notes.txt'), 'x\n')
  let linked = false
  try {
    fs.symlinkSync(plain, alias, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
    const { asked, service } = questionService(approve)
    configureRuntime({ init: { autoGitInit: true } })
    const { tools } = makeCtx({ userQuestions: service })

    // #277: repoRoot is refused even when it is the canonical spelling of cwd,
    // before any prompt, git init, marker or state write.
    await expectError(
      () => call(
        tools,
        'tower_init',
        { repoRoot: alias, auto_git_init: true },
        execFor('tower-alias-refused', alias, { signal: new AbortController().signal, sessionId: 'session-alias-refused' }),
      ),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    assert.equal(asked.length, 0, 'the refused repoRoot call never opens an authorization dialog')
    assert.equal(fs.existsSync(path.join(plain, '.git')), false, 'no git init after the refused repoRoot call')

    // The cwd-only call from the junction spelling prompts once and records the canonical directory.
    const result = await call(
      tools,
      'tower_init',
      { auto_git_init: true },
      execFor('tower-alias', alias, { signal: new AbortController().signal, sessionId: 'session-alias' }),
    )
    assert.equal(result.created, true)
    assert.equal(result.authorization.cwd, canon(plain), 'authorization records the canonical cwd')
    assert.equal(canon(result.repoRoot), canon(plain))
    const state = await (await Tower.open(plain)).load()
    assert.equal(state.authorization.cwd, canon(plain))
    assert.equal(canon(state.repoRoot), canon(plain))
    assert.equal(asked.length, 1)
    assert.ok(asked[0].questions[0].detail.includes(canon(plain)), 'dialog shows the canonical cwd, not the alias spelling')

    // A different explicit repoRoot from another plain cwd is refused before any prompt.
    const second = path.join(root, 'second')
    fs.mkdirSync(second)
    await expectError(
      () => call(tools, 'tower_init', { repoRoot: other.repo, auto_git_init: true }, execFor('tower-mismatch', second, { signal: new AbortController().signal })),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    assert.equal(asked.length, 1, 'a call carrying repoRoot never prompts')
    assert.equal(fs.existsSync(path.join(second, '.git')), false)
    assert.equal(fs.existsSync(path.join(other.canonical, '.git', 'dsh-tower', 'state.json')), false)
  } finally {
    if (linked) fs.unlinkSync(alias)
    removeTemp(root)
    removeTemp(other.root)
  }
})

test('#275 doctor unchanged: no authorization check for legacy or authorized repositories', async () => {
  const legacyRepo = makeGitRepo('dsh-tower-init-auth-doctor-legacy-')
  const plain = makePlain('dsh-tower-init-auth-doctor-', { 'notes.txt': 'x\n' })
  try {
    const { tools } = makeCtx({})
    await call(tools, 'tower_init', {}, execFor('tower-doc-legacy', legacyRepo.repo))
    const legacyTower = await Tower.open(legacyRepo.repo)
    const legacyState = await legacyTower.load()
    assert.equal(legacyState.authorization, undefined)
    const legacyReport = await runDoctor({ tower: legacyTower, ctx: { get: () => undefined }, agent: execFor('tower-doc-legacy', legacyRepo.repo).agent })
    assert.equal(legacyReport.checks.find((check) => check.id === 'workspace-identity').status, 'pass')
    assert.equal(legacyReport.checks.some((check) => /authorization/i.test(check.id)), false, 'legacy state without authorization gets no new doctor check')

    const { service } = questionService(approve)
    configureRuntime({ init: { autoGitInit: true } })
    const authorizedCtx = makeCtx({ userQuestions: service })
    await call(authorizedCtx.tools, 'tower_init', { auto_git_init: true }, execFor('tower-doc-auth', plain.plain, { signal: new AbortController().signal }))
    const authorizedTower = await Tower.open(plain.plain)
    const authorizedState = await authorizedTower.load()
    assert.ok(authorizedState.authorization)
    const authorizedReport = await runDoctor({ tower: authorizedTower, ctx: { get: () => undefined }, agent: execFor('tower-doc-auth', plain.plain).agent })
    assert.equal(authorizedReport.checks.find((check) => check.id === 'workspace-identity').status, 'pass')
    assert.equal(authorizedReport.checks.some((check) => /authorization/i.test(check.id)), false)
    assert.deepEqual(
      authorizedReport.checks.map((check) => check.id),
      legacyReport.checks.map((check) => check.id),
      'doctor has no authorization row for either state',
    )
  } finally {
    removeTemp(legacyRepo.root)
    removeTemp(plain.root)
  }
})
