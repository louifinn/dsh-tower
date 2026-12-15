// Documentation truth (#F43): the hand-written surface counts in the READMEs and
// the architecture overview, the reference-page counts, and every local markdown
// link must track the implementation. A tampered copy proves the check is
// load-bearing instead of a second hand-maintained list.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkDocs, currentDocPages, DENY_DOC_PAGE, DENY_DOC_PAGE_ZH, denyTableProblems, linkProblems, releaseEvidenceProblems, removedImportNameProblems, retiredToolNameProblems, surfaceFigureProblems, toolTableRowProblems } from '../scripts/check-docs.mjs'
import { reviewerBriefing, workerBriefing } from '../app/briefing.js'
import { apply as applyReviewer } from '../reviewer.js'
import { apply as applyWorker } from '../worker.js'
import { DENY_OWNER_TOOLS } from '../domain/generated/deny-surface.js'
import { loadShippedToolSurface } from '../scripts/lib/tool-surface.mjs'
import { formatSurfaceFigure, readSurfaceFigures } from '../scripts/lib/surface.mjs'
import { removeTemp } from './helpers/cleanup.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// #340: fixture needles and expected-error lists are derived from the stored
// baseline at run time, never copied by hand. The independent live measurement
// still runs inside surfaceFigureProblems and is what rejects a wrong figure.
function liveSurfaceByteValues(raw) {
  const values = new Set([raw.build.bytes])
  for (const entry of Object.values(raw.profiles ?? {})) values.add(entry.inputBytes.value)
  for (const entry of Object.values(raw.profileBytes?.profiles ?? {})) values.add(entry.bytes)
  return [...values].sort((left, right) => left - right)
}

function liveSurfaceToolValues(raw) {
  const values = new Set([raw.build.mountedTools, raw.build.tools, raw.surfaces.tools.value])
  for (const entry of Object.values(raw.profiles ?? {})) values.add(entry.tools.value)
  for (const entry of Object.values(raw.profileBytes?.profiles ?? {})) values.add(entry.tools)
  return [...values].sort((left, right) => left - right)
}

function inventedBytes(raw) {
  return Math.max(...liveSurfaceByteValues(raw)) + 100000
}

function inventedTools(raw) {
  const values = liveSurfaceToolValues(raw)
  let candidate = Math.max(...values) + 1
  while (values.includes(candidate)) candidate += 1
  return candidate
}

function recordedStructuredToolValues(raw) {
  const values = new Set()
  const add = (value) => { if (Number.isInteger(value)) values.add(value) }
  for (const entry of Object.values(raw.surfaces ?? {})) {
    add(entry.seed)
    add(entry.value)
    for (const decision of entry.decisions ?? []) {
      add(decision.from)
      add(decision.to)
    }
  }
  for (const entry of Object.values(raw.profiles ?? {})) {
    add(entry.tools?.seed)
    add(entry.tools?.value)
    for (const decision of entry.tools?.decisions ?? []) {
      add(decision.from)
      add(decision.to)
    }
  }
  for (const entry of Object.values(raw.profileBytes?.profiles ?? {})) add(entry.tools)
  return values
}

function unrecordedTool(raw) {
  const recorded = recordedStructuredToolValues(raw)
  let candidate = Math.max(...recorded) + 70
  while (recorded.has(candidate)) candidate += 1
  return candidate
}

/** Copy the checkout (without .git or dependencies) so a test may tamper with it. */
function copyRepo(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-docs-truth-'))
  t.after(() => removeTemp(parent))
  const copy = path.join(parent, 'repo')
  fs.cpSync(repoRoot, copy, {
    recursive: true,
    filter: (source) => !['.git', 'node_modules'].includes(path.basename(source)),
  })
  return copy
}

test('F43: the checked docs state the live registry surface', () => {
  const result = checkDocs(repoRoot)
  assert.deepEqual(result.problems, [])
  // The counts come from the live registries; never restate their values here.
  assert.equal(result.counts.tools, result.toolNames.length)
  assert.equal(result.counts.blockers, result.blockerCodes.length)
  assert.equal(result.counts.errors, result.errorCodes.length)
  assert.ok(result.counts.events > 0)
})

test('docs references resolve locally', () => {
  assert.deepEqual(linkProblems(repoRoot), [])
})

test('F60: the English and Chinese tool tables list the same rows', (t) => {
  assert.deepEqual(toolTableRowProblems(repoRoot), [])

  const copy = copyRepo(t)
  const zh = path.join(copy, 'docs', 'zh', 'reference', 'tools.md')
  const original = fs.readFileSync(zh, 'utf8')
  const row = original.split('\n').find((line) => line.startsWith('| `tower_inbox` '))
  assert.ok(row, 'docs/zh/reference/tools.md must carry the tower_inbox row')
  fs.writeFileSync(zh, original.replace(`${row}\n`, ''))

  const problems = checkDocs(copy).problems
  assert.ok(
    problems.includes('docs/zh/reference/tools.md is missing tool rows: tower_inbox'),
    problems.join('\n'),
  )
})

test('F60: both tower_spawn rows must keep the survey null placement', (t) => {
  // English: the placement sentence is the documented output contract.
  const english = copyRepo(t)
  const enPage = path.join(english, 'docs', 'reference', 'tools.md')
  const enText = fs.readFileSync(enPage, 'utf8')
  assert.ok(enText.includes('`null` for a survey'), 'the English row must state the survey placement')
  fs.writeFileSync(enPage, enText.replace('`null` for a survey', '`nil` for a survey'))
  assert.ok(
    toolTableRowProblems(english).some((problem) =>
      problem.includes('must state that a survey placement is null'),
    ),
    'an English row without the null placement must be reported',
  )

  // Chinese: the same shape, translated — a dropped sentence is the drift.
  const chinese = copyRepo(t)
  const zhPage = path.join(chinese, 'docs', 'zh', 'reference', 'tools.md')
  const zhText = fs.readFileSync(zhPage, 'utf8')
  assert.ok(zhText.includes('为 `null`'), 'the Chinese row must state the survey placement')
  fs.writeFileSync(zhPage, zhText.replace('为 `null`', '为 `nil`'))
  assert.ok(
    toolTableRowProblems(chinese).some((problem) =>
      problem.includes('must state that a survey placement is null'),
    ),
    'a Chinese row without the null placement must be reported',
  )
})

