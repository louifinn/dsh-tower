import './helpers/ptc-stub.mjs'
// #277: 3.0.0 removes the explicit `repoRoot` parameter from the tool contract.
//
// Proves the whole baseline:
//  - no advertised tool schema (all 22 registered definitions and every
//    ToolInputs contract) contains `repoRoot`, and the generated tools
//    reference omits it;
//  - no runtime source in the tool layer reads `args.repoRoot`/`normalized.repoRoot`
//    or the deleted explicitRepoRoot/boundRepoRoot helpers;
//  - a `repoRoot` key on ANY registered tool (tower_mode included) is refused
//    through the undeclared-key path with the 3.0.0 migration message, even
//    when it equals cwd or is undefined, with zero repository/board/lock/
//    activity/state mutation and nothing created at a supplied foreign path;
//  - headless/embedded callers migrate by session cwd: `tower_init` without
//    `repoRoot` works at a Git root and through the M320 human-authorized
//    non-Git path, while a non-Git cwd with autoGitInit disabled is refused.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-reporoot-removal-home-'))
process.env.DSH_HOME = home

const { loadShippedToolSurface } = await import('../scripts/lib/tool-surface.mjs')
const { ToolInputs } = await import('../domain/contracts/tool-inputs/index.js')
const { JOB_DIGEST_EXCLUDED_KEYS } = await import('../domain/jobs.js')
const { SESSION_TOOL_ARG_KEYS, __testResetToolSurface } = await import('../host/tool-runtime.js')
const { __testResetRepoIdentity } = await import('../host/tool-repo.js')
const { __testResetComponentRegistry } = await import('../host/capability-registry.js')
const { __testResetGitInitAuthorization } = await import('../host/git-init-authorization.js')
const { configureRuntime } = await import('../host/config.js')
const { modeState } = await import('../host/mode-state.js')
const { registerTowerTools } = await import('./helpers/legacy-registry.mjs')

const surface = loadShippedToolSurface()
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

