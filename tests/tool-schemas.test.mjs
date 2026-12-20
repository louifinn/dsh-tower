// Full-protocol output-schema test: DSH validates every successful tool value
// against its declared `output.schema`, so this walks the real tool surface
// through a complete mission and checks every returned value. A nullable field
// declared with a concrete type fails here before it can fail in the runtime.
// Run with: node --test "tests/*.test.mjs"
import { withRepoRootCwd } from './helpers/tool-cwd.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { authorizeSessionCall, registerTowerTools } from '../host/tool-registry.js'
import { SESSION_TOOL_ARG_KEYS, declaredToolArgKeys, define, undeclaredToolArgKeys } from '../host/tool-runtime.js'
import { ToolInputs } from '../domain/contracts/tool-inputs/index.js'
import { SCHEMAS } from '../domain/contracts/outputs.js'
import { Tower } from '../host/tower.js'
import { teardownWorktreeRoot } from '../app/teardown.js'
import { validateJsonSchema } from './schema-validator.mjs'

/** The version the refusal must name; read from the same manifest the runtime reads. */
const PLUGIN_VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-schemas-'))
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

function makeCtx() {
  const tools = new Map()
  let childSeq = 0
  const activations = []
  const subagents = {
    list: () => ['spawn'],
    startActivation: async (input) => {
      childSeq += 1
      const childId = `child-${childSeq}`
      activations.push({ ...input, childId })
      return {
        childId,
        result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
      }
    },
    sendMessage: async () => {},
    listDescendants: async () => [],
  }
  const agentPresets = {
    list: async () => [
      { id: 'tower-worker' },
      { id: 'custom-worker' },
      { id: 'tower-reviewer' },
      // F60: a survey mission is spawned with the survey shape's own preset.
      { id: 'tower-survey' },
      { id: 'tower-survey-sandbox' },
    ],
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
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
      restrict() {},
    },
    systemPrompt: { section() {} },
    inject(_deps, callback) {
      callback(ctx)
    },
  }
  return { ctx, tools, activations }
}