test('F43: a tampered README blocker count fails the docs check', (t) => {
  const copy = copyRepo(t)
  assert.deepEqual(checkDocs(copy).problems, [])

  const counts = checkDocs(copy).counts
  const readme = path.join(copy, 'README.md')
  const original = fs.readFileSync(readme, 'utf8')
  const live = `${counts.blockers} 个稳定 blocker/failure code`
  assert.ok(original.includes(live), `README.md must contain "${live}"`)
  fs.writeFileSync(readme, original.replace(live, `${counts.blockers - 2} 个稳定 blocker/failure code`))

  const problems = checkDocs(copy).problems
  assert.ok(
    problems.some((problem) => problem.startsWith('README.md must state the live surface counts')),
    problems.join('\n'),
  )
})

test('F43: a tampered architecture tool total fails the docs check', (t) => {
  const copy = copyRepo(t)
  const counts = checkDocs(copy).counts
  const overview = path.join(copy, 'docs', 'architecture', 'overview.md')
  const original = fs.readFileSync(overview, 'utf8')
  const live = `${counts.tools} total`
  assert.ok(original.includes(live), `overview.md must contain "${live}"`)
  fs.writeFileSync(overview, original.replace(live, `${counts.tools - 1} total`))

  const problems = checkDocs(copy).problems
  assert.ok(
    problems.some((problem) => problem.includes(`must state "${counts.tools} total"`)),
    problems.join('\n'),
  )
})

test('F56: a retired tool name in a current page fails the docs check', (t) => {
  const copy = copyRepo(t)
  assert.deepEqual(checkDocs(copy).problems, [])

  const tools = path.join(copy, 'docs', 'reference', 'tools.md')
  fs.appendFileSync(tools, '\nWhen a config row fails, run `tower_doctor` to see the reason.\n')

  const problems = checkDocs(copy).problems
  assert.ok(
    problems.some(
      (problem) =>
        problem.includes('retired tool name "tower_doctor"') && problem.includes('tower_inspect'),
    ),
    problems.join('\n'),
  )
})

test('F56: every markdown page in the shipped manifest is scanned for retired tool names', () => {
  const pages = new Set(
    currentDocPages(repoRoot).map((page) => path.relative(repoRoot, page).split(path.sep).join('/')),
  )
  // scripts/pack-manifest.txt is the test-side oracle for what the tarball ships;
  // production still derives the scan from package.json `files`, which pack:check
  // keeps in agreement with the manifest.
  const manifest = fs
    .readFileSync(path.join(repoRoot, 'scripts', 'pack-manifest.txt'), 'utf8')
    .split('\n')
    .filter(Boolean)
  const shipped = manifest.filter(
    (file) => file.endsWith('.md') && file !== 'CHANGELOG.md' && !file.startsWith('docs/adr/'),
  )
  assert.ok(shipped.length > 0, 'scripts/pack-manifest.txt must list the shipped markdown')
  for (const page of shipped) {
    assert.ok(pages.has(page), `${page} must be a current page (scanned ${pages.size} pages)`)
  }
  // tests/README.md is contributor-facing but not in the tarball; the three skills
  // pages come from the shipped `skills/` directory, not a root file entry.
  for (const page of [
    'tests/README.md',
    'skills/tower-recovery.md',
    'skills/tower-review.md',
    'skills/tower-worker-protocol.md',
  ]) {
    assert.ok(pages.has(page), `${page} must be a current page (scanned ${pages.size} pages)`)
  }
  // The ADR tree is history and stays out of the scan.
  assert.ok(!pages.has('docs/adr/0001-ports-adapters-as-data.md'))
})

test('F56: a retired name appended to a shipped page fails the scan', (t) => {
  const copy = copyRepo(t)
  assert.deepEqual(retiredToolNameProblems(copy), [])

  fs.appendFileSync(
    path.join(copy, 'SECURITY.md'),
    '- The merge gate: run `tower_preflight` before you merge.\n',
  )

  const problems = retiredToolNameProblems(copy)
  assert.ok(
    problems.some(
      (problem) => problem.startsWith('SECURITY.md:') && problem.includes('"tower_preflight"'),
    ),
    problems.join('\n'),
  )
})

test('F56: a "2.3.0" line no longer exempts a retired name', (t) => {
  const copy = copyRepo(t)
  assert.deepEqual(retiredToolNameProblems(copy), [])

  fs.appendFileSync(
    path.join(copy, 'docs', 'reference', 'tools.md'),
    'At 2.3.0 the doctor surface was `tower_doctor`.\n',
  )

  const problems = retiredToolNameProblems(copy)
  assert.ok(
    problems.some(
      (problem) =>
        problem.startsWith('docs/reference/tools.md:') && problem.includes('"tower_doctor"'),
    ),
    problems.join('\n'),
  )
})

