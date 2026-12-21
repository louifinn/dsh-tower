import './helpers/ptc-stub.mjs'
// #343: a fixing mission declares the findings it resolves; tower_merge closes
// them in the same state write as the merged record, with provenance and audit links.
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
import { applyMergeFindingClosures, findingAdvisory, normalizeResolves } from '../domain/missions/findings.js'

const TOWER_EXEC = { agent: { id: 'tower-agent' } }
const WORKER_EXEC = { agent: { id: 'agent-worker' } }

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function seed(prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  return { root, repo }
}

function makeCtx() {
  const tools = new Map()
  const subagents = {
    list: () => ['spawn'],
    startActivation: async (input) => ({
      childId: 'child-1',
      result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }], diagnostic: null }),
    }),
    sendMessage: async () => {},
    listDescendants: async () => [],
  }
  const agentPresets = { list: async () => [{ id: 'tower-worker' }, { id: 'tower-reviewer' }, { id: 'tower-survey' }, { id: 'tower-survey-sandbox' }] }
  const ctx = {
    effect(fn) { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    get(name) {
      if (name === 'subagents') return subagents
      if (name === 'agentPresets') return agentPresets
      return undefined
    },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} }, guard() { return () => {} }, restrict() {} },
    systemPrompt: { section() {} },
    inject(_deps, callback) { callback(ctx) },
  }
  return { ctx, tools }
}

