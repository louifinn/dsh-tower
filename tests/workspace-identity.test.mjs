import './helpers/ptc-stub.mjs'
// #274: strict cwd-only Tower workspace identity baseline.
//
// Covers the enforcement matrix: canonical cwd == Tower repository root for
// repo-scoped tools and tower_init, mode entry from non-Git with notice,
// tower_reload escape hatch, spawned child common-dir checks, workspace-lock
// identity mismatches, doctor's workspace-identity row and no-write refusals.
import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ws-identity-home-'))
process.env.DSH_HOME = home
test.after(() => removeTemp(home))

const { registerTowerTools } = await import('./helpers/legacy-registry.mjs')
const { __testResetToolSurface } = await import('../host/tool-runtime.js')
const { __testResetComponentRegistry } = await import('../host/capability-registry.js')
const { __testResetRepoIdentity, resolveToolRepoRoot } = await import('../host/tool-repo.js')
const { createWorkspaceHook, modeState } = await import('../host/mode-state.js')
const { Tower } = await import('../host/tower.js')
const { runDoctor } = await import('../host/doctor.js')
const { workspaceIdentityCheck } = await import('../host/doctor-identity.js')
const { createExposureGate, installExposureGate } = await import('../host/exposure.js')
const { openTowerFor } = await import('../host/mode-state.js')
const { exists } = await import('../adapters/store.js')
const { apply } = await import('./helpers/legacy-registry.mjs')
const { configureRuntime } = await import('../host/config.js')

function approvingQuestions(log = []) {
  return {
    async ask(request) {
      log.push(request)
      return { answers: [{ id: request.questions[0].id, selected: ['Initialize anyway'] }] }
    },
  }
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function canon(value) {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return path.resolve(value)
  }
}

function makeRepo(prefix = 'dsh-tower-ws-id-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo, commonDir: path.join(canon(repo), '.git') }
}

function makePlain(prefix = 'dsh-tower-ws-plain-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const plain = path.join(root, 'plain')
  fs.mkdirSync(plain)
  return { root, plain }
}

function fakeSubagents() {
  let seq = 0
  const activations = []
  return {
    activations,
    list: () => ['spawn'],
    async startActivation(input) {
      seq += 1
      activations.push(input)
      return {
        childId: `child-${seq}`,
        result: new Promise(() => {}), // #448: keep the manual plan attempt live until the worker reports through the protocol
      }
    },
    async sendMessage() {},
    async listDescendants() {
      return []
    },
    interrupt() {},
  }
}

function makeCtx(options = {}) {
  __testResetComponentRegistry()
  __testResetToolSurface()
  const tools = new Map()
  const subagents = fakeSubagents()
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }] }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      if (name === 'userQuestions') return options.userQuestions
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
  return { ctx, tools, subagents }
}

function makePluginCtx(storePath, userQuestions, extraConfig = {}) {
  const tools = new Map()
  const commands = new Map()
  const effects = []
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    get(name) {
      if (name === 'userQuestions') return userQuestions
      return undefined
    },
    provide() {},
    inject(_deps, callback) {
      callback({
        commands: {
          register(definition) {
            commands.set(definition.name, definition)
            return () => {}
          },
        },
      })
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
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
  }
  apply(ctx, { mode: { storePath }, ...extraConfig })
  return {
    ctx,
    tools,
    commands,
    dispose() {
      for (const effect of effects.reverse()) {
        try {
          effect()
        } catch {
          // best effort cleanup
        }
      }
    },
  }
}

function execFor(id, cwd, options = {}) {
  const header = {}
  if (cwd !== undefined) header.cwd = cwd
  if (options.agentPreset) header.agentPreset = options.agentPreset
  if (options.parentSession) header.parentSession = options.parentSession
  return { agent: { id, session: { header } }, signal: undefined }
}

async function call(tools, name, args, exec) {
  const tool = tools.get(name)
  assert.ok(tool, `${name} registered`)
  return tool.execute(args, exec)
}

async function expectCode(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `expected ${code}, got ${error.code}: ${error.message}`)
    if (pattern) assert.match(error.message, pattern)
    return true
  })
}

function snapshotWriteSet(repo) {
  const state = path.join(repo, '.git', 'dsh-tower', 'state.json')
  const activity = path.join(repo, '.git', 'dsh-tower', 'activity.jsonl')
  return {
    state: fs.existsSync(state) ? fs.readFileSync(state, 'utf8') : null,
    activity: fs.existsSync(activity) ? fs.readFileSync(activity, 'utf8') : null,
  }
}