test('F56: only the marked 2.9.0 migration block may pair an old name with its replacement', (t) => {
  const copy = copyRepo(t)
  const file = path.join(copy, 'docs', 'guide', 'install-upgrade-migration.md')
  const begin = '<!-- tower-retired-names:begin 2.9.0-migration -->'
  const end = '<!-- tower-retired-names:end 2.9.0-migration -->'
  const original = fs.readFileSync(file, 'utf8')
  assert.ok(original.includes(begin) && original.includes(end), 'the migration page must carry its marker pair')

  // Inside the block, a line that also names the live replacement is allowed.
  const paired = original.replace(
    begin,
    `${begin}\n  \`tower_doctor\` is now the \`doctor\` view of \`tower_inspect\`.`,
  )
  fs.writeFileSync(file, paired)
  assert.deepEqual(retiredToolNameProblems(copy), [])

  // Unpaired inside the block, and anywhere outside it, still fails.
  fs.writeFileSync(
    file,
    paired.replace(
      end,
      `- \`tower_doctor\` was already retired.\n${end}\n\n\`tower_doctor\` must not be called in 2.9.0.\n`,
    ),
  )
  const problems = retiredToolNameProblems(copy).filter((problem) => problem.includes('"tower_doctor"'))
  assert.equal(problems.length, 2, problems.join('\n'))

  // A page that loses its marker pair fails closed instead of widening the block.
  const unmarked = copyRepo(t)
  const unmarkedFile = path.join(unmarked, 'docs', 'guide', 'install-upgrade-migration.md')
  fs.writeFileSync(unmarkedFile, fs.readFileSync(unmarkedFile, 'utf8').replace(begin, ''))
  assert.ok(
    retiredToolNameProblems(unmarked).some((problem) =>
      problem.includes('must keep its "<!-- tower-retired-names:begin 2.9.0-migration -->"'),
    ),
    'a missing begin marker must be reported',
  )
})

// #270: the removed Tower Codex import must not reappear in a shipped locale
// string either. Every locale file is user-facing copy, so the guard walks
// locale/**/*.json; without this tamper a regression that stopped walking the
// directory would stay green.
test('#270: a locale string that names the removed import fails the guard', (t) => {
  const copy = copyRepo(t)
  assert.deepEqual(removedImportNameProblems(copy), [])

  const localeFile = path.join(copy, 'locale', 'en.json')
  const parsed = JSON.parse(fs.readFileSync(localeFile, 'utf8'))
  const tampered = parsed.components['tower-import']
  assert.equal(typeof tampered.title, 'string', 'locale/en.json carries the legacy import copy')
  tampered.title = 'The removed tower-codex import can be restored here'
  fs.writeFileSync(localeFile, `${JSON.stringify(parsed, null, 2)}\n`)

  const problems = removedImportNameProblems(copy)
  assert.ok(
    problems.some(
      (problem) => problem.startsWith('locale/en.json:') && problem.includes('removed Tower Codex import'),
    ),
    problems.join('\n'),
  )
})

test('linkProblems reports a broken relative link', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-docs-link-'))
  t.after(() => removeTemp(root))
  fs.mkdirSync(path.join(root, 'docs'))
  fs.writeFileSync(path.join(root, 'docs', 'broken.md'), '# Broken\n\n[missing](missing.md)\n')

  const problems = linkProblems(root)
  assert.equal(problems.length, 1)
  assert.match(problems[0], /docs[\\/]broken\.md links to missing missing\.md/)
})

// F76 (extended by F87/M120): the `tower_recover` description is the only tool
// text an agent reads, so it must advertise every record the tool repairs: the
// state lock, the short-lived state-commit mutex (M103) and the repository
// workspace lock (F87, the door out of a torn workspace lock). Assert the
// registered description AND its generated row; dropping one record is drift.
test('F76: the tower_recover description covers every writer fence', () => {
  const generated = fs.readFileSync(path.join(repoRoot, 'docs', 'reference', 'tools.generated.md'), 'utf8')
  const row = generated.split('\n').find((line) => line.startsWith('| `tower_recover` |'))
  assert.ok(row, 'docs/reference/tools.generated.md must carry the tower_recover row')
  assert.match(row, /state[- ]lock/i, 'the generated description must mention the state lock')
  assert.match(row, /commit/i, 'the generated description must mention the commit mutex')
  assert.match(row, /workspace[- ]lock/i, 'the generated description must mention the workspace lock')

  // The generated row is a rendering of the registered description; check the
  // source too so a stale generated file cannot hide a drift in tools/recover.js.
  const surface = loadShippedToolSurface()
  try {
    const definition = surface.definitions.get('tower_recover')
    assert.ok(definition, 'the shipped surface must register tower_recover')
    assert.match(definition.description, /state[- ]lock/i, 'tower_recover must advertise the state lock')
    assert.match(definition.description, /commit/i, 'tower_recover must advertise the commit mutex')
    assert.match(definition.description, /workspace[- ]lock/i, 'tower_recover must advertise the workspace lock')
  } finally {
    surface.dispose()
  }
})

// F81: README.md and README.en.md state the window the bundled patch installs.
// The number there is the install-time behavior a reader trusts, so compare it
// against cordis.patch.yml itself rather than a second hard-coded constant.
// (The comment in tests/tasks-command.test.mjs is not the install contract.)
test('F81: both READMEs quote the bundled spawn.staleMs window', () => {
  const patch = fs.readFileSync(path.join(repoRoot, 'cordis.patch.yml'), 'utf8')
  const patchMatch = patch.match(/^\s*staleMs:\s*(\d+)\s*$/m)
  assert.ok(patchMatch, 'cordis.patch.yml must set spawn.staleMs explicitly')
  const bundledMs = Number(patchMatch[1])
  const bundledSeconds = bundledMs / 1000

  const readmeWindows = [
    ['README.md', /`spawn\.staleMs`\s*设为\s*(\d+)s/],
    ['README.en.md', /`spawn\.staleMs`\s*to\s*(\d+)s/],
  ]
  for (const [page, pattern] of readmeWindows) {
    const text = fs.readFileSync(path.join(repoRoot, page), 'utf8')
    const match = text.match(pattern)
    assert.ok(match, `${page} must state the bundled spawn.staleMs window in seconds`)
    const seconds = Number(match[1])
    assert.equal(
      seconds * 1000,
      bundledMs,
      `${page} says ${seconds}s but cordis.patch.yml sets spawn.staleMs: ${bundledMs} (${bundledSeconds}s)`,
    )
  }
})

/** The one deny-table row for a capability id. */
function denyRow(page, id) {
  const row = fs
    .readFileSync(page, 'utf8')
    .split('\n')
    .find((line) => line.startsWith(`| \`${id}\` `))
  assert.ok(row, `${page} must carry the ${id} row`)
  return row
}