async function call(tools, name, args, exec = TOWER_EXEC) {
  const tool = tools.get(name)
  assert.ok(tool, name + ' is registered')
  const value = await tool.execute(args, exec)
  const violations = validateJsonSchema(tool.output.schema, value)
  assert.deepEqual(violations, [], name + ' output violates its schema: ' + violations.join('; '))
  return value;
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function readActivity(tower) {
  return fs.readFileSync(tower.paths.activity, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

async function fileFinding(tools, repo, overrides = {}) {
  return call(tools, 'tower_finding', {
    repoRoot: repo,
    type: 'bug',
    title: 'Tool exposure masks silently no-op',
    severity: 'high',
    summary: 'masks no-op',
    details: 'details',
    suggested_fix: 'fix it',
    ...overrides,
  });
}

async function planOne(tools, repo, title = 'Fix the finding') {
  await call(tools, 'tower_init', { repoRoot: repo });
  const planned = await call(tools, 'tower_plan', {
    repoRoot: repo,
    missions: [{ title, scope: ['src/**'], tasks: ['write the fix', 'commit it'] }],
  });
  return planned.missions[0].id;
}

async function startBuild(tower, missionId) {
  const provisioned = await tower.provision({ missionId });
  const wt = provisioned.worktree.path;
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'src', 'fix.txt'), 'fixed by ' + missionId + '\n');
  git(wt, ['add', '-A']);
  git(wt, ['commit', '-m', missionId + ' fix']);
  await tower.mission({ id: missionId, status: 'active' });
  await tower.mission({ id: missionId, task_done: 'write the fix' });
  await tower.mission({ id: missionId, task_done: 'commit it' });
  await tower.recordSpawn({
    missionId,
    name: 'worker-1',
    role: 'worker',
    agentId: 'agent-worker',
    parentSessionId: 'parent-1',
    cwd: wt,
    branch: provisioned.worktree.branch,
  });
  return { wt, branch: provisioned.worktree.branch, tip: git(wt, ['rev-parse', 'HEAD']) };
}

test('#343 F188 shape: tower_merge closes the declared finding in the same state write as the merge', async () => {
  const { root, repo } = seed('dsh-tower-finding-closure-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const finding = await fileFinding(tools, repo);
    assert.equal(finding.id, 'F1');
    assert.equal(finding.status, 'open');
    assert.equal(finding.by, 'tower');
    assert.equal(finding.reportedBy, 'tower');
    assert.equal(finding.reportedByRole, 'tower');
    assert.equal(finding.missionId, null);

    const tower = await Tower.open(repo);
    await startBuild(tower, missionId);

    // Completing with resolves records the claim and closes nothing yet.
    const completed = await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'fix landed on the branch', resolves: ['F1'] }, WORKER_EXEC);
    assert.equal(completed.mission.status, 'completed');
    assert.deepEqual(completed.resolves, { declared: ['F1'], pending: ['F1'], alreadyClosed: [] });
    let state = readState(tower);
    assert.deepEqual(state.missions[0].completionReport.resolves, ['F1']);
    assert.equal(state.findings[0].status, 'open', 'completion alone never closes a finding');
    assert.equal(state.schemaVersion, 5, 'the new fields are optional; schema stays v5');

    // Another ordinary state write between completion and merge still closes nothing.
    await call(tools, 'tower_finding', { repoRoot: repo, id: 'F1', note: 'claimed fixed by ' + missionId });
    state = readState(tower);
    assert.equal(state.findings[0].status, 'open', 'a completed but unmerged mission leaves its declared finding open');

    const before = state.revision;
    const merged = await call(tools, 'tower_merge', { repoRoot: repo, missionId });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    const sha = merged.mergedCommit;
    assert.match(sha, /^[0-9a-f]{40}$/);
    assert.deepEqual(merged.resolvedFindings.declared, ['F1']);
    assert.deepEqual(merged.resolvedFindings.alreadyClosed, []);
    assert.equal(merged.resolvedFindings.closed.length, 1);
    const closure = merged.resolvedFindings.closed[0];
    assert.equal(closure.id, 'F1');
    assert.equal(closure.resolvedBy, missionId);
    assert.equal(closure.fixCommit, sha);

    // The persisted document: merged mission and fixed finding in one revision jump.
    state = readState(tower);
    const mission = state.missions.find((entry) => entry.id === missionId);
    const fixed = state.findings.find((entry) => entry.id === 'F1');
    assert.equal(mission.status, 'merged');
    assert.equal(mission.mergedCommit, sha);
    assert.equal(fixed.status, 'fixed');
    assert.equal(fixed.fixCommit, sha);
    assert.equal(fixed.resolvedBy, missionId);
    assert.equal(typeof fixed.fixedAt, 'number');
    assert.equal(fixed.fixedAt, mission.mergedAt, 'closure is stamped in the same write as the merge');
    assert.equal(fixed.updatedAt, fixed.fixedAt);
    assert.equal(fixed.closedAt, fixed.fixedAt);
    assert.equal(state.updatedAt, fixed.fixedAt);
    assert.equal(state.revision, before + 2, 'one intent write and one commit write; the closure adds no third write');
    assert.deepEqual(mission.resolvedFindings.closed, ['F1']);
    assert.equal(mission.resolvedFindings.commit, sha);

    // The audit is visible in activity: one closure row naming the finding and merged mission.
    const activity = readActivity(tower);
    const closures = activity.filter((entry) => entry.type === 'finding' && entry.text.includes('fixed (merged ' + missionId));
    assert.equal(closures.length, 1);
    assert.equal(closures[0].missionId, missionId);
    assert.equal(closures[0].at, fixed.fixedAt);
    assert.equal(closures[0].text, 'F1 fixed (merged ' + missionId + ' ' + sha.slice(0, 12) + ')');

    // tower_finding list/read reflect the closure immediately, with the audit link.
    const open = await call(tools, 'tower_finding', { repoRoot: repo, status: 'open' });
    assert.deepEqual(open.findings.map((entry) => entry.id), []);
    assert.equal(open.counts.open, 0);
    assert.equal(open.counts.fixed, 1);
    const fixedList = await call(tools, 'tower_finding', { repoRoot: repo, status: 'fixed' });
    assert.deepEqual(fixedList.findings.map((entry) => entry.id), ['F1']);
    assert.equal(fixedList.findings[0].resolvedBy, missionId);
    assert.equal(fixedList.findings[0].fixCommit, sha);
    assert.equal(fixedList.findings[0].fixedAt, fixed.fixedAt);
    assert.equal(fixedList.findings[0].by, 'tower');
    const byResolver = await call(tools, 'tower_finding', { repoRoot: repo, resolvedBy: missionId });
    assert.deepEqual(byResolver.findings.map((entry) => entry.id), ['F1']);
    const read = await call(tools, 'tower_finding', { repoRoot: repo, id: 'F1' });
    assert.equal(read.finding.status, 'fixed');
    assert.equal(read.finding.fixCommit, sha);
    assert.equal(read.finding.resolvedBy, missionId);
    assert.equal(read.finding.fixedAt, fixed.fixedAt);

    // The ledger projections tower_inspect reads from the same state are immediately consistent.
    const dashboard = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status' });
    assert.equal(dashboard.findingsByStatus.open, 0);
    assert.equal(dashboard.findingsByStatus.fixed, 1);
    assert.equal(dashboard.recentFindings.find((entry) => entry.id === 'F1').status, 'fixed');
    const detail = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId });
    const detailText = JSON.stringify(detail);
    assert.ok(detailText.includes('"id":"F1"') && detailText.includes('"status":"fixed"'), 'mission detail shows the finding fixed at once');
  } finally {
    removeTemp(root);
  }
});