test('every tool output satisfies its declared schema across a full mission', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools, activations } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  const call = async (name, args, exec = towerExec) => {
    const tool = tools.get(name)
    assert.ok(tool, `${name} is registered`)
    const value = await tool.execute(args, exec)
    const violations = validateJsonSchema(tool.output.schema, value)
    assert.deepEqual(violations, [], `${name} output violates its schema: ${violations.join('; ')}`)
    return value
  }

  try {
    // The repository config layer must reach the spawn path too.
    const configFile = path.join(repo, '.git', 'dsh-tower', 'config.json')
    fs.mkdirSync(path.dirname(configFile), { recursive: true })
    fs.writeFileSync(configFile, JSON.stringify({ spawn: { workerPreset: 'custom-worker' } }))

    await call('tower_init', { repoRoot: repo })
    const planned = await call('tower_plan', {
      repoRoot: repo,
      missions: [{ title: 'Schema walk', scope: ['src/**'], tasks: ['write it', 'commit it'], kind: 'build' }],
    })
    const missionId = planned.missions[0].id
    await call('tower_inspect', { repoRoot: repo, view: 'status' })

    // #201: a bounded wait returns one conclusion. The planned mission cannot
    // reach `completed` inside the timeout, and an absent mission is unknown —
    // never a timeout.
    const waited = await call('tower_wait', { repoRoot: repo, missionId, timeoutMs: 1000 })
    assert.equal(waited.status, 'timeout')
    assert.equal(waited.target.missionId, missionId)
    const missing = await call('tower_wait', { repoRoot: repo, missionId: 'M999', timeoutMs: 1000 })
    assert.equal(missing.status, 'unknown')

    const spawned = await call('tower_spawn', { repoRoot: repo, missionId, role: 'worker' })
    assert.equal(spawned.preset, 'custom-worker', 'repo config spawn.workerPreset wins over the profile')
    const workerExec = { agent: { id: spawned.agentId } }
    const worktree = spawned.worktree.path
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'src', 'out.txt'), 'schema walk\n')
    git(worktree, ['add', '-A'])
    git(worktree, ['commit', '-m', 'schema walk'])

    // #290: task bodies are the `full:true` reply; the default is a summary.
    const appended = await call('tower_mission', { repoRoot: repo, missionId, taskAdd: ['schema-added'], full: true })
    assert.deepEqual(appended.mission.tasks.at(-1), { text: 'schema-added', status: 'open' })
    // #268: the persisted position round-trips through the real tool and its
    // output schema (the default summary still renders the task list once).
    await call('tower_mission', { repoRoot: repo, missionId, task_start: 'write it' })
    await call('tower_mission', { repoRoot: repo, missionId, task_stop: 'write it' })
    await call('tower_mission', { repoRoot: repo, missionId, taskDone: 'schema-added' })
    await call('tower_mission', { repoRoot: repo, missionId, taskDone: 'write it' })
    await call('tower_mission', { repoRoot: repo, id: ` ${missionId} `, taskDone: 'commit it' })
    await call('tower_inspect', { repoRoot: repo, view: 'status' })
    await call('tower_inspect', { repoRoot: repo, view: 'diff', missionId })

    const completed = await call('tower_complete', { repoRoot: repo, missionId, report: 'done' }, workerExec)
    assert.equal(completed.mission.status, 'completed')

    // #207: `agent` narrows both views to one row plus its bounded activity and
    // never returns the whole table.
    const lone = await call('tower_inspect', { repoRoot: repo, view: 'roster', agent: 'worker-m1', tail: 3 })
    assert.equal(lone.agent.name, 'worker-m1')
    assert.equal(lone.roster, undefined, 'an agent view is not the roster table')
    assert.ok(Array.isArray(lone.activity))
    assert.ok(lone.activity.length <= 3)
    const single = await call('tower_inspect', { repoRoot: repo, view: 'status', agent: 'worker-m1' })
    assert.equal(single.agent.name, 'worker-m1')
    assert.equal(single.missions, undefined, 'an agent status view is not a mission page')
    assert.equal(single.total, undefined)
    assert.ok(Array.isArray(single.activity))
    assert.ok(single.activity.length <= 5, 'the default activity tail is bounded')
    // #207 P2: `compact` keeps only the agent identity, plus the bound
    // mission's id/status/kind for the status view — no activity/observed/stale
    // or outcome keys on the projected agent object.
    const rosterCompact = await call('tower_inspect', { repoRoot: repo, view: 'roster', agent: 'worker-m1', compact: true })
    assert.deepEqual(Object.keys(rosterCompact.agent).sort(), ['missionId', 'name', 'role', 'state'])
    assert.equal(rosterCompact.agent.name, 'worker-m1')
    assert.ok(Array.isArray(rosterCompact.activity), 'the compact view still carries the separate bounded activity tail')
    const statusCompact = await call('tower_inspect', { repoRoot: repo, view: 'status', agent: 'worker-m1', compact: true })
    assert.deepEqual(Object.keys(statusCompact.agent).sort(), ['missionId', 'name', 'role', 'state'])
    assert.deepEqual(Object.keys(statusCompact.mission).sort(), ['id', 'kind', 'status'])
    assert.ok('observed' in single.agent && 'stale' in single.agent, 'non-compact keeps the observation fields')
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ repoRoot: repo, view: 'roster', agent: 'worker-ghost' }, towerExec),
      (error) => error.code === 'invalid-argument' && /unknown roster agent/.test(error.message),
    )
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ repoRoot: repo, view: 'status', agent: 'worker-m1', missionId }, towerExec),
      (error) => error.code === 'invalid-argument',
    )
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ repoRoot: repo, view: 'status', tail: 51 }, towerExec),
      (error) => error.code === 'invalid-argument',
    )
    // R186: `tail` bounds one agent's activity or the newest roster rows; the
    // status dashboard has no tail to cut, so the combination is refused
    // instead of silently ignored.
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ repoRoot: repo, view: 'status', tail: 3 }, towerExec),
      (error) => error.code === 'invalid-argument' && /tail only with agent/.test(error.message),
    )
    // With `agent`, tail still bounds that one row's status activity.
    const statusTail = await call('tower_inspect', { repoRoot: repo, view: 'status', agent: 'worker-m1', tail: 2 })
    assert.ok(statusTail.activity.length <= 2, 'status + agent + tail bounds the activity')
    // R186: an unknown agent on `status` alone is refused, never answered with
    // the dashboard.
    await assert.rejects(
      () => tools.get('tower_inspect').execute({ repoRoot: repo, view: 'status', agent: 'worker-ghost' }, towerExec),
      (error) => error.code === 'invalid-argument' && /unknown roster agent/.test(error.message),
    )

    await call('tower_send', { repoRoot: repo, to: 'worker-m1', subject: 'note', body: 'read me' })
    await call('tower_inbox', { repoRoot: repo }, workerExec)

    const finding = await call('tower_finding', {
      repoRoot: repo,
      type: 'improve',
      title: 'schema finding',
      summary: 'from the schema walk',
      details: 'details',
      suggested_fix: 'fix it',
    })
    await call('tower_finding', { repoRoot: repo })
    await call('tower_finding', { repoRoot: repo, id: finding.id })
    await call('tower_finding', { repoRoot: repo, op: 'update', id: finding.id, status: 'triaged', note: 'noted' })

    await call('tower_rebase', { repoRoot: repo, missionId })

    const reviewer = await call('tower_spawn', { repoRoot: repo, missionId, role: 'reviewer' })
    assert.equal(reviewer.preset, 'tower-reviewer')
    assert.equal(activations.length, 2)
    const reviewerExec = { agent: { id: reviewer.agentId } }
    // #300: the mission is already completed, but a verdict wait is resolved by
    // the reviewer's round, not by the mission status. This stub activation has
    // already ended without submitting, so the wait concludes the distinct
    // `died` outcome with the reviewer named — never "reached" and never a bare
    // timeout.
    const noVerdict = await call('tower_wait', { repoRoot: repo, missionId, until: 'verdict', timeoutMs: 1000 })
    assert.equal(noVerdict.status, 'died')
    assert.equal(noVerdict.detail.until, 'verdict')
    assert.equal(noVerdict.detail.mission.status, 'completed')
    assert.equal(noVerdict.detail.reviewer.name, reviewer.name)
    assert.equal(noVerdict.detail.reviewer.role, 'reviewer')
    assert.match(noVerdict.detail.reason, new RegExp(`reviewer ${reviewer.name} ended without submitting a review verdict`))
    assert.equal(typeof noVerdict.detail.cause, 'string')
    assert.equal(typeof noVerdict.detail.lastActivity.event, 'string')
    assert.equal(noVerdict.last, undefined)
    // #202: the reviewer produces run evidence through the same read-only
    // whitelist the shipped tool advertises; this walk validates the output
    // shape (the worktree has no node_modules here, so tsc is unavailable and
    // the summary carries the documented spawn.nodeModules remedy).
    const verified = await call('tower_verify', { repoRoot: repo, missionId, checks: [{ kind: 'tsc' }] }, reviewerExec)
    assert.equal(verified.ok, false)
    assert.equal(verified.checks[0].status, 'unavailable')
    assert.match(verified.checks[0].runId, /^run-\d+$/)
    await call(
      'tower_review',
      {
        repoRoot: repo,
        missionId,
        status: 'clean',
        merge: 'merge',
        findings: [],
        decision: 'schema walk verified',
        checks: ['scope', 'diff'],
      },
      reviewerExec,
    )
    // #300: the round the reviewer just submitted is newer than its activation,
    // so the same completed mission now answers the verdict wait at once.
    const answered = await call('tower_wait', { repoRoot: repo, missionId, until: 'verdict', timeoutMs: 1000 })
    assert.equal(answered.status, 'reached')
    assert.equal(answered.detail.until, 'verdict')
    assert.equal(answered.detail.mission.status, 'completed')
    assert.equal(answered.detail.verdict.status, 'clean')
    assert.equal(answered.detail.verdict.mergeVerdict, 'merge')
    assert.equal(answered.detail.verdict.round, 1)
    assert.equal(answered.detail.verdict.reviewer, reviewer.name)
    assert.equal(typeof answered.detail.verdict.reviewedCommit, 'string')
    assert.equal(answered.detail.verdict.findings, undefined, 'the wait verdict is bounded')
    await call('tower_inspect', { repoRoot: repo, view: 'status', missionId })
    const merged = await call('tower_merge', { repoRoot: repo, missionId })
    assert.equal(merged.ok, true)
    await call('tower_inspect', { repoRoot: repo, view: 'status' })
    const torn = await call('tower_teardown', { repoRoot: repo })
    assert.deepEqual(torn.removed, [missionId])
    await call('tower_init', { repoRoot: repo, op: 'adopt' })
  } finally {
    removeTemp(root)
  }
})