async function initOwner(tools, repo, owner = 'owner-a') {
  await call(tools, 'tower_init', {}, execFor(owner, repo))
  return owner
}

afterEach(() => {
  __testResetRepoIdentity()
  __testResetToolSurface()
  __testResetComponentRegistry()
  modeState.clear()
})

test('#274 main session: repository-root cwd accepts tools; symlink/case variants canonicalize', async () => {
  const { root, repo } = makeRepo()
  const { tools } = makeCtx()
  const exec = execFor('owner-a', repo)
  const alias = path.join(root, 'repo-alias')
  let linked = false
  try {
    await call(tools, 'tower_init', {}, exec)
    const planned = await call(tools, 'tower_plan', { missions: [{ title: 'cwd identity', scope: ['src/**'], kind: 'build' }] }, exec)
    assert.equal(planned.missions.length, 1)
    const status = await call(tools, 'tower_inspect', { view: 'status' }, exec)
    assert.equal(canon(status.repoRoot), canon(repo))

    // #277: repoRoot is no longer accepted, even when it equals cwd.
    await expectCode(
      () => call(tools, 'tower_inspect', { view: 'status', repoRoot: repo }, exec),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )

    // A symlink/junction spelling of the root resolves to the same identity.
    fs.symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir')
    linked = true
    const viaAlias = await call(tools, 'tower_inspect', { view: 'status' }, execFor('owner-a', alias))
    assert.equal(canon(viaAlias.repoRoot), canon(repo))

    if (process.platform === 'win32') {
      const upper = repo.toUpperCase()
      const viaCase = await call(tools, 'tower_inspect', { view: 'status' }, execFor('owner-a', upper))
      assert.equal(canon(viaCase.repoRoot), canon(repo))
    }

    // Trailing separators (and repeated separators) canonicalize to the same root.
    const trailing = `${repo}${path.sep}`
    const viaTrailing = await call(tools, 'tower_inspect', { view: 'status' }, execFor('owner-a', trailing))
    assert.equal(canon(viaTrailing.repoRoot), canon(repo))
    const viaDoubleTrailing = await call(tools, 'tower_inspect', { view: 'status' }, execFor('owner-a', `${trailing}${path.sep}`))
    assert.equal(canon(viaDoubleTrailing.repoRoot), canon(repo))

    // tower_init takes no repository argument: the cwd alone selects the root,
    // and symlink/canonical/trailing spellings of it are all the same identity.
    const reinitAlias = await call(tools, 'tower_init', {}, execFor('owner-a', alias))
    assert.equal(reinitAlias.created, false)
    assert.equal(canon(reinitAlias.repoRoot), canon(repo))
    const reinitCanonical = await call(tools, 'tower_init', {}, execFor('owner-a', repo))
    assert.equal(reinitCanonical.created, false)
    assert.equal(canon(reinitCanonical.repoRoot), canon(repo))
    const reinitTrailing = await call(tools, 'tower_init', {}, execFor('owner-a', trailing))
    assert.equal(reinitTrailing.created, false)
    assert.equal(canon(reinitTrailing.repoRoot), canon(repo))
  } finally {
    if (linked) fs.unlinkSync(alias)
    removeTemp(root)
  }
})