test('#343 unknown ids are refused before any write; already-closed ids are reported and preserved', async () => {
  const { root, repo } = seed('dsh-tower-finding-resolves-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const first = await fileFinding(tools, repo);
    await fileFinding(tools, repo, { title: 'second finding', severity: 'low' });
    const tower = await Tower.open(repo);
    await startBuild(tower, missionId);

    const beforeState = fs.readFileSync(tower.paths.state, 'utf8');
    const beforeActivity = fs.readFileSync(tower.paths.activity, 'utf8');
    await assert.rejects(
      () => tools.get('tower_complete').execute({ repoRoot: repo, missionId, report: 'done', resolves: ['F999'] }, WORKER_EXEC),
      (error) => error.code === 'finding-not-found' && error.message.includes('"F999"') && error.message.includes('resolves'),
    );
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), beforeState, 'unknown id refused before any state write');
    assert.equal(fs.readFileSync(tower.paths.activity, 'utf8'), beforeActivity, 'unknown id refused before any activity write');
    await assert.rejects(() => tower.complete({ missionId, agentId: 'agent-worker', report: 'done', resolves: ['F999'] }), (error) => error.code === 'finding-not-found');
    assert.equal(fs.readFileSync(tower.paths.state, 'utf8'), beforeState);

    // Manual closure with an explicit short commit link.
    const linked = await call(tools, 'tower_finding', { repoRoot: repo, id: first.id, status: 'fixed', fixCommit: 'ABC1234', resolvedBy: missionId });
    assert.equal(linked.finding.status, 'fixed');
    assert.equal(linked.finding.fixCommit, 'abc1234', 'short hex is accepted and stored lowercase');
    assert.equal(linked.finding.resolvedBy, missionId);
    assert.equal(typeof linked.finding.fixedAt, 'number');

    const completed = await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done', resolves: ['F1', 'F2'] }, WORKER_EXEC);
    assert.deepEqual(completed.resolves.declared, ['F1', 'F2']);
    assert.deepEqual(completed.resolves.pending, ['F2']);
    assert.deepEqual(completed.resolves.alreadyClosed, [{ id: 'F1', status: 'fixed' }]);
    assert.equal(readState(tower).findings.find((entry) => entry.id === 'F1').fixCommit, 'abc1234', 'completion does not rewrite an already-closed finding');

    const merged = await call(tools, 'tower_merge', { repoRoot: repo, missionId });
    assert.equal(merged.ok, true, JSON.stringify(merged));
    assert.deepEqual(merged.resolvedFindings.alreadyClosed, [{ id: 'F1', status: 'fixed' }]);
    assert.deepEqual(merged.resolvedFindings.closed.map((entry) => entry.id), ['F2']);
    assert.equal(merged.resolvedFindings.closed[0].fixCommit, merged.mergedCommit);
    const state = readState(tower);
    const one = state.findings.find((entry) => entry.id === 'F1');
    const two = state.findings.find((entry) => entry.id === 'F2');
    assert.equal(one.fixCommit, 'abc1234', 'an already-closed finding keeps its original evidence');
    assert.equal(one.resolvedBy, missionId);
    assert.equal(two.status, 'fixed');
    assert.equal(two.fixCommit, merged.mergedCommit);
    assert.equal(two.resolvedBy, missionId);
    const closures = readActivity(tower).filter((entry) => entry.type === 'finding' && entry.text.includes('fixed (merged '));
    assert.deepEqual(closures.map((entry) => entry.text.split(' ')[0]), ['F2'], 'only the newly closed finding gets a closure row');
  } finally {
    removeTemp(root);
  }
});

