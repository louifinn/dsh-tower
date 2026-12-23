import './helpers/ptc-stub.mjs'
// Mission briefing history injection: worker/reviewer briefings must carry the
// previous review rounds, related findings, the previous completion report and
// its checks, and truncate hostile lengths instead of growing without bound.
// Run with: node --test tests/briefing.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'

import { workerBriefing, reviewerBriefing } from '../app/briefing.js'
import { buildSpawnBriefing } from '../app/spawn-support.js'
import { completionFootprint } from '../domain/missions/completion.js'
import { Tower } from '../host/tower.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seedRepo(prefix = 'dsh-tower-briefing-') {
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

const BASE_COMMIT = 'a'.repeat(40)
const WORKTREE = { path: path.join(os.tmpdir(), 'tower-briefing-worktree'), branch: 'tower/m1-case', baseCommit: BASE_COMMIT }

function fixture(overrides = {}) {
  return {
    repoRoot: path.join(os.tmpdir(), 'tower-briefing-repo'),
    base: 'main',
    mission: {
      id: 'M1',
      title: 'Briefing case',
      kind: 'build',
      scope: ['src/**', 'docs/**'],
      tasks: [
        { text: 'write it', status: 'done' },
        { text: 'test it', status: 'open' },
      ],
      context: 'the user wants it small and correct',
    },
    deps: [{ id: 'M0', title: 'Foundation', status: 'merged' }],
    worktree: WORKTREE,
    instructions: 'keep the diff tiny',
    reviews: [
      {
        round: 3,
        reviewer: 'reviewer-m1',
        status: 'p1-2items',
        mergeVerdict: 'fix-then-merge',
        // Legacy record: pre-#282 prose findings still render verbatim, and the
        // test below asserts that compatibility path.
        findings: 'F1: first issue\nF2: second issue',
        decision: 'needs a fix before merge',
        checks: ['diff'],
      },
    ],
    findings: [{ id: 'F7', status: 'open', severity: 'high', title: 'line too long' }],
    completionReport: {
      by: 'worker-m1',
      report: 'implemented the feature and ran the tests',
      checks: [{ name: 'unit tests', command: 'npm test', exitCode: 0, evidence: '42 passing' }],
    },
    ...overrides,
  }
}