test('#274 main session: subdirectory, linked worktree and foreign repo are repo-invalid with no writes', async () => {
  const { root, repo } = makeRepo()
  const foreign = makeRepo('dsh-tower-ws-foreign-')
  const { tools } = makeCtx()
  const owner = 'owner-a'
  const subdir = path.join(repo, 'src')
  fs.mkdirSync(subdir)
  const worktree = path.join(root, 'linked-wt')
  git(repo, ['worktree', 'add', '-b', 'linked-check', worktree])
  const worktreeSubdir = path.join(worktree, 'src')
  fs.mkdirSync(worktreeSubdir)
  try {
    await initOwner(tools, repo, owner)
    const before = snapshotWriteSet(repo)

    await expectCode(
      () => call(tools, 'tower_inspect', { view: 'status' }, execFor(owner, subdir)),
      'repo-invalid',
      /subdirectory|repository root/i,
    )
    await expectCode(
      () => call(tools, 'tower_plan', { missions: [{ title: 'nope', scope: ['x/**'] }] }, execFor(owner, subdir)),
      'repo-invalid',
      /repository root/i,
    )
    await expectCode(
      () => call(tools, 'tower_inspect', { view: 'status' }, execFor(owner, worktree)),
      'repo-invalid',
      /linked worktree|main checkout/i,
    )
    // A subdirectory inside a linked worktree reports the main checkout root
    // as the required root, never the linked worktree root (R409 N409.1).
    await assert.rejects(
      () => call(tools, 'tower_inspect', { view: 'status' }, execFor(owner, worktreeSubdir)),
      (error) => {
        assert.equal(error.code, 'repo-invalid')
        assert.equal(canon(error.details?.requiredRoot), canon(repo), 'requiredRoot is the main checkout root')
        assert.notEqual(canon(error.details?.requiredRoot), canon(worktree))
        assert.ok(error.message.includes(canon(repo)), 'message names the main checkout root')
        assert.match(error.message, /linked worktree|main checkout/i)
        return true
      },
    )
    // #277: a foreign cwd cannot select the state by naming repoRoot; the
    // removed key is refused as undeclared before any repository lookup.
    await expectCode(
      () => call(tools, 'tower_inspect', { view: 'status', repoRoot: repo }, execFor(owner, foreign.repo)),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    // A copied/mismatched state under the foreign repo is refused with both paths.
    fs.mkdirSync(path.join(foreign.repo, '.git', 'dsh-tower'), { recursive: true })
    fs.copyFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), path.join(foreign.repo, '.git', 'dsh-tower', 'state.json'))
    await expectCode(
      () => call(tools, 'tower_inspect', { view: 'status' }, execFor(owner, foreign.repo)),
      'repo-invalid',
      /belongs to repository|Tower state/i,
    )
    assert.deepEqual(snapshotWriteSet(repo), before, 'refused calls leave the real repository untouched')
  } finally {
    removeTemp(root)
    removeTemp(foreign.root)
  }
})

