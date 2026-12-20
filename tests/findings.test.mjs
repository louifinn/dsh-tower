import './helpers/ptc-stub.mjs'
// Finding lifecycle: tower_finding reports, lists/reads and updates.
// Run with: node --test "tests/*.test.mjs"
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { writeArchiveEntries } from '../adapters/archive.js'

import { Tower } from '../host/tower.js'
import { FINDING_STATUSES, FINDING_TRANSITIONS } from '../app/tower.js'

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

async function makeTower() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tower-findings-'))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  const tower = await Tower.open(repo)
  await tower.init({})
  await tower.plan({ missions: [{ title: 'Finding lifecycle', scope: ['src/**'] }] })
  return { root, repo, tower }
}

async function fileFinding(tower, overrides = {}) {
  return tower.addFinding({
    type: 'bug',
    title: 'trailing newline',
    summary: 'missing newline at EOF',
    details: 'cosmetic but noisy in diffs',
    suggested_fix: 'add one newline',
    reportedBy: 'reviewer-1',
    missionId: 'M1',
    ...overrides,
  })
}

test('finding lifecycle: open → triaged → fixed → reopened, with notes', async () => {
  const { root, tower } = await makeTower()
  try {
    const finding = await fileFinding(tower)
    assert.equal(finding.status, 'open')
    assert.equal(finding.id, 'F1')

    const listing = await tower.findings({})
    assert.equal(listing.action, 'list')
    assert.equal(listing.total, 1)
    assert.deepEqual(listing.findings.map((entry) => entry.id), ['F1'])
    assert.deepEqual(listing.counts, { open: 1, triaged: 0, fixed: 0, wontfix: 0 })

    const read = await tower.findings({ id: 'F1' })
    assert.equal(read.action, 'read')
    assert.equal(read.finding.details, 'cosmetic but noisy in diffs')

    const triaged = await tower.findings({
      id: 'F1',
      status: 'triaged',
      note: 'confirmed on Windows',
      actor: { name: 'tower', role: 'tower' },
    })
    assert.equal(triaged.action, 'updated')
    assert.equal(triaged.finding.status, 'triaged')
    assert.equal(triaged.finding.notes.length, 1)
    assert.equal(triaged.finding.notes[0].text, 'confirmed on Windows')
    assert.equal(triaged.finding.closedAt, undefined)
    assert.deepEqual(triaged.counts, { open: 0, triaged: 1, fixed: 0, wontfix: 0 }, 'counts reflect the transition')
    assert.equal(fs.existsSync(tower.paths.lock), false, 'a transition must release the writer lock')
    await tower.findings({})
    await tower.findings({ id: 'F1' })
    assert.equal(fs.existsSync(tower.paths.lock), false, 'list/read must not create the writer lock')

    const fixed = await tower.findings({ id: 'F1', status: 'fixed', actor: { name: 'worker-1', role: 'worker' } })
    assert.equal(fixed.finding.status, 'fixed')
    assert.equal(typeof fixed.finding.closedAt, 'number')

    const reopened = await tower.findings({ id: 'F1', status: 'open', actor: { name: 'tower', role: 'tower' } })
    assert.equal(reopened.finding.status, 'open')
    assert.equal(reopened.finding.closedAt, undefined)

    const status = await tower.status()
    assert.equal(status.findings, 1)
    assert.deepEqual(status.findingsByStatus, { open: 1, triaged: 0, fixed: 0, wontfix: 0 })
    assert.equal(status.recentFindings[0].status, 'open')
  } finally {
    removeTemp(root)
  }
})

test('finding lifecycle: invalid transitions, statuses and reviewer mutations are rejected', async () => {
  const { root, tower } = await makeTower()
  try {
    await fileFinding(tower)

    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'triaged', actor: { name: 'reviewer-1', role: 'reviewer' } }),
      /reviewers may list and read findings/,
    )
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'open', actor: { name: 'tower', role: 'tower' } }),
      /cannot move from open to open/,
    )
    await tower.findings({ id: 'F1', status: 'triaged', actor: { name: 'tower', role: 'tower' } })
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'triaged', actor: { name: 'tower', role: 'tower' } }),
      /cannot move from triaged to triaged/,
    )
    await tower.findings({ id: 'F1', status: 'fixed', actor: { name: 'tower', role: 'tower' } })
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'triaged', actor: { name: 'tower', role: 'tower' } }),
      /cannot move from fixed to triaged/,
    )
    await tower.findings({ id: 'F1', status: 'open', actor: { name: 'tower', role: 'tower' } })
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'closed', actor: { name: 'tower', role: 'tower' } }),
      /status must be one of/,
    )
    await assert.rejects(() => tower.findings({ id: 'F9' }), /unknown finding/)
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'all', actor: { name: 'tower', role: 'tower' } }),
      /only a list filter/,
    )
    await assert.rejects(() => tower.findings({ status: 'closed' }), /status must be one of/)
    await assert.rejects(() => tower.findings({ type: 'nit' }), /type must be one of/)
    await assert.rejects(() => tower.findings({ severity: 'urgent' }), /severity must be one of/)

    // Reviewer reads remain possible.
    const read = await tower.findings({ id: 'F1' })
    assert.equal(read.finding.status, 'open')
  } finally {
    removeTemp(root)
  }
})