after(() => {
  surface.dispose()
  configureRuntime({})
  modeState.clear()
  removeTemp(home)
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo(prefix = 'dsh-tower-reporoot-removal-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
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

function makePlain(prefix = 'dsh-tower-reporoot-removal-plain-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const plain = path.join(root, 'plain')
  fs.mkdirSync(plain)
  return { root, plain }
}

function execFor(id, cwd) {
  return { agent: { id, ...(cwd === undefined ? {} : { session: { header: { cwd } } }) } }
}

function canon(value) {
  try {
    return fs.realpathSync.native(value)
  } catch {
    return path.resolve(value)
  }
}

/** Exact recursive snapshot of a directory (bytes included) for no-side-effect proofs. */
function snapshotTree(dir) {
  const out = {}
  const walk = (current, rel = '') => {
    if (!fs.existsSync(current)) return
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      const relPath = rel ? `${rel}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        out[relPath] = '<dir>'
        walk(full, relPath)
      } else if (entry.isSymbolicLink()) {
        out[relPath] = `link:${fs.readlinkSync(full)}`
      } else if (entry.isFile()) {
        out[relPath] = fs.readFileSync(full).toString('base64')
      }
    }
  }
  walk(dir)
  return out
}

function approvingQuestions(log = []) {
  return {
    async ask(request) {
      log.push(request)
      return { answers: [{ id: request.questions[0].id, selected: ['Initialize anyway'] }] }
    },
  }
}

function makeToolCtx(options = {}) {
  __testResetComponentRegistry()
  __testResetToolSurface()
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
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
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  registerTowerTools(ctx)
  return { ctx, tools }
}

/** Every property path named `repoRoot` anywhere in a JSON schema. */
function repoRootSchemaPaths(schema, at = '$') {
  const found = []
  if (!schema || typeof schema !== 'object') return found
  if (Array.isArray(schema)) {
    schema.forEach((entry, index) => found.push(...repoRootSchemaPaths(entry, `${at}[${index}]`)))
    return found
  }
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'repoRoot') found.push(`${at}.${key}`)
    if (key === 'properties' && value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [property, propertySchema] of Object.entries(value)) {
        if (property === 'repoRoot') found.push(`${at}.properties.repoRoot`)
        found.push(...repoRootSchemaPaths(propertySchema, `${at}.properties.${property}`))
      }
      continue
    }
    found.push(...repoRootSchemaPaths(value, `${at}.${key}`))
  }
  return found
}

function sourceFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) sourceFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

/** Declared arguments good enough to clear a tool's own validation before the seam. */
function declaredArgs(parameters) {
  const SAMPLE = { string: 'M1', boolean: true, integer: 1, number: 1, array: [], object: {} }
  const args = {}
  for (const key of parameters.required ?? []) {
    const property = parameters.properties?.[key] ?? {}
    const type = Array.isArray(property.type) ? property.type.find((value) => value !== 'null') : property.type
    args[key] = Array.isArray(property.enum) && property.enum.length > 0 ? property.enum[0] : (SAMPLE[type] ?? 'M1')
  }
  if (Object.hasOwn(parameters.properties ?? {}, 'missionId')) args.missionId = 'M1'
  return args
}

function assertMigrationRefusal(error, name) {
  assert.equal(error.code, 'invalid-argument', `${name}: expected invalid-argument, got ${error.code}: ${error.message}`)
  assert.match(error.message, /does not declare the top-level input key "repoRoot"/)
  assert.ok(error.message.includes(name), `${name} is named in its refusal: ${error.message}`)
  assert.ok(error.message.includes(PACKAGE_VERSION), `${name} names the plugin version: ${error.message}`)
  assert.match(error.message, /dsh-tower 3\.0\.0 removed the explicit repoRoot parameter \(#277\)/)
  assert.match(error.message, /session cwd is the only repository identity/)
  assert.match(error.message, /headless and embedded callers included/)
  assert.match(error.message, /omit repoRoot/)
  assert.ok(error.nextAction && /omit repoRoot/.test(error.nextAction), `${name} nextAction names the migration: ${error.nextAction}`)
  assert.equal(/repoRoot is also accepted/.test(error.message), false)
  return true
}

test('#277: repoRoot is absent from every tool input schema and the generated tools reference', () => {
  assert.ok(surface.definitions.size >= 22, `the whole registered build surface is walked (${surface.definitions.size} tools)`)
  assert.ok(surface.definitions.has('tower_mode'), 'the directly registered session tool is part of the walk')
  assert.ok(surface.definitions.has('tower_init'), 'tower_init is registered')
  for (const [name, definition] of surface.definitions) {
    const parameters = definition.parameters
    assert.equal(parameters?.type, 'object', `${name} declares an input object`)
    assert.equal(parameters.additionalProperties, false, `${name} declares a closed input object`)
    assert.deepEqual(repoRootSchemaPaths(parameters), [], `${name} schema contains no repoRoot property anywhere`)
    assert.equal(Object.hasOwn(parameters.properties ?? {}, 'repoRoot'), false, `${name} does not advertise repoRoot`)
    assert.equal((parameters.required ?? []).includes('repoRoot'), false, `${name} does not require repoRoot`)
    assert.equal(JSON.stringify(parameters).includes('repoRoot'), false, `${name} schema text never mentions repoRoot`)
  }
  assert.equal(Object.hasOwn(ToolInputs.tower_init.properties, 'repoRoot'), false, 'InitInput has no repoRoot field')
  assert.equal((ToolInputs.tower_init.required ?? []).includes('repoRoot'), false, 'InitInput does not require repoRoot')
  for (const [name, schema] of Object.entries(ToolInputs)) {
    assert.deepEqual(repoRootSchemaPaths(schema), [], `${name} contract contains no repoRoot`)
  }
  assert.equal(SESSION_TOOL_ARG_KEYS.includes('repoRoot'), false, 'tower_mode accepted keys exclude repoRoot')
  assert.equal(JOB_DIGEST_EXCLUDED_KEYS.includes('repoRoot'), false, 'repoRoot is no longer a job digest exclusion')

  const generated = fs.readFileSync(new URL('../docs/reference/tools.generated.md', import.meta.url), 'utf8')
  assert.equal(/repoRoot/.test(generated), false, 'generated tools reference omits repoRoot')
  const initRow = generated.split('\n').find((line) => line.startsWith('| `tower_init` |'))
  assert.ok(initRow, 'generated tools reference carries the tower_init row')
  assert.match(initRow, /initializes only the session cwd/i)
})

test('#277: no runtime code reads a caller repoRoot field or the removed helpers', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const files = [
    ...sourceFiles(path.join(root, 'host')),
    ...sourceFiles(path.join(root, 'tools')),
    ...sourceFiles(path.join(root, 'domain', 'contracts', 'tool-inputs')),
  ]
  assert.ok(files.length >= 40, `scanned the tool layer (${files.length} source files)`)
  const forbidden = [
    ['args.repoRoot', /\bargs\??\.repoRoot\b/],
    ['args["repoRoot"]', /\bargs\[['"]repoRoot['"]\]/],
    ['normalized.repoRoot', /\bnormalized\.repoRoot\b/],
    ['explicitRepoRoot', /\bexplicitRepoRoot\b/],
    ['boundRepoRoot', /\bboundRepoRoot\b/],
    ['string repoRoot constant', /RESOLVED_REPO_ROOT\s*=\s*['"]repoRoot['"]/],
    ['repoRoot accepted advice', /repoRoot is also accepted|pass the absolute Tower repository root .* or omit repoRoot|tower_init\(\{repoRoot/],
  ]
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    const relative = path.relative(root, file).split(path.sep).join('/')
    for (const [label, pattern] of forbidden) {
      assert.equal(pattern.test(text), false, `${relative} must not contain ${label}`)
    }
  }
  const ops = fs.readFileSync(path.join(root, 'domain', 'contracts', 'tool-inputs', 'ops.js'), 'utf8')
  assert.equal(/repoRoot\s*:\s*Type\./.test(ops), false, 'InitInput source declares no repoRoot field')
  const briefing = fs.readFileSync(path.join(root, 'app', 'briefing.js'), 'utf8')
  assert.equal(/\(\{repoRoot:/.test(briefing), false, 'generated worker/reviewer briefings never advise passing repoRoot')
})

test('#277: repoRoot on any registered tool is refused with the 3.0.0 migration message and zero side effects', async () => {
  const repoFixture = makeRepo()
  const targetRepo = makeRepo('dsh-tower-reporoot-removal-target-')
  const targetPlain = makePlain()
  const { tools } = makeToolCtx()
  const owner = execFor('owner-a', repoFixture.repo)
  try {
    const init = await tools.get('tower_init').execute({}, owner)
    assert.equal(init.created, true, 'cwd-only tower_init works from the repository root')
    const planned = await tools.get('tower_plan').execute({ missions: [{ title: 'Baseline mission', scope: ['src/**'], kind: 'build' }] }, owner)
    assert.equal(planned.missions.length, 1, 'cwd-only tower_plan works without repoRoot')

    const baselineRepo = snapshotTree(repoFixture.repo)
    const baselineTargetRepo = snapshotTree(targetRepo.repo)
    assert.deepEqual(snapshotTree(targetPlain.plain), {}, 'foreign non-Git target starts empty')
    assert.ok(Object.keys(baselineRepo).some((entry) => entry.endsWith('dsh-tower/state.json')), 'state.json exists before refusals')

    for (const [name, tool] of surface.definitions) {
      for (const supplied of [repoFixture.repo, targetRepo.repo, targetPlain.plain]) {
        const args = { ...declaredArgs(tool.parameters), repoRoot: supplied }
        if (name === 'tower_init') args.auto_git_init = true
        const exec = { ...owner, arguments: args }
        await assert.rejects(
          () => tool.execute(args, exec),
          (error) => assertMigrationRefusal(error, name),
          `${name} refuses repoRoot ${supplied === repoFixture.repo ? '(equal to cwd)' : '(foreign)'}`,
        )
        assert.deepEqual(snapshotTree(repoFixture.repo), baselineRepo, `${name}: refusing repoRoot leaves the cwd repository byte-identical`)
        assert.deepEqual(snapshotTree(targetRepo.repo), baselineTargetRepo, `${name}: refusing repoRoot leaves the supplied Git target untouched`)
        assert.deepEqual(snapshotTree(targetPlain.plain), {}, `${name}: refusing repoRoot creates nothing at the supplied non-Git target`)
      }
      // An explicitly present repoRoot key is refused even when its value is undefined.
      const undefinedArgs = { ...declaredArgs(tool.parameters), repoRoot: undefined }
      await assert.rejects(
        () => tool.execute(undefinedArgs, { ...owner, arguments: undefinedArgs }),
        (error) => assertMigrationRefusal(error, name),
        `${name} refuses an own repoRoot key holding undefined`,
      )
      assert.deepEqual(snapshotTree(repoFixture.repo), baselineRepo, `${name}: the undefined-valued repoRoot refusal writes nothing`)
    }
  } finally {
    removeTemp(repoFixture.root)
    removeTemp(targetRepo.root)
    removeTemp(targetPlain.root)
  }
})

test('#277: tower_init with repoRoot never prompts and never creates state at the supplied path; cwd-only init and M320 approval still work', async () => {
  const normal = makeRepo()
  const plain = makePlain()
  const otherPlain = makePlain('dsh-tower-reporoot-removal-other-plain-')
  const asked = []
  const { tools } = makeToolCtx({ userQuestions: approvingQuestions(asked) })
  try {
    // autoGitInit disabled: cwd-only tower_init at a non-Git cwd is refused exactly as before.
    configureRuntime({})
    await assert.rejects(
      () => tools.get('tower_init').execute({}, execFor('owner-plain-disabled', plain.plain)),
      (error) => error.code === 'repo-invalid' && /not a Git repository|autoGitInit/i.test(error.message),
    )
    assert.equal(fs.existsSync(path.join(plain.plain, '.git')), false, 'disabled policy creates no .git')
    assert.equal(asked.length, 0, 'disabled policy shows no dialog')

    // Headless/embedded caller with no session cwd: repoRoot cannot supply a cwd.
    await assert.rejects(
      () => tools.get('tower_init').execute({ repoRoot: normal.repo }, execFor('headless-no-cwd')),
      (error) => assertMigrationRefusal(error, 'tower_init'),
    )
    assert.equal(fs.existsSync(path.join(normal.repo, '.git', 'dsh-tower', 'state.json')), false, 'headless repoRoot created no state')
    assert.equal(asked.length, 0)

    // M320 policy enabled, but repoRoot is refused BEFORE any prompt or git init.
    configureRuntime({ init: { autoGitInit: true } })
    await assert.rejects(
      () => tools.get('tower_init').execute({ repoRoot: plain.plain, auto_git_init: true }, execFor('owner-plain-refused', otherPlain.plain)),
      (error) => assertMigrationRefusal(error, 'tower_init'),
    )
    assert.equal(asked.length, 0, 'a call carrying repoRoot is refused before the authorization dialog')
    assert.equal(fs.existsSync(path.join(plain.plain, '.git')), false, 'repoRoot created no .git at the supplied path')
    assert.equal(fs.existsSync(path.join(plain.plain, '.git', 'dsh-tower', 'state.json')), false)
    assert.equal(fs.existsSync(path.join(otherPlain.plain, '.git')), false, 'no repository was initialized at the calling cwd either')

    // The cwd-only call takes the M320 human-approved path and initializes exactly that cwd.
    const approved = await tools.get('tower_init').execute({ auto_git_init: true }, execFor('owner-plain-approved', plain.plain))
    assert.equal(asked.length, 1, 'the cwd-only call asked the human once')
    assert.equal(approved.created, true)
    assert.equal(canon(approved.repoRoot), canon(plain.plain))
    assert.ok(fs.existsSync(path.join(plain.plain, '.git', 'dsh-tower', 'state.json')), 'state lives under the approved cwd')
    assert.equal(fs.existsSync(path.join(otherPlain.plain, '.git')), false)

    // A normal Git root needs no repoRoot and records the canonical cwd root.
    const created = await tools.get('tower_init').execute({}, execFor('owner-normal', normal.repo))
    assert.equal(created.created, true)
    assert.equal(canon(created.repoRoot), canon(normal.repo))
    const planned = await tools.get('tower_plan').execute(
      { missions: [{ title: 'Cwd-only after migration', scope: ['src/**'], kind: 'build' }] },
      execFor('owner-normal', normal.repo),
    )
    assert.equal(planned.missions.length, 1)
  } finally {
    configureRuntime({})
    __testResetGitInitAuthorization()
    __testResetRepoIdentity()
    __testResetToolSurface()
    __testResetComponentRegistry()
    modeState.clear()
    removeTemp(normal.root)
    removeTemp(plain.root)
    removeTemp(otherPlain.root)
  }
})
