// R417 F323-11 guard: current-facing shipped docs must teach tower_script /
// tower.* facade calls, not the removed direct 2.x tools. Historical maps,
// ADRs, evidence reports and explicit "removed/legacy/history" sentences remain
// allowed to name the old tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CURRENT_DOCS = [
  'README.md', 'README.en.md',
  'docs/faq.md', 'docs/zh/faq.md',
  'docs/agents/workflow.md',
  'docs/operations/runbook.md', 'docs/operations/security.md', 'docs/zh/operations/security.md',
  'docs/guide/quickstart.md', 'docs/zh/guide/quickstart.md', 'docs/guide/release.md',
  'docs/examples/first-mission.md',
  'docs/reference/doctor.md', 'docs/zh/reference/doctor.md',
  'docs/reference/errors.md', 'docs/zh/reference/errors.md',
  'docs/reference/events.md', 'docs/zh/reference/events.md',
  'docs/reference/blockers.md', 'docs/zh/reference/blockers.md',
  'docs/reference/config.md', 'docs/zh/reference/config.md', 'docs/reference/config.generated.md',
  'docs/reference/component-surface.md',
  'docs/reference/operations.md', 'docs/zh/reference/operations.md',
  'docs/reference/deny.md', 'docs/zh/reference/deny.md',
  'docs/reference/dsh-go.md', 'docs/zh/reference/dsh-go.md',
  'docs/reference/shapes.md',
  'docs/reference/testing.md', 'docs/zh/reference/testing.md',
  'skills/tower-worker-protocol.md', 'skills/tower-review.md', 'skills/tower-recovery.md',
]
const REMOVED_DIRECT_TOOL = /\btower_(init|inspect|plan|spawn|mission|send|inbox|complete|interrupt|finding|review|verify|merge|rebase|recover|teardown|test|batch|resource|import|wait)\b/
// An old name may be named only when the same sentence/line explicitly marks it removed/historical or as a compatibility fixture.
const HISTORICAL_MARKER = /removed|legacy|historical|history|former|old(?:er)?\b|no longer|never registered|not registered|removal|迁移|移除|历史|旧的|旧版|旧工具|不再|从不注册|曾经/i

function docProblems(relative, text) {
  const problems = []
  let historical = false
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.includes('<!-- r417-historical:begin')) { historical = true; continue }
    if (line.includes('<!-- r417-historical:end')) { historical = false; continue }
    if (historical) continue
    if (!REMOVED_DIRECT_TOOL.test(line)) continue
    if (HISTORICAL_MARKER.test(line)) continue
    problems.push(`${relative}:${index + 1}: ${line.trim().slice(0, 200)}`)
  }
  return problems
}

test('R417/R418 docs guard: current-facing guides/references/skills do not advertise removed direct tools as live calls', () => {
  const problems = []
  for (const relative of CURRENT_DOCS) {
    const full = path.join(root, relative)
    assert.ok(fs.existsSync(full), `${relative} exists`)
    problems.push(...docProblems(relative, fs.readFileSync(full, 'utf8')))
  }
  assert.deepEqual(problems, [], 'migrate these lines to tower_script / generated tower.* methods or mark them explicitly historical')
})

test('R418 docs guard negative check: an injected old-tool instruction outside the explicit historical block is rejected in both testing docs', () => {
  for (const relative of ['docs/reference/testing.md', 'docs/zh/reference/testing.md']) {
    const actual = fs.readFileSync(path.join(root, relative), 'utf8')
    assert.deepEqual(docProblems(relative, actual), [], `${relative} live sections stay clean`)
    // The #349 historical subsection is explicitly bounded: old names inside it are allowed and remain present.
    assert.match(actual, /<!-- r417-historical:begin[\s\S]*tower_(inspect|mission|send|inbox)[\s\S]*<!-- r417-historical:end -->/, `${relative} marks its historical direct-tool measurements`)
    const tampered = `${actual}\n\nRun \`tower_inspect({view:"status"})\` to inspect live state.\n`
    const problems = docProblems(relative, tampered)
    assert.equal(problems.length, 1, `${relative} tamper is detected outside historical markers`)
    assert.match(problems[0], new RegExp(`^${relative.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\d+:.*tower_inspect`))
  }
  // The EN testing doc now teaches real facade operations in the previously stale current sections.
  const en = fs.readFileSync(path.join(root, 'docs/reference/testing.md'), 'utf8')
  const zh = fs.readFileSync(path.join(root, 'docs/zh/reference/testing.md'), 'utf8')
  for (const expected of ['tower.mission.complete', 'tower.test.run({ missionId })', 'tower.review.submit', 'tower.repo.doctor({})', 'tower.mission.preflight({ missionId })', 'tower.mission.findings({ missionId })']) assert.ok(en.includes(expected), `EN testing doc teaches ${expected}`)
  for (const expected of ['tower.mission.complete', 'tower.test.run({ missionId })', 'tower.repo.doctor({})', 'tower.mission.preflight({ missionId })', 'tower.mission.get({ missionId })']) assert.ok(zh.includes(expected), `ZH testing doc teaches ${expected}`)
  assert.match(en, /13 real `tower_script` rows per fixture/)
  assert.match(zh, /13 条真实 `tower_script` 行/)
})