// F60: a survey runs in the shared checkout (or, with `survey.sandbox:
// 'detached'`, a disposable detached sandbox) and owns no branch, so
// `tower_spawn` reports `worktree: null` (tools/spawn.js). The declared schema
// used to require an object, so every successful survey spawn ended in
// `tool "tower_spawn" returned invalid output: "value.worktree" must be an
// object` and the operator retried into "mission already has a live worker".
// The placement is a union: the branch-worktree object or null.
test('spawn output schema accepts the survey (null) and build (object) placements', () => {
  const schema = SCHEMAS.spawn
  const identity = {
    name: 'worker-m1',
    agentId: 'agent-1',
    role: 'worker',
    missionId: 'M1',
    preset: 'tower-survey',
    provider: 'default',
  }
  const survey = { ...identity, worktree: null }
  const build = {
    ...identity,
    preset: 'tower-worker',
    worktree: { path: 'D:/worktrees/M1', branch: 'tower/m1', baseCommit: 'a'.repeat(40) },
  }
  assert.deepEqual(validateJsonSchema(schema, survey), [], 'a survey spawn has no worktree')
  assert.deepEqual(validateJsonSchema(schema, build), [], 'a build spawn names its branch worktree')

  // Only the placement is nullable: the identity fields every successful spawn
  // returns stay required and type-checked.
  for (const field of ['name', 'agentId', 'role', 'missionId', 'preset', 'provider']) {
    const value = { ...build }
    delete value[field]
    const violations = validateJsonSchema(schema, value)
    assert.ok(
      violations.some((entry) => entry.includes(`"value.${field}"`) && entry.includes('required')),
      `a spawn result without ${field} must be rejected: ${violations.join('; ')}`,
    )
  }
  for (const [field, bad] of [['name', 1], ['role', 7], ['missionId', null], ['provider', false]]) {
    const violations = validateJsonSchema(schema, { ...build, [field]: bad })
    assert.ok(
      violations.some((entry) => entry.includes(`"value.${field}"`)),
      `a spawn result with ${field}=${JSON.stringify(bad)} must be rejected: ${violations.join('; ')}`,
    )
  }

  // A build placement must still be the documented object: a string, a scalar,
  // an array and a wrong-typed member are all rejected (never `S.any`).
  for (const worktree of ['tower/m1', 42, true, [], { path: 42 }, { path: 'D:/wt', branch: 7 }, { path: 'D:/wt', baseCommit: false }]) {
    const violations = validateJsonSchema(schema, { ...build, worktree })
    assert.ok(
      violations.some((entry) => entry.includes('"value.worktree"')),
      `worktree ${JSON.stringify(worktree)} must be rejected: ${violations.join('; ')}`,
    )
  }

  // The key is invariant even though its value is nullable: tools/spawn.js
  // always writes `worktree` (`{path, branch, baseCommit}` for a build, `null`
  // for a survey, which owns no checkout), so a report that drops the key has
  // lost its placement and must be rejected. Presence is required; null is legal.
  for (const [label, report] of [['build', build], ['survey', survey]]) {
    const omitted = { ...report }
    delete omitted.worktree
    const missing = validateJsonSchema(schema, omitted)
    assert.ok(
      missing.some((entry) => entry.includes('"value.worktree"') && entry.includes('required')),
      `a ${label} spawn result without worktree must be rejected: ${missing.join('; ')}`,
    )
  }
})

test('a survey spawn reports worktree: null and satisfies the real spawn schema (F60)', async () => {
  // The end-to-end regression: the value comes from the shipped tower_spawn,
  // not a hand-written fixture, so this walk fails exactly the way the runtime
  // did before the schema fix.
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  try {
    await tools.get('tower_init').execute({ repoRoot: repo }, towerExec)
    const planned = await tools.get('tower_plan').execute(
      { repoRoot: repo, missions: [{ title: 'Read the seed commit', kind: 'survey', tasks: ['read the seed commit'] }] },
      towerExec,
    )
    const missionId = planned.missions[0].id
    const spawn = tools.get('tower_spawn')
    const value = await spawn.execute({ repoRoot: repo, missionId, role: 'worker' }, towerExec)
    assert.equal(value.worktree, null, 'a survey placement owns no worktree')
    assert.equal(value.missionId, missionId)
    assert.equal(value.preset, 'tower-survey')
    const violations = validateJsonSchema(spawn.output.schema, value)
    assert.deepEqual(violations, [], `survey spawn output violates its schema: ${violations.join('; ')}`)
  } finally {
    removeTemp(root)
  }
})

// F88: the opt-in orphan sweep lives in app/teardown.js and is gated on
// `orphans === true`, but the tool contract was still the closed
// `{force, exclude, dry_run}` object. A caller therefore could not reach the
// capability at all: the host's closed-schema admission rejected `orphans`
// before the app saw it. This walks the registered definition (not
// `tower.teardown`) so the regression is the one a tool caller would hit, and
// proves the opt-in reaches the app by observing the sweep.
test('tower_teardown admits the opt-in orphan sweep through its registered contract (F88)', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  const teardown = tools.get('tower_teardown')
  assert.ok(teardown, 'tower_teardown is registered')

  try {
    // The schema stays closed: `orphans` is admitted as the one new optional
    // boolean, an unknown key and a wrong-typed value are still rejected.
    assert.equal(teardown.parameters.additionalProperties, false, 'the contract stays closed')
    assert.ok(teardown.parameters.properties.orphans, 'the contract advertises the orphans option')
    assert.equal(teardown.parameters.properties.orphans.type, 'boolean')
    assert.deepEqual(validateJsonSchema(teardown.parameters, { orphans: true }), [])
    assert.deepEqual(validateJsonSchema(teardown.parameters, { orphans: false }), [])
    const unknownKey = validateJsonSchema(teardown.parameters, { orphans: true, bogus: 1 })
    assert.ok(
      unknownKey.some((entry) => entry.includes('"value.bogus"') && entry.includes('not allowed')),
      `an unknown key is still rejected: ${unknownKey.join('; ')}`,
    )
    const wrongType = validateJsonSchema(teardown.parameters, { orphans: 'yes' })
    assert.ok(
      wrongType.some((entry) => entry.includes('"value.orphans"') && entry.includes('boolean')),
      `orphans must be a boolean: ${wrongType.join('; ')}`,
    )
    // The advertised description tells the caller the sweep exists and is opt-in.
    assert.match(teardown.description, /orphan sweep/)
    assert.match(teardown.description, /opt-in/)

    await tools.get('tower_init').execute({ repoRoot: repo }, towerExec)
    const tower = await Tower.open(repo)
    const worktreeRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(worktreeRoot, { recursive: true })
    const orphan = path.join(worktreeRoot, 'unrecorded-clean')
    git(repo, ['worktree', 'add', '-b', 'orphan-unrecorded-clean', orphan, 'HEAD'])

    // Default-off: the same registered tool leaves the unrecorded checkout alone
    // and reports no orphan block.
    const plain = await teardown.execute({ repoRoot: repo }, towerExec)
    assert.equal(Object.hasOwn(plain, 'orphanWorktrees'), false, 'the sweep is opt-in')
    assert.equal(fs.existsSync(orphan), true, 'a default teardown touches no unrecorded checkout')

    // Opt-in through the tool surface: the app receives `orphans: true`, sweeps
    // the clean unrecorded checkout and returns the report.
    const swept = await teardown.execute({ repoRoot: repo, orphans: true, full: true }, towerExec)
    assert.ok(swept.orphanWorktrees, 'the opt-in reaches app/teardown.js')
    assert.equal(
      path.resolve(swept.orphanWorktrees.root),
      path.resolve(worktreeRoot),
      'the report names the resolved worktree root',
    )
    const decision = swept.orphanWorktrees.decisions.find(
      (entry) => path.resolve(entry.path) === path.resolve(orphan),
    )
    assert.ok(decision, 'the sweep inventories the unrecorded checkout')
    assert.equal(decision.action, 'removed')
    assert.equal(fs.existsSync(orphan), false, 'only clean unrecorded checkouts are removed')
    assert.deepEqual(
      validateJsonSchema(teardown.output.schema, swept),
      [],
      'the opt-in report still satisfies the declared teardown output schema',
    )
  } finally {
    removeTemp(root)
  }
})

