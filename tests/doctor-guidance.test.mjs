import './helpers/ptc-stub.mjs'
// #422: doctor leftover-worktree advice must name the callable 3.0 surface
// (`tower_script` -> `tower.repo.teardown({ orphans: true, dryRun: true })`),
// never a retired direct tool such as `tower_teardown`. Run with:
//   node --test tests/doctor-guidance.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeTemp } from './helpers/cleanup.mjs'
import {
  doctorGuidanceFindings,
  doctorGuidanceSourceFiles,
  doctorGuidanceSourceFindings,
  retiredToolNamesIn,
} from './helpers/doctor-guidance.mjs'
import { registerTowerTools } from '../host/tool-registry.js'
import { Tower } from '../host/tower.js'
import { configureRuntime } from '../host/config.js'
import { teardownWorktreeRoot } from '../app/teardown.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ORIGINAL_DSH_HOME = process.env.DSH_HOME

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-doctor-guidance-'))
  const repo = path.join(tempRoot, 'repo')
  const home = path.join(tempRoot, 'home')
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
  return { tempRoot, repo, home }
}

/** Production registration only: no legacy direct-tool bridge is mounted. */
function makeProductionCtx() {
  const tools = new Map()
  const disposers = []
  const services = {
    subagents: { list: () => [], listDescendants: async () => [], sendMessage: async () => {}, interrupt: () => {} },
    agentPresets: { list: async () => [] },
  }
  const ctx = {
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    get(name) {
      if (name === 'ptcRuntime') return { language: 'typescript', programFormat: 'scoped-repl', resolve() {}, run() {} }
      return services[name]
    },
    provide() {},
    inject(_deps, callback) {
      callback(ctx)
    },
    on() {
      return () => {}
    },
    logger: { warn() {} },
    systemPrompt: { section() {} },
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
  }
  registerTowerTools(ctx)
  return { tools, disposers }
}

test('#422 doctor on a real fixture with one empty leftover names only callable 3.0 paths and explains the dry-run preview', async () => {
  const { tempRoot, repo } = seedRepo()
  configureRuntime({})
  const { tools, disposers } = makeProductionCtx()
  try {
    // The only model-facing tools on the 3.0 surface are the orchestration
    // script, the mode tool and optional reload; the retired direct tools are
    // not registered.
    assert.deepEqual([...tools.keys()].sort(), ['tower_reload', 'tower_script'])
    for (const retired of ['tower_teardown', 'tower_inspect', 'tower_init']) {
      assert.equal(tools.has(retired), false, `${retired} is not a model-facing tool`)
    }

    const tower = await Tower.open(repo)
    await tower.init({ towerAgentId: 'tower-agent' })
    const checkoutRoot = teardownWorktreeRoot(tower)
    fs.mkdirSync(checkoutRoot, { recursive: true })
    const leftover = path.join(checkoutRoot, 'M338-review-reviewer-m338')
    fs.mkdirSync(leftover)

    const tool = tools.get('tower_script')
    assert.ok(tool, 'tower_script is registered')
    const result = await tool.execute(
      { code: 'return JSON.stringify(await tower.repo.doctor({ compact: true }))' },
      { agent: { id: 'tower-agent', session: { header: { cwd: repo } } }, signal: new AbortController().signal },
    )
    assert.equal(result.ok, true, `tower.repo.doctor resolves through tower_script: ${result.output}`)
    const report = JSON.parse(result.output)
    // This minimal mock host does not mount every preset row, so unrelated
    // checks may warn/fail; the leftover check itself is advisory (a warn).
    const check = report.checks.find((entry) => entry.id === 'worktrees-orphans')
    assert.ok(check, 'the leftover warning is a doctor check')
    assert.equal(check.status, 'warn')
    assert.match(check.detail, /1 leftover directory under the worktree root/)
    assert.match(check.detail, /M338-review-reviewer-m338/)
    assert.equal(fs.existsSync(leftover), true, 'doctor never removes the leftover')

    const previewCall = /tower\.repo\.teardown\(\{\s*orphans:\s*true,\s*dryRun:\s*true\s*\}\)/
    assert.match(check.detail, /tower_script/, 'the detail names the callable orchestration entry')
    assert.match(check.detail, previewCall, 'the detail names the orphan sweep dry-run preview')
    assert.match(check.detail, /repeat without dryRun/, 'the detail explains the real sweep after preview')
    assert.match(check.action, previewCall, 'the action names the orphan sweep dry-run preview')
    assert.match(check.action, /repeat without dryRun/, 'the action explains the real sweep after preview')
    assert.match(check.action, /orchestration script|tower_script/, 'the action points at the orchestration entry')
    assert.match(check.action, /nothing is removed automatically/, 'the action keeps the safety statement')
    assert.match(check.action, /never touches the main checkout or a path outside it/, 'the action keeps the path safety statement')

    // Neither field contains a retired/unregistered direct tool identifier.
    assert.deepEqual(
      [...new Set([...retiredToolNamesIn(check.detail), ...retiredToolNamesIn(check.action)])],
      [],
      'doctor advice names only callable 3.0 paths',
    )
    assert.doesNotMatch(check.detail, /\btower_teardown\b/)
    assert.doesNotMatch(check.action, /\btower_teardown\b/)
    // The warning is actionable as one remediation sentence: preview, then
    // repeat without dryRun.
    assert.equal((check.action.match(/preview/g) ?? []).length >= 1, true)
    assert.equal((check.action.match(/dryRun/g) ?? []).length >= 2, true)

    // Every rendered row of the real production doctor (including the
    // aggregate row contributed by tools/views/doctor.js) uses only current
    // 3.0 tool names and facade calls.
    const rendered = report.checks
      .flatMap((entry) => [entry.id, entry.detail, entry.action])
      .filter((value) => typeof value === 'string')
      .join('\n')
    assert.deepEqual(retiredToolNamesIn(rendered), [], 'no rendered doctor row names a retired direct tool')
    const aggregate = report.checks.find((entry) => entry.id === 'aggregate')
    assert.ok(aggregate, 'the aggregate advisory row is rendered')
    assert.match(
      aggregate.action,
      /tower\.mission\.preflight\(\{ missionId \}\) inside tower_script for each mission before landing a wave/,
      'the aggregate advice names the callable facade method, not the retired direct inspect tool',
    )
    assert.doesNotMatch(aggregate.action, /\btower_inspect\b/)
  } finally {
    configureRuntime({})
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // best effort
      }
    }
    removeTemp(tempRoot)
    if (ORIGINAL_DSH_HOME === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = ORIGINAL_DSH_HOME
  }
})