test('#343 a declared-by-never-merged mission stays open across other writes', async () => {
  const { root, repo } = seed('dsh-tower-finding-unmerged-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const finding = await fileFinding(tools, repo);
    const tower = await Tower.open(repo);
    await startBuild(tower, missionId);
    const completed = await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done', resolves: [finding.id] }, WORKER_EXEC);
    assert.deepEqual(completed.resolves.pending, [finding.id]);
    // Other writers take the same persistence gateway; none of them may close it.
    await call(tools, 'tower_finding', { repoRoot: repo, id: finding.id, note: 'still not merged' });
    await call(tools, 'tower_finding', { repoRoot: repo, type: 'idea', title: 'unrelated', summary: 's', details: 'd', suggested_fix: 'f', severity: 'low' });
    await call(tools, 'tower_inspect', { repoRoot: repo, view: 'status', missionId });
    const state = readState(tower);
    const mission = state.missions.find((entry) => entry.id === missionId);
    const stored = state.findings.find((entry) => entry.id === finding.id);
    assert.equal(mission.status, 'completed');
    assert.equal(mission.resolvedFindings, undefined, 'no merge, no closure receipt');
    assert.equal(stored.status, 'open');
    assert.equal(stored.fixCommit, undefined);
    assert.equal(stored.resolvedBy, undefined);
    assert.equal(readActivity(tower).some((entry) => entry.text.includes('fixed (merged ')), false);
    const open = await call(tools, 'tower_finding', { repoRoot: repo, status: 'open' });
    assert.ok(open.findings.some((entry) => entry.id === finding.id));
  } finally {
    removeTemp(root);
  }
});

