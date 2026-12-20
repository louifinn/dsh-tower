import './helpers/ptc-stub.mjs'
// Tool-surface tests: output schemas, stable error codes, input aliases and
// the findings tool. These run the real registration against a mock Cordis
// context and a real temporary git repository. Run with:
//   node --test "tests/*.test.mjs"
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { registerTowerTools } from './helpers/legacy-registry.mjs'
import { Tower } from '../host/tower.js'
import { validateJsonSchema } from './schema-validator.mjs'
import { SCHEMAS, mergeOutputSchema, verifyOutputSchema, testOutputSchema, completeOutputSchema } from '../domain/contracts/outputs.js'

const ASYNC_UNION_TOOLS = ['tower_merge', 'tower_verify', 'tower_test', 'tower_complete']
const SCHEMA_COMBINATORS = ['oneOf', 'anyOf', 'allOf']

/**
 * Recursively report every JSON-schema node that declares `type` alongside a
 * combinator. The installed Host's strict schema validator rejects that shape
 * ("schema cannot declare both type and oneOf") at tool registration time, so
 * every real tool definition must carry oneOf-only unions. Messages name the
 * tool and the exact schema path.
 * @param {any} schema
 * @param {string} tool
 * @param {string} path
 * @returns {string[]}
 */
function combinatorWithTypeViolations(schema, tool, path) {
  const violations = []
  const visit = (node, at) => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (let index = 0; index < node.length; index += 1) visit(node[index], `${at}[${index}]`)
      return
    }
    const combinators = SCHEMA_COMBINATORS.filter((key) => Array.isArray(node[key]))
    if (combinators.length > 0 && Object.hasOwn(node, 'type')) {
      violations.push(`${tool} ${at}: declares type ${JSON.stringify(node.type)} alongside ${combinators.join('/')}`)
    }
    for (const [key, child] of Object.entries(node)) {
      if (child !== null && typeof child === 'object') visit(child, `${at}.${key}`)
    }
  }
  visit(schema, path)
  return violations
}