// #206: `runId` belongs to the CompleteInput contract itself, not to a
// module-load patch in tools/complete.js. The registered parameters must be the
// same object the contract exports, and a second registration must not append
// anything to the shared schema.
test('tower_complete.runId is part of the input contract, not a module-load patch', () => {
  const checkItem = ToolInputs.tower_complete.properties.checks.items
  assert.equal(checkItem.properties.runId.type, 'string')
  // #342: a red-proof receipt id is an optional citation beside runId.
  assert.equal(checkItem.properties.redProofId.type, 'string')
  assert.deepEqual(checkItem.required, ['name'], 'runId and redProofId stay optional')
  const first = makeCtx()
  registerTowerTools(first.ctx)
  withRepoRootCwd(first.tools)
  const registered = first.tools.get('tower_complete')
  assert.deepEqual(
    JSON.parse(JSON.stringify(registered.parameters)),
    JSON.parse(JSON.stringify(ToolInputs.tower_complete)),
    'the registered parameters are the contract object, not a mutated copy',
  )
  const snapshot = JSON.stringify(registered.parameters)
  const second = makeCtx()
  registerTowerTools(second.ctx)
  withRepoRootCwd(second.tools)
  assert.equal(JSON.stringify(second.tools.get('tower_complete').parameters), snapshot)
  assert.deepEqual(Object.keys(registered.parameters.properties.checks.items.properties).sort(), [
    'command',
    'evidence',
    'exitCode',
    'name',
    'redProofId',
    'runId',
  ])
})

// #216: the bulk form is declared on the same closed object: item fields are
// exactly the single-form fields plus the required `id`, `ids` is a string
// array, and `atomic` is a boolean. Nothing widens `additionalProperties`.
test('tower_mission bulk form is a closed schema, not an unknown-field escape hatch', () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const parameters = tools.get('tower_mission').parameters
  assert.equal(parameters.additionalProperties, false)
  assert.equal(parameters.properties.missions.type, 'array')
  assert.deepEqual(parameters.properties.missions.items.required, ['id'])
  assert.equal(parameters.properties.missions.items.additionalProperties, false)
  assert.equal(parameters.properties.ids.type, 'array')
  assert.equal(parameters.properties.ids.items.type, 'string')
  assert.equal(parameters.properties.atomic.type, 'boolean')
  // #290: `full` is a top-level reply mode, not a per-mission field, so the
  // bulk item contract stays exactly the single-mission fields minus acceptance.
  const singleFields = Object.keys(parameters.properties).filter(
    (key) => !['missions', 'ids', 'atomic', 'full'].includes(key),
  )
  // Human acceptance remains a single-mission action: the bulk item schema
  // carries every other per-mission field and nothing more.
  // #251: request and resolveWiden are single-mission actions like acceptance,
  // so the bulk item schema carries neither while the single form advertises both.
  assert.ok(parameters.properties.request, 'the single form advertises request')
  assert.ok(parameters.properties.resolveWiden, 'the single form advertises resolveWiden')
  assert.equal(parameters.properties.missions.items.properties.request, undefined)
  assert.equal(parameters.properties.missions.items.properties.resolveWiden, undefined)
  const expected = singleFields.filter((key) => !['accept', 'accept_note', 'request', 'resolveWiden'].includes(key))
  assert.equal(parameters.properties.missions.items.properties.full, undefined)
  assert.deepEqual(Object.keys(parameters.properties.missions.items.properties).sort(), expected.sort())
})

// #221: the review note channel is an optional array of short strings, never a
// second findings field. `fold_notes` is the tower-only audit action on the
// single-mission form; the bulk item inherits the field from the shared set and
// `normalizeMissionBatch` refuses it by name there (single-form-only contract).
test('tower_review advertises the non-blocking notes channel (#221)', () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const review = tools.get('tower_review').parameters
  const notes = review.properties.notes
  assert.equal(notes.type, 'array')
  assert.equal(notes.items.type, 'string')
  assert.equal(notes.items.maxLength, 400)
  assert.equal(notes.maxItems, 10)
  assert.match(notes.description, /non-blocking/i)
  assert.match(notes.description, /never changes the verdict/)
  // The verdict itself is unchanged: notes is optional and never required.
  assert.deepEqual([...review.required].sort(), ['decision', 'findings', 'merge', 'status'])
  const mission = tools.get('tower_mission').parameters
  assert.equal(mission.properties.fold_notes.type, 'boolean')
  assert.match(mission.properties.fold_notes.description, /Tower only/)
  assert.equal(mission.required, undefined)
})

// #282: a verdict's findings is an array of structured rows, and the prose
// string is refused. The description has to say so, because the published
// contract is the only place a caller can learn the shape before the domain
// refuses a string. checks stays the optional array of non-empty strings.
test('tower_review advertises a structured findings array and refuses prose (#282)', () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const review = tools.get('tower_review').parameters
  const findings = review.properties.findings
  assert.equal(findings.type, 'array')
  assert.equal(findings.items.type, 'object')
  assert.deepEqual(Object.keys(findings.items.properties).sort(), [
    'file',
    'id',
    'line',
    'note',
    'requirement',
    'severity',
    'status',
  ])
  assert.equal(findings.items.properties.severity.type, 'string')
  assert.deepEqual(findings.items.properties.severity.enum, ['p1', 'p2', 'p3'])
  assert.deepEqual(findings.items.properties.status.enum, ['open', 'fixed', 'wontfix'])
  assert.equal(findings.items.additionalProperties, false)
  assert.match(findings.description, /\[\] when clean/)
  assert.match(findings.description, /Tower assigns F<mission>-<n>/)
  assert.match(findings.description, /prose string is refused/)
  // The refusal is a wording fact only: no second findings field, no new key.
  assert.deepEqual(Object.keys(review.properties).sort(), [
    'breakGlassReason',
    'checks',
    'decision',
    'findings',
    'merge',
    'missionId',
    'notes',
    'request',
    'status',
  ])
  assert.equal(review.properties.checks.type, 'array')
  assert.equal(review.properties.checks.items.type, 'string')
})

// #230: 2.9.7 sent `task_add` to `tower_plan` (which never declared it), the
// dispatcher dropped the key, and the call still returned `ok: true` while every
// task was lost. The dispatch seam now refuses an undeclared top-level key from
// the tool's own closed schema: the refusal names the key, the tool and the
// plugin version, and the handler never sees the call.
test('#230: the 2.9.7 incident shape — task_add sent to tower_plan — is refused, not dropped', async () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  await assert.rejects(
    () =>
      tools.get('tower_plan').execute(
        { missions: [{ title: 'M1 fixture', scope: ['src/**'] }], task_add: ['lost task'] },
        towerExec,
      ),
    (error) => {
      assert.equal(error.code, 'invalid-argument')
      assert.match(error.message, /"task_add"/)
      assert.match(error.message, /tower_plan/)
      assert.ok(error.message.includes(PLUGIN_VERSION), `the refusal names plugin ${PLUGIN_VERSION}: ${error.message}`)
      return true
    },
  )
})