/** Replace one cell (0-based over the pipe-split line, so 1 is the capability). */
function replaceDenyCell(row, index, value) {
  const cells = row.split('|')
  cells[index] = ` ${value} `
  return cells.join('|')
}

test('#191: every deny-surface entry must have a documented deny-table row', (t) => {
  assert.deepEqual(denyTableProblems(repoRoot), [])

  // Seeding an owner the docs do not know about reddens exactly like adding it
  // to domain/generated/deny-surface.js would: inventory first, docs:check second.
  const seeded = denyTableProblems(repoRoot, {
    owners: { ...DENY_OWNER_TOOLS, 'tool-seeded': ['seeded_tool'] },
  })
  assert.ok(
    seeded.some((problem) => problem.includes('missing deny table rows for: tool-seeded')),
    seeded.join('\n'),
  )

  const copy = copyRepo(t)
  const page = path.join(copy, DENY_DOC_PAGE)
  const row = denyRow(page, 'tool-ralph')
  fs.writeFileSync(page, fs.readFileSync(page, 'utf8').replace(`${row}\n`, ''))

  const problems = denyTableProblems(copy)
  assert.ok(
    problems.some((problem) => problem.includes('missing deny table rows for: tool-ralph')),
    problems.join('\n'),
  )
})

test('#191: a denied-tools cell must track the generated deny surface', () => {
  const seeded = denyTableProblems(repoRoot, {
    owners: {
      ...DENY_OWNER_TOOLS,
      'tool-todo': [...DENY_OWNER_TOOLS['tool-todo'], 'todo_seeded'],
    },
  })
  assert.ok(
    seeded.some((problem) => problem.includes('tool-todo is missing denied tools: todo_seeded')),
    seeded.join('\n'),
  )
})

test('#191: a malformed deny row fails instead of being trusted', (t) => {
  // Stance must come from CAPABILITY_STANCE; "deny" is the only owner stance.
  const stanceCopy = copyRepo(t)
  const stancePage = path.join(stanceCopy, DENY_DOC_PAGE)
  const stanceRow = denyRow(stancePage, 'tool-goal')
  fs.writeFileSync(
    stancePage,
    fs.readFileSync(stancePage, 'utf8').replace(stanceRow, replaceDenyCell(stanceRow, 3, 'warn+allow')),
  )
  assert.ok(
    denyTableProblems(stanceCopy).some((problem) =>
      problem.includes('tool-goal is a denied owner, so its stance must be "deny"'),
    ),
  )

  // Coverage outside full/partial/none is a docs claim with no meaning.
  const coverageCopy = copyRepo(t)
  const coveragePage = path.join(coverageCopy, DENY_DOC_PAGE)
  const coverageRow = denyRow(coveragePage, 'tool-todo')
  fs.writeFileSync(
    coveragePage,
    fs.readFileSync(coveragePage, 'utf8').replace(coverageRow, replaceDenyCell(coverageRow, 5, 'most')),
  )
  assert.ok(
    denyTableProblems(coverageCopy).some((problem) =>
      problem.includes('tool-todo coverage "most" must be full, partial or none'),
    ),
  )

  // A "full" replacement that names no tower_ tool is a claim with no mechanism.
  const replacementCopy = copyRepo(t)
  const replacementPage = path.join(replacementCopy, DENY_DOC_PAGE)
  const replacementRow = denyRow(replacementPage, 'tool-subagent')
  fs.writeFileSync(
    replacementPage,
    fs
      .readFileSync(replacementPage, 'utf8')
      .replace(replacementRow, replaceDenyCell(replacementRow, 4, 'the same thing, somehow')),
  )
  assert.ok(
    denyTableProblems(replacementCopy).some((problem) =>
      problem.includes('tool-subagent has coverage full, so its replacement must name at least one tower_ tool'),
    ),
  )

  // Without the markers the table is prose, and prose is not checked.
  const markerCopy = copyRepo(t)
  const markerPage = path.join(markerCopy, DENY_DOC_PAGE)
  fs.writeFileSync(
    markerPage,
    fs.readFileSync(markerPage, 'utf8').replace('<!-- tower-deny-table:begin -->', ''),
  )
  assert.ok(
    denyTableProblems(markerCopy).some((problem) =>
      problem.includes('is missing the "<!-- tower-deny-table:begin -->" marker'),
    ),
  )
})

test('#191: a Chinese deny page must mirror the English rows in order', (t) => {
  // The committed mirror is required: deleting it fails instead of silently
  // skipping the parity block. Its header labels are translated, which the
  // first assertion proves the parser accepts while comparing every row cell.
  assert.deepEqual(denyTableProblems(repoRoot), [])

  const missing = copyRepo(t)
  fs.rmSync(path.join(missing, DENY_DOC_PAGE_ZH))
  assert.ok(
    denyTableProblems(missing).some((problem) => problem.includes(`${DENY_DOC_PAGE_ZH} is missing`)),
    'a missing Chinese deny page must fail the check',
  )

  const copy = copyRepo(t)
  const zhDir = path.join(copy, 'docs', 'zh', 'reference')
  fs.mkdirSync(zhDir, { recursive: true })
  const zhPage = path.join(zhDir, 'deny.md')
  fs.copyFileSync(path.join(copy, DENY_DOC_PAGE), zhPage)
  // Identical rows are a valid mirror, whatever the prose around them says.
  assert.deepEqual(denyTableProblems(copy), [])

  const original = fs.readFileSync(zhPage, 'utf8')
  const goal = denyRow(zhPage, 'tool-goal')
  const todo = denyRow(zhPage, 'tool-todo')
  assert.ok(original.includes(`${goal}\n${todo}\n`), 'the goal/todo rows must be adjacent')
  fs.writeFileSync(zhPage, original.replace(`${goal}\n${todo}\n`, `${todo}\n${goal}\n`))
  assert.ok(
    denyTableProblems(copy).some((problem) =>
      problem.includes('must list the same rows in the same order'),
    ),
  )

  fs.writeFileSync(zhPage, original)
  const mirrorRow = denyRow(zhPage, 'tool-agent-team')
  fs.writeFileSync(
    zhPage,
    original.replace(mirrorRow, replaceDenyCell(mirrorRow, 5, 'partial')),
  )
  assert.ok(
    denyTableProblems(copy).some((problem) =>
      problem.includes('tool-agent-team coverage "partial" must match the English row "full"'),
    ),
  )
})

