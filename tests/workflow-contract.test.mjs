import './helpers/ptc-stub.mjs'
// CI workflow contract (#M72/W5-D): the canonical gate, the four final required
// contexts (mount plus the three canonical legs), least-privilege permissions,
// pinned actions and the nightly failure reporter are checked in
// scripts/check-workflow.mjs. This file proves each
// rule is load-bearing: every case tampers with the real workflow (or the real
// package scripts) and expects the named problem, so the gate cannot silently
// stop checking something.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  evaluatePackageWire,
  evaluateWorkflow,
  SUPPORTED_CONTEXTS,
  WORKFLOW_FILE,
} from '../scripts/check-workflow.mjs'
import { removeTemp } from './helpers/cleanup.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = path.join(repoRoot, 'scripts', 'check-workflow.mjs')
const workflow = fs.readFileSync(path.join(repoRoot, WORKFLOW_FILE), 'utf8')
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))

/** The text of one top-level job block of a workflow. */
function jobText(text, id) {
  const lines = text.split(/\r?\n/)
  const start = lines.indexOf(`  ${id}:`)
  assert.ok(start >= 0, `job ${id} is missing from the workflow`)
  let end = start + 1
  while (end < lines.length && !/^ {2}[A-Za-z0-9_.-]+:\s*$/.test(lines[end]) && !/^[^\s]/.test(lines[end])) end += 1
  return lines.slice(start + 1, end).join('\n')
}

/**
 * Every `permissions:` map in a workflow, with its owner: `top-level` for the
 * workflow default, otherwise the job id. Text-based like the rest of this
 * file, and strict about indentation so a misplaced grant cannot hide.
 */
function permissionBlocks(text) {
  const lines = text.split(/\r?\n/)
  const blocks = []
  let job = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^[^\s#]/.test(line)) job = null
    const start = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line)
    if (start) {
      job = start[1]
      continue
    }
    const at = /^( {0}| {4})permissions:\s*$/.exec(line)
    if (!at) continue
    const scope = at[1].length === 0 ? 'top-level' : job
    assert.ok(scope, `permissions block at line ${i + 1} has an owning job`)
    const grants = {}
    const entry = new RegExp(`^ {${at[1].length + 2}}([a-z-]+):\\s*(read|write|none)\\s*$`)
    let j = i + 1
    for (; j < lines.length; j += 1) {
      const match = entry.exec(lines[j])
      if (!match) break
      grants[match[1]] = match[2]
    }
    blocks.push({ scope, grants })
    i = j - 1
  }
  return blocks
}

/** Replace one anchor exactly once; a missing anchor means the fixture rotted. */
function tamper(from, to) {
  assert.ok(workflow.includes(from), `tamper anchor is missing from the workflow: ${JSON.stringify(from)}`)
  const next = workflow.replace(from, to)
  assert.notEqual(next, workflow, 'the tamper must change the workflow')
  return next
}

const problemsFor = (text) => evaluateWorkflow(text).problems

test('the checked-in workflow satisfies the CI contract', () => {
  const result = evaluateWorkflow(workflow)
  assert.deepEqual(result.problems, [])
  assert.equal(result.ok, true)
  assert.deepEqual(result.facts.canonicalLegs, SUPPORTED_CONTEXTS)
  assert.deepEqual(result.facts.requiredContexts, ['mount', 'test (24.9)', 'test (25)', 'test (24.9, windows)'])
  assert.equal(result.facts.nightlyFailureJob, true)
  assert.equal(result.facts.perfJob, true, '#348: the separate perf gate job is present')
  assert.equal(
    result.facts.pinnedActions,
    18,
    'all 18 action uses must be SHA-pinned: 15 before the scheduled stress lane added checkout and setup-node, plus checkout/setup-node/upload-artifact in the #348 perf job',
  )
  assert.deepEqual(evaluatePackageWire(pkg).problems, [])
})