// #230: the accepted set is derived from the tool's own TypeBox schema, so a
// build that declares a key accepts it and a build that does not refuses it.
// The one non-schema case is the alias names the definition accepts. #277:
// `repoRoot` is no longer a special accepted key; it is refused like any other
// undeclared input.
test('#230/#277: declared keys and alias names pass; anything else, including repoRoot, does not', () => {
  const parameters = {
    type: 'object',
    properties: { id: { type: 'string' }, task_add: { type: 'array' } },
    additionalProperties: false,
  }
  const aliases = { id: ['missionId'], task_add: ['taskAdd'] }
  assert.deepEqual(undeclaredToolArgKeys(parameters, { id: 'M1', task_add: ['x'] }), [], 'declared keys pass')
  assert.deepEqual(undeclaredToolArgKeys(parameters, { missionId: 'M1', taskAdd: ['x'] }, aliases), [], 'alias names pass')
  assert.deepEqual(undeclaredToolArgKeys(parameters, { repoRoot: '/tmp/repo' }), ['repoRoot'], 'repoRoot is refused as undeclared (#277)')
  assert.deepEqual(undeclaredToolArgKeys(parameters, { repoRoot: undefined }), ['repoRoot'], 'even an undefined repoRoot key is refused')
  assert.deepEqual(undeclaredToolArgKeys(parameters, { taskAdds: ['x'] }, aliases), ['taskAdds'], 'a near-miss key is refused')
  // The schema decides: a newer build's schema that declares the key accepts it,
  // and an open schema keeps accepting extra keys by contract.
  const newer = { ...parameters, properties: { ...parameters.properties, futureKey: { type: 'string' } } }
  assert.deepEqual(undeclaredToolArgKeys(newer, { futureKey: 'x' }), [], 'a key the schema declares passes')
  assert.deepEqual(
    undeclaredToolArgKeys({ type: 'object', properties: {}, additionalProperties: true }, { anything: 1 }),
    [],
    'an open schema keeps accepting extra keys',
  )
  // The pipeline hands the seam a parsed object, but a degenerate dispatch can
  // pass a raw string or nothing at all; those must never throw a refusal.
  assert.deepEqual(undeclaredToolArgKeys(parameters, undefined), [], 'absent arguments are not a refusal')
  assert.deepEqual(undeclaredToolArgKeys(parameters, '{"id":"M1"}'), [], 'an unparsed body is not a refusal')
  assert.deepEqual(undeclaredToolArgKeys(parameters, ['id']), [], 'an array is not an argument object')
  assert.deepEqual([...declaredToolArgKeys(parameters, aliases)].sort(), ['id', 'missionId', 'taskAdd', 'task_add'])
})

// #230: the refusal runs in front of the handler, so a tool whose own forwarding
// table would drop the key never receives it. A newer build ships a schema that
// declares the key, and then the same call passes the seam.
test('#230: an undeclared key never reaches the handler; a declared one does', async () => {
  const { ctx, tools } = makeCtx()
  const towerExec = { agent: { id: 'tower-agent' } }
  let calls = 0
  define(ctx, {
    name: 'tower_fixture',
    description: 'fixture: a closed schema with one declared key',
    parameters: { type: 'object', properties: { futureKey: { type: 'string' } }, additionalProperties: false },
    output: { schema: { type: 'object', properties: {}, additionalProperties: true }, render: () => [] },
    async execute() {
      calls += 1
      return { ok: true }
    },
  })
  const tool = tools.get('tower_fixture')
  assert.ok(tool, 'the fixture tool is registered through the seam')

  await assert.rejects(
    () => tool.execute({ futureKey: 'declared', undeclaredKey: 1 }, towerExec),
    (error) => {
      assert.equal(error.code, 'invalid-argument')
      assert.match(error.message, /"undeclaredKey"/)
      assert.match(error.message, /tower_fixture/)
      assert.ok(error.message.includes(PLUGIN_VERSION))
      return true
    },
  )
  assert.equal(calls, 0, 'the handler must not run for a refused call')

  // The declared key passes the seam; the call then stops at repository
  // resolution, which proves the refusal did not fire on a legitimate argument.
  await assert.rejects(
    () => tool.execute({ futureKey: 'declared' }, towerExec),
    (error) => {
      assert.equal(error.code, 'repo-invalid')
      return true
    },
  )
  assert.equal(calls, 0, 'repository resolution runs after the seam')
})