test('#343 a failed merge leaves declared findings open and writes no closure', async () => {
  const { root, repo } = seed('dsh-tower-finding-failed-merge-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const finding = await fileFinding(tools, repo);
    const tower = await Tower.open(repo);
    await startBuild(tower, missionId);
    const completed = await call(tools, 'tower_complete', { repoRoot: repo, missionId, report: 'done', resolves: [finding.id] }, WORKER_EXEC);
    assert.deepEqual(completed.resolves.pending, [finding.id]);
    // A refusing pre-merge-commit hook makes the real git merge fail after the
    // intent is recorded: nothing is merged and nothing may close.
    const hookDir = path.join(root, 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hook = path.join(hookDir, 'pre-merge-commit');
    fs.writeFileSync(hook, '#!/bin/sh\necho refused by test hook >&2\nexit 1\n');
    try {
      fs.chmodSync(hook, 0o755);
    } catch {
      // Windows has no executable bit; Git for Windows still runs shell hooks.
    }
    git(repo, ['config', 'core.hooksPath', hookDir.replace(/\\/g, '/')]);
    const merged = await call(tools, 'tower_merge', { repoRoot: repo, missionId });
    assert.equal(merged.ok, false, JSON.stringify(merged));
    assert.ok((merged.blockers ?? []).some((entry) => entry.code === 'merge-hook-failed'), JSON.stringify(merged.blockers));
    assert.equal(merged.resolvedFindings, undefined);
    const state = readState(tower);
    const mission = state.missions.find((entry) => entry.id === missionId);
    const stored = state.findings.find((entry) => entry.id === finding.id);
    assert.equal(mission.status, 'completed', 'hook failure leaves the mission completed for retry');
    assert.equal(mission.mergedCommit, undefined);
    assert.equal(mission.resolvedFindings, undefined);
    assert.equal(stored.status, 'open');
    assert.equal(stored.fixCommit, undefined);
    assert.equal(stored.fixedAt, undefined);
    assert.equal(stored.resolvedBy, undefined);
    assert.equal(readActivity(tower).some((entry) => entry.text.includes('fixed (merged ')), false);
  } finally {
    removeTemp(root);
  }
});

test('#343 a merge through the landed record path also closes declared findings', async () => {
  const { root, repo } = seed('dsh-tower-finding-record-')
  try {
    const configDir = path.join(repo, '.git', 'dsh-tower')
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({ review: { mode: 'required' } }));
    const tower = await Tower.open(repo);
    await tower.init({ towerAgentId: 'tower-agent' });
    await tower.plan({ missions: [{ title: 'Landed closure', scope: ['src/**'], tasks: ['write file', 'commit'] }] });
    const finding = await tower.addFinding({ type: 'bug', title: 'found earlier', severity: 'high', summary: 's', details: 'd', suggested_fix: 'f', reportedBy: 'reviewer-1', missionId: 'M1' });
    assert.equal(finding.by, 'reviewer-1');
    const provisioned = await tower.provision({ missionId: 'M1' });
    const wt = provisioned.worktree.path;
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'a\n');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-m', 'M1 a']);
    await tower.mission({ id: 'M1', status: 'active' });
    await tower.mission({ id: 'M1', task_done: 'write file' });
    await tower.mission({ id: 'M1', task_done: 'commit' });
    await tower.recordSpawn({ missionId: 'M1', name: 'worker-1', role: 'worker', agentId: 'agent-worker', parentSessionId: 'parent-1', cwd: wt, branch: provisioned.worktree.branch });
    const completed = await tower.complete({ missionId: 'M1', agentId: 'agent-worker', report: 'done', resolves: [finding.id] });
    assert.deepEqual(completed.resolves.pending, [finding.id]);
    await tower.recordSpawn({ missionId: 'M1', name: 'reviewer-1', role: 'reviewer', agentId: 'agent-review-1', parentSessionId: 'parent-review', cwd: wt, branch: provisioned.worktree.branch, reviewCommit: git(wt, ['rev-parse', 'HEAD']) });
    await tower.submitReview({ missionId: 'M1', agentId: 'agent-review-1', status: 'p2-1items', merge: 'fix-then-merge', findings: [{ severity: 'p2', file: 'src/a.txt', line: 1, requirement: 'names the wrong file' }], decision: 'fix it and merge' });
    fs.writeFileSync(path.join(wt, 'src', 'a.txt'), 'fixed\n');
    git(wt, ['add', '-A']);
    git(wt, ['commit', '-m', 'M1 a: resolve the P2']);
    await tower.mission({ id: 'M1', status: 'completed', note: 'tower resolved the P2 by hand' });
    assert.equal(readState(tower).findings[0].status, 'open', 'still open before the landing is recorded');
    // Land the branch by hand, as #248's record path expects.
    git(repo, ['merge', '--no-ff', '-m', 'land M1 by hand', provisioned.worktree.branch]);
    const landingMerge = git(repo, ['rev-parse', 'HEAD']);
    const recorded = await tower.merge({ missionId: 'M1', activity: {}, record: { reason: 'tower resolved the P2 in the follow-up commit; the reviewer had already accepted the shape', commits: [git(wt, ['rev-parse', 'HEAD'])] } });
    assert.equal(recorded.ok, true, JSON.stringify(recorded));
    assert.equal(recorded.recorded, true);
    assert.equal(recorded.mergedCommit, landingMerge);
    assert.equal(recorded.resolvedFindings.closed[0].id, finding.id);
    assert.equal(recorded.resolvedFindings.closed[0].fixCommit, landingMerge);
    const state = readState(tower);
    const stored = state.findings[0];
    assert.equal(stored.status, 'fixed');
    assert.equal(stored.fixCommit, landingMerge);
    assert.equal(stored.resolvedBy, 'M1');
    assert.equal(stored.fixedAt, state.missions[0].mergedAt);
    assert.equal(readActivity(tower).filter((entry) => entry.text.includes(finding.id + ' fixed (merged M1 ')).length, 1);
  } finally {
    removeTemp(root);
  }
});