/** Install a preset's protocol section against a stub ctx and return its text. */
function protocolSection(apply, sectionName) {
  let section = null
  apply({
    tools: { restrict() {} },
    systemPrompt: {
      section(value) {
        section = value
      },
    },
  })
  assert.ok(section, `${sectionName} must be installed`)
  assert.equal(section.name, sectionName)
  return section.text
}

// #191: the no-ask limitation is not a worker-only fact. The reviewer protocol
// and both child briefings must state the same limitation, or a child that
// needs an approval stalls instead of reporting: approvals fail closed, and an
// open question belongs in the report/blocker or the tower inbox. Dropping the
// sentence from any one of the four texts reddens here.
test('#191: worker/reviewer protocols and both briefings state the no-ask limitation', () => {
  const base = path.join(os.tmpdir(), 'tower-docs-truth-noask')
  const worktree = { path: path.join(base, 'wt'), branch: 'tower/m1-noask', baseCommit: 'a'.repeat(40) }
  const mission = {
    id: 'M1',
    title: 'no-ask fixture',
    kind: 'build',
    scope: ['app/**'],
    tasks: [{ text: 'do it', status: 'open' }],
    context: null,
    references: [],
    reviewPolicy: 'required-clean',
  }
  const texts = [
    ['worker.js', protocolSection(applyWorker, 'tower:worker-protocol')],
    ['reviewer.js', protocolSection(applyReviewer, 'tower:reviewer-protocol')],
    ['workerBriefing', workerBriefing({ repoRoot: base, base: 'main', mission, deps: [], worktree, instructions: null })],
    ['reviewerBriefing', reviewerBriefing({ repoRoot: base, base: 'main', mission, deps: [], worktree, review: null, instructions: null })],
  ]
  for (const [label, text] of texts) {
    assert.match(text, /cannot ask the user/i, `${label} must state that a child cannot ask the user`)
    assert.match(text, /no approval prompt/i, `${label} must state that there is no approval prompt`)
    assert.match(text, /fails closed/i, `${label} must state that an approval-gated call fails closed`)
    assert.match(text, /tower inbox/i, `${label} must name the tower inbox as an escalation path`)
  }
})

// #223/#340: prose surface figures are checked against scripts/surface-baseline.json
// and the live measurement, not against the last release. Each failure names the
// file, the line, the found figure and the expected value, so a stale page is
// fixable without re-running a measurement. Fixture needles and tampered values
// are derived from the baseline at run time; no test carries a hand-maintained
// copy of the byte list.
test("#223: the prose surface-figure gate is green on the shipped tree", () => {
  assert.deepEqual(surfaceFigureProblems(repoRoot), [])
})

test("#223: a changed tool total in the surface ladder fails with file, line and expected value", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-budget.md")
  const text = fs.readFileSync(page, "utf8")
  const expectedBytes = formatSurfaceFigure(raw.build.bytes)
  const expectedTools = raw.build.tools
  const needle = `**${expectedBytes} B / ${expectedTools} tools**`
  assert.ok(text.includes(needle), "the build paragraph carries the stored build figure")
  const wrongBytes = formatSurfaceFigure(inventedBytes(raw))
  const wrongTools = inventedTools(raw)
  fs.writeFileSync(page, text.replace(needle, `**${wrongBytes} B / ${wrongTools} tools**`))
  const problems = surfaceFigureProblems(copy)
  const expectedToolsList = liveSurfaceToolValues(raw).join(", ")
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-budget\.md:\d+: unrecognised surface figure /.test(problem)
      && problem.includes(`unrecognised surface figure ${wrongTools} tools: `)
      && problem.includes(`expected one of ${expectedToolsList}`)),
    problems.join("\n"),
  )
})

test("#223: a changed Chinese tool total fails with file, line and expected value", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "zh", "README.md")
  const text = fs.readFileSync(page, "utf8")
  const total = raw.surfaces.tools.value
  const needle = `本构建最多 ${total} 个工具`
  assert.ok(text.includes(needle), "the zh README states the stored build total")
  const wrong = inventedTools(raw)
  fs.writeFileSync(page, text.replace(needle, `本构建最多 ${wrong} 个工具`))
  const problems = surfaceFigureProblems(copy)
  const expectedToolsList = liveSurfaceToolValues(raw).join(", ")
  assert.ok(
    problems.some((problem) => /^docs\/zh\/README\.md:\d+: unrecognised surface figure /.test(problem)
      && problem.includes(`unrecognised surface figure ${wrong} 个工具: `)
      && problem.includes(`expected one of ${expectedToolsList}`)),
    problems.join("\n"),
  )
})

test("#223: a labeled byte figure must match its own subject, and the message carries both numbers", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-budget.md")
  const text = fs.readFileSync(page, "utf8")
  const worker = raw.profileBytes.profiles["preset:worker"]
  const expected = formatSurfaceFigure(worker.bytes)
  const wrong = formatSurfaceFigure(inventedBytes(raw))
  const needle = `\`preset:worker\` **${expected} B / ${worker.tools} tools**`
  assert.ok(text.includes(needle), "the presets paragraph carries the stored worker bytes")
  fs.writeFileSync(page, text.replace(needle, `\`preset:worker\` **${wrong} B / ${worker.tools} tools**`))
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-budget\.md:\d+: /.test(problem)
      && problem.includes(`${wrong} B does not match preset:worker (expected ${worker.bytes})`)),
    problems.join("\n"),
  )
})