test('worker briefing: prior reviews, findings, completion report and rules are all injected', () => {
  const text = workerBriefing(fixture())
  assert.match(text, /^# Tower mission M1 — Briefing case/)
  assert.ok(text.includes(WORKTREE.path))
  assert.ok(text.includes('src/**, docs/**'))
  assert.ok(text.includes('the user wants it small and correct'))
  assert.ok(text.includes('M0 Foundation (merged)'))
  assert.match(text, /Previous completion report \(by worker-m1\):/)
  assert.ok(text.includes('implemented the feature and ran the tests'))
  assert.match(text, /Previous checks:/)
  assert.match(text, /- unit tests \(exit 0\)/)
  assert.match(text, /Previous review rounds for this branch \(newest first\) — address every finding:/)
  assert.match(text, /- R3 by reviewer-m1: p1-2items \/ fix-then-merge/)
  assert.match(text, /findings: F1: first issue/)
  assert.match(text, /decision: needs a fix before merge/)
  assert.match(text, /Findings related to this mission:/)
  assert.match(text, /- F7 \[open\] high line too long/)
  // Rules must tell the worker which tools to use, with the concrete ids and
  // without the removed repoRoot argument (#277: the session cwd is the repo).
  assert.ok(text.includes('tower.mission.update({missionId:"M1",taskDone:"..."})'))
  assert.ok(text.includes('tower.mission.complete({missionId:"M1",report:"<full handoff>",checks:[{name:"<check name>",runId:"<runId from tower.verify.run>"}]})'))
  assert.equal(text.includes('repoRoot:'), false, 'the briefing never advises the removed repoRoot argument')
  assert.match(text, /Extra tower instructions:\nkeep the diff tiny/)
})

// #396: workers learned only the legacy check shape and ran tests through their
// shell, so preflight reported checks-unverified. The briefing must make a
// tip-bound verify.run receipt the default evidence, teach runId citations,
// say shell commands alone create no receipt, and sit inside Rules:.
test('#396: worker briefing makes tip-bound verify.run receipts the default and cites runIds', () => {
  const text = workerBriefing(fixture())
  const rulesStart = text.indexOf('\nRules:\n')
  assert.ok(rulesStart >= 0, 'worker briefing keeps its Rules: block')
  const rules = text.slice(rulesStart)
  // The concrete facade call and the closed read-only whitelist.
  assert.ok(rules.includes('tower.verify.run({missionId:"M1",checks:[{kind:"tests",files:["tests/<name>.test.mjs"]}]})'))
  for (const kind of ['{kind:"tsc"}', '{kind:"shards",batch:N}', '{kind:"red",files:[one tests file]}']) {
    assert.ok(rules.includes(kind), `verify.run guidance names ${kind}`)
  }
  assert.match(rules, /fixed and read-only/)
  assert.match(rules, /runs in this mission's worktree, never an arbitrary shell/)
  assert.match(rules, /receipt in the mission's testRuns ledger at the commit it ran on/)
  // Default async handle, the synchronous result and the job-result route to runIds.
  assert.match(rules, /defaults to a durable async job/)
  assert.match(rules, /pass async:false for the synchronous result/)
  assert.match(rules, /checks each carry the receipt id as runId/)
  assert.match(rules, /tower\.job\.get\(\{jobId\}\) and use result\.runIds/)
  // The completion rule and its explanation both cite runIds.
  assert.ok(
    rules.includes(
      'tower.mission.complete({missionId:"M1",report:"<full handoff>",checks:[{name:"<check name>",runId:"<runId from tower.verify.run>"}]})',
    ),
  )
  assert.match(rules, /Cite those receipts when you complete/)
  assert.match(rules, /the runId must belong to a passing receipt recorded on this mission/)
  assert.match(rules, /Any commit after the run, including a fix or a rebase, moves the tip past the receipt, so re-run tower\.verify\.run at the new tip and cite the new runId/)
  // Shell-only claims are called out as uncorroborated, with the advisory truth.
  assert.match(rules, /Shell commands alone create no receipt/)
  assert.match(rules, /reports only command, exitCode or evidence is an uncorroborated claim/)
  assert.match(rules, /tower\.mission\.preflight\(\{missionId:"M1"\}\) reports it as the advisory checks-unverified warning/)
  assert.match(rules, /never a blocker; it never flips ok/)
  assert.match(rules, /A claimed check clears only when it resolves to a passing receipt or outside run recorded at the mission tip/)
  assert.equal(text.includes('repoRoot:'), false, 'the briefing never advises the removed repoRoot argument')
})

test('#396: worker briefing describes verify.record truthfully for outside runs', () => {
  const text = workerBriefing(fixture())
  const rules = text.slice(text.indexOf('\nRules:\n'))
  assert.ok(
    rules.includes(
      'tower.verify.record({missionId:"M1",name:"<declared check name>",ok:true,commit:"<40-character sha>",detail:"..."})',
    ),
  )
  assert.match(rules, /is for an outside run \(a hand or CI command the whitelist cannot run\)/)
  assert.match(rules, /not a substitute for receipts or runIds/)
  assert.match(rules, /It is synchronous, limited to the tower, the owning worker and the assigned reviewer/)
  // Declared-name requirement.
  assert.match(rules, /only corroborates a name already declared in this mission's completion report/)
  assert.match(rules, /an undeclared name is refused and records nothing/)
  // Tip / full-sha requirement and the unchanged checks-unverified binding.
  assert.match(rules, /ok is required \(true or false\)/)
  assert.match(rules, /pass the full 40-character lowercase sha the run actually executed on/)
  assert.match(rules, /or omit it to bind to the current mission branch tip/)
  assert.match(rules, /Only a passing run whose commit equals the tip preflight reads clears checks-unverified/)
  assert.match(rules, /a failed run stays failed and a run at an older commit stays stale/)
  assert.match(rules, /verify\.record writes no runId and no testRuns receipt/)
  // The guidance is scoped by mission id like every other worker rule.
  const other = workerBriefing(fixture({ mission: { ...fixture().mission, id: 'M9', title: 'Other' } }))
  assert.ok(other.includes('tower.verify.record({missionId:"M9",name:"<declared check name>"'))
  assert.ok(other.includes('tower.verify.run({missionId:"M9",checks:[{kind:"tests"'))
})

test('worker briefing: #264 towerSummary renders once as a bounded Tower-authored section, never as Extra instructions', () => {
  const summary = 'DECISION-D4: publish the bounded summary verbatim; omitted facts do not travel.'
  const withTower = workerBriefing(fixture({ towerSummary: summary, instructions: summary }))
  assert.match(withTower, /Tower-authored context summary/i)
  assert.match(withTower, /bounded/i)
  assert.match(withTower, /NOT an old transcript/i)
  assert.match(withTower, /not a forked or inherited session/i)
  assert.equal(withTower.split(summary).length - 1, 1, 'summary text appears exactly once')
  assert.equal(withTower.includes('Extra tower instructions:'), false, 'not repeated as Extra tower instructions')
  assert.match(withTower, /Rules:/)
  assert.match(withTower, /tower\.mission\.complete\(/)
  // Plain fresh instructions keep their historical Extra block; absent towerSummary changes nothing.
  const plain = workerBriefing(fixture({ instructions: 'keep the diff tiny' }))
  assert.equal(plain.includes('Tower-authored context summary'), false)
  assert.match(plain, /Extra tower instructions:\nkeep the diff tiny/)
  const noInstructions = workerBriefing(fixture({ instructions: null }))
  assert.equal(noInstructions.includes('Tower-authored'), false)
  assert.equal(noInstructions.includes('Extra tower instructions:'), false)
  assert.equal(workerBriefing(fixture({ towerSummary: null })), workerBriefing(fixture()))
})

test('worker briefing: structured findings render id, severity, status and location', () => {
  const text = workerBriefing(
    fixture({
      reviews: [
        {
          round: 2,
          reviewer: 'reviewer-m1',
          status: 'p1-1items',
          mergeVerdict: 'fix-then-merge',
          findings: [
            {
              id: 'F1-3',
              severity: 'p1',
              file: 'tools/review.js',
              line: 41,
              requirement: 'name the open id',
              status: 'open',
            },
            { id: 'F1-2', severity: 'p2', requirement: 'drop the stale count', status: 'wontfix', note: 'documented' },
          ],
          decision: 'one open',
        },
      ],
    }),
  )
  assert.match(text, /- F1-3 \[p1\/open\] tools\/review\.js:41 name the open id/)
  assert.match(text, /- F1-2 \[p2\/wontfix\] drop the stale count — documented/)
})

// #231: the successor must be told, in words, that a predecessor died and left
// work behind — with the real count, so it can decide what to inspect. The
// sentence is absent when the predecessor left a clean tree.
test('worker briefing: a dead predecessor residue is injected with the real count', () => {
  const text = workerBriefing(
    fixture({
      mission: {
        ...fixture().mission,
        predecessorResidue: {
          name: 'worker-m0',
          at: 1_700_000_000_000,
          filesChanged: 5,
          branch: 'tower/m1-case',
          tip: 'b'.repeat(40),
          dirty: true,
          cause: 'interrupted',
        },
      },
    }),
  )
  assert.match(text, /A previous worker on this mission died before completing:/)
  assert.match(text, /worker-m0 left 5 file\(s\) changed on tower\/m1-case at bbbbbbbbbbbb/)
  assert.match(text, /Recorded cause: interrupted/)
  assert.match(text, /counts are a snapshot, not a diff/)
  // It sits above the rules, never inside them.
  assert.ok(text.indexOf('A previous worker on this mission') < text.indexOf('Rules:'))

  const clean = workerBriefing(
    fixture({
      mission: {
        ...fixture().mission,
        predecessorResidue: {
          name: 'worker-m0',
          at: 1_700_000_000_000,
          filesChanged: 0,
          branch: 'tower/m1-case',
          tip: 'b'.repeat(40),
          dirty: false,
        },
      },
    }),
  )
  assert.doesNotMatch(clean, /A previous worker on this mission died before completing/)
  assert.doesNotMatch(clean, /file\(s\) changed/)
})

test('detached survey briefing: the sandbox is the workdir, never the main checkout', () => {
  // R56 P2-1: a detached survey has no worktree, so before the fix the generic
  // rule used repoRoot as the workdir while calling it a disposable sandbox.
  const repoRoot = path.join(os.tmpdir(), 'tower-briefing-detached-repo')
  const sandbox = path.join(os.tmpdir(), 'tower-briefing-detached-sandbox')
  const text = workerBriefing(
    fixture({
      repoRoot,
      mission: {
        id: 'M2',
        title: 'Detached read',
        kind: 'survey',
        scope: [],
        tasks: [{ text: 'read it', status: 'open' }],
        readCommit: BASE_COMMIT,
        readDirty: [],
        sandbox,
      },
      deps: [],
      worktree: null,
    }),
  )
  assert.ok(text.includes(`Pass workdir="${sandbox}" on every shell command`))
  assert.ok(!text.includes(`workdir="${repoRoot}"`), 'the detached survey must never be told to workdir the main checkout')
  assert.ok(text.includes(`never edit the main checkout ${repoRoot}`))
  // R56 P3: a writable sandbox is not a read-only survey.
  assert.match(text, /Scope \(only files you may touch\): \(none declared — the detached survey sandbox is disposable/)
  assert.ok(!text.includes('survey is read-only'))
  // #396: verify.run/record need a mission worktree; a survey has none, so the
  // worktree receipt guidance is not advertised to it.
  assert.equal(text.includes('tower.verify.run('), false, 'a detached survey is not told to run worktree verification')
  assert.equal(text.includes('tower.verify.record('), false, 'a detached survey is not told to record worktree checks')
})

test('shared survey briefing: workdir is the main checkout and the scope stays read-only', () => {
  const repoRoot = path.join(os.tmpdir(), 'tower-briefing-shared-repo')
  const text = workerBriefing(
    fixture({
      repoRoot,
      mission: {
        id: 'M3',
        title: 'Shared read',
        kind: 'survey',
        scope: [],
        tasks: [{ text: 'read it', status: 'open' }],
        readCommit: BASE_COMMIT,
        readDirty: [],
      },
      deps: [],
      worktree: null,
    }),
  )
  assert.ok(text.includes(`Read the shared checkout at ${repoRoot}`))
  assert.match(text, /Scope \(only files you may touch\): \(none — survey is read-only\)/)
  assert.equal(text.includes('tower.verify.run('), false, 'a shared survey is not told to run worktree verification')
  assert.equal(text.includes('tower.verify.record('), false, 'a shared survey is not told to record worktree checks')
})

test('detached survey spawn briefing names the provisioned sandbox the child runs in', async () => {
  // Keep the prompt and the activation cwd consistent: tools/spawn.js starts the
  // child in provisioned.cwd, which is the sandbox for a detached survey.
  const { root, repo } = seedRepo('dsh-tower-briefing-detached-')
  try {
    const dir = path.join(repo, '.git', 'dsh-tower')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'config.json'), `${JSON.stringify({ survey: { sandbox: 'detached' } })}\n`)
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Detached read', kind: 'survey', tasks: ['read it'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    assert.equal(provisioned.provisioning, 'detached')
    assert.equal(provisioned.cwd, provisioned.sandbox)
    const context = await tower.missionContext('M1')
    const briefing = buildSpawnBriefing({
      role: 'worker',
      towerRoot: tower.root,
      context,
      worktree: provisioned.worktree,
      instructions: undefined,
    })
    assert.ok(briefing.includes(`Pass workdir="${provisioned.cwd}" on every shell command`))
    assert.ok(!briefing.includes(`workdir="${tower.root}"`))
  } finally {
    removeTemp(root)
  }
})

test('reviewer briefing: completion checks and prior rounds are injected with a read-only rule', () => {
  const text = reviewerBriefing(fixture())
  assert.match(text, /^# Tower review — mission M1 — Briefing case/)
  assert.ok(text.includes('Review branch: tower/m1-case'))
  assert.ok(text.includes('the user wants it small and correct'))
  assert.match(text, /Completion report \(by worker-m1\):/)
  assert.match(text, /Completion checks the worker ran:/)
  assert.match(text, /- unit tests \(exit 0\) — 42 passing/)
  assert.match(text, /Prior review rounds for this branch \(newest first\):/)
  assert.match(text, /- R3 by reviewer-m1: p1-2items \/ fix-then-merge/)
  assert.match(text, /Related findings:/)
  assert.match(text, /Read-only: do not modify files, commit, or merge\./)
  assert.ok(text.includes('tower.review.submit({missionId:"M1",status:"clean",merge:"merge",findings:[],checks:["..."],decision:"..."})'))
  assert.ok(text.includes('tower.finding.report({type:"bug",title:"..."'))
  assert.equal(text.includes('repoRoot:'), false, 'the reviewer briefing never advises the removed repoRoot argument')
  assert.match(text, /Extra tower instructions:\nkeep the diff tiny/)
})

// #233: two children died after a briefing told them to read a mission with
// `tower_inspect view:"status"`, which dumped the whole state table (104
// missions, 422 roster rows, hundreds of KB) into their context. Reading
// narrowly is a rule, not a hint: it must name this mission's id and the
// missionId/limit/agent-tail reads, and it must sit inside Rules:.
test('briefings teach the bounded read in both builders, naming this mission id', () => {
  const workerText = workerBriefing(fixture())
  const reviewerText = reviewerBriefing(fixture())
  const rulesStart = (text) => text.indexOf('\nRules:\n')

  for (const [label, text] of [
    ['worker', workerText],
    ['reviewer', reviewerText],
  ]) {
    const start = rulesStart(text)
    assert.ok(start >= 0, `${label} briefing keeps its Rules: block`)
    const rules = text.slice(start)
    // The one rule, with its concrete bounded calls.
    assert.match(rules, /^- Read narrowly through tower_script, never the whole table:/m, `${label} briefing has the bounded-read rule`)
    assert.ok(rules.includes('tower.mission.get({missionId:"M1"})'), `${label}: mission-scoped status read`)
    assert.match(rules, /limit\/offset paging/, `${label}: paging when a listing is unavoidable`)
    assert.ok(rules.includes('nextOffset'), `${label}: the reply names nextOffset`)
    assert.ok(rules.includes('tower.agent.get({agent:"<name>",tail:N})'), `${label}: agent-scoped tail`)
    assert.match(rules, /tower\.inbox\.list/, `${label}: inbox for messages`)
    // The cost of ignoring it is stated, not implied.
    assert.match(rules, /hundreds of KB/, `${label}: names the cost of an unbounded dump`)
    assert.match(rules, /can end your turn/i, `${label}: names the consequence`)
    // "status" alone, with no missionId, must never be presented as the way in.
    assert.doesNotMatch(rules, /tower_inspect\(\{view:"status"\}\)/, `${label}: never teaches the bare table read`)
  }

  // The reviewer builds its rule from the same helper, so the mission id must be
  // the reviewer's own mission — not a hard-coded worker id.
  const reviewer = reviewerBriefing(
    fixture({ mission: { ...fixture().mission, id: 'M9', title: 'Other' } }),
  )
  assert.ok(reviewer.includes('tower.mission.get({missionId:"M9"})'))
})

test('briefings truncate long review findings and long reports', () => {
  const longFindings = `start ${'x'.repeat(5000)} end`
  const longReport = `start ${'y'.repeat(5000)} end`
  const findingsFixture = fixture({
    reviews: [
      {
        round: 1,
        reviewer: 'reviewer-m1',
        status: 'p1-1items',
        mergeVerdict: 'fix-then-merge',
        // Legacy record: the truncation test covers the pre-#282 prose branch,
        // which clips at 1200 characters before joining the briefing.
        findings: longFindings,
        decision: 'long one',
        checks: [],
      },
    ],
  })
  const workerText = workerBriefing(findingsFixture)
  assert.match(workerText, /… truncated/)
  assert.ok(workerText.length < 12000, `worker briefing should be bounded, was ${workerText.length}`)
  assert.ok(!workerText.includes('end\n\nFindings'), 'the tail of the long findings must be clipped')

  const reviewerText = reviewerBriefing(
    fixture({
      completionReport: { by: 'worker-m1', report: longReport, checks: [] },
    }),
  )
  assert.match(reviewerText, /… truncated/)
  assert.ok(reviewerText.length < 12000, `reviewer briefing should be bounded, was ${reviewerText.length}`)

  const workerReportText = workerBriefing(
    fixture({
      completionReport: { by: 'worker-m1', report: longReport, checks: [] },
    }),
  )
  assert.match(workerReportText, /… truncated/)
})

test('missionContext feeds the briefing with the real review and finding history', async () => {
  const { root, repo } = seedRepo()
  try {
    const tower = await Tower.open(repo)
    await tower.init({})
    await tower.plan({ missions: [{ title: 'Context case', scope: ['src/**'], tasks: ['work'] }] })
    const provisioned = await tower.provision({ missionId: 'M1' })
    const wt = provisioned.worktree.path
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n')
    git(wt, ['add', '-A'])
    git(wt, ['commit', '-m', 'M1 work'])
    await tower.mission({ id: 'M1', status: 'active' })
    await tower.mission({ id: 'M1', task_done: 'work' })
    await tower.recordSpawn({
      missionId: 'M1',
      name: 'worker-m1',
      role: 'worker',
      agentId: 'agent-context-worker',
      parentSessionId: 'session-context',
      cwd: wt,
      branch: provisioned.worktree.branch,
    })
    await tower.complete({
      missionId: 'M1',
      agentId: 'agent-context-worker',
      report: 'context report',
      checks: [{ name: 'unit tests', command: 'npm test', exitCode: 0, evidence: 'green' }],
    })
    await tower.addFinding({
      type: 'bug',
      title: 'context finding',
      severity: 'medium',
      summary: 'from the review',
      details: 'details',
      suggested_fix: 'fix it',
      reportedBy: 'reviewer-m1',
      missionId: 'M1',
    })
    await tower.submitReview({
      missionId: 'M1',
      agentId: 'reviewer-not-in-roster',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: 'looks correct',
      checks: ['diff', 'tests'],
      actor: { name: 'tower', role: 'tower' },
      breakGlassReason: 'briefing fixture has no independent reviewer',
    })

    const context = await tower.missionContext('M1')
    assert.equal(context.reviews.length, 1)
    assert.equal(context.reviews[0].status, 'clean')
    assert.equal(context.reviews[0].round, 1)
    assert.equal(context.findings.length, 1)
    assert.equal(context.findings[0].id, 'F1')
    assert.equal(context.completionReport.report, 'context report')

    const briefing = workerBriefing({
      repoRoot: tower.root,
      base: context.base,
      mission: { ...context.mission, worktree: provisioned.worktree },
      deps: context.deps,
      worktree: provisioned.worktree,
      reviews: context.reviews,
      findings: context.findings,
      completionReport: context.completionReport,
    })
    assert.match(briefing, /Previous completion report \(by worker-m1\):/)
    assert.match(briefing, /Previous review rounds for this branch/)
    assert.match(briefing, /- R1 by tower: clean \/ merge/)
    assert.match(briefing, /Findings related to this mission:/)
    assert.match(briefing, /- F1 \[open\] medium context finding/)

    const reviewBriefing = reviewerBriefing({
      repoRoot: tower.root,
      base: context.base,
      mission: { ...context.mission, worktree: provisioned.worktree },
      deps: context.deps,
      worktree: provisioned.worktree,
      reviews: context.reviews,
      findings: context.findings,
      completionReport: context.completionReport,
    })
    assert.match(reviewBriefing, /Prior review rounds for this branch/)
    assert.match(reviewBriefing, /Completion checks the worker ran:/)
    assert.match(reviewBriefing, /unit tests/)
  } finally {
    removeTemp(root)
  }
})

// #222 task 5: the reviewer sees what the completion actually covered, but only
// when the derived footprint says something the reviewer must check. A clean
// in-fence completion gains no noise.
test('#222 reviewer briefing prints the footprint split only when files landed outside the fence', () => {
  const clean = reviewerBriefing(fixture())
  assert.doesNotMatch(clean, /Outside the mission scope/, 'the happy path gains no footprint noise')

  const outside = fixture({
    completionReport: {
      by: 'worker-m1',
      report: 'completed',
      checks: [],
      footprint: {
        scope: ['src/**', 'docs/**'],
        scopeGeneration: 1,
        widenAt: null,
        widenedTo: null,
        changed: ['docs/stray.md', 'src/a.js'],
        insideScope: ['src/a.js'],
        outsideScope: ['docs/stray.md'],
        declared: [],
        mismatch: [],
        mismatchNote: null,
      },
    },
  })
  const text = reviewerBriefing(outside)
  assert.match(text, /Outside the mission scope \(1 file\):/)
  assert.match(text, /- docs\/stray\.md/)
  assert.doesNotMatch(text, /- src\/a\.js/, 'inside-scope files are the diff the reviewer already reads')
  // The block is context for the rules, never a rules line itself.
  assert.ok(text.indexOf('Outside the mission scope') < text.indexOf('Rules:'))
})

// R211: the briefing renders `outsideScope` verbatim, so a footprint that
// disagrees with the gate turns into a false accusation in the reviewer prompt.
// The source of truth is the domain split, not the briefing: this case constructs
// the footprint from a case-insensitive completion and proves nothing is printed.
test('#222 a case-insensitive footprint prints no outside-scope block', () => {
  const target = { id: 'M1', kind: 'build', scope: ['src/Api/**'], scopeGeneration: 1, tasks: [], deps: [] }
  const footprint = completionFootprint({ mission: target, changed: ['src/api/x.js'], caseInsensitive: true })
  assert.deepEqual(footprint.outsideScope, [], 'precondition: the case-only path is inside on this checkout')
  const text = reviewerBriefing(
    fixture({
      mission: { ...fixture().mission, scope: ['src/Api/**'] },
      completionReport: { by: 'worker-m1', report: 'completed', checks: [], footprint },
    }),
  )
  assert.doesNotMatch(text, /Outside the mission scope/, 'a gate-approved path must never reach the reviewer as outside')

  // The same mission on a case-sensitive checkout still names the path, so the
  // silence above is folding, not a dropped block.
  const sensitive = completionFootprint({ mission: target, changed: ['src/api/x.js'] })
  const warned = reviewerBriefing(
    fixture({
      mission: { ...fixture().mission, scope: ['src/Api/**'] },
      completionReport: { by: 'worker-m1', report: 'completed', checks: [], footprint: sensitive },
    }),
  )
  assert.match(warned, /Outside the mission scope \(1 file\):/)
  assert.match(warned, /- src\/api\/x\.js/)
})

test('#222 reviewer briefing reports the footprint mismatch note', () => {
  const text = reviewerBriefing(
    fixture({
      completionReport: {
        by: 'worker-m1',
        report: 'completed',
        checks: [],
        footprint: {
          scope: ['src/**'],
          scopeGeneration: 2,
          widenAt: 1700000000000,
          widenedTo: ['src/**'],
          changed: ['src/a.js'],
          insideScope: ['src/a.js'],
          outsideScope: [],
          declared: ['src/ghost.js'],
          mismatch: ['src/ghost.js (declared, absent from the branch diff)'],
          mismatchNote: "the worker's declaration and the branch diff disagree: src/ghost.js (declared, absent from the branch diff)",
        },
      },
    }),
  )
  assert.match(text, /Footprint mismatch \(1 file\):/)
  assert.match(text, /src\/ghost\.js \(declared, absent from the branch diff\)/)
  assert.match(text, /Widened after planning: widenAt 1700000000000, scope at completion: src\/\*\*/)
})