test('#343 explicit fix links: provenance on report, validated linkage, backfill and reopen', async () => {
  const { root, repo } = seed('dsh-tower-finding-links-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const tower = await Tower.open(repo);
    const provisioned = await tower.provision({ missionId });
    await tower.recordSpawn({ missionId, name: 'worker-1', role: 'worker', agentId: 'agent-worker', parentSessionId: 'parent-1', cwd: provisioned.worktree.path, branch: provisioned.worktree.branch });
    // A worker's report records who reported it and the mission that owns the call.
    const reported = await call(tools, 'tower_finding', { repoRoot: repo, type: 'bug', title: 'reported by a worker', severity: 'medium', summary: 's', details: 'd', suggested_fix: 'f' }, WORKER_EXEC);
    assert.equal(reported.by, 'worker-1');
    assert.equal(reported.reportedBy, 'worker-1');
    assert.equal(reported.reportedByRole, 'worker');
    assert.equal(reported.missionId, missionId, 'the owning mission is recorded when the caller has one');
    const explicit = await call(tools, 'tower_finding', { repoRoot: repo, type: 'idea', title: 'explicit mission', summary: 's', details: 'd', suggested_fix: 'f', missionId }, WORKER_EXEC);
    assert.equal(explicit.missionId, missionId);

    const open = await fileFinding(tools, repo, { title: 'explicit link target' });
    // Invalid linkage is refused and leaves the finding unchanged.
    await assert.rejects(() => call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'fixed', resolvedBy: 'M999' }), (error) => error.code === 'mission-not-found' && error.message.includes('M999'));
    await assert.rejects(() => call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'fixed', fixCommit: 'not-a-sha' }), /fixCommit must be a hexadecimal commit sha/);
    await assert.rejects(() => call(tools, 'tower_finding', { repoRoot: repo, id: open.id, fixCommit: 'abcdef1', resolvedBy: missionId }), /pass status: "fixed"/);
    await assert.rejects(() => call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'triaged', fixCommit: 'abcdef1' }), /only apply to a fixed finding/);
    let read = await call(tools, 'tower_finding', { repoRoot: repo, id: open.id });
    assert.equal(read.finding.status, 'open');
    assert.equal(read.finding.fixCommit, undefined);
    assert.equal(read.finding.resolvedBy, undefined);

    const fixed = await call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'fixed', fixCommit: 'ABCDEF1234', resolvedBy: missionId });
    assert.equal(fixed.finding.status, 'fixed');
    assert.equal(fixed.finding.fixCommit, 'abcdef1234');
    assert.equal(fixed.finding.resolvedBy, missionId);
    assert.equal(fixed.finding.fixedAt, fixed.finding.closedAt);
    assert.equal(typeof fixed.finding.fixedAt, 'number');
    // Backfill a full commit on an already-fixed finding without a status edge.
    const full = '1234567890abcdef1234567890abcdef12345678';
    const backfilled = await call(tools, 'tower_finding', { repoRoot: repo, id: open.id, fixCommit: full });
    assert.equal(backfilled.finding.status, 'fixed');
    assert.equal(backfilled.finding.fixCommit, full);
    assert.equal(backfilled.finding.resolvedBy, missionId, 'an omitted link field is kept');
    const list = await call(tools, 'tower_finding', { repoRoot: repo, resolvedBy: missionId });
    assert.ok(list.findings.some((entry) => entry.id === open.id && entry.fixCommit === full && entry.resolvedBy === missionId && entry.fixedAt === fixed.finding.fixedAt));

    // Reopening clears the closure and its link so a later merge can stamp new evidence.
    const reopened = await call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'open' });
    assert.equal(reopened.finding.status, 'open');
    assert.equal(reopened.finding.closedAt, undefined);
    assert.equal(reopened.finding.fixedAt, undefined);
    assert.equal(reopened.finding.fixCommit, undefined);
    assert.equal(reopened.finding.resolvedBy, undefined);
    const refixed = await call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'fixed', fixCommit: 'abcdef1', resolvedBy: missionId });
    assert.equal(refixed.finding.status, 'fixed');
    assert.equal(refixed.finding.fixCommit, 'abcdef1');
    // Reopen once more and leave it open; a reviewer still cannot mutate links.
    await call(tools, 'tower_finding', { repoRoot: repo, id: open.id, status: 'open' });
  } finally {
    removeTemp(root);
  }
});