function makeCtx(services = {}) {
  const tools = new Map()
  const ctx = {
    effect(fn) {
      const dispose = fn()
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      return services[name]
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

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo(prefix = 'dsh-tower-tools-') {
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

// Validate an actual tool value against its declared output schema the same
// way DSH's tool registry does after every successful execute.
function validateAgainstSchema(value, schema, where = '$') {
  const violations = validateJsonSchema(schema, value, where)
  assert.deepEqual(violations, [], violations.join('; '))
}

test('tool surface: every tool declares a structured object output schema', () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  // registerTowerTools defines the 21 tools that go through define() after
  // ADR 0025 removed tower_wait; the Host entry registers tower_mode itself, so
  // together they are the 22 tools measured in tests/surface.test.mjs.
  assert.equal(tools.size, 22, 'legacy bridge: 21 historical handlers + the new tower_script facade tool')
  for (const definition of tools.values()) {
    const schema = definition.output.schema
    if (ASYNC_UNION_TOOLS.includes(definition.name)) {
      // #262/F299-1: the strict Host rejects `type` next to `oneOf`; only the
      // two branches declare their own object type.
      assert.equal(Object.hasOwn(schema, 'type'), false, `${definition.name} union has no outer type beside oneOf`)
      assert.deepEqual(Object.keys(schema), ['oneOf'], definition.name)
      assert.equal(Array.isArray(schema.oneOf), true, definition.name)
      assert.equal(schema.oneOf.length, 2, definition.name)
      assert.equal(schema.oneOf[0].type, 'object', definition.name)
      assert.equal(schema.oneOf[1].type, 'object', definition.name)
    } else {
      assert.equal(schema.type, 'object', definition.name)
    }
    assert.equal(typeof definition.output.render, 'function', definition.name)
    assert.ok(definition.description.length > 40, definition.name)
    assert.equal(definition.parameters.type, 'object', definition.name)
  }
  assert.ok(tools.has('tower_finding'), 'the finding lifecycle tool is registered')
  assert.ok(tools.get('tower_finding').description.includes('update'), 'the update op is documented')

  // #163 Phase 2: aliases are accepted by the runtime but are no longer
  // advertised as parameter properties, so they cost no schema bytes.
  const hiddenAliases = {
    tower_mission: ['missionId', 'taskDone', 'taskDrop', 'taskDropReason', 'clearBlockers'],
    tower_inspect: ['id', 'mission_id', 'include_gate', 'include_archived', 'max_bytes'],
    tower_spawn: ['id', 'wait_ms'],
    tower_merge: ['id', 'timeout_ms'],
    tower_inbox: ['includeRead'],
    tower_teardown: ['dryRun'],
    tower_finding: ['mission_id'],
  }
  for (const [name, keys] of Object.entries(hiddenAliases)) {
    for (const key of keys) {
      assert.ok(!(key in tools.get(name).parameters.properties), `${name} parameter schema no longer advertises alias ${key}`)
    }
  }

  // #163/#277: the repository is resolved by the runtime from the session cwd;
  // since 3.0.0 no tool input schema advertises `repoRoot` (removed from every tool).
  for (const definition of tools.values()) {
    assert.equal('repoRoot' in definition.parameters.properties, false, `${definition.name} does not advertise repoRoot`)
  }
})

test('registered schemas never declare type alongside oneOf/anyOf/allOf, and the four async output unions are oneOf-only', () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const violations = []
  for (const definition of tools.values()) {
    violations.push(...combinatorWithTypeViolations(definition.parameters, definition.name, 'parameters'))
    violations.push(...combinatorWithTypeViolations(definition.output.schema, definition.name, 'output.schema'))
  }
  assert.deepEqual(violations, [], `strict Host rejects type beside a combinator:\n${violations.join('\n')}`)

  const unions = [
    ['tower_merge', SCHEMAS.merge, SCHEMAS.mergeAccepted, mergeOutputSchema],
    ['tower_verify', SCHEMAS.verify, SCHEMAS.verifyAccepted, verifyOutputSchema],
    ['tower_test', SCHEMAS.test, SCHEMAS.testAccepted, testOutputSchema],
    ['tower_complete', SCHEMAS.complete, SCHEMAS.completeAccepted, completeOutputSchema],
  ]
  for (const [name, syncBranch, acceptedBranch, union] of unions) {
    const actual = tools.get(name)?.output?.schema
    assert.ok(actual, `${name} is registered with an output schema`)
    assert.equal(Object.hasOwn(actual, 'type'), false, `${name} union must have no outer type`)
    assert.equal(Object.hasOwn(union, 'type'), false, `${name} exported union must have no outer type`)
    assert.deepEqual(Object.keys(actual), ['oneOf'], `${name} output schema keys`)
    assert.equal(Array.isArray(actual.oneOf), true, name)
    assert.equal(actual.oneOf.length, 2, name)
    assert.strictEqual(actual.oneOf[0], syncBranch, `${name} branch 0 is the sync schema`)
    assert.strictEqual(actual.oneOf[1], acceptedBranch, `${name} branch 1 is the accepted schema`)
    assert.strictEqual(actual, union, `${name} registered schema is the exported union`)
    assert.deepEqual(actual, { oneOf: [syncBranch, acceptedBranch] }, `${name} is exactly { oneOf:[sync, accepted] }`)
  }

  // The regression must really detect the rejected class at any depth and name
  // the tool/path so a future nested union cannot fail the desktop host silently.
  const seeded = combinatorWithTypeViolations(
    {
      type: 'object',
      properties: {
        nested: { type: 'object', oneOf: [{ type: 'string' }] },
        list: { type: 'array', items: { type: 'object', anyOf: [{ type: 'number' }] } },
        all: { type: 'object', allOf: [{ type: 'boolean' }] },
        validUnion: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    'tower_synthetic',
    'parameters',
  )
  assert.equal(seeded.length, 3, seeded.join('\n'))
  assert.match(seeded[0], /^tower_synthetic parameters\.properties\.nested: declares type "object" alongside oneOf$/)
  assert.match(seeded[1], /^tower_synthetic parameters\.properties\.list\.items: declares type "object" alongside anyOf$/)
  assert.match(seeded[2], /^tower_synthetic parameters\.properties\.all: declares type "object" alongside allOf$/)
  assert.deepEqual(combinatorWithTypeViolations({ oneOf: [{ type: 'object', properties: { value: { type: 'string' } } }, { type: 'null' }] }, 'tower_clean', 'output.schema'), [])
})

test('tool aliases: missionId/id and taskDone/task_done/clearBlockers all work', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const exec = { agent: { id: 'agent-tools' } }
  try {
    const initialized = await tools.get('tower_init').execute({ repoRoot: repo }, exec)
    validateAgainstSchema(initialized, tools.get('tower_init').output.schema)

    const planned = await tools
      .get('tower_plan')
      .execute(
        { repoRoot: repo, missions: [{ title: 'Alias mission', scope: ['src/**'], tasks: ['write it', 'commit it'] }] },
        exec,
      )
    validateAgainstSchema(planned, tools.get('tower_plan').output.schema)
    const id = planned.missions[0].id

    // tower_mission canonical key is `id`; missionId is the accepted alias.
    const activated = await tools
      .get('tower_mission')
      .execute({ repoRoot: repo, missionId: id, status: 'active', taskDone: 'write it' }, exec)
    assert.equal(activated.mission.status, 'active')
    assert.equal(activated.mission.tasks.find((task) => task.text === 'write it').status, 'done')

    await tools.get('tower_mission').execute({ repoRoot: repo, id, blocker: 'waiting on review' }, exec)
    const cleared = await tools
      .get('tower_mission')
      .execute({ repoRoot: repo, missionId: id, clearBlockers: true }, exec)
    assert.deepEqual(cleared.mission.blockers, [])
    assert.equal(cleared.mission.status, 'active')

    const status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, exec)
    validateAgainstSchema(status, tools.get('tower_inspect').output.schema)
    assert.equal(status.counts.blocked, 0)
    assert.equal(status.counts.active >= 1, true)
  } finally {
    removeTemp(root)
  }
})

test('tool errors: stable [tower:<code>] prefixes for common failures', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const exec = { agent: { id: 'agent-errors' } }
  try {
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, exec),
      /\[tower:not-initialized\]/,
    )
    const notRepo = path.join(root, 'not-a-repo')
    fs.mkdirSync(notRepo)
    await assert.rejects(
      () => tools.get('tower_init').execute({ repoRoot: notRepo }, exec),
      /\[tower:repo-invalid\]/,
    )
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ view: 'diff', repoRoot: repo }, exec),
      /\[tower:invalid-argument\].*requires missionId/,
    )
    await tools.get('tower_init').execute({ repoRoot: repo }, exec)
    await tools
      .get('tower_plan')
      .execute({ repoRoot: repo, missions: [{ title: 'Status guard', scope: ['src/**'] }] }, exec)
    await assert.rejects(
      () => tools.get('tower_mission').execute({ repoRoot: repo, id: '   ' }, exec),
      /\[tower:invalid-argument\].*requires id/,
    )
    await assert.rejects(
      () => tools.get('tower_mission').execute({ repoRoot: repo, id: 'M1', status: 'bogus' }, exec),
      /\[tower:invalid-argument\].*unknown mission status/,
    )
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ view: 'diff', repoRoot: repo, id: 'M9' }, exec),
      /\[tower:mission-not-found\]/,
    )
    await assert.rejects(
      () => tools.get('tower_finding').execute({ repoRoot: repo, id: 'F9' }, exec),
      /\[tower:finding-not-found\]/,
    )
  } finally {
    removeTemp(root)
  }
})