test('finding lifecycle: filters, limit and status counts across findings', async () => {
  const { root, tower } = await makeTower()
  try {
    await fileFinding(tower, { title: 'bug one', severity: 'high' })
    await fileFinding(tower, { title: 'idea two', type: 'idea', severity: 'low', missionId: undefined })
    await fileFinding(tower, { title: 'vuln three', type: 'vuln', severity: 'critical' })
    await tower.findings({ id: 'F2', status: 'wontfix', actor: { name: 'tower', role: 'tower' } })

    const all = await tower.findings({})
    assert.equal(all.total, 3)
    assert.deepEqual(all.counts, { open: 2, triaged: 0, fixed: 0, wontfix: 1 })
    assert.deepEqual(all.findings.map((entry) => entry.id), ['F3', 'F2', 'F1'], 'newest first')

    const open = await tower.findings({ status: 'open' })
    assert.deepEqual(open.findings.map((entry) => entry.id), ['F3', 'F1'])
    assert.equal(open.filtered, 2)

    const openOnly = await tower.findings({ open: true })
    assert.equal(openOnly.filtered, 2)

    const bugs = await tower.findings({ type: 'bug' })
    assert.deepEqual(bugs.findings.map((entry) => entry.id), ['F1'])

    const critical = await tower.findings({ severity: 'critical' })
    assert.deepEqual(critical.findings.map((entry) => entry.id), ['F3'])

    const missionTwo = await tower.findings({ missionId: 'M1' })
    assert.equal(missionTwo.filtered, 2)

    const limited = await tower.findings({ limit: 1 })
    assert.equal(limited.findings.length, 1)
    assert.equal(limited.findings[0].id, 'F3')
  } finally {
    removeTemp(root)
  }
})

test('finding lifecycle: transitions table is a closed graph over the status set', () => {
  assert.deepEqual(FINDING_STATUSES, ['open', 'triaged', 'fixed', 'wontfix'])
  for (const status of FINDING_STATUSES) assert.ok(Array.isArray(FINDING_TRANSITIONS[status]), status)
  for (const targets of Object.values(FINDING_TRANSITIONS)) {
    for (const target of targets) assert.ok(FINDING_STATUSES.includes(target), target)
  }
})

test('#343 finding provenance: reportedBy fallback, explicit by/role, and list fields', async () => {
  const { root, tower } = await makeTower();
  try {
    const legacy = await fileFinding(tower);
    assert.equal(legacy.by, 'reviewer-1', 'an older direct caller still gets a by derived from reportedBy');
    assert.equal(legacy.reportedBy, 'reviewer-1');
    assert.equal(legacy.reportedByRole, undefined);
    const rich = await tower.addFinding({
      type: 'improve',
      title: 'worker filed',
      summary: 's',
      details: 'd',
      suggested_fix: 'f',
      by: 'worker-1',
      reportedByRole: 'worker',
      reportedBy: 'worker-1',
      missionId: 'M1',
    });
    assert.equal(rich.by, 'worker-1');
    assert.equal(rich.reportedByRole, 'worker');
    const list = await tower.findings({ missionId: 'M1' });
    const row = list.findings.find((entry) => entry.id === rich.id);
    assert.equal(row.by, 'worker-1');
    assert.equal(row.reportedByRole, 'worker');
    assert.equal(row.fixCommit, null);
    assert.equal(row.resolvedBy, null);
    assert.equal(list.findings.find((entry) => entry.id === legacy.id).by, 'reviewer-1');
  } finally {
    removeTemp(root);
  }
});