test('#422 deterministic guard: every reachable doctor guidance source is zero-tolerance for retired tower_* identifiers', () => {
  const sources = doctorGuidanceSourceFiles(root).map((source) => source.file)
  // The sweep covers every host/doctor*.js module and both the production
  // doctor view and its row-producing contributors.
  for (const required of [
    'host/doctor.js',
    'host/doctor-acceptance.js',
    'host/doctor-identity.js',
    'host/doctor-links.js',
    'host/doctor-locks.js',
    'host/doctor-model-routing.js',
    'host/doctor-perf.js',
    'host/doctor-plan-review.js',
    'host/doctor-worktrees.js',
    'tools/views/doctor.js',
    'host/tool-observers.js',
    'domain/integration/liveness.js',
  ]) {
    assert.ok(sources.includes(required), `${required} is in the reachable doctor guidance sweep`)
  }
  // Zero tolerance: no name allowance, no file allowance.
  assert.deepEqual(doctorGuidanceFindings(root), [], 'doctor guidance must not name any retired direct tower_* tool')
})

test('#422 deterministic guard teeth: retired names in advice are rejected while comments, facade calls and live tools are not', () => {
  const clean = [
    '// Historical comment: tower_teardown used to appear here.',
    "/* tower_inspect and tower_init are also only history in this comment. */",
    "export const detail = 'in tower_script, run tower.repo.teardown({ orphans: true, dryRun: true }) to preview, then repeat without dryRun'",
    "export const action = 'nothing is removed automatically; tower_script, tower_mode and tower_reload stay registered'",
    'export const nested = `${ready ? "run tower.repo.teardown({ orphans: true })" : ""}`',
  ].join('\n')
  assert.deepEqual(doctorGuidanceSourceFindings('host/doctor-acceptance.js', clean), [])

  // A retired direct tool id in a plain string, a template literal or a nested
  // template expression is rejected with file and line provenance.
  const tampered = [
    ...clean.split('\n'),
    "export const stale = 'run tower_teardown with its orphan option';",
    'export const retry = `next: run tower_teardown`;',
    "export const conditional = `${ready ? 'tower_init ({ base: \"main\" })' : ''}`;",
  ].join('\n')
  const findings = doctorGuidanceSourceFindings('host/doctor-acceptance.js', tampered)
  assert.deepEqual(
    findings.map((finding) => [finding.file, finding.line, finding.name]),
    [
      ['host/doctor-acceptance.js', 6, 'tower_teardown'],
      ['host/doctor-acceptance.js', 7, 'tower_teardown'],
      ['host/doctor-acceptance.js', 8, 'tower_init'],
    ],
  )
  assert.deepEqual(retiredToolNamesIn('run tower_teardown then tower_inspect, never tower_script'), ['tower_teardown', 'tower_inspect'])
  assert.deepEqual(retiredToolNamesIn('tower.repo.teardown({ orphans: true }) inside tower_script'), [])

  // The production doctor view and row contributors are covered too.
  const viewTamper = `${clean}\nexport const staleAction = "re-run tower_inspect({ view: \\"doctor\\" })";\n`
  assert.deepEqual(
    doctorGuidanceSourceFindings('tools/views/doctor.js', viewTamper)
      .filter((finding) => finding.name === 'tower_inspect')
      .map((finding) => [finding.file, finding.line, finding.name]),
    [['tools/views/doctor.js', 6, 'tower_inspect']],
  )

  // Contributor files contain internal handler identifiers beside displayed
  // row copy. Function-scoped parsing checks every literal in the guidance
  // function and ignores a non-displayed internal comparison token.
  const contributor = [
    "const handler = frame?.tool === 'tower_interrupt' ? 'cancel' : null;",
    'export function catalogObservationCheck(status) {',
    "  const note = 're-run tower_inspect view:\"roster\" for the rows in play';",
    '  return { id: \'catalog-observations\', action: `fallback: ${note} and ${status ? "tower_mission" : "ok"}` };',
    '}',
    'export function unrelatedHelper() { return \'tower_teardown\'; }',
  ].join('\n')
  const scoped = doctorGuidanceSourceFindings('host/tool-observers.js', contributor, {
    functions: ['catalogObservationCheck'],
  })
  assert.deepEqual(
    scoped.map((finding) => [finding.file, finding.line, finding.name]),
    [
      ['host/tool-observers.js', 3, 'tower_inspect'],
      ['host/tool-observers.js', 4, 'tower_mission'],
    ],
  )
})