test('findings tool: file, list, read and transition through the tool surface', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const exec = { agent: { id: 'agent-findings' } }
  try {
    await tools.get('tower_init').execute({ repoRoot: repo }, exec)
    await tools
      .get('tower_plan')
      .execute({ repoRoot: repo, missions: [{ title: 'Findings mission', scope: ['src/**'] }] }, exec)

    const filed = await tools
      .get('tower_finding')
      .execute(
        {
          repoRoot: repo,
          type: 'improve',
          title: 'flaky retry',
          summary: 'retry loop can spin',
          details: 'no backoff',
          suggested_fix: 'add backoff',
          location: 'src/modules.js',
          missionId: 'M1',
        },
        exec,
      )
    validateAgainstSchema(filed, tools.get('tower_finding').output.schema)
    assert.equal(filed.status, 'open')

    const list = await tools.get('tower_finding').execute({ repoRoot: repo }, exec)
    validateAgainstSchema(list, tools.get('tower_finding').output.schema)
    assert.equal(list.total, 1)
    assert.equal(list.counts.open, 1)
    assert.equal('compact' in list, false)

    // #368: compact:true reaches the read projection through the tool and
    // omits prose/metadata; full:true contradicts it and is refused.
    const compactList = await tools.get('tower_finding').execute({ repoRoot: repo, op: 'list', compact: true }, exec)
    validateAgainstSchema(compactList, tools.get('tower_finding').output.schema)
    assert.equal(compactList.action, 'list')
    assert.equal(compactList.compact, true)
    assert.equal(compactList.total, 1)
    assert.equal(compactList.findings[0].id, filed.id)
    assert.equal(compactList.findings[0].location, 'src/modules.js')
    assert.equal('details' in compactList.findings[0], false)
    assert.equal('suggested_fix' in compactList.findings[0], false)
    assert.equal('notes' in compactList.findings[0], false)
    await assert.rejects(
      () => tools.get('tower_finding').execute({ repoRoot: repo, op: 'list', compact: true, full: true }, exec),
      /cannot both be true/,
    )
    const compactRead = await tools.get('tower_finding').execute({ repoRoot: repo, id: filed.id, compact: true }, exec)
    validateAgainstSchema(compactRead, tools.get('tower_finding').output.schema)
    assert.equal(compactRead.action, 'read')
    assert.equal(compactRead.finding.details, 'no backoff')

    const read = await tools.get('tower_finding').execute({ repoRoot: repo, id: filed.id }, exec)
    validateAgainstSchema(read, tools.get('tower_finding').output.schema)
    assert.equal(read.finding.details, 'no backoff')

    const updated = await tools
      .get('tower_finding')
      .execute({ repoRoot: repo, id: filed.id, status: 'triaged', note: 'scheduled' }, exec)
    assert.equal(updated.finding.status, 'triaged')

    // A reviewer in the roster may read but must not mutate findings.
    const tower = await Tower.open(repo)
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'reviewer-1',
      role: 'reviewer',
      agentId: 'agent-reviewer',
      parentSessionId: 'parent-1',
      cwd: null,
      branch: null,
      reviewCommit: git(repo, ['rev-parse', 'HEAD']),
    })
    const reviewerExec = { agent: { id: 'agent-reviewer' } }
    await assert.rejects(
      () => tools.get('tower_finding').execute({ repoRoot: repo, id: filed.id, status: 'fixed' }, reviewerExec),
      /\[tower:(?:invalid-transition|not-authorized)\].*reviewers may list and read/,
    )
    const reviewerRead = await tools.get('tower_finding').execute({ repoRoot: repo, id: filed.id }, reviewerExec)
    assert.equal(reviewerRead.finding.status, 'triaged')
  } finally {
    removeTemp(root)
  }
})