test("#223: a brand-new unmatched byte claim fails closed", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const invented = formatSurfaceFigure(inventedBytes(raw))
  fs.writeFileSync(page, `# Surface notes\n\nThe all-on build advertises ${invented} B in this draft.\n`)
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-notes\.md:\d+: unrecognised surface figure /.test(problem)
      && problem.includes(`unrecognised surface figure ${invented} B: `)),
    problems.join("\n"),
  )
})

// The lexer once read only the `N B` spelling, so "input bytes" and "bytes" were
// a hole a page could walk through: this is that hole closed, on a page the scan
// had never before seen. Both message shapes are pinned — an unlabelled claim
// must list the live values, a labelled one must name the subject and its value.
test("#223: a brand-new \"input bytes\" claim fails closed too", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const invented = formatSurfaceFigure(inventedBytes(raw))
  const expectedBytesList = liveSurfaceByteValues(raw).join(", ")
  fs.writeFileSync(page, `# Surface notes\n\nThe all-on build advertises ${invented} input bytes in this draft.\n`)
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-notes\.md:\d+: unrecognised surface figure /.test(problem)
      && problem.includes(`unrecognised surface figure ${invented} input bytes: `)
      && problem.includes(`expected one of ${expectedBytesList}`)),
    problems.join("\n"),
  )
  const towerBytes = raw.profiles.tower.inputBytes.value
  fs.writeFileSync(page, `# Surface notes\n\nThe tower profile advertises ${invented} input bytes in this draft.\n`)
  const labelled = surfaceFigureProblems(copy)
  assert.ok(
    labelled.some((problem) => /^docs\/reference\/surface-notes\.md:\d+: /.test(problem)
      && problem.includes(`${invented} input bytes does not match profiles.tower (expected ${towerBytes})`)),
    labelled.join("\n"),
  )
})

// A verb-first tool count ("mounts 18") carries no `tools` noun at all; before
// this it was invisible to the scan even though it is the clearest way a page
// states the default profile's size.
test("#223: an invented \"mounts N\" tool count fails closed", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const wrong = inventedTools(raw)
  const expectedToolsList = liveSurfaceToolValues(raw).join(", ")
  fs.writeFileSync(page, `# Surface notes\n\nThe default profile mounts ${wrong} in this draft.\n`)
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => problem === `docs/reference/surface-notes.md:3: unrecognised surface figure mounts ${wrong}: not a live surface value (expected one of ${expectedToolsList}); fix it, or add \"<!-- tower-surface-history YYYY-MM-DD: reason -->\" above it if it records history`),
    problems.join("\n"),
  )
})

// R208: `mounts?` accepted only the -s form, so the page's own "shipped profile
// mounted 16" was invisible while the closing section claimed every inflection
// was read. The tamper is the inflected spelling, not the -s one.
test("#223: an invented \"mounted N\" tool count fails closed", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const wrong = inventedTools(raw)
  const expectedToolsList = liveSurfaceToolValues(raw).join(", ")
  fs.writeFileSync(page, `# Surface notes\n\nThe shipped profile mounted ${wrong} of the 21 at that point.\n`)
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => problem === `docs/reference/surface-notes.md:3: unrecognised surface figure mounted ${wrong}: not a live surface value (expected one of ${expectedToolsList}); fix it, or add \"<!-- tower-surface-history YYYY-MM-DD: reason -->\" above it if it records history`),
    problems.join("\n"),
  )
})

// The claim on the page and the lexer must agree, or the page documents a
// promise the gate does not keep: every verb inflection the page lists is
// written here and must produce a figure.
test("#223: every verb-first inflection the closing section names is actually read", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const budget = fs.readFileSync(path.join(copy, "docs", "reference", "surface-budget.md"), "utf8")
  const wrong = inventedTools(raw)
  const forms = ["mounts", "mounted", "mounting", "registers", "registered", "registering", "advertises", "advertised", "advertising"]
  for (const form of forms) {
    assert.ok(
      budget.includes(`\`${form} N\``),
      `docs/reference/surface-budget.md must list \`${form} N\` among the scanned spellings`,
    )
    fs.writeFileSync(page, `# Surface notes\n\nThe default profile ${form} ${wrong} in this draft.\n`)
    const problems = surfaceFigureProblems(copy)
    assert.ok(
      problems.some((problem) => problem.startsWith(`docs/reference/surface-notes.md:3: unrecognised surface figure ${form} ${wrong}: `)),
      `${form} ${wrong} was not read as a tool figure:\n${problems.join("\n")}`,
    )
  }
})

// P2-2's hazard: a mounted count the baseline does not record cannot hide in a
// history block. A count above every recorded tool value is not in the baseline,
// so it must fail there.
test("#223: a historical mounted count the baseline does not record is refused", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const invented = unrecordedTool(raw)
  fs.writeFileSync(
    page,
    `# Surface notes\n\n<!-- tower-surface-history 2026-11-21: #201 added \`tower_wait\` -->\n\nThe shipped profile mounted ${invented} at that point.\n`,
  )
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-notes\.md:5: /.test(problem)
      && problem.includes(`mounted ${invented} is neither a live surface figure nor recorded in scripts/surface-baseline.json; a history marker cannot protect an invented value`)),
    problems.join("\n"),
  )
})

// The other half of the same rule: the live spelling must stay readable, so a
// page that states the current value passes without a marker.
test("#223: the live verb-first and \"input bytes\" spellings pass without a marker", (t) => {
  const raw = readSurfaceFigures(repoRoot)
  const copy = copyRepo(t)
  const page = path.join(copy, "docs", "reference", "surface-notes.md")
  const f = formatSurfaceFigure
  fs.writeFileSync(
    page,
    `# Surface notes\n\nThe default profile mounts ${raw.build.mountedTools} and the all-on schema advertises ${f(raw.build.bytes)} bytes.\nThe tower profile advertises ${raw.profiles.tower.tools.value} tools / ${f(raw.profiles.tower.inputBytes.value)} input bytes.\n`,
  )
  fs.writeFileSync(path.join(copy, "docs", "zh", "reference", "surface-notes.md"), `# 表面笔记\n\n默认 profile 挂载 ${raw.build.mountedTools} 个工具。\n`)
  assert.deepEqual(surfaceFigureProblems(copy), [])
})