test('#343 legacy findings without the new fields load, list, and can be linked later', async () => {
  const { root, repo } = seed('dsh-tower-finding-legacy-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const tower = await Tower.open(repo);
    const manual = await tower.addFinding({ type: 'bug', title: 'legacy row', severity: 'low', summary: 's', details: 'd', suggested_fix: 'f', reportedBy: 'reviewer-1', missionId });
    // Strip every #343 field from the persisted row, as a pre-#343 document has none.
    let state = readState(tower);
    const row = state.findings.find((entry) => entry.id === manual.id);
    delete row.by;
    delete row.reportedByRole;
    delete row.fixedAt;
    delete row.fixCommit;
    delete row.resolvedBy;
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2));

    const reopened = await Tower.open(repo);
    const loaded = await reopened.load();
    assert.equal(loaded.findings[0].by, undefined, 'legacy row stays without the new field');
    const listing = await reopened.findings({});
    assert.equal(listing.findings[0].id, manual.id);
    assert.equal(listing.findings[0].by, 'reviewer-1', 'list projects the legacy provenance fallback');
    assert.equal(listing.findings[0].fixCommit, null);
    assert.equal(listing.findings[0].resolvedBy, null);
    // The legacy row can be marked fixed and linked through the same API.
    const fixed = await call(tools, 'tower_finding', { repoRoot: repo, id: manual.id, status: 'fixed', fixCommit: 'abcdef1', resolvedBy: missionId });
    assert.equal(fixed.finding.status, 'fixed');
    assert.equal(fixed.finding.resolvedBy, missionId);
    state = readState(tower);
    assert.equal(state.findings[0].status, 'fixed');
    assert.equal(state.schemaVersion, 5);
  } finally {
    removeTemp(root);
  }
});

test('#343 doctor advisory: stale high-severity findings and merged-mission claims warn, never fail', async () => {
  const { root, repo } = seed('dsh-tower-finding-doctor-')
  const { ctx, tools } = makeCtx()
  registerTowerTools(ctx)
  withRepoRootCwd(tools)
  try {
    const missionId = await planOne(tools, repo);
    const tower = await Tower.open(repo);
    const fresh = await tower.addFinding({ type: 'bug', title: 'fresh high finding', severity: 'high', summary: 's', details: 'd', suggested_fix: 'f' });
    const lowOld = await tower.addFinding({ type: 'idea', title: 'old low', severity: 'low', summary: 's', details: 'd', suggested_fix: 'f' });
    let state = readState(tower);
    state.findings.find((entry) => entry.id === lowOld.id).at = Date.now() - 30 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2));
    const clean = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'doctor' });
    let row = clean.checks.find((entry) => entry.id === 'findings');
    assert.ok(row, 'doctor reports a findings advisory row');
    assert.equal(row.status, 'pass', JSON.stringify(row));

    const claimed = await tower.addFinding({ type: 'bug', title: 'high claimed by merged mission', severity: 'high', summary: 's', details: 'd', suggested_fix: 'f', missionId });
    // Legacy inconsistent data: the mission is merged and claims the finding,
    // but the finding is still open and no resolvedFindings receipt exists.
    state = readState(tower);
    const stale = state.findings.find((entry) => entry.id === fresh.id);
    delete stale.updatedAt;
    stale.at = Date.now() - 20 * 24 * 60 * 60 * 1000;
    const mission = state.missions.find((entry) => entry.id === missionId);
    mission.status = 'merged';
    mission.mergedCommit = 'a'.repeat(40);
    mission.mergedAt = Date.now() - 1000;
    mission.completionReport = { report: 'legacy', by: 'worker-1', at: mission.mergedAt, checks: [], resolves: [claimed.id] };
    fs.writeFileSync(tower.paths.state, JSON.stringify(state, null, 2));
    const warned = await call(tools, 'tower_inspect', { repoRoot: repo, view: 'doctor' });
    row = warned.checks.find((entry) => entry.id === 'findings');
    assert.ok(row);
    assert.equal(row.status, 'warn', JSON.stringify(row));
    assert.match(row.detail, /claimed by merged M1/);
    assert.ok(row.detail.includes(claimed.id));
    assert.match(row.detail, /stale \d+d/);
    assert.ok(row.detail.includes(fresh.id));
    assert.ok(!row.detail.includes(lowOld.id), 'low-severity findings are not part of the advisory');
    assert.match(row.action, /advisory only/);
    assert.equal(warned.checks.some((entry) => entry.id === 'findings' && entry.status === 'fail'), false, 'the row is warn-only');
    assert.equal(warned.checks.filter((entry) => entry.status === 'fail').length, clean.checks.filter((entry) => entry.status === 'fail').length, 'the advisory never flips health');
  } finally {
    removeTemp(root);
  }
});