test('#343 finding fix links: validated update, resolvedBy filter, backfill and reopen cleanup', async () => {
  const { root, tower } = await makeTower();
  try {
    const finding = await fileFinding(tower);
    const towerActor = { name: 'tower', role: 'tower' };
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'fixed', resolvedBy: 'M404', actor: towerActor }),
      (error) => error.code === 'mission-not-found' && /M404/.test(error.message),
    );
    await assert.rejects(
      () => tower.findings({ id: 'F1', status: 'fixed', fixCommit: 'xyz', actor: towerActor }),
      /fixCommit must be a hexadecimal commit sha/,
    );
    await assert.rejects(
      () => tower.findings({ id: 'F1', fixCommit: 'abcdef1', actor: towerActor }),
      /pass status: "fixed"/,
    );
    const untouched = await tower.findings({ id: 'F1' })
    assert.equal(untouched.finding.status, 'open');
    assert.equal(untouched.finding.fixCommit, undefined);

    const fixed = await tower.findings({ id: 'F1', status: 'fixed', fixCommit: 'ABCDEF1234', resolvedBy: 'M1', actor: towerActor });
    assert.equal(fixed.finding.status, 'fixed');
    assert.equal(fixed.finding.fixCommit, 'abcdef1234');
    assert.equal(fixed.finding.resolvedBy, 'M1');
    assert.equal(fixed.finding.fixedAt, fixed.finding.closedAt);
    assert.equal(fixed.finding.fixedAt, fixed.finding.updatedAt);

    const byResolver = await tower.findings({ resolvedBy: 'M1' });
    assert.deepEqual(byResolver.findings.map((entry) => entry.id), ['F1']);
    assert.equal(byResolver.findings[0].fixCommit, 'abcdef1234');
    assert.equal(byResolver.findings[0].resolvedBy, 'M1');
    const open = await tower.findings({ status: 'open' });
    assert.equal(open.filtered, 0);
    assert.equal(open.counts.fixed, 1);

    // Backfill the full commit on an already-fixed finding: no status edge needed.
    const full = 'a'.repeat(40);
    const backfilled = await tower.findings({ id: 'F1', fixCommit: full, actor: towerActor });
    assert.equal(backfilled.finding.status, 'fixed');
    assert.equal(backfilled.finding.fixCommit, full);
    assert.equal(backfilled.finding.resolvedBy, 'M1');

    // Reopening clears the closure and link evidence.
    const reopened = await tower.findings({ id: 'F1', status: 'open', actor: towerActor });
    assert.equal(reopened.finding.status, 'open');
    assert.equal(reopened.finding.closedAt, undefined);
    assert.equal(reopened.finding.fixedAt, undefined);
    assert.equal(reopened.finding.fixCommit, undefined);
    assert.equal(reopened.finding.resolvedBy, undefined);
  } finally {
    removeTemp(root);
  }
});

test('#343 backfill: resolvedBy may name a merged mission already archived out of state.missions', async () => {
  const { root, tower } = await makeTower();
  try {
    await fileFinding(tower);
    const now = Date.now();
    const archived = await writeArchiveEntries(tower.deps.store, tower.paths, {
      entries: [{
        id: 'M252', kind: 'build', status: 'merged', title: 'archived fixer', scope: ['src/**'], deps: [],
        mergedCommit: 'a'.repeat(40), mergedAt: now - 1000, archivedAt: now, archivedYear: 2026,
        mission: {
          id: 'M252', kind: 'build', status: 'merged', title: 'archived fixer', scope: ['src/**'], deps: [], tasks: [], notes: [],
          mergedCommit: 'a'.repeat(40), mergedAt: now - 1000, updatedAt: now,
        },
        reviews: [], findings: [],
      }],
      now,
    });
    assert.equal(archived.ok, true, JSON.stringify(archived));
    assert.equal((await tower.load()).missions.some((mission) => mission.id === 'M252'), false, 'M252 is only in the archive');
    const probe = await tower.archivedMission('M252');
    assert.equal(probe.ok, true, JSON.stringify(probe));
    const fixed = await tower.findings({
      id: 'F1', status: 'fixed', fixCommit: 'abc1234', resolvedBy: 'M252', actor: { name: 'tower', role: 'tower' },
    });
    assert.equal(fixed.finding.status, 'fixed');
    assert.equal(fixed.finding.resolvedBy, 'M252');
    assert.equal(fixed.finding.fixCommit, 'abc1234');
    await assert.rejects(
      () => tower.findings({ id: 'F1', fixCommit: 'abc1234', resolvedBy: 'M404', actor: { name: 'tower', role: 'tower' } }),
      (error) => error.code === 'mission-not-found',
    );
  } finally {
    removeTemp(root);
  }
});