test('tower_plan refuses before creating missions when a required preset is missing (#64)', async () => {
  const { root, repo } = makeRepo('dsh-tower-plan-preset-')
  const exec = { agent: { id: 'agent-plan-preset' } }
  // #121: the worker preset is mandatory; the reviewer preset is conditional on
  // review.requireReview, so a composition with only the reviewer still fails.
  const { ctx, tools } = makeCtx({ agentPresets: { list: async () => [{ id: 'tower-reviewer' }] } })
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await tools.get('tower_init').execute({ repoRoot: repo }, exec)
    await assert.rejects(
      () => tools.get('tower_plan').execute({ repoRoot: repo, missions: [{ title: 'blocked', scope: ['x/**'] }] }, exec),
      (error) => {
        assert.equal(error.code, 'preset-missing')
        return true
      },
    )
    const state = await new Tower({ root: repo, commonDir: path.join(repo, '.git'), branch: 'main' }).load().catch(() => null)
    assert.equal(state?.missions?.length ?? 0, 0)
  } finally {
    removeTemp(root)
  }
})

test('missing towerAgentId gives an actionable error and tower_init re-claims', async () => {
  const { root, repo } = makeRepo('dsh-tower-owner-missing-')
  const exec = { agent: { id: 'tower-agent' } }
  const restored = { agent: { id: 'restored-session' } }
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    await tools.get('tower_init').execute({ repoRoot: repo }, exec)
    await tools.get('tower_plan').execute({ repoRoot: repo, missions: [{ title: 'Owner missing', scope: ['x/**'] }] }, exec)
    const tower = await Tower.open(repo)
    const state = await tower.load()
    delete state.towerAgentId
    state.revision += 1
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2))
    await assert.rejects(
      () => tools.get('tower_plan').execute({ repoRoot: repo, missions: [{ title: 'Blocked', scope: ['y/**'] }] }, restored),
      /tower_init to re-claim/,
    )
    const status = await tools.get('tower_inspect').execute({ view: 'status', repoRoot: repo }, restored)
    assert.equal(status.ownerMissing, true)
    assert.equal(status.towerAgentId, null)
    await tools.get('tower_init').execute({ repoRoot: repo }, restored)
    const planned = await tools.get('tower_plan').execute({ repoRoot: repo, missions: [{ title: 'After claim', scope: ['z/**'] }] }, restored)
    assert.ok(planned.missions.length > 0)
  } finally {
    removeTemp(root)
  }
})