test('#223: a missing zh mirror is a failure, not a skip', (t) => {
  const copy = copyRepo(t)
  fs.rmSync(path.join(copy, 'docs', 'zh', 'reference', 'tools.md'))
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.includes('docs/zh/reference/tools.md is missing: a missing zh mirror of docs/reference/tools.md is a failure, not a skip'),
    problems.join('\n'),
  )
})

test('#223: a history marker over live figures is rejected', (t) => {
  const copy = copyRepo(t)
  const page = path.join(copy, 'docs', 'reference', 'surface-budget.md')
  const text = fs.readFileSync(page, 'utf8')
  const needle = 'The host ladder therefore measures'
  assert.ok(text.includes(needle))
  fs.writeFileSync(
    page,
    text.replace(needle, `<!-- tower-surface-history 2026-11-22: the ladder is live, so this marker must fail -->\n\n${needle}`),
  )
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-budget\.md:\d+: surface history marker protects only live figures/.test(problem)),
    problems.join('\n'),
  )
})

test('#223: a history marker cannot protect an invented figure', (t) => {
  const copy = copyRepo(t)
  const page = path.join(copy, 'docs', 'reference', 'surface-notes.md')
  fs.writeFileSync(
    page,
    '# Surface notes\n\n<!-- tower-surface-history 2026-11-01: an invented number must still fail -->\n\nThe 2019 build advertised 12,345 B of input schema.\n',
  )
  const problems = surfaceFigureProblems(copy)
  assert.ok(
    problems.some((problem) => /^docs\/reference\/surface-notes\.md:\d+: 12,345 B is neither a live surface figure nor recorded in scripts\/surface-baseline\.json; a history marker cannot protect an invented value/.test(problem)),
    problems.join('\n'),
  )
})