// #323: the tag-push release check polls the Actions API with the workflow
// token. The job grants the token read-only Actions access (and restates
// contents: read because job-level permissions replace the workflow default),
// while GH_TOKEN is mapped into the Release check step alone.
test('#323: the release check step maps GH_TOKEN from the workflow token, and no other canonical step sees it', () => {
  assert.equal(
    permissionBlocks(workflow).find((block) => block.scope === 'canonical')?.grants.actions,
    'read',
    'the canonical job grants actions: read to its workflow token',
  )
  const canonical = jobText(workflow, 'canonical')
  // Every chunk after the header starts at a step; the header chunk also carries the first step.
  const steps = canonical.split(/\n(?=      - )/)
  const release = steps.filter((step) => step.startsWith('      - name: Release check\n'))
  assert.equal(release.length, 1, 'the canonical job runs exactly one Release check step')
  assert.match(release[0], /^        if: matrix\.release$/m)
  assert.ok(
    release[0].includes('        env:\n          GH_TOKEN: ${{ github.token }}\n        run: npm run release:check'),
    'the Release check step maps GH_TOKEN from github.token and runs npm run release:check',
  )
  assert.equal(
    steps.filter((step) => /^ +GH_TOKEN:/m.test(step)).length,
    1,
    'GH_TOKEN is mapped as step env on the Release check step alone, not on another canonical step',
  )
  assert.ok(!/^ {0,4}env:\s*$/m.test(canonical), 'the canonical job does not expose the token job-wide')
  assert.ok(!/^env:\s*$/m.test(workflow), 'no workflow-level env exposes the token to every step')
})

test('#323: permissions stay least-privilege: canonical reads actions/contents, nightly alone writes issues', () => {
  const blocks = permissionBlocks(workflow)
  assert.deepEqual(blocks.find((block) => block.scope === 'top-level')?.grants, { contents: 'read' })
  assert.deepEqual(blocks.find((block) => block.scope === 'canonical')?.grants, { contents: 'read', actions: 'read' })
  assert.deepEqual(blocks.find((block) => block.scope === 'nightly-failure')?.grants, {
    actions: 'read',
    contents: 'read',
    issues: 'write',
  })
  assert.deepEqual(
    blocks.map((block) => block.scope).sort(),
    ['canonical', 'nightly-failure', 'top-level'],
    'canonical and nightly-failure are the only jobs that declare job-level permissions',
  )
  const writes = blocks.flatMap((block) =>
    Object.entries(block.grants)
      .filter(([, level]) => level === 'write')
      .map(([scope]) => `${block.scope}:${scope}`),
  )
  assert.deepEqual(writes, ['nightly-failure:issues'], 'issues: write on nightly-failure is the only write grant')
})

test('tamper: a canonical leg that does not run the canonical gate is rejected', () => {
  const text = tamper(
    '      - name: Canonical gate (npm run check)\n        run: npm run check',
    '      - name: Canonical gate (npm run check)\n        run: npm test',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('must run "npm run check" exactly once')), JSON.stringify(problems))
})

test('tamper: a second canonical step is rejected', () => {
  const text = tamper(
    '      - name: Canonical gate (npm run check)\n        run: npm run check',
    '      - name: Canonical gate (npm run check)\n        run: npm run check\n      - name: Second canonical gate\n        run: npm run check',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('found 2')), JSON.stringify(problems))
})

test('tamper: a reintroduced legacy test job is rejected', () => {
  const text = tamper(
    '  nightly-failure:\n',
    '  test:\n    name: ${{ matrix.name }}\n\n  nightly-failure:\n',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('frozen legacy job "test" must stay deleted')),
    JSON.stringify(problems),
  )
})

test('tamper: removing a required canonical context is rejected', () => {
  const text = tamper('            label: test (25)\n', '            label: test (25, ubuntu)\n')
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('must report the canonical contexts')),
    JSON.stringify(problems),
  )
})

test('tamper: an extra matrix context beyond the required four is rejected', () => {
  const text = tamper(
    '            label: test (24.9, windows)\n',
    '            label: test (24.9, windows)\n          - os: ubuntu-latest\n            node: ' +
      "'25'\n            release: false\n            label: test (25, docker)\n",
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('canonical matrix must be exactly')),
    JSON.stringify(problems),
  )
})

test('tamper: renaming the required mount context is rejected', () => {
  const text = tamper('    name: mount\n', '    name: mount-legacy\n')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('"mount" job context is missing')), JSON.stringify(problems))
})

test('tamper: an unpinned action is rejected', () => {
  const text = tamper(
    'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2',
    'actions/checkout@v4',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('is not pinned to a 40-hex commit SHA')), JSON.stringify(problems))
})

