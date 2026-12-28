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
  legacyReplacementProblems,
  retiredToolNamesIn,
} from './helpers/doctor-guidance.mjs'
import { LEGACY_TOOL_REPLACEMENTS } from '../host/tool-profiles.js'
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
  // R470: the default guidance fixture carries legacy removed names in the
  // user's mode.denyTools config so the rendered deprecated-tool-names row is
  // always exercised, not only the worktree rows.
  configureRuntime({ mode: { denyTools: Object.keys(LEGACY_TOOL_REPLACEMENTS) } })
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

    // R470: the rendered deprecated-tool-names row reports the offending config
    // indexes and every callable 3.0 replacement from the shared mapping. The
    // legacy config values are never repeated as tool advice.
    const deprecated = report.checks.find((entry) => entry.id === 'deprecated-tool-names')
    assert.ok(deprecated, 'the legacy mode.denyTools fixture renders the deprecated-tool-names row')
    assert.equal(deprecated.status, 'warn')
    assert.match(deprecated.detail, /mode\.denyTools entries/)
    assert.match(deprecated.detail, /legacy removed tool names that no longer exist and deny nothing/)
    assert.match(deprecated.action, /replace each legacy entry with its callable 3\.0 surface shown in the detail/)
    const legacyValues = Object.values(LEGACY_TOOL_REPLACEMENTS)
    assert.equal(legacyValues.length >= 1, true)
    for (const [index, replacement] of legacyValues.entries()) {
      const entry = `mode.denyTools[${index}] -> ${replacement}`
      assert.ok(deprecated.detail.includes(entry), `detail names ${entry}`)
      assert.ok(deprecated.action.includes(entry), `action names ${entry}`)
    }
    assert.deepEqual(retiredToolNamesIn(deprecated.detail), [], 'deprecated-tool-names detail emits no retired tower_* identifier')
    assert.deepEqual(retiredToolNamesIn(deprecated.action), [], 'deprecated-tool-names action emits no retired tower_* identifier')
    for (const legacyName of Object.keys(LEGACY_TOOL_REPLACEMENTS)) {
      assert.equal(deprecated.detail.includes(legacyName), false, `detail never repeats legacy config value ${legacyName}`)
      assert.equal(deprecated.action.includes(legacyName), false, `action never repeats legacy config value ${legacyName}`)
    }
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

test('#422 R470 legacy replacement mapping values name only registered direct tools or real callable facade methods', () => {
  assert.deepEqual(
    Object.keys(LEGACY_TOOL_REPLACEMENTS).sort(),
    [
      'tower_adopt',
      'tower_control',
      'tower_diff',
      'tower_doctor',
      'tower_findings',
      'tower_import_legacy',
      'tower_legacy_map',
      'tower_preflight',
      'tower_roster',
      'tower_status',
    ],
  )
  assert.deepEqual(legacyReplacementProblems(LEGACY_TOOL_REPLACEMENTS), [], 'every mapping value is callable 3.0 guidance')
  for (const [retired, replacement] of Object.entries(LEGACY_TOOL_REPLACEMENTS)) {
    assert.deepEqual(retiredToolNamesIn(replacement), [], `${retired} replacement names no retired direct tool`)
    assert.match(
      replacement,
      /^(?:tower_mode|tower_reload)$|^tower_script tower\.[A-Za-z][A-Za-z0-9]*\.[A-Za-z][A-Za-z0-9]*\(\{.*\}\)$/,
      `${retired} replacement is a registered direct tool or an exact tower_script facade call`,
    )
  }
  const actual = { ...LEGACY_TOOL_REPLACEMENTS }
  // Regression teeth: the pre-R470 imported table turns the guard red with the
  // retired identifiers it used to recommend.
  const oldTable = {
    ...actual,
    tower_adopt: 'tower_init({ op: "adopt" })',
    tower_findings: 'tower_finding({ op: "list" })',
    tower_status: 'tower_inspect({ view: "status" })',
    tower_doctor: 'tower_inspect({ view: "doctor" })',
  }
  const oldProblems = legacyReplacementProblems(oldTable)
  for (const retired of ['tower_inspect', 'tower_init', 'tower_finding']) {
    assert.ok(
      oldProblems.some((problem) => problem.includes(`names retired tool "${retired}" as guidance`)),
      `old replacement value ${retired} reddens the mapping guard: ${oldProblems.join(' | ')}`,
    )
  }
  // A renamed/invented facade method or invented argument key is rejected by
  // the live ACL and the real strict input validator, not a hand-maintained list.
  assert.ok(
    legacyReplacementProblems({ ...actual, tower_doctor: 'tower_script tower.repo.nope({})' }).some((problem) =>
      problem.includes('not in the live FACADE_METHOD_NAMES'),
    ),
  )
  assert.ok(
    legacyReplacementProblems({ ...actual, tower_adopt: 'tower_script tower.repo.adopt({ op: "adopt" })' }).some((problem) =>
      problem.includes('fail the real facade validator'),
    ),
  )
  assert.ok(
    legacyReplacementProblems({ ...actual, tower_status: 'tower_script' }).some((problem) =>
      problem.includes('must be a registered direct tool'),
    ),
  )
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