test('#343 closure policy is idempotent and scoped to merged missions (pure)', () => {
  const state = {
    updatedAt: 100,
    findings: [
      { id: 'F1', status: 'open' },
      { id: 'F2', status: 'triaged' },
      { id: 'F3', status: 'fixed', fixCommit: 'abc1234', resolvedBy: 'M9' },
      { id: 'F4', status: 'wontfix' },
    ],
    missions: [
      { id: 'M1', status: 'completed', completionReport: { resolves: ['F1'] } },
      { id: 'M2', status: 'merged', mergedCommit: 'b'.repeat(40), mergedAt: 50, completionReport: { resolves: ['F1', 'F2', 'F3', 'F4', 'F404'] } },
    ],
  };
  assert.deepEqual(normalizeResolves(undefined, state.findings), { declared: [], pending: [], alreadyClosed: [] });
  assert.throws(() => normalizeResolves('F1', state.findings), /resolves must be an array/);
  assert.throws(() => normalizeResolves(['F1', 'F404'], state.findings), (error) => error.code === 'finding-not-found' && error.message.includes('"F404"'));
  const planned = normalizeResolves(['F1', 'F2', 'F3', 'F1'], state.findings, 'M2');
  assert.deepEqual(planned, { declared: ['F1', 'F2', 'F3'], pending: ['F1', 'F2'], alreadyClosed: [{ id: 'F3', status: 'fixed' }] });
  assert.equal(applyMergeFindingClosures({ state, mission: state.missions[0], mergedCommit: 'c'.repeat(40), now: 60 }), null, 'a completed mission never closes');
  const report = applyMergeFindingClosures({ state, mission: state.missions[1], mergedCommit: 'b'.repeat(40), now: 50 });
  assert.deepEqual(report.closed.map((entry) => entry.id), ['F1', 'F2']);
  assert.deepEqual(report.alreadyClosed, [{ id: 'F3', status: 'fixed' }, { id: 'F4', status: 'wontfix' }]);
  assert.deepEqual(report.unknown, ['F404']);
  assert.equal(state.findings[0].fixCommit, 'b'.repeat(40));
  assert.equal(state.findings[0].resolvedBy, 'M2');
  assert.equal(state.findings[2].fixCommit, 'abc1234', 'already-fixed evidence is untouched');
  assert.equal(applyMergeFindingClosures({ state, mission: state.missions[1], mergedCommit: 'b'.repeat(40), now: 99 }), null, 'a receipt makes closure idempotent');
  // A reopened finding is not silently re-closed by an unrelated write: the receipt is the guard.
  state.findings[0].status = 'open';
  assert.equal(applyMergeFindingClosures({ state, mission: state.missions[1], mergedCommit: 'b'.repeat(40), now: 100 }), null);

  const advisory = findingAdvisory({
    findings: [
      { id: 'F1', severity: 'high', status: 'open', at: 0, updatedAt: 0 },
      { id: 'F2', severity: 'critical', status: 'triaged', at: 100 },
      { id: 'F3', severity: 'low', status: 'open', at: 0 },
      { id: 'F4', severity: 'high', status: 'fixed', at: 0 },
      { id: 'F5', severity: 'high', status: 'open', at: 0, updatedAt: 100 + 20 * 24 * 60 * 60 * 1000 - 24 * 60 * 60 * 1000 },
    ],
    missions: [{ id: 'M7', status: 'merged', completionReport: { resolves: ['F2'] } }],
  }, 100 + 20 * 24 * 60 * 60 * 1000);
  assert.deepEqual(advisory.items.map((entry) => entry.id), ['F1', 'F2']);
  assert.equal(advisory.claimed.length, 1);
  assert.equal(advisory.claimed[0].missionId, 'M7');
  assert.equal(advisory.stale.length, 1);
  assert.equal(advisory.stale[0].id, 'F1');
});