test('tamper: a SHA pin without a version comment is rejected', () => {
  const text = tamper(
    'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2',
    'actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('needs a "# vX.Y.Z" version comment')), JSON.stringify(problems))
})

test('tamper: a moving major tag on a formerly excepted action is rejected', () => {
  const cache = tamper(
    'uses: actions/cache@5a3ec84eff668545956fd18022155c47e93e2684 # v4.2.3',
    'uses: actions/cache@v4',
  )
  assert.ok(
    problemsFor(cache).some((problem) => problem.includes('actions/cache@v4') && problem.includes('is not pinned to a 40-hex commit SHA')),
    JSON.stringify(problemsFor(cache)),
  )

  const upload = tamper(
    'uses: actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02 # v4.6.2',
    'uses: actions/upload-artifact@v4',
  )
  assert.ok(
    problemsFor(upload).some((problem) => problem.includes('actions/upload-artifact@v4') && problem.includes('is not pinned to a 40-hex commit SHA')),
    JSON.stringify(problemsFor(upload)),
  )
})

test('tamper: the canonical checkout must not drop fetch-depth: 0', () => {
  const text = tamper(
    '        with:\n' +
      '          # #M72/R90: the Node 24.9 leg also runs `npm run release:check`, which\n' +
      '          # resolves the previous release with `git describe --tags`; a shallow\n' +
      '          # clone hides the tags and degrades a tag violation to a no-baseline\n' +
      '          # warning. Full history here keeps the tags visible.\n' +
      '          fetch-depth: 0\n',
    '',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('fetch-depth: 0')), JSON.stringify(problems))
})

// #M79: the exact step a tag-push checkout needs before the release check.
// actions/checkout fetches the tag commit into refs/tags/<name>, so the
// annotated tag object must be fetched back by ref.
const TAG_RESTORE_STEP =
  '      - name: Restore the annotated tag object\n' +
  "        if: matrix.release && github.ref_type == 'tag'\n" +
  '        run: git fetch --force origin "+refs/tags/${GITHUB_REF_NAME}:refs/tags/${GITHUB_REF_NAME}"\n'

const RELEASE_CHECK_STEP =
  '      # #323: authenticate the tag-run poll with the workflow token. Only the\n' +
  "      # release check step sees GH_TOKEN; without it a stock runner's `gh` is\n" +
  '      # unauthenticated and the poll cannot observe the tag run at all. Local\n' +
  '      # runs without gh auth keep their unauthenticated fallback.\n' +
  '      - name: Release check\n' +
  '        if: matrix.release\n' +
  '        env:\n' +
  '          GH_TOKEN: ${{ github.token }}\n' +
  '        run: npm run release:check\n'

test('tamper: dropping the annotated tag restore step is rejected', () => {
  const text = tamper(TAG_RESTORE_STEP, '')
  const problems = problemsFor(text)
  assert.ok(
    problems.some(
      (problem) => problem.startsWith('tag preservation:') && problem.includes('must re-fetch the pushed tag ref'),
    ),
    JSON.stringify(problems),
  )
})

test('tamper: running the tag restore step after the release check is rejected', () => {
  const text = tamper(TAG_RESTORE_STEP + RELEASE_CHECK_STEP, RELEASE_CHECK_STEP + TAG_RESTORE_STEP)
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('must run before "npm run release:check"')),
    JSON.stringify(problems),
  )
})

test('tamper: running the tag restore fetch on branch pushes or every leg is rejected', () => {
  const text = tamper(
    "        if: matrix.release && github.ref_type == 'tag'\n        run: git fetch --force origin",
    '        if: matrix.release\n        run: git fetch --force origin',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes("must be gated by matrix.release and github.ref_type == 'tag'")),
    JSON.stringify(problems),
  )
})

test('tamper: fetching the tag commit instead of the tag ref is rejected', () => {
  const text = tamper(
    'run: git fetch --force origin "+refs/tags/${GITHUB_REF_NAME}:refs/tags/${GITHUB_REF_NAME}"',
    'run: git fetch --force origin "+${GITHUB_SHA}:refs/tags/${GITHUB_REF_NAME}"',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('must fetch') && problem.includes('by ref')),
    JSON.stringify(problems),
  )
})

test('tamper: a tag restore fetch without --force is rejected', () => {
  const text = tamper('run: git fetch --force origin', 'run: git fetch origin')
  const problems = problemsFor(text)
  assert.ok(
    problems.some(
      (problem) => problem.startsWith('tag preservation:') && problem.includes('must re-fetch the pushed tag ref'),
    ),
    JSON.stringify(problems),
  )
})