// #229: the newest evidence block may state only figures the tree can prove. A
// run-local count dropped back in must redden, naming the line and the figure.
test('#229: a run-local count in the newest evidence block is refused', (t) => {
  const copy = copyRepo(t)
  const page = path.join(copy, 'tests', 'README.md')
  const lines = fs.readFileSync(page, 'utf8').split('\n')
  // Find the newest block by shape, not by version: the guard is about the live block, so
  // hard-coding a release number here would rot at exactly the wrong moment — on the next release.
  const index = lines.findIndex((line) => /^### \d+\.\d+\.\d+ release evidence \(/.test(line))
  assert.ok(index >= 0, 'the shipped tree must carry the newest evidence block')
  lines.splice(index + 2, 0, 'This block once restated 1,481 declarations and a 74.2 s mount.')
  fs.writeFileSync(page, lines.join('\n'))
  const problems = releaseEvidenceProblems(copy)
  assert.ok(
    problems.some((problem) => /^tests\/README\.md:\d+: restates a declaration, pass, skip or failure count \("1,481 declarations"\)/.test(problem)),
    problems.join('\n'),
  )
})

// #293: the same figure in words is the same count. "two runs, both clean" and
// "The single skip is still ..." describe the CI job, not the tree, so both must
// redden and name the numeral-free figure they matched.
test('#293: a numeral-free run-local count is refused like a digit one', (t) => {
  const copy = copyRepo(t)
  const page = path.join(copy, 'tests', 'README.md')
  const lines = fs.readFileSync(page, 'utf8').split('\n')
  const index = lines.findIndex((line) => /^### \d+\.\d+\.\d+ release evidence \(/.test(line))
  assert.ok(index >= 0, 'the shipped tree must carry the newest evidence block')
  lines.splice(
    index + 2,
    0,
    'This block once restated 1,481 declarations and two runs, both clean.',
    'The single skip is still the POSIX-only `TMPDIR` guard.',
  )
  fs.writeFileSync(page, lines.join('\n'))
  const problems = releaseEvidenceProblems(copy)
  assert.ok(
    problems.some((problem) => /^tests\/README\.md:\d+: restates a declaration, pass, skip or failure count \("1,481 declarations"\)/.test(problem)),
    problems.join('\n'),
  )
  assert.ok(
    problems.some((problem) => /^tests\/README\.md:\d+: restates a run-local count in words \("two runs"\)/.test(problem)),
    problems.join('\n'),
  )
  assert.ok(
    problems.some((problem) => /^tests\/README\.md:\d+: restates a run-local count in words \("The single skip"\)/.test(problem)),
    problems.join('\n'),
  )
})

// #293: the guard bans figures, not evidence prose. A block that names the
// checks by pattern — glob, suite, gate — still passes, and the ordinary phrase
// "a single source of truth" is not a count.
test('#293: an evidence block that names only patterns still passes', (t) => {
  const copy = copyRepo(t)
  const page = path.join(copy, 'tests', 'README.md')
  const lines = fs.readFileSync(page, 'utf8').split('\n')
  const start = lines.findIndex((line) => /^### \d+\.\d+\.\d+ release evidence \(/.test(line))
  assert.ok(start >= 0, 'the shipped tree must carry the newest evidence block')
  let end = lines.findIndex((line, index) => index > start && /^#{2,3}\s/.test(line))
  if (end < 0) end = lines.length
  lines.splice(
    start + 1,
    end - start - 1,
    '',
    'The checks are named by pattern, not by a run: every `tests/*.test.mjs` file for the offline',
    'suite and every `tests/property/*.prop.mjs` file for the property tier. `scripts/check-docs.mjs`',
    'runs inside `npm run docs:check`. This section stays a single source of truth for the record.',
    '',
  )
  fs.writeFileSync(page, lines.join('\n'))
  assert.deepEqual(releaseEvidenceProblems(copy), [])
})

test('#229: the evidence section heading is the anchor other pages link', (t) => {
  const copy = copyRepo(t)
  const page = path.join(copy, 'tests', 'README.md')
  fs.writeFileSync(page, fs.readFileSync(page, 'utf8').replace('## Release evidence', '## Evidence'))
  const problems = releaseEvidenceProblems(copy)
  assert.ok(
    problems.some((problem) => problem.includes('must keep the "## Release evidence" section')),
    problems.join('\n'),
  )
})

test('#229: CONTRIBUTING and the release guide name the one evidence home', (t) => {
  const copy = copyRepo(t)
  assert.deepEqual(releaseEvidenceProblems(copy), [])
  const contributing = path.join(copy, 'CONTRIBUTING.md')
  fs.writeFileSync(contributing, fs.readFileSync(contributing, 'utf8').replace('tests/README.md#release-evidence', 'tests/README.md'))
  const problems = releaseEvidenceProblems(copy)
  assert.ok(
    problems.some((problem) => problem.startsWith('CONTRIBUTING.md must name the one release-evidence home: tests/README.md#release-evidence')),
    problems.join('\n'),
  )
})

// #304: the uninstall route was observed and recorded on throwaway profiles, and
// the four surfaces that carry it must keep naming that verified CLI command.
const VERIFIED_UNINSTALL_COMMAND = 'dsh plugin --profile <profile> remove dsh-tower'
const UNINSTALL_GUIDANCE_FILES = {
  readmeZh: 'README.md',
  readmeEn: 'README.en.md',
  guideEn: 'docs/guide/install-upgrade-migration.md',
  guideZh: 'docs/zh/guide/install-upgrade-migration.md',
}

function uninstallGuidanceProblems(root) {
  const problems = []
  const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8').replace(/\r\n/g, '\n')
  const flat = (text) => text.replace(/\s+/g, ' ')
  const surfaces = Object.fromEntries(Object.entries(UNINSTALL_GUIDANCE_FILES).map(([key, relative]) => [key, read(relative)]))
  for (const [key, relative] of Object.entries(UNINSTALL_GUIDANCE_FILES)) {
    if (!surfaces[key].includes(VERIFIED_UNINSTALL_COMMAND)) {
      problems.push(`${relative} must state the verified uninstall command: ${VERIFIED_UNINSTALL_COMMAND}`)
    }
  }
  // The 2.9.13 caveat and its "stays unverified" migration notes are retracted.
  const retracted = [
    ['readmeZh', '卸载使用 `remove_bundle`'],
    ['readmeZh', '**当前未验证**'],
    ['readmeEn', 'Remove it with `remove_bundle`'],
    ['readmeEn', '(**unverified**'],
    ['guideEn', 'Not verified in 2.9.13'],
    ['guideEn', 'The uninstall path is still unverified'],
    ['guideEn', 'the uninstall path stays unverified'],
    ['guideZh', '2.9.13 未验证此路径'],
    ['guideZh', '卸载路径仍未验证'],
  ]
  for (const [key, phrase] of retracted) {
    if (flat(surfaces[key]).includes(phrase)) {
      problems.push(`${UNINSTALL_GUIDANCE_FILES[key]} still carries the retracted uninstall caveat: ${phrase}`)
    }
  }
  // The Uninstall sections may warn about plugin_manager in prose, but their
  // runnable snippet must be the CLI command, never remove_bundle.
  for (const [key, heading] of [['guideEn', '\n## Uninstall\n'], ['guideZh', '\n## 卸载\n']]) {
    const relative = UNINSTALL_GUIDANCE_FILES[key]
    const at = surfaces[key].indexOf(heading)
    if (at === -1) {
      problems.push(`${relative} must keep its uninstall section`)
      continue
    }
    const section = surfaces[key].slice(at)
    for (const block of section.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
      if (block[1].includes('plugin_manager') && block[1].includes('remove_bundle')) {
        problems.push(`${relative} still shows plugin_manager remove_bundle as a runnable uninstall command`)
      }
    }
  }
  return problems
}

test('#304: READMEs and both guides keep the verified CLI uninstall route', (t) => {
  assert.deepEqual(uninstallGuidanceProblems(repoRoot), [])

  const copy = copyRepo(t)
  const readmeEn = path.join(copy, 'README.en.md')
  fs.writeFileSync(readmeEn, fs.readFileSync(readmeEn, 'utf8').replaceAll(VERIFIED_UNINSTALL_COMMAND, 'remove_bundle dsh-tower'))
  const guideZh = path.join(copy, 'docs', 'zh', 'guide', 'install-upgrade-migration.md')
  fs.writeFileSync(guideZh, fs.readFileSync(guideZh, 'utf8').replaceAll(VERIFIED_UNINSTALL_COMMAND, 'remove_bundle dsh-tower'))
  const problems = uninstallGuidanceProblems(copy)
  assert.ok(
    problems.some((problem) => problem.startsWith('README.en.md must state the verified uninstall command')),
    problems.join('\n'),
  )
  assert.ok(
    problems.some((problem) => problem.startsWith('docs/zh/guide/install-upgrade-migration.md must state the verified uninstall command')),
    problems.join('\n'),
  )

  const readmeZh = path.join(copy, 'README.md')
  fs.writeFileSync(readmeZh, fs.readFileSync(readmeZh, 'utf8').replace('**安装或更新后需重启 DSH**', '**安装或更新后需重启 DSH**（**当前未验证**）'))
  assert.ok(
    uninstallGuidanceProblems(copy).some((problem) => problem.includes('README.md still carries the retracted uninstall caveat')),
  )

  const guideEn = path.join(copy, 'docs', 'guide', 'install-upgrade-migration.md')
  fs.writeFileSync(guideEn, fs.readFileSync(guideEn, 'utf8').replace('```bash\ndsh plugin --profile <profile> remove dsh-tower\n```', '```text\nplugin_manager({ action: "remove_bundle", target: "dsh-tower" })\n```'))
  assert.ok(
    uninstallGuidanceProblems(copy).some((problem) => problem.includes('still shows plugin_manager remove_bundle as a runnable uninstall command')),
  )
})