test('#274/#277 state/lock mismatch: undeclared repoRoot, mismatched commonDir and workspace lock are refused', async () => {
  const a = makeRepo('dsh-tower-ws-a-')
  const b = makeRepo('dsh-tower-ws-b-')
  const { tools } = makeCtx()
  try {
    await initOwner(tools, a.repo, 'owner-a')
    const before = snapshotWriteSet(a.repo)

    // #277: the removed repoRoot is an undeclared key, refused before any write.
    await expectCode(
      () => call(tools, 'tower_plan', { repoRoot: b.repo, missions: [{ title: 'foreign explicit', scope: ['x/**'] }] }, execFor('owner-a', a.repo)),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    assert.deepEqual(snapshotWriteSet(a.repo), before, 'the refused repoRoot call writes nothing to the cwd repository')
    // A bound workspace lock pointing at another commonDir is identity, not workspace-busy.
    modeState.set('owner-a', { on: true, lock: { token: 't', commonDir: b.commonDir } })
    await expectCode(
      () => call(tools, 'tower_plan', { missions: [{ title: 'foreign lock', scope: ['x/**'] }] }, execFor('owner-a', a.repo)),
      'repo-invalid',
      /workspace lock|commonDir/i,
    )
    modeState.clear()
    // Direct workspace hook refusal uses repo-invalid for an already-bound lock mismatch.
    modeState.set('owner-a', { on: true, lock: { token: 't', commonDir: b.commonDir } })
    await expectCode(
      () => createWorkspaceHook().ensure(a.repo, execFor('owner-a', a.repo), 'tower_plan'),
      'repo-invalid',
      /workspace lock identity mismatch|commonDir/i,
    )
    // State whose commonDir names another repository is refused.
    modeState.clear()
    const statePath = path.join(a.repo, '.git', 'dsh-tower', 'state.json')
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    state.commonDir = b.commonDir
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
    const corrupted = snapshotWriteSet(a.repo)
    await expectCode(
      () => call(tools, 'tower_inspect', { view: 'status' }, execFor('owner-a', a.repo)),
      'repo-invalid',
      /commonDir|Tower state/i,
    )
    assert.deepEqual(snapshotWriteSet(a.repo), corrupted, 'mismatch refusal writes no state or activity')
    assert.notEqual(before.state, corrupted.state)
  } finally {
    removeTemp(a.root)
    removeTemp(b.root)
  }
})

test('#274 tower_mode: non-Git entry is allowed with tower_init notice; exposed tools refuse non-Git; reload still escapes', async () => {
  const { root, plain } = makePlain()
  const plugin = makePluginCtx(path.join(root, 'mode-store'))
  const { tools } = makeCtx()
  const agent = execFor('owner-a', plain)
  try {
    const outcome = await call(plugin.tools, 'tower_mode', { active: true, reason: 'start in a new directory' }, agent)
    assert.equal(outcome.ok, true)
    assert.equal(outcome.mode, 'on')
    assert.match(outcome.notice, /not a Git repository/i)
    assert.match(outcome.notice, /tower_init/i)
    const read = await call(plugin.tools, 'tower_mode', {}, agent)
    assert.equal(read.mode, 'on')
    assert.match(read.notice, /tower_init/i)

    // Repo-scoped tools stay exposed in a non-Git cwd and return the actionable refusal.
    const gate = createExposureGate({
      modeOn: (key) => key === 'owner-a',
      presetOf: () => null,
      stateExists: async (a) => {
        try {
          const tower = await openTowerFor(a)
          return await exists(tower.paths.state)
        } catch {
          return true
        }
      },
    })
    assert.equal(await gate('tower_script', { agent: agent.agent }), true)
    const dispose = installExposureGate({
      modeOn: (key) => key === 'owner-a',
      presetOf: () => null,
      stateExists: async () => true,
    })
    try {
      assert.equal(await gate('tower_script', { agent: agent.agent }), true)
    } finally {
      dispose()
    }

    const before = fs.readdirSync(plain)
    await expectCode(
      () => call(tools, 'tower_plan', { missions: [{ title: 'no repo', scope: ['x/**'] }] }, agent),
      'repo-invalid',
      /not a Git repository.*tower_init/i,
    )
    await expectCode(
      () => call(tools, 'tower_init', {}, agent),
      'repo-invalid',
      /not a git repository|autoGitInit/i,
    )
    assert.deepEqual(fs.readdirSync(plain), before, 'non-Git repo refusals write nothing')
    assert.equal(modeState.get('owner-a').on, true)

    // tower_reload keeps its no-repository escape hatch (no cwd-repo requirement).
    assert.equal(await resolveToolRepoRoot('tower_reload', {}, agent), null)
    await expectCode(
      () => call(tools, 'tower_reload', {}, agent),
      'reload-unavailable',
    )
  } finally {
    plugin.dispose()
    removeTemp(root)
  }
})

test('#274 R409 N409.4: tower_init at cwd clears the stale non-Git tower_mode identity notice', async () => {
  const { root, plain } = makePlain('dsh-tower-ws-notice-clear-')
  const modeStore = path.join(root, 'mode-store')
  const asked = []
  const plugin = makePluginCtx(modeStore, approvingQuestions(asked), { init: { autoGitInit: true } })
  const agent = execFor('owner-a', plain)
  try {
    const entered = await call(plugin.tools, 'tower_mode', { active: true, reason: 'initialize this directory next' }, agent)
    assert.equal(entered.ok, true)
    assert.match(entered.notice, /tower_init/i)
    const before = await call(plugin.tools, 'tower_mode', {}, agent)
    assert.match(before.notice, /tower_init/i, 'non-Git entry carries the tower_init notice')

    const init = await call(plugin.tools, 'tower_init', { auto_git_init: true }, agent)
    assert.equal(asked.length, 1, '#275: the human authorize dialog preceded git init')
    assert.equal(init.created, true)
    const after = await call(plugin.tools, 'tower_mode', {}, agent)
    assert.equal(after.mode, 'on')
    assert.equal('notice' in after, false, 'the stale identity notice is cleared after successful init')
    assert.equal(modeState.get('owner-a').identityNotice, null)
    const persisted = JSON.parse(fs.readFileSync(path.join(modeStore, 'modes.json'), 'utf8'))
    const persistedEntry = persisted.modes?.['owner-a']
    assert.ok(persistedEntry, 'mode entry persisted')
    assert.equal(persistedEntry.identityNotice, null, 'cleared notice is persisted too')
  } finally {
    plugin.dispose()
    configureRuntime({})
    modeState.clear()
    removeTemp(root)
  }
})

test('#274 tower_mode: subdirectory, linked worktree, broken .git and foreign state refuse repo-invalid with notice-free no write', async () => {
  const { root, repo } = makeRepo()
  const subdir = path.join(repo, 'sub')
  fs.mkdirSync(subdir)
  const worktree = path.join(root, 'wt-mode')
  git(repo, ['worktree', 'add', '-b', 'mode-linked', worktree])
  const worktreeSubdir = path.join(worktree, 'src')
  fs.mkdirSync(worktreeSubdir)
  const brokenRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ws-broken-mode-'))
  fs.mkdirSync(path.join(brokenRoot, '.git'))
  const { tools } = makeCtx()
  const modeStore = path.join(root, 'mode-store')
  const plugin = makePluginCtx(modeStore)
  try {
    await initOwner(tools, repo, 'owner-a')
    for (const cwd of [subdir, worktree, worktreeSubdir, brokenRoot]) {
      await assert.rejects(
        () => call(plugin.tools, 'tower_mode', { active: true, reason: 'refused entry' }, execFor('new-mode-agent', cwd)),
        (error) => {
          assert.equal(error.code, 'repo-invalid')
          if (cwd === worktreeSubdir) {
            assert.equal(canon(error.details?.requiredRoot), canon(repo), 'mode refusal inside a linked worktree names the main checkout root')
          }
          return true
        },
      )
      assert.equal(modeState.get('new-mode-agent'), undefined, 'refused mode entry writes no in-memory mode')
      assert.equal(fs.existsSync(path.join(modeStore, 'modes.json')), false, 'refused entry writes no mode store')
    }
    // State belonging to another repository is a foreign-repository refusal.
    const other = makeRepo('dsh-tower-ws-mode-foreign-')
    try {
      fs.mkdirSync(path.join(other.repo, '.git', 'dsh-tower'), { recursive: true })
      fs.copyFileSync(path.join(repo, '.git', 'dsh-tower', 'state.json'), path.join(other.repo, '.git', 'dsh-tower', 'state.json'))
      await expectCode(
        () => call(plugin.tools, 'tower_mode', { active: true, reason: 'foreign state' }, execFor('new-mode-agent', other.repo)),
        'repo-invalid',
        /another repository|Tower state/i,
      )
    } finally {
      removeTemp(other.root)
    }
  } finally {
    plugin.dispose()
    removeTemp(root)
    removeTemp(brokenRoot)
  }
})

test('#274/#277 tower_init: cwd-only without repoRoot, non-Git autoGitInit only at cwd, broken/unborn/subdir/linked refused', async () => {
  const a = makeRepo()
  const b = makeRepo('dsh-tower-ws-init-other-')
  const plain = makePlain('dsh-tower-ws-init-plain-')
  const asked = []
  const { tools } = makeCtx({ userQuestions: approvingQuestions(asked) })
  try {
    // #277: repoRoot is no longer part of tower_init; any supplied value is an
    // undeclared key refused with the 3.0.0 migration message, even a different path.
    await expectCode(
      () => call(tools, 'tower_init', { repoRoot: b.repo }, execFor('owner-a', a.repo)),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    assert.equal(fs.existsSync(path.join(a.repo, '.git', 'dsh-tower', 'state.json')), false)
    assert.equal(fs.existsSync(path.join(b.repo, '.git', 'dsh-tower', 'state.json')), false)

    const init = await call(tools, 'tower_init', {}, execFor('owner-a', a.repo))
    assert.equal(init.created, true)
    assert.equal(canon(init.repoRoot), canon(a.repo))

    // autoGitInit initializes only the session cwd; a foreign repoRoot cannot select b and never prompts.
    await expectCode(
      () => call(tools, 'tower_init', { repoRoot: b.repo, auto_git_init: true }, execFor('owner-b', plain.plain)),
      'invalid-argument',
      /3\.0\.0 removed the explicit repoRoot parameter/,
    )
    assert.equal(fs.existsSync(path.join(b.repo, '.git', 'dsh-tower', 'state.json')), false)
    assert.equal(asked.length, 0, '#275: the foreign explicit repoRoot was refused before any prompt')
    configureRuntime({ init: { autoGitInit: true } })
    let made
    try {
      made = await call(tools, 'tower_init', { auto_git_init: true }, execFor('owner-plain', plain.plain))
    } finally {
      configureRuntime({})
    }
    assert.equal(asked.length, 1, '#275: the enabled autoGitInit prompt preceded the cwd bootstrap')
    assert.equal(made.created, true)
    assert.equal(canon(made.repoRoot), canon(plain.plain))
    assert.equal(git(plain.plain, ['rev-list', '--count', 'HEAD']), '1')

    // Subdirectory and linked worktree are refused.
    const subdir = path.join(a.repo, 'src')
    fs.mkdirSync(subdir)
    await expectCode(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('owner-a', subdir)),
      'repo-invalid',
      /subdirectory|repository root/i,
    )
    const wt = path.join(a.root, 'wt-init')
    git(a.repo, ['worktree', 'add', '-b', 'init-linked', wt])
    await expectCode(
      () => call(tools, 'tower_init', {}, execFor('owner-a', wt)),
      'repo-invalid',
      /linked worktree|main checkout/i,
    )
    const wtSubdir = path.join(wt, 'src')
    fs.mkdirSync(wtSubdir)
    await assert.rejects(
      () => call(tools, 'tower_init', { auto_git_init: true }, execFor('owner-a', wtSubdir)),
      (error) => {
        assert.equal(error.code, 'repo-invalid')
        assert.equal(canon(error.details?.requiredRoot), canon(a.repo), 'init refusal inside a linked worktree names the main checkout root')
        assert.ok(error.message.includes(canon(a.repo)))
        return true
      },
    )

    // Broken .git is never treated as non-Git and never auto-initialized.
    const broken = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ws-init-broken-'))
    try {
      fs.mkdirSync(path.join(broken, '.git'))
      await expectCode(
        () => call(tools, 'tower_init', { auto_git_init: true }, execFor('owner-broken', broken)),
        'repo-invalid',
        /broken|HEAD|Git/i,
      )
      assert.equal(fs.existsSync(path.join(broken, '.git', 'objects')), false, 'git init never ran over broken .git')
      assert.equal(fs.existsSync(path.join(broken, '.git', 'dsh-tower', 'state.json')), false)
    } finally {
      removeTemp(broken)
    }

    // Git root with unborn HEAD is refused with "make an initial commit first", no prompt/auto commit.
    const unbornRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ws-init-unborn-'))
    const unborn = path.join(unbornRoot, 'repo')
    fs.mkdirSync(unborn)
    try {
      git(unborn, ['init'])
      await expectCode(
        () => call(tools, 'tower_init', { auto_git_init: true }, execFor('owner-unborn', unborn)),
        'repo-invalid',
        /make an initial commit first|unborn HEAD/i,
      )
      let count = null
      try {
        count = git(unborn, ['rev-list', '--count', '--all'])
      } catch {
        count = null
      }
      assert.ok(count === null || count === '0', 'Tower must not create an automatic initial commit')
      assert.equal(fs.existsSync(path.join(unborn, '.git', 'dsh-tower', 'state.json')), false)
    } finally {
      removeTemp(unbornRoot)
    }

    // An orphan/unborn current HEAD is refused even when other branches still
    // contain commits (R409 N409.6: verify HEAD, not any ref).
    const orphanRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-ws-init-orphan-'))
    const orphan = path.join(orphanRoot, 'repo')
    fs.mkdirSync(orphan)
    try {
      git(orphan, ['init'])
      git(orphan, ['config', 'user.email', 'tower@test'])
      git(orphan, ['config', 'user.name', 'Tower Test'])
      fs.writeFileSync(path.join(orphan, 'README.md'), 'seed\n')
      git(orphan, ['add', '-A'])
      git(orphan, ['commit', '-m', 'seed'])
      git(orphan, ['checkout', '--orphan', 'orphan-branch'])
      assert.ok(git(orphan, ['rev-list', '--count', '--all']) !== '0', 'another branch still has a commit')
      assert.throws(() => git(orphan, ['rev-parse', '--verify', 'HEAD']), 'the current orphan HEAD has no commit')
      await expectCode(
        () => call(tools, 'tower_init', { auto_git_init: true }, execFor('owner-orphan', orphan)),
        'repo-invalid',
        /make an initial commit first|unborn HEAD/i,
      )
      assert.throws(() => git(orphan, ['rev-parse', '--verify', 'HEAD']), 'Tower must not create an automatic commit on the orphan HEAD')
      assert.equal(fs.existsSync(path.join(orphan, '.git', 'dsh-tower', 'state.json')), false)
      assert.equal(asked.length, 1, '#275: subdirectory/linked-worktree/broken/.git/unborn refusals never prompt')
    } finally {
      removeTemp(orphanRoot)
    }
  } finally {
    configureRuntime({})
    removeTemp(a.root)
    removeTemp(b.root)
    removeTemp(plain.root)
  }
})

test('#274 child identity: same commonDir worktree works; mismatched child or forged row refuses before tool execution', async () => {
  const a = makeRepo('dsh-tower-ws-child-a-')
  const b = makeRepo('dsh-tower-ws-child-b-')
  const { tools, subagents } = makeCtx()
  const owner = 'owner-a'
  try {
    await initOwner(tools, a.repo, owner)
    const planned = await call(tools, 'tower_plan', {
      missions: [{ title: 'child identity', scope: ['src/**'], kind: 'build', tasks: ['do work'] }],
    }, execFor(owner, a.repo))
    const missionId = planned.missions[0].id
    const spawned = await call(tools, 'tower_spawn', { missionId, role: 'worker' }, execFor(owner, a.repo))
    const childId = spawned.agentId ?? spawned.rosterEntry?.agentId
    assert.ok(childId, 'spawn reported a child agent id')
    const tower = await Tower.open(a.repo)
    const state = await tower.load()
    const row = state.roster.find((entry) => entry.agentId === childId)
    assert.ok(row, 'roster row exists')
    assert.equal(canon(row.expectedCommonDir), canon(a.commonDir), 'roster row records canonical parent common dir')
    const worktree = state.missions.find((m) => m.id === missionId).worktree.path
    assert.ok(worktree && fs.existsSync(worktree), 'mission worktree exists')

    // Legitimate child in the mission worktree resolves to the same commonDir and may use its tools.
    const childExec = execFor(childId, worktree, { agentPreset: 'tower-worker', parentSession: owner })
    const inbox = await call(tools, 'tower_inbox', {}, childExec)
    assert.ok(inbox && typeof inbox === 'object')
    const roster = await call(tools, 'tower_inspect', { view: 'roster' }, childExec)
    assert.ok(Array.isArray(roster.roster ?? roster.rows ?? []))
    const noted = await call(tools, 'tower_mission', { id: missionId, note: 'child in its own worktree' }, childExec)
    assert.ok(noted && typeof noted === 'object')

    // A reviewer row recorded directly through the host Tower binding is also
    // asserted against the parent common dir (recordSpawn override remembers it).
    const reviewerId = 'reviewer-direct-1'
    await tower.recordSpawn({
      missionId,
      name: 'reviewer-m1',
      role: 'reviewer',
      agentId: reviewerId,
      parentSessionId: owner,
      cwd: worktree,
      branch: row.branch,
      reviewCommit: 'a'.repeat(40),
      expectedCommonDir: a.commonDir,
    })
    const reviewerExec = execFor(reviewerId, worktree, { agentPreset: 'tower-reviewer', parentSession: owner })
    const reviewerInbox = await call(tools, 'tower_inbox', {}, reviewerExec)
    assert.ok(reviewerInbox && typeof reviewerInbox === 'object')
    await expectCode(
      () => call(tools, 'tower_inbox', {}, execFor(reviewerId, b.repo, { agentPreset: 'tower-reviewer', parentSession: owner })),
      'repo-invalid',
      /parent repository|common dir/i,
    )

    // R409 F319-2: doctor's workspace-identity row accepts a sanctioned child
    // in its mission worktree (same parent commonDir), both with the recorded
    // expectedCommonDir and for a legacy roster row that omits it.
    const childDoctor = await call(tools, 'tower_inspect', { view: 'doctor' }, childExec)
    const childDoctorRow = childDoctor.checks.find((entry) => entry.id === 'workspace-identity')
    assert.ok(childDoctorRow, 'doctor returns a workspace-identity row for the spawned child')
    assert.equal(childDoctorRow.status, 'pass', `sanctioned worktree child passes doctor: ${childDoctorRow.detail}`)
    assert.match(childDoctorRow.detail, /spawned child|shares parent repository/i)

    const statePath = path.join(a.repo, '.git', 'dsh-tower', 'state.json')
    const legacy = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    const legacyRow = legacy.roster.find((entry) => entry.agentId === childId)
    assert.ok(typeof legacyRow.expectedCommonDir === 'string', 'new roster rows record expectedCommonDir')
    delete legacyRow.expectedCommonDir
    fs.writeFileSync(statePath, JSON.stringify(legacy, null, 2))
    const legacyDoctor = await call(tools, 'tower_inspect', { view: 'doctor' }, childExec)
    const legacyDoctorRow = legacyDoctor.checks.find((entry) => entry.id === 'workspace-identity')
    assert.equal(legacyDoctorRow.status, 'pass', `legacy child row falls back to state.commonDir: ${legacyDoctorRow.detail}`)
    assert.match(legacyDoctorRow.detail, /shares parent repository commonDir/i)

    const before = snapshotWriteSet(a.repo)
    // A child whose cwd is a foreign repository is refused before its tool handler runs.
    await expectCode(
      () => call(tools, 'tower_mission', { id: missionId, note: 'must not land' }, execFor(childId, b.repo, { agentPreset: 'tower-worker', parentSession: owner })),
      'repo-invalid',
      /parent repository|common dir/i,
    )
    assert.deepEqual(snapshotWriteSet(a.repo), before, 'cross-repo child refusal writes nothing')

    // A roster row whose expected commonDir disagrees with the child's resolved repository is refused.
    const forged = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    forged.roster.find((entry) => entry.agentId === childId).expectedCommonDir = b.commonDir
    fs.writeFileSync(statePath, JSON.stringify(forged, null, 2))
    const forgedBefore = snapshotWriteSet(a.repo)
    await expectCode(
      () => call(tools, 'tower_mission', { id: missionId, note: 'forged row' }, childExec),
      'repo-invalid',
      /parent repository|common dir/i,
    )
    assert.deepEqual(snapshotWriteSet(a.repo), forgedBefore, 'forged child identity refusal writes nothing')
    assert.equal(subagents.activations.length, 1)
  } finally {
    removeTemp(a.root)
    removeTemp(b.root)
  }
})

test('#274 doctor workspace-identity: pass, missing-cwd warn, subdir/mismatch/lock fail with remedies', async () => {
  const a = makeRepo('dsh-tower-ws-doc-a-')
  const b = makeRepo('dsh-tower-ws-doc-b-')
  const { tools } = makeCtx()
  try {
    await initOwner(tools, a.repo, 'owner-a')
    const tower = await Tower.open(a.repo)
    const state = await tower.load()
    const pass = await workspaceIdentityCheck({ tower, state, agent: execFor('owner-a', a.repo).agent })
    assert.equal(pass.id, 'workspace-identity')
    assert.equal(pass.status, 'pass')
    assert.match(pass.detail, /session cwd/i)
    assert.match(pass.detail, /commonDir/i)

    const missing = await workspaceIdentityCheck({ tower, state, agent: { id: 'embed' } })
    assert.equal(missing.status, 'warn')
    assert.match(missing.action, /cwd/i)

    const sub = path.join(a.repo, 'src')
    fs.mkdirSync(sub)
    const subReport = await workspaceIdentityCheck({ tower, state, agent: execFor('owner-a', sub).agent })
    assert.equal(subReport.status, 'fail')
    assert.ok(subReport.detail.includes(canon(a.repo)))
    assert.match(subReport.action, /start a session whose cwd/i)

    const wrongLock = await workspaceIdentityCheck({ tower, state, agent: execFor('owner-a', a.repo).agent, lockCommonDir: b.commonDir })
    assert.equal(wrongLock.status, 'fail')
    assert.ok(wrongLock.detail.includes(canon(b.commonDir)))
    assert.match(wrongLock.action, /\/tower off/i)

    // State repoRoot and commonDir disagreements are each reported with both paths.
    const wrongRoot = await workspaceIdentityCheck({ tower, state: { ...state, repoRoot: b.repo }, agent: execFor('owner-a', a.repo).agent })
    assert.equal(wrongRoot.status, 'fail')
    assert.ok(wrongRoot.detail.includes(canon(b.repo)))
    assert.match(wrongRoot.action, /start the session at|restore state/i)
    const wrongCommon = await workspaceIdentityCheck({ tower, state: { ...state, commonDir: b.commonDir }, agent: execFor('owner-a', a.repo).agent })
    assert.equal(wrongCommon.status, 'fail')
    assert.ok(wrongCommon.detail.includes(canon(b.commonDir)))
    assert.match(wrongCommon.action, /restore state\.json|common dir/i)

    // Direct doctor run reports the row as a fail, read-only.
    const report = await runDoctor({ tower, ctx: { get: () => undefined }, agent: execFor('owner-a', sub).agent })
    const row = report.checks.find((entry) => entry.id === 'workspace-identity')
    assert.equal(row.status, 'fail')
    assert.ok(Array.isArray(report.checks))

    // No session agent at all stays a warning, not a fabricated pass.
    const noAgent = await runDoctor({ tower, ctx: { get: () => undefined }, agent: null })
    assert.equal(noAgent.checks.find((entry) => entry.id === 'workspace-identity').status, 'warn')
  } finally {
    removeTemp(a.root)
    removeTemp(b.root)
  }
})