test('tamper: widening the top-level permissions is rejected', () => {
  const text = tamper('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('top-level permissions must be exactly')), JSON.stringify(problems))
})

test('tamper: a per-job permissions override is rejected', () => {
  const text = tamper(
    '  mount:\n    name: mount\n    runs-on: ubuntu-latest',
    '  mount:\n    name: mount\n    permissions:\n      contents: write\n    runs-on: ubuntu-latest',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('only the nightly failure reporter')), JSON.stringify(problems))
})

test('tamper: a canonical job that adds a write permission is rejected (#323)', () => {
  const text = tamper(
    '    permissions:\n      contents: read\n      actions: read\n    strategy:',
    '    permissions:\n      contents: read\n      actions: read\n      issues: write\n    strategy:',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('canonical job') && problem.includes('must be exactly')),
    JSON.stringify(problems),
  )
})

test('tamper: a canonical job that upgrades actions: read to actions: write is rejected (#323)', () => {
  const text = tamper(
    '    permissions:\n      contents: read\n      actions: read\n    strategy:',
    '    permissions:\n      contents: read\n      actions: write\n    strategy:',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('canonical job') && problem.includes('must be exactly')),
    JSON.stringify(problems),
  )
})

test('tamper: a canonical job that drops actions: read is rejected (#323)', () => {
  const text = tamper(
    '    permissions:\n      contents: read\n      actions: read\n    strategy:',
    '    permissions:\n      contents: read\n    strategy:',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('canonical job') && problem.includes('must be exactly')),
    JSON.stringify(problems),
  )
})

test('tamper: a canonical job that drops contents: read is rejected (#323)', () => {
  const text = tamper(
    '    permissions:\n      contents: read\n      actions: read\n    strategy:',
    '    permissions:\n      actions: read\n    strategy:',
  )
  const problems = problemsFor(text)
  assert.ok(
    problems.some((problem) => problem.includes('canonical job') && problem.includes('must be exactly')),
    JSON.stringify(problems),
  )
})

test('tamper: cancelling scheduled runs is rejected', () => {
  const text = tamper(
    "cancel-in-progress: ${{ github.event_name == 'push' || github.event_name == 'pull_request' }}",
    'cancel-in-progress: true',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('cancel-in-progress must be limited to pushes/PRs')), JSON.stringify(problems))
})

test('tamper: a concurrency group shared with the nightly schedule is rejected', () => {
  const text = tamper(
    'group: ${{ github.workflow }}-${{ github.event_name }}-${{ github.ref }}',
    'group: ${{ github.workflow }}-${{ github.ref }}',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('must distinguish the schedule from pushes/PRs')), JSON.stringify(problems))
})

test('tamper: an unsupported canonical Node version is rejected', () => {
  const text = tamper("            node: '25'\n", "            node: '22'\n")
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('must run Node 25')), JSON.stringify(problems))
})

test('tamper: moving the Node-24-only extras onto every leg is rejected', () => {
  const text = tamper('            release: false\n            label: test (24.9, windows)', '            release: true\n            label: test (24.9, windows)')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('must set release: false')), JSON.stringify(problems))
})

test('tamper: a job that runs npm ci without the npm cache is rejected', () => {
  const text = tamper('          cache: npm\n', '')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('must set cache: npm')), JSON.stringify(problems))
})

test('tamper: unbounded artifact retention is rejected', () => {
  const text = tamper('          retention-days: 7', '          retention-days: 90')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('retention-days between 1 and 14')), JSON.stringify(problems))
})

test('tamper: a nightly reporter without issues:write is rejected', () => {
  const text = tamper('      issues: write\n', '      issues: read\n')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('must grant issues: write')), JSON.stringify(problems))
})

test('tamper: the nightly reporter must not run on every event', () => {
  const text = tamper(
    "if: always() && github.event_name == 'schedule' && contains(needs.*.result, 'failure')",
    'if: always()',
  )
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes("must be schedule-only")), JSON.stringify(problems))
})

test('tamper: the nightly reporter must update the existing issue, not open one per failure', () => {
  const text = tamper('gh issue comment "$number" --body "$body"', 'gh issue close "$number"')
  const problems = problemsFor(text)
  assert.ok(problems.some((problem) => problem.includes('update the existing issue')), JSON.stringify(problems))
})

test('tamper: package.json must keep workflow:check inside npm run check', () => {
  const missingScript = JSON.parse(JSON.stringify(pkg))
  delete missingScript.scripts['workflow:check']
  assert.ok(
    evaluatePackageWire(missingScript).problems.some((problem) => problem.includes('script "workflow:check" must be')),
  )

  const missingStep = JSON.parse(JSON.stringify(pkg))
  missingStep.scripts.check = missingStep.scripts.check.replace('npm run workflow:check && ', '')
  assert.ok(
    evaluatePackageWire(missingStep).problems.some((problem) => problem.includes('"check" must include "npm run workflow:check"')),
  )
})