// #230: every registered tool passes through the same seam, so the refusal is
// not a per-tool opt-in. One unknown key is sent to each tool in turn: a tool
// whose input schema was widened to accept it, or which ships an open input
// object that lets the key through to a forwarding table, fails here.
// The second arm is the control: declared-only arguments pass the seam and stop
// at repository resolution, which is what a call naming no repository gets.
// The third arm is #277: `repoRoot` is refused by every tool with the 3.0.0
// migration message naming its removal, never reaching the handler.
test('#230/#277: every registered tool refuses an undeclared key or repoRoot and accepts its declared ones', async () => {
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  const towerExec = { agent: { id: 'tower-agent' } }
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-argkeys-'))
  const absentRepo = path.join(base, 'no-such-repo')
  const SAMPLE = { string: 'M1', boolean: true, integer: 1, number: 1, array: [], object: {} }
  /** Declared arguments good enough to clear the tool's own validation. */
  const declaredArgs = (parameters) => {
    const args = {}
    for (const key of parameters.required ?? []) {
      const property = parameters.properties?.[key] ?? {}
      const type = Array.isArray(property.type) ? property.type.find((value) => value !== 'null') : property.type
      args[key] = Array.isArray(property.enum) && property.enum.length > 0 ? property.enum[0] : (SAMPLE[type] ?? 'M1')
    }
    // A mission-scoped tool checks `missionId` before the seam; without it the
    // synthetic call would be refused for the missing id, not for the probe key.
    if (Object.hasOwn(parameters.properties ?? {}, 'missionId')) args.missionId = 'M1'
    return args
  }
  try {
    assert.ok(tools.size >= 22, `the whole registered surface is walked (${tools.size} tools)`)
    for (const [name, tool] of tools) {
      const parameters = tool.parameters
      assert.equal(parameters?.additionalProperties, false, `${name} still declares a closed input object`)
      // Arm 1: the undeclared key is refused and never reaches the handler.
      await assert.rejects(
        () => tool.execute({ ...declaredArgs(parameters), undeclaredProbe: 1 }, towerExec),
        (error) => {
          assert.equal(error.code, 'invalid-argument', `${name} refuses the undeclared key`)
          assert.match(error.message, /does not declare the top-level input key "undeclaredProbe"/)
          assert.ok(error.message.includes(name), `${name} is named in its own refusal: ${error.message}`)
          assert.ok(error.message.includes(PLUGIN_VERSION), `${name} names the plugin version: ${error.message}`)
          assert.equal(/repoRoot/.test(error.message), false, `${name}: a generic refusal does not advertise repoRoot`)
          return true
        },
      )
      // Arm 2: declared arguments are not refused; the call stops where a call
      // without a repository always stops. tower_reload is the one
      // repository-optional tool, so it reaches its handler and reports the
      // absent HMR service instead of a repository error.
      const expectedControl = name === 'tower_reload' ? 'reload-unavailable' : 'repo-invalid'
      await assert.rejects(
        () => tool.execute({ ...declaredArgs(parameters) }, towerExec),
        (error) => {
          assert.equal(error.code, expectedControl, `${name} accepts its declared arguments: ${error.message}`)
          return true
        },
      )
      // Arm 3 (#277): repoRoot is undeclared on every tool, even when it equals a
      // real directory, and the refusal names the 3.0.0 removal and cwd migration.
      await assert.rejects(
        () => tool.execute({ ...declaredArgs(parameters), repoRoot: absentRepo }, towerExec),
        (error) => {
          assert.equal(error.code, 'invalid-argument', `${name} refuses repoRoot`)
          assert.match(error.message, /does not declare the top-level input key "repoRoot"/)
          assert.match(error.message, /dsh-tower 3\.0\.0 removed the explicit repoRoot parameter \(#277\)/)
          assert.match(error.message, /session cwd is the only repository identity/)
          assert.match(error.message, /omit repoRoot/)
          assert.ok(error.message.includes(name), `${name} is named in its repoRoot refusal: ${error.message}`)
          return true
        },
      )
    }
  } finally {
    removeTemp(base)
  }
})

// #230: `tower_mode` is registered directly by the Host entry, so its input
// schema never flows through define(). The seam restates that schema in
// SESSION_TOOL_ARG_KEYS; this pin compares the restatement with the live
// registration in both directions, so a key added to index.js without widening
// the seam — or a seam entry the registration no longer declares — fails a test
// instead of silently reopening the drop-the-key hole.
test('#230: the session-tool seam restates the live tower_mode registration', async () => {
  const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const start = source.indexOf("name: 'tower_mode'")
  assert.ok(start >= 0, 'index.js registers tower_mode')
  const parametersAt = source.indexOf('parameters: {', start)
  const closedAt = source.indexOf('additionalProperties: false', parametersAt)
  assert.ok(parametersAt > start && closedAt > parametersAt, 'tower_mode declares a closed input object')
  const declared = [...source.slice(parametersAt, closedAt).matchAll(/\n {10}([A-Za-z_][A-Za-z0-9_]*):/g)].map(
    (match) => match[1],
  )
  assert.deepEqual(
    [...SESSION_TOOL_ARG_KEYS].sort(),
    [...new Set(declared)].sort(),
    'SESSION_TOOL_ARG_KEYS is exactly the registered property set',
  )

  const absentRepo = path.join(os.tmpdir(), `dsh-tower-session-arguments-${process.pid}`)
  assert.equal(fs.existsSync(absentRepo), false, 'the fixture repository must not exist')

  // The seam runs at dispatch time, before authorization: the refusal is the
  // error a caller sees, not a role denial or a dropped key.
  await assert.rejects(
    () => authorizeSessionCall('tower_mode', { agent: { id: 'agent-mystery' }, arguments: { active: true, unexpected: 1 } }, absentRepo),
    (error) => {
      assert.equal(error.code, 'invalid-argument')
      assert.match(error.message, /"unexpected"/)
      assert.match(error.message, /tower_mode/)
      assert.ok(error.message.includes(PLUGIN_VERSION), `the refusal names plugin ${PLUGIN_VERSION}: ${error.message}`)
      return true
    },
  )
  // #277: the directly registered session tool refuses repoRoot with the same
  // undeclared-key migration message as every define() tool.
  await assert.rejects(
    () => authorizeSessionCall('tower_mode', { agent: { id: 'agent-mystery' }, arguments: { repoRoot: absentRepo } }, absentRepo),
    (error) => {
      assert.equal(error.code, 'invalid-argument')
      assert.match(error.message, /tower_mode does not declare the top-level input key "repoRoot"/)
      assert.match(error.message, /dsh-tower 3\.0\.0 removed the explicit repoRoot parameter \(#277\)/)
      return true
    },
  )
  // Declared arguments still authorize on the public session row, so the refusal
  // is not a blanket denial.
  const actor = await authorizeSessionCall(
    'tower_mode',
    { agent: { id: 'agent-mystery' }, arguments: { active: true } },
    absentRepo,
  )
  assert.equal(typeof actor?.access, 'string', 'a declared call still resolves an actor')
  // A dispatch that carries no body (the existing tests' shape) is not a refusal.
  const undeclaredExec = await authorizeSessionCall('tower_mode', { agent: { id: 'agent-mystery' } }, absentRepo)
  assert.equal(typeof undeclaredExec?.access, 'string', 'absent arguments keep the pre-#230 behavior')
})

/**
 * #236: the DSH Host snapshots every successful tool value with
 * `snapshotJsonValue` before validating its declared schema. An own key holding
 * `undefined` is not JSON, so the whole call fails with `tool "<name>" returned
 * invalid output: value is not lossless JSON` — and schema validation skips a
 * declared property whose value is `undefined`, so it cannot catch this class.
 * The Host boundary is: no undefined-valued key anywhere, then a clean round trip.
 */
function assertLosslessJson(name, value) {
  assert.notEqual(value, undefined, `${name}: a tool result must be a defined value`)
  const bad = []
  const visit = (node, at) => {
    if (Array.isArray(node)) {
      node.forEach((entry, index) => (entry === undefined ? bad.push(`${at}[${index}]`) : visit(entry, `${at}[${index}]`)))
    } else if (node !== null && typeof node === 'object') {
      for (const [key, entry] of Object.entries(node)) entry === undefined ? bad.push(`${at}.${key}`) : visit(entry, `${at}.${key}`)
    }
  }
  visit(value, 'value')
  assert.deepEqual(bad, [], `${name}: a tool result may not carry an undefined-valued key (${bad.join(', ')}); the Host rejects the whole value with \`tool "${name}" returned invalid output: value is not lossless JSON\``)
  assert.deepEqual(JSON.parse(JSON.stringify(value)), value, `${name}: the tool result must survive a JSON round trip unchanged`)
}

// #236: `tower_test` returned `error: receipt.error ?? undefined`, so a passing
// discovery — whose recorded receipt carries `error: null` (#149 W4) — handed the
// Host an own key holding `undefined`, and the call failed with
//   tool "tower_test" returned invalid output: value is not lossless JSON
// after the receipt had already been recorded. A tool result is JSON data: an
// absent optional field is omitted, never materialised as `undefined`.
test('#236: a tower_test payload is lossless JSON and a passing receipt keeps error: null', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  const writeDiscovery = (worktree, command, message) => {
    fs.writeFileSync(path.join(worktree, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', tower: { testDiscovery: { version: 1, commands: [{ id: 'smoke', command, format: 'node-tap' }] } } }))
    git(worktree, ['add', '-A'])
    git(worktree, ['commit', '-m', message])
  }
  try {
    await tools.get('tower_init').execute({ repoRoot: repo }, towerExec)
    const planned = await tools.get('tower_plan').execute(
      { repoRoot: repo, missions: [{ title: 'Lossless discovery', scope: ['src/**'], tasks: ['run discovery'], kind: 'build' }] },
      towerExec,
    )
    const missionId = planned.missions[0].id
    const spawned = await tools.get('tower_spawn').execute({ repoRoot: repo, missionId, role: 'worker' }, towerExec)
    const worktree = spawned.worktree.path
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true })
    fs.writeFileSync(path.join(worktree, 'src', 'a.txt'), 'a\n')
    writeDiscovery(worktree, "node -e \"console.log('ok 1 - pass'); console.log('1..1')\"", 'passing discovery')

    const tested = await tools.get('tower_test').execute({ repoRoot: repo, missionId }, towerExec)
    assert.equal(tested.ok, true, String(tested.error))
    assertLosslessJson('tower_test', tested)
    // The recorded null is evidence, so it stays inside the receipt; the payload
    // itself has no top-level error to report, so the optional key is omitted.
    assert.equal(Object.hasOwn(tested, 'error'), false, 'a passing receipt has no error to report: the optional key is omitted')
    assert.equal(tested.receipt.error, null, 'the returned receipt keeps the recorded null')
    const stored = (await (await Tower.open(repo)).load()).missions.find((mission) => mission.id === missionId).testRuns.at(-1)
    assert.equal(stored.error, null, 'the on-disk receipt keeps its #149 shape: null is recorded evidence')
    assert.equal(stored.ok, true)

    // The other side of the same rule: a real failure still reports its string.
    writeDiscovery(worktree, 'node -e "process.exit(3)"', 'failing discovery')
    const failed = await tools.get('tower_test').execute({ repoRoot: repo, missionId }, towerExec)
    assert.equal(failed.ok, false)
    assert.equal(typeof failed.error, 'string', 'a failing receipt reports its error string')
    assertLosslessJson('tower_test', failed)
  } finally {
    removeTemp(root)
  }
})


// #279: the same rule must reach tower_test's payload, not just the adapter
// receipt. One command runs a real test and one exits 0 having executed
// nothing; the tool may not report that run as ok.
test('#279: tower_test reports a zero-executed run as inconclusive, never ok', async () => {
  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  try {
    await tools.get('tower_init').execute({ repoRoot: repo }, towerExec)
    const planned = await tools.get('tower_plan').execute(
      { repoRoot: repo, missions: [{ title: 'Zero-executed discovery', scope: ['src/**'], tasks: ['run discovery'], kind: 'build' }] },
      towerExec,
    )
    const missionId = planned.missions[0].id
    const spawned = await tools.get('tower_spawn').execute({ repoRoot: repo, missionId, role: 'worker' }, towerExec)
    const worktree = spawned.worktree.path
    fs.writeFileSync(
      path.join(worktree, 'one.mjs'),
      "process.stdout.write('TAP version 13\\nok 1 - alpha\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n')\n",
    )
    fs.writeFileSync(
      path.join(worktree, 'zero.mjs'),
      "process.stdout.write('TAP version 13\\n1..0\\n# tests 0\\n# pass 0\\n# fail 0\\n')\n",
    )
    fs.writeFileSync(
      path.join(worktree, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        tower: {
          testDiscovery: {
            version: 1,
            commands: [
              { id: 'alpha', command: 'node one.mjs', format: 'node-tap' },
              { id: 'zero', command: 'node zero.mjs', format: 'node-tap', minCount: 0 },
            ],
          },
        },
      }),
    )
    git(worktree, ['add', '-A'])
    git(worktree, ['commit', '-m', 'zero-executed discovery fixture'])

    const value = await tools.get('tower_test').execute({ repoRoot: repo, missionId }, towerExec)
    assert.equal(value.ok, false, 'an empty run is not ok')
    assert.equal(value.configured, true)
    assert.equal(value.inconclusive, true)
    assert.match(value.reason, /no tests ran/)
    assert.match(value.error, /no tests ran/)
    assert.equal(value.receipt.inconclusive, true)
    assert.equal(value.receipt.commands.find((command) => command.id === 'zero').stdoutTail, '# fail 0')
    assertLosslessJson('tower_test', value)
  } finally {
    removeTemp(root)
  }
})

// #300: the advertised wait contract names the new mode and the distinct died
// conclusion, and the output schema validates a died receipt without turning a
// timeout or reached value into one.
test('#300/R340: tower_wait advertises until:"verdict", its attribution rule and the died conclusion in its output contract', () => {
  const wait = ToolInputs.tower_wait
  assert.deepEqual(wait.properties.until.enum, ['settled', 'completed', 'inactive', 'any-change', 'verdict'])
  const until = wait.properties.until.description
  assert.match(until, /verdict \(missionId target only, rejected for agent\)/)
  assert.match(until, /newest reviewer activation's own name recorded at or after its activation/)
  assert.match(until, /recorded reviewCommit when set \(legacy rows without one fall back to name and time\)/)
  assert.match(until, /other reviewers, stale tips and tower break-glass rounds never satisfy it/)
  assert.match(until, /died when that reviewer ends without such a round/)
  assert.match(until, /timeout while it is still live/)
  assert.deepEqual(SCHEMAS.wait.properties.status.enum, ['reached', 'timeout', 'unknown', 'died'])
  assert.equal(SCHEMAS.wait.properties.status.enum.includes('reached'), true)
  const target = { missionId: 'M1' }
  const mission = { id: 'M1', status: 'completed', kind: 'build', owner: 'worker-m1', title: 'wait' }
  const reached = {
    status: 'reached',
    waitedMs: 4,
    target,
    detail: {
      until: 'verdict',
      mission,
      verdict: {
        id: 'R1', seq: 1, round: 1, status: 'clean', mergeVerdict: 'merge', reviewer: 'reviewer-m1',
        reviewerRole: 'reviewer', reviewedCommit: 'a'.repeat(40), at: 123,
      },
    },
  }
  const died = {
    status: 'died',
    waitedMs: 12,
    target,
    detail: {
      until: 'verdict',
      mission,
      reviewer: { name: 'reviewer-m1', agentId: 'agent-review', role: 'reviewer', missionId: 'M1', state: 'failed', spawnedAt: 100, outcome: 'crashed', outcomeAt: 200 },
      cause: 'crash',
      reason: 'reviewer reviewer-m1 ended without submitting a review verdict: attempt attempt-1 ended with cause crash',
      lastActivity: { at: 250, event: 'child activated', source: 'attempt' },
      attempt: {
        attemptId: 'attempt-1', state: 'ended', cause: 'crash', code: null, signal: null,
        startedAt: 90, endedAt: 250, lastEvent: 'child activated', message: null, resumable: false,
      },
    },
  }
  const timeout = {
    status: 'timeout',
    waitedMs: 1000,
    target,
    last: {
      revision: 7,
      mission,
      roster: [{ name: 'reviewer-m1', agentId: 'agent-review', role: 'reviewer', missionId: 'M1', state: 'active' }],
      reviewer: { name: 'reviewer-m1', agentId: 'agent-review', role: 'reviewer', missionId: 'M1', state: 'active', spawnedAt: 100 },
      attempt: { attemptId: 'attempt-1', state: 'started', cause: null, code: null, signal: null, startedAt: 90, endedAt: null, lastEvent: 'child activated', message: null, resumable: null },
    },
  }
  for (const value of [reached, died, timeout]) {
    assert.deepEqual(validateJsonSchema(SCHEMAS.wait, value), [], `${value.status} must satisfy SCHEMAS.wait`)
  }
  assert.ok(validateJsonSchema(SCHEMAS.wait, { ...died, status: 'verdict' }).length > 0, 'an undeclared status is refused')
})

// #250: tower_inspect advertises the review projection and detailFields, the
// advertised description names the new default inside the 300-char budget,
// unknown projections are invalid-argument, and non-status views accept the
// shared projection arguments without silently applying them.
test('#250 tower_inspect advertises reviews/detailFields and rejects an unknown reviews value', async () => {
  const inspect = ToolInputs.tower_inspect
  assert.deepEqual(inspect.properties.reviews.enum, ['none', 'verdicts', 'full'])
  assert.equal(inspect.properties.detailFields.type, 'array', 'detailFields is an array of detail keys')
  assert.equal(inspect.properties.detailFields.minItems, 1)
  assert.equal(inspect.properties.detailFields.items.minLength, 1)
  assert.match(inspect.properties.reviews.description, /"verdicts" \(default\)/)
  assert.match(inspect.properties.reviews.description, /"none" omits reviews but keeps reviewCount/)
  assert.match(inspect.properties.reviews.description, /"full" returns whole review rows as before/)
  assert.match(inspect.properties.reviews.description, /Other views and status without missionId ignore it/)
  assert.match(inspect.properties.fields.description, /missionId detail uses detailFields/)
  assert.match(inspect.properties.detailFields.description, /top-level keys of detail/)

  const { root, repo } = makeRepo()
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  const towerExec = { agent: { id: 'tower-agent' } }
  const call = async (name, args, exec = towerExec) => {
    const tool = tools.get(name)
    assert.ok(tool, `${name} is registered`)
    const value = await tool.execute(args, exec)
    const violations = validateJsonSchema(tool.output.schema, value)
    assert.deepEqual(violations, [], `${name} output violates its schema: ${violations.join('; ')}`)
    return value
  }
  try {
    await call('tower_init', { repoRoot: repo })
    await call('tower_plan', { repoRoot: repo, missions: [{ title: 'Projection schema', scope: ['src/**'] }] })
    const description = tools.get('tower_inspect').description
    assert.ok(description.length <= 300, `tower_inspect description is ${description.length} chars; budget is 300`)
    assert.match(description, /reviews: none\|verdicts\|full, default verdicts/)
    assert.match(description, /one mission \[reviews: none\|verdicts\|full, default verdicts\]/)

    const rejects = (extra, pattern) =>
      assert.rejects(
        () => tools.get('tower_inspect').execute({ repoRoot: repo, view: 'status', missionId: 'M1', ...extra }, towerExec),
        (error) => {
          assert.equal(error.code, 'invalid-argument')
          assert.match(error.message, pattern)
          return true
        },
      )
    await rejects({ reviews: 'everything' }, /reviews must be one of none, verdicts, full/)
    await rejects({ reviews: 'FULL' }, /reviews must be one of none, verdicts, full/)
    await rejects({ reviews: '' }, /reviews must be one of none, verdicts, full/)
    await rejects({ detailFields: [] }, /detailFields must be a non-empty array of non-empty strings/)
    await rejects({ detailFields: [''] }, /detailFields must be a non-empty array of non-empty strings/)
    await rejects({ detailFields: 'mission' }, /detailFields must be a non-empty array of non-empty strings/)

    // The default equals the explicit verdicts mode; full still returns the old shape.
    const defaultDetail = await call('tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1' })
    const verdicts = await call('tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1', reviews: 'verdicts' })
    assert.deepEqual(defaultDetail.detail, verdicts.detail)
    assert.deepEqual(defaultDetail.detail.reviews, [])
    assert.equal(defaultDetail.detail.reviewCount, 0)
    const full = await call('tower_inspect', { repoRoot: repo, view: 'status', missionId: 'M1', reviews: 'full' })
    assert.deepEqual(full.detail.reviews, [])
    assert.equal('reviewCount' in full.detail, false)

    // Non-status views accept the same arguments and ignore them; the status
    // dashboard also ignores them because there is no mission detail.
    const findingsPlain = await call('tower_inspect', { repoRoot: repo, view: 'findings', missionId: 'M1' })
    const findingsProjected = await call('tower_inspect', {
      repoRoot: repo, view: 'findings', missionId: 'M1', reviews: 'none', detailFields: ['mission'],
    })
    assert.deepEqual(findingsProjected, findingsPlain, 'findings ignores reviews/detailFields')
    assert.equal('detail' in findingsProjected, false)
    const dashboardPlain = await call('tower_inspect', { repoRoot: repo, view: 'status' })
    const dashboardProjected = await call('tower_inspect', {
      repoRoot: repo, view: 'status', reviews: 'full', detailFields: ['mission'],
    })
    assert.deepEqual(dashboardProjected.missions, dashboardPlain.missions, 'dashboard ignores reviews/detailFields')
    assert.equal(dashboardProjected.detail, undefined)
    assert.equal(dashboardPlain.missions.length, 1)
  } finally {
    removeTemp(root)
  }
})

// #343: the finding-closure inputs and outputs are optional contract fields,
// never a schema-version bump, and the registered schemas are the contract objects.
test('#343 tower_finding/tower_complete closure inputs and merge outputs are declared optional contract fields', () => {
  const first = makeCtx()
  registerTowerTools(first.ctx)
  withRepoRootCwd(first.tools)
  const finding = first.tools.get('tower_finding').parameters
  assert.equal(finding.additionalProperties, false)
  assert.equal(finding.properties.fixCommit.type, 'string')
  assert.equal(finding.properties.resolvedBy.type, 'string')
  assert.equal(finding.required, undefined, 'both link fields stay optional')
  const complete = first.tools.get('tower_complete').parameters
  assert.equal(complete.additionalProperties, false)
  assert.equal(complete.properties.resolves.type, 'array')
  assert.equal(complete.properties.resolves.items.type, 'string')
  assert.equal(complete.properties.resolves.maxItems, 100)
  assert.ok(!(complete.required ?? []).includes('resolves'), 'resolves stays optional')
  assert.deepEqual(
    JSON.parse(JSON.stringify(finding)),
    JSON.parse(JSON.stringify(ToolInputs.tower_finding)),
    'the registered finding parameters are the contract object',
  )
  assert.deepEqual(
    JSON.parse(JSON.stringify(complete)),
    JSON.parse(JSON.stringify(ToolInputs.tower_complete)),
    'the registered completion parameters are the contract object',
  )
  assert.equal(SCHEMAS.complete.properties.resolves.type, 'object')
  assert.equal(SCHEMAS.merge.properties.resolvedFindings.type, 'object')
  for (const field of ['by', 'reportedByRole', 'fixedAt', 'fixCommit', 'resolvedBy']) {
    assert.ok(SCHEMAS.finding.properties[field], 'SCHEMAS.finding declares ' + field)
    assert.ok(SCHEMAS.findings.properties.findings.items.properties[field], 'findingSummarySchema declares ' + field)
  }
})