test('R417 docs guard: the new facade command examples use camelCase and current names', () => {
  const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8')
  const runbook = read('docs/operations/runbook.md')
  assert.match(runbook, /tower\.mission\.merge\(\{ missionId, timeoutMs: 1800000 \}\)/)
  assert.match(runbook, /tower\.mission\.update\(\{ missionId: "M1", clearBlockers: true \}\)/)
  assert.match(runbook, /tower\.agent\.takeover\(\{ missionId, role: "worker" \}\)/)
  assert.match(runbook, /tower\.repo\.teardown\(\{ dryRun: true \}\)/)
  assert.doesNotMatch(runbook, /clear_blockers:|retire_missing:|dry_run:|task_done|`op:"takeover"`/)
  const workflow = read('docs/agents/workflow.md')
  for (const expected of ['tower.mission.updateMany({ missions:', 'tower.mission.foldNotes({ missionId: "M1" })', 'tower.finding.report({ type: "bug"', 'tower.review.submit', 'async: false']) assert.ok(workflow.includes(expected), `workflow guide teaches ${expected}`)
  assert.ok(workflow.includes('role: "reviewer"'), 'workflow guide documents explicit reviewer role')
  const operations = read('docs/reference/operations.md')
  assert.match(operations, /await tower\.lease\.acquire\(\{ name: "heavy-ci", ttlMs: 900000 \}\)/)
  assert.match(operations, /tower\.import\.snapshot\(\{ sourcePath \}\)/)
  assert.doesNotMatch(operations, /tower\.lease\.\*\(\{|tower\.import\.\*\(\{/)
  const testing = read('docs/reference/testing.md')
  assert.match(testing, /78 rows total/)
  assert.match(testing, /c3ef7d5361d04b6f973e707da57301df5e8c49ca/)
  assert.match(testing, /p99 \*\*389 ms\*\*/)
  assert.match(testing, /measured in-shim delay \*\*511 ms\*\*/)
  const configDocs = read('docs/reference/config.md')
  assert.match(configDocs, /78\s+call-SLO rows/)
  assert.match(configDocs, /p99 \*\*389 ms\*\*/)
  assert.match(configDocs, /about \*\*77×\*\*/)
  const zhConfig = read('docs/zh/reference/config.md')
  assert.match(zhConfig, /共 \*\*78 条调用 SLO 行\*\*/)
  assert.match(zhConfig, /p99 \*\*389 ms\*\*/)
  assert.match(zhConfig, /77 倍/)
  const zhTesting = read('docs/zh/reference/testing.md')
  assert.match(zhTesting, /共 \*\*78 条调用 SLO 行\*\*/)
  assert.match(zhTesting, /p99 \*\*389 ms\*\*/)
  assert.match(zhTesting, /77 倍/)
  const budget = read('docs/reference/surface-budget.md')
  assert.match(budget, /`preset:worker` \*\*718 B \/ 1 tool\*\*, `preset:reviewer` \*\*718 B \/ 1 tool\*\*/)
  assert.match(budget, /`preset:survey` and `preset:survey-sandbox` \*\*718 B \/ 1 tool\*\* each/)
  assert.doesNotMatch(budget, /718 B \/ 1 tools|1 tower tools/)
  assert.match(read('README.en.md'), /worker 1 tower tool, reviewer 1/)
})