// #348: the separate perf job is bounded, runs the benchmark before the dual
// gate, never asserts the precise sync SLO on shared runners, and only accepts
// explicitly referenced waiver ids from the repository variable.
test('#348: the perf job is separate from the canonical gate and bounded', () => {
  const perf = jobText(workflow, 'perf')
  assert.match(perf, /timeout-minutes: 45/)
  assert.match(perf, /name: perf/)
  assert.ok(perf.indexOf('npm run bench:tools') < perf.indexOf('npm run perf:gate --'), 'benchmark runs before the gate')
  assert.match(perf, /--reps 15 --warmup 2/)
  // #417: the perf job must declare the runner label of the committed same-class
  // baseline and stay on that CI runner image; comparing a foreign host class is
  // an explicit gate error instead.
  assert.match(perf, /^    runs-on: ubuntu-latest$/m)
  assert.match(perf, /^      DSH_PERF_RUNNER_LABEL: ubuntu-latest$/m)
  assert.match(perf, /PERF_WAIVER_IDS: \$\{\{ vars\.PERF_WAIVER_IDS \}\}/)
  assert.doesNotMatch(perf, /syncP99TargetMs/, 'the shared-runner perf job never asserts the precise sync SLO target')
  assert.doesNotMatch(perf, /--waiver\s+["']?[^\s"'$]*[*?]/, 'no wildcard waiver in CI')
  const canonical = jobText(workflow, 'canonical')
  assert.ok(!canonical.includes('bench:tools') && !canonical.includes('perf:gate'), 'canonical legs keep the heavy benchmark out of npm run check')
  assert.ok(!pkg.scripts.check.includes('perf:gate') && !pkg.scripts.check.includes('bench:tools'))
  assert.ok(pkg.scripts['perf:gate'] === 'node scripts/perf-gate.mjs')
  assert.ok(!pkg.scripts.test.includes('perf:gate') && !pkg.scripts.test.includes('bench:tools'))
  const nightlyNeeds = /^    needs:\n((?:      - .+\n)+)/m.exec(jobText(workflow, 'nightly-failure'))
  assert.ok(nightlyNeeds && nightlyNeeds[1].includes('      - perf\n'), 'the nightly failure reporter watches the perf job too')
})

test('tamper #348: removing the separate perf job is rejected', () => {
  const text = tamper('  perf:\n', '  perf-disabled:\n')
  assert.ok(
    problemsFor(text).some((problem) => problem.includes('perf gate: the workflow must keep a separate "perf" job')),
    JSON.stringify(problemsFor(text)),
  )
})

test('tamper #348: a perf job that does not run the gate is rejected', () => {
  const text = tamper('          npm run perf:gate -- "${args[@]}" | tee "$RUNNER_TEMP/perf-gate.txt"', '          echo skipped')
  assert.ok(
    problemsFor(text).some((problem) => problem.includes('perf gate: the perf job must run "npm run perf:gate" exactly once')),
    JSON.stringify(problemsFor(text)),
  )
})

test('tamper #348: a perf benchmark with different sample parameters from the baseline is rejected', () => {
  const text = tamper('--reps 15 --warmup 2 --json "$RUNNER_TEMP/perf-report.json"', '--reps 5 --warmup 1 --json "$RUNNER_TEMP/perf-report.json"')
  assert.ok(
    problemsFor(text).some((problem) => problem.includes('baseline measurement configuration (--reps 15 --warmup 2)')),
    JSON.stringify(problemsFor(text)),
  )
})

test('tamper #348: running the benchmark/gate inside a canonical leg is rejected', () => {
  const text = tamper(
    '      - name: Canonical gate (npm run check)\n        run: npm run check',
    '      - name: Canonical gate (npm run check)\n        run: npm run check\n      - name: Sneak perf into the canonical leg\n        run: npm run perf:gate',
  )
  assert.ok(
    problemsFor(text).some((problem) => problem.includes('canonical gate: the canonical job must not reimplement gate steps')),
    JSON.stringify(problemsFor(text)),
  )
})

test('tamper #348: asserting the sync SLO target or hard-coding waiver ids in the perf job is rejected', () => {
  const sync = tamper('          set -euo pipefail\n          args=(', '          set -euo pipefail\n          echo syncP99TargetMs\n          args=(')
  assert.ok(
    problemsFor(sync).some((problem) => problem.includes('must not assert the precise sync SLO target')),
    JSON.stringify(problemsFor(sync)),
  )
  const waivers = tamper('          PERF_WAIVER_IDS: ${{ vars.PERF_WAIVER_IDS }}', '          PERF_WAIVER_IDS: W-1,W-2')
  assert.ok(
    problemsFor(waivers).some((problem) => problem.includes('waiver ids may only come from the explicitly referenced PERF_WAIVER_IDS repository variable')),
    JSON.stringify(problemsFor(waivers)),
  )
})

test('tamper #417: removing or changing the perf job runner class is rejected', () => {
  const missingLabel = tamper('      DSH_PERF_RUNNER_LABEL: ubuntu-latest\n', '')
  assert.ok(
    problemsFor(missingLabel).some((problem) => problem.includes('must declare DSH_PERF_RUNNER_LABEL: ubuntu-latest')),
    JSON.stringify(problemsFor(missingLabel)),
  )
  const changedLabel = tamper('      DSH_PERF_RUNNER_LABEL: ubuntu-latest', '      DSH_PERF_RUNNER_LABEL: windows-latest')
  assert.ok(
    problemsFor(changedLabel).some((problem) => problem.includes('must declare DSH_PERF_RUNNER_LABEL: ubuntu-latest')),
    JSON.stringify(problemsFor(changedLabel)),
  )
  const changedRunner = tamper('    runs-on: ubuntu-latest\n    env:\n      DSH_PERF_RUNNER_LABEL', '    runs-on: windows-latest\n    env:\n      DSH_PERF_RUNNER_LABEL')
  assert.ok(
    problemsFor(changedRunner).some((problem) => problem.includes('must stay on the recorded CI runner class (runs-on: ubuntu-latest)')),
    JSON.stringify(problemsFor(changedRunner)),
  )
})

test('tamper #348: a precision benchmark that is not schedule/manual-only is rejected', () => {
  const text = tamper(
    "        if: github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'\n        run: npm run bench:tools -- --json \"$RUNNER_TEMP/perf-precision.json\"",
    '        run: npm run bench:tools -- --json "$RUNNER_TEMP/perf-precision.json"',
  )
  assert.ok(
    problemsFor(text).some((problem) => problem.includes('extra precision benchmark must be limited to schedule/manual runs')),
    JSON.stringify(problemsFor(text)),
  )
})

test('tamper #348: package.json must keep the perf gate out of test/check and declare perf:gate', () => {
  const inCheck = JSON.parse(JSON.stringify(pkg))
  inCheck.scripts.check += ' && npm run perf:gate'
  assert.ok(evaluatePackageWire(inCheck).problems.some((problem) => problem.includes('"check" must not include "npm run perf:gate"')))

  const inTest = JSON.parse(JSON.stringify(pkg))
  inTest.scripts.test += ' && npm run bench:tools'
  assert.ok(evaluatePackageWire(inTest).problems.some((problem) => problem.includes('"test" must not include the heavy benchmark or perf gate')))

  const missing = JSON.parse(JSON.stringify(pkg))
  delete missing.scripts['perf:gate']
  assert.ok(evaluatePackageWire(missing).problems.some((problem) => problem.includes('script "perf:gate" must be "node scripts/perf-gate.mjs"')))
})

test('the CLI is green on the checkout and fails on a tampered copy', (t) => {
  const ok = spawnSync(process.execPath, [script], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(ok.status, 0, ok.stderr)
  assert.match(
    ok.stdout,
    /^workflow check: 3 canonical legs run "npm run check" once; 4 required contexts \(mount plus the canonical legs\); 18 actions SHA-pinned; nightly failure issue job present; perf gate job present$/m,
  )

  const json = spawnSync(process.execPath, [script, '--json'], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(json.status, 0, json.stderr)
  const parsed = JSON.parse(json.stdout)
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.problems, [])

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tower-workflow-'))
  t.after(() => removeTemp(root))
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true })
  fs.writeFileSync(path.join(root, '.github', 'workflows', 'test.yml'), tamper('permissions:\n  contents: read\n', 'permissions:\n  contents: write\n'))
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg, null, 2))
  const bad = spawnSync(process.execPath, [script, '--root', root], { cwd: repoRoot, encoding: 'utf8' })
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /workflow check: permissions: top-level permissions must be exactly/)
})
