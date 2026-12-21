// #266 / ADR 0020 fake-remote end-to-end tests: Tower-owned PR landing.
// Real temporary git repositories + a local bare remote rewritten from
// https://github.com/acme/demo.git via url.<bare>.insteadOf, plus the in-memory
// fake forge port. No network is touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createDefaultDeps } from '../adapters/default.js'
import { configureRuntime } from '../host/config.js'
import { Tower } from '../host/tower.js'
import { ForgeError, redactForgeSecrets } from '../domain/forge/model.js'
import { createFakeForge, fakeSha } from './helpers/fake-forge.mjs'
import { openPullRequest } from '../app/forge-open.js'
import { prStatus, refreshPullRequest } from '../app/forge-sync.js'
import { landPullRequest } from '../app/forge-merge.js'
import { FACADE_ACL, FACADE_DEFAULT_ASYNC_METHODS, FACADE_NAMESPACES, checkFacadeAccess, methodsForRole } from '../domain/facade/acl.js'
import { validateFacadeInput, toLegacyArgs } from '../domain/facade/input.js'

const BASE_CONFIG = (overrides = {}) => ({
  forge: { provider: 'github', remote: 'origin' },
  landing: { default: 'branch', mergeMethod: 'merge' },
  review: { mode: 'optional' },
  ...overrides,
})

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function readState(tower) {
  return JSON.parse(fs.readFileSync(tower.paths.state, 'utf8'))
}

function readActivity(tower) {
  const file = tower.paths.activity
  if (!fs.existsSync(file)) return ''
  return fs.readFileSync(file, 'utf8')
}

async function makeRepo(t, { prefix = 'dsh-forge-e2e-', config = BASE_CONFIG(), fakeOptions = {}, beforeOpen } = {}) {
  configureRuntime({})
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => removeTemp(root))
  const repo = path.join(root, 'repo')
  fs.mkdirSync(repo)
  git(repo, ['init'])
  git(repo, ['config', 'core.autocrlf', 'false'])
  git(repo, ['config', 'user.email', 'tower@test'])
  git(repo, ['config', 'user.name', 'Tower Test'])
  fs.writeFileSync(path.join(repo, 'README.md'), 'seed\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-m', 'seed'])
  const bare = path.join(root, 'remote.git')
  fs.mkdirSync(bare)
  git(bare, ['init', '--bare'])
  git(repo, ['remote', 'add', 'origin', 'https://github.com/acme/demo.git'])
  git(repo, ['config', `url.${bare.replace(/\\/g, '/')}.insteadOf`, 'https://github.com/acme/demo.git'])
  const configDir = path.join(repo, '.git', 'dsh-tower')
  fs.mkdirSync(configDir, { recursive: true })
  fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify(config))
  const headShaFor = (_repo, headRef) => {
    try {
      return git(bare, ['rev-parse', `refs/heads/${headRef}`])
    } catch {
      return null
    }
  }
  const fake = createFakeForge({ headShaFor, ...fakeOptions })
  if (typeof beforeOpen === 'function') beforeOpen(fake)
  const tower = await Tower.open(repo, { ...createDefaultDeps(), forge: fake })
  await tower.init({ towerAgentId: 'agent-tower' })
  t.after(() => configureRuntime({}))
  return { root, repo, bare, fake, tower }
}

/**
 * Plan, provision, commit and complete one build mission; optionally record a
 * clean Tower review at its tip.
 */
async function readyMission(t, ctx, { missionId = 'M1', landing = 'pr', review = true, reviewMode = null } = {}) {
  const { tower, repo } = ctx
  const planned = await tower.plan({
    missions: [{
      title: `PR fixture ${missionId}`,
      scope: ['src/**'],
      tasks: ['write file', 'commit'],
      ...(landing === undefined ? {} : { landing }),
    }],
  })
  const mission = planned.missions.find((entry) => entry.id === missionId)
  assert.ok(mission, `planned mission ${missionId}`)
  const provisioned = await tower.provision({ missionId })
  const wt = provisioned.worktree.path
  fs.mkdirSync(path.join(wt, 'src'), { recursive: true })
  fs.writeFileSync(path.join(wt, 'src', `${missionId}.txt`), `${missionId} work\n`)
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', `${missionId} work`])
  const tip = git(wt, ['rev-parse', 'HEAD'])
  await tower.mission({ id: missionId, status: 'active' })
  await tower.mission({ id: missionId, task_done: 'write file' })
  await tower.mission({ id: missionId, task_done: 'commit' })
  const agentId = `agent-${missionId}`
  await tower.recordSpawn({ missionId, name: `worker-${missionId}`, role: 'worker', agentId, parentSessionId: 'session-forge', cwd: wt, branch: provisioned.worktree.branch })
  await tower.complete({ missionId, agentId, report: `done ${missionId}` })
  if (reviewMode) {
    // optional: caller may switch the effective review mode in memory for one test
    tower.config.review.mode = reviewMode
  }
  if (review) {
    await tower.submitReview({
      missionId,
      agentId: 'reviewer-forge',
      status: 'clean',
      merge: 'merge',
      findings: [],
      decision: `clean review of ${missionId} at its tip`,
      actor: { name: 'tower', role: 'tower' },
      breakGlassReason: 'PR landing fixture has no independent reviewer',
    })
  }
  return { missionId, wt, branch: provisioned.worktree.branch, tip, agentId }
}

/** @param {string} type */
function eventsOfType(state, type) {
  return (state.events ?? []).filter((event) => event.type === type)
}

/** Commit a follow-up change on the mission branch and return its full tip. */
function commitFollowUp(wt, file, content, message) {
  fs.writeFileSync(path.join(wt, 'src', file), content)
  git(wt, ['add', '-A'])
  git(wt, ['commit', '-m', message])
  return git(wt, ['rev-parse', 'HEAD'])
}

/**
 * Simulate another actor fast-forwarding the remote mission branch with a
 * commit the local mission checkout does not have (a diverged remote head).
 */
function pushOtherActorCommit(ctx, mission, marker) {
  const other = path.join(ctx.root, `other-${marker.replace(/[^a-z0-9]/gi, '-')}`)
  fs.mkdirSync(other)
  git(other, ['init'])
  git(other, ['config', 'core.autocrlf', 'false'])
  git(other, ['config', 'user.email', 'other@test'])
  git(other, ['config', 'user.name', 'Other Actor'])
  git(other, ['fetch', ctx.bare, `refs/heads/${mission.branch}`])
  git(other, ['checkout', '-b', mission.branch, 'FETCH_HEAD'])
  fs.mkdirSync(path.join(other, 'src'), { recursive: true })
  fs.writeFileSync(path.join(other, 'src', 'other-actor.txt'), `${marker}\n`)
  git(other, ['add', '-A'])
  git(other, ['commit', '-m', `other actor: ${marker}`])
  const sha = git(other, ['rev-parse', 'HEAD'])
  git(other, ['push', ctx.bare, `HEAD:refs/heads/${mission.branch}`])
  return sha
}

test('PR mode refuses up front for missing provider, credential, review gate and survey shape; branch default is unchanged', async (t) => {
  // Missing provider: repo default pr AND explicit pr both refuse before state exists.
  {
    const ctx = await makeRepo(t, { config: BASE_CONFIG({ forge: { provider: 'none', remote: 'origin' }, landing: { default: 'pr', mergeMethod: 'merge' } }) })
    await assert.rejects(() => ctx.tower.plan({ missions: [{ title: 'omitted landing', scope: ['src/**'] }] }), /forge\.provider|branch-only/i)
    await assert.rejects(() => ctx.tower.plan({ missions: [{ title: 'explicit pr', scope: ['src/**'], landing: 'pr' }] }), /forge\.provider|branch-only/i)
    assert.equal(readState(ctx.tower).missions.length, 0, 'no mission is written on refused PR planning')
    assert.equal(readState(ctx.tower).forgeIntent ?? null, null)
    // Explicit branch remains usable with provider none.
    const planned = await ctx.tower.plan({ missions: [{ title: 'branch only', scope: ['src/**'], landing: 'branch' }] })
    assert.equal(planned.missions[0].landing, 'branch')
  }
  // Missing credential/auth: capability probe reports unauthenticated.
  {
    const ctx = await makeRepo(t, { beforeOpen: (fake) => { fake.hooks.capabilitiesError = new ForgeError('unauthenticated', 'no GitHub credential resolved and gh CLI is not authenticated') } })
    await assert.rejects(() => ctx.tower.plan({ missions: [{ title: 'needs auth', scope: ['src/**'], landing: 'pr' }] }), /unauthenticated|credential|gh auth login/i)
    assert.equal(readState(ctx.tower).missions.length, 0)
  }
  // review.mode off cannot satisfy PR mode's required Tower review gate.
  {
    const ctx = await makeRepo(t, { config: BASE_CONFIG({ review: { mode: 'off' } }) })
    await assert.rejects(() => ctx.tower.plan({ missions: [{ title: 'no review', scope: ['src/**'], landing: 'pr' }] }), /review\.mode is off|Tower review gate/i)
    assert.equal(readState(ctx.tower).missions.length, 0)
    await ctx.tower.plan({ missions: [{ title: 'branch unaffected', scope: ['src/**'] }] })
    assert.equal(readState(ctx.tower).missions.length, 1)
  }
  // reviewPolicy none exemption cannot bypass PR review.
  {
    const ctx = await makeRepo(t)
    await assert.rejects(() => ctx.tower.plan({ missions: [{ title: 'exempt', scope: ['src/**'], landing: 'pr', reviewPolicy: 'none', reviewExemptionReason: 'too small' }] }), /reviewPolicy "none"|review gate/i)
  }
  // Survey owns no branch and may not select landing.
  {
    const ctx = await makeRepo(t)
    await assert.rejects(() => ctx.tower.plan({ missions: [{ title: 'survey', kind: 'survey', landing: 'pr' }] }), /cannot select a landing mode/i)
  }
})

test('landing defaults from repo config at plan time and is editable only before progress', async (t) => {
  const ctx = await makeRepo(t, { config: BASE_CONFIG({ landing: { default: 'pr', mergeMethod: 'merge' } }) })
  const planned = await ctx.tower.plan({
    missions: [
      { title: 'default pr', scope: ['src/a/**'] },
      { title: 'explicit branch', scope: ['src/b/**'], landing: 'branch' },
      { title: 'explicit pr', scope: ['src/c/**'], landing: 'pr' },
    ],
  })
  assert.deepEqual(planned.missions.map((m) => [m.id, m.landing]), [['M1', 'pr'], ['M2', 'branch'], ['M3', 'pr']])
  // Planned mission may switch explicitly while not in progress.
  const switched = await ctx.tower.mission({ id: 'M1', landing: 'branch' })
  assert.equal(switched.mission.landing, 'branch')
  assert.ok(switched.mission.notes !== undefined || switched.revision > planned.revision)
  const back = await ctx.tower.mission({ id: 'M1', landing: 'pr' })
  assert.equal(back.mission.landing, 'pr')
  // Once in progress, landing is immutable.
  await ctx.tower.mission({ id: 'M1', status: 'active' })
  await assert.rejects(() => ctx.tower.mission({ id: 'M1', landing: 'branch' }), /not in progress|in progress|landing/i)
  assert.equal(readState(ctx.tower).missions.find((m) => m.id === 'M1').landing, 'pr')
  // A completed mission is never editable for landing; a recorded PR identity locks it too.
  const completed = await ctx.tower.mission({ id: 'M2', status: 'active' })
  assert.equal(completed.mission.status, 'active')
  await assert.rejects(() => ctx.tower.mission({ id: 'M2', landing: 'pr' }), /not in progress|in progress|landing/i)
  // Explicitly switching to the same mode is refused rather than silently counted as a change.
  await assert.rejects(() => ctx.tower.mission({ id: 'M3', landing: 'pr' }), /already uses landing mode pr/i)
})

test('landing.open pushes to the fake remote, creates exactly one PR idempotently under retry and concurrency, and emits pr-opened once', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  const baseBranch = readState(ctx.tower).base
  const remoteBefore = git(ctx.bare, ['for-each-ref', '--format=%(refname)', 'refs/heads'])
  assert.ok(!remoteBefore.includes(`refs/heads/${mission.branch}`), 'branch is not on remote before landing.open')
  ctx.fake.hooks.findByHeadTransientFailures = 1 // transient unreachable read is retried within the same call
  const first = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.opened, true)
  assert.equal(first.pr.provider, 'github')
  assert.equal(first.pr.repo, 'acme/demo')
  assert.equal(first.pr.number, 1)
  assert.equal(first.pr.url, 'https://github.com/acme/demo/pull/1')
  assert.equal(first.pr.headSha, mission.tip)
  assert.equal(first.pr.baseRef, baseBranch)
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), mission.tip, 'remote branch was pushed to the bare fake remote')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
  // Second call with the same tip: recorded identity is returned without pushing, creating or writing again.
  const stateBeforeNoop = fs.readFileSync(ctx.tower.paths.state, 'utf8')
  const readinessBefore = ctx.fake.callsOf('readiness').length
  const second = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(second.ok, true)
  assert.equal(second.alreadyOpened, true)
  assert.equal(second.opened, false)
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
  assert.equal(ctx.fake.callsOf('readiness').length - readinessBefore, 1, 'already-opened path only observes provider readiness')
  assert.equal(fs.readFileSync(ctx.tower.paths.state, 'utf8'), stateBeforeNoop, 'equal remote head is an idempotent no-op with no state write')
  const state = readState(ctx.tower)
  assert.equal(readState(ctx.tower).forgeIntent ?? null, null)
  assert.ok(state.forgeSeq >= 1)
  const bound = state.missions.find((m) => m.id === 'M1')
  assert.deepEqual(
    { provider: bound.pr.provider, repo: bound.pr.repo, number: bound.pr.number, url: bound.pr.url, headSha: bound.pr.headSha, baseRef: bound.pr.baseRef },
    { provider: 'github', repo: 'acme/demo', number: 1, url: 'https://github.com/acme/demo/pull/1', headSha: mission.tip, baseRef: baseBranch },
  )
  const openedEvents = eventsOfType(state, 'tower.mission.pr-opened')
  assert.equal(openedEvents.length, 1, 'one explicit pr-opened event')
  assert.equal(openedEvents[0].recipient, 'tower')
  assert.equal(openedEvents[0].recipientAgentId, 'agent-tower')
  const notices = state.messages.filter((m) => m.eventId === openedEvents[0].id)
  assert.equal(notices.length, 1, 'one durable notice paired with the event')
  assert.equal(notices[0].to, 'tower')
  assert.match(notices[0].body, /PR #1|acme\/demo|pull\/1/)
  // Status is a pure read: no provider call, structured identity/head/checks/origin.
  const callsForStatus = ctx.fake.calls.length
  const status = await prStatus(ctx.tower, { missionId: 'M1' })
  assert.equal(ctx.fake.calls.length, callsForStatus)
  assert.equal(status.landing, 'pr')
  assert.equal(status.pr.number, 1)
  assert.equal(status.headSha, mission.tip)
  assert.equal(status.landingOrigin, null)
  assert.equal(status.intent, null)
  assert.equal(status.checks.state, 'passing')
})

test('concurrent landing.open attempts and an unknown create outcome still produce exactly one PR and one pr-opened notice', async (t) => {
  {
    const ctx = await makeRepo(t)
    await readyMission(t, ctx)
    const [a, b] = await Promise.all([openPullRequest(ctx.tower, { missionId: 'M1' }), openPullRequest(ctx.tower, { missionId: 'M1' })])
    assert.equal(a.ok, true, JSON.stringify(a))
    assert.equal(b.ok, true, JSON.stringify(b))
    assert.equal([a, b].filter((entry) => entry.opened === true).length, 1)
    assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
    const state = readState(ctx.tower)
    assert.equal(state.missions[0].pr.number, 1)
    assert.equal(eventsOfType(state, 'tower.mission.pr-opened').length, 1)
  }
  {
    const ctx = await makeRepo(t)
    const mission = await readyMission(t, ctx)
    // Provider stores the PR then the response is lost (network reset): unknown outcome.
    ctx.fake.hooks.createError = new ForgeError('unreachable', 'connection reset while awaiting create response', { retryable: true })
    ctx.fake.hooks.createErrorAfterStore = true
    const unknown = await openPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.blockers[0].code, 'unreachable')
    assert.match(unknown.blockers[0].remedy, /reconcil|retry|network/i)
    let state = readState(ctx.tower)
    assert.equal(state.forgeIntent.op, 'open')
    assert.equal(state.forgeIntent.localTip, mission.tip)
    assert.equal(state.forgeIntent.repo, 'acme/demo')
    assert.equal(state.missions[0].pr ?? null, null)
    assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
    // Retry reconciles with findByHead first and binds the existing PR; no second create.
    const reconciled = await openPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
    assert.equal(reconciled.reconciled, true)
    assert.equal(reconciled.pr.number, 1)
    assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
    state = readState(ctx.tower)
    assert.equal(state.forgeIntent ?? null, null)
    assert.equal(eventsOfType(state, 'tower.mission.pr-opened').length, 1)
  }
})

test('PR mode requires a clean Tower review bound to the PR head even when review.mode is optional, and preserves tip-moved semantics', async (t) => {
  const ctx = await makeRepo(t, { config: BASE_CONFIG({ review: { mode: 'optional' } }) })
  const mission = await readyMission(t, ctx, { review: false })
  const opened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(opened.ok, true)
  const refused = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(refused.ok, false)
  assert.ok(refused.blockers.some((b) => b.code === 'no-review'), JSON.stringify(refused.blockers))
  assert.equal(ctx.fake.callsOf('merge').length, 0, 'the gate refuses before any provider merge call')
  assert.equal(readState(ctx.tower).missions[0].status, 'completed')
  // Clean review at the current tip passes the review gate.
  await ctx.tower.submitReview({
    missionId: 'M1', agentId: 'reviewer-forge', status: 'clean', merge: 'merge', findings: [],
    decision: 'clean at tip', actor: { name: 'tower', role: 'tower' }, breakGlassReason: 'PR gate fixture',
  })
  // Local branch moves after review; PR provider head stays at the old reviewed tip.
  fs.writeFileSync(path.join(mission.wt, 'src', 'M1.txt'), 'M1 work changed\n')
  git(mission.wt, ['add', '-A'])
  git(mission.wt, ['commit', '-m', 'M1: unreviewed follow-up'])
  const moved = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(moved.ok, false)
  assert.ok(moved.blockers.some((b) => b.code === 'tip-moved'), `existing tip-moved semantics preserved: ${JSON.stringify(moved.blockers)}`)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  assert.equal(readState(ctx.tower).missions[0].status, 'completed')
})

for (const method of ['merge', 'squash', 'rebase']) {
  test(`PR landing maps merge method ${method}: shared gate, head-SHA guard, provider landed commit reconciliation, no double merge`, async (t) => {
    const ctx = await makeRepo(t, { config: BASE_CONFIG({ landing: { default: 'branch', mergeMethod: method } }) })
    const mission = await readyMission(t, ctx)
    const opened = await openPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(opened.ok, true, JSON.stringify(opened))
    const result = method === 'merge'
      ? await ctx.tower.merge({ missionId: 'M1' }) // mission.merge routes PR-mode missions to the forge path
      : await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.merged, true)
    assert.equal(result.landingOrigin, 'pr-tower')
    const expectedLanded = fakeSha(`merged:${mission.tip}:${method}`)
    assert.equal(result.mergedCommit, expectedLanded)
    assert.notEqual(result.mergedCommit, mission.tip, 'squash/rebase/merge all record the provider landed commit')
    assert.deepEqual(ctx.fake.callsOf('merge').map((call) => ({ method: call.method, headSha: call.headSha })), [{ method, headSha: mission.tip }])
    const state = readState(ctx.tower)
    const merged = state.missions.find((m) => m.id === 'M1')
    assert.equal(merged.status, 'merged')
    assert.equal(merged.mergedCommit, expectedLanded)
    assert.equal(merged.landingOrigin, 'pr-tower')
    assert.equal(merged.pr.state, 'merged')
    assert.equal(merged.pr.mergedCommit, expectedLanded)
    assert.equal(merged.pr.mergedBy, 'tower-bot')
    assert.ok(merged.notes.some((note) => note.includes(`PR #1`) && note.includes('pr-tower')))
    assert.equal(state.forgeIntent ?? null, null)
    assert.equal(state.mergeIntent ?? null, null)
    assert.equal(eventsOfType(state, 'tower.mission.pr-merged').length, 1)
    assert.equal(eventsOfType(state, 'tower.mission.pr-merged')[0].landingOrigin, 'pr-tower')
    assert.equal(eventsOfType(state, 'mission.merged').length, 1)
    assert.equal(eventsOfType(state, 'tower.mission.pr-merged')[0].mergeMethod, method)
    // Second call: already merged, no second provider merge, no extra notice.
    const again = await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(again.ok, true)
    assert.equal(again.alreadyMerged, true)
    assert.equal(again.mergedCommit, expectedLanded)
    assert.equal(again.landingOrigin, 'pr-tower')
    assert.equal(ctx.fake.callsOf('merge').length, 1, 'never double-merged')
    const after = readState(ctx.tower)
    assert.equal(eventsOfType(after, 'tower.mission.pr-merged').length, 1)
    assert.equal(eventsOfType(after, 'mission.merged').length, 1)
    // landing.status reports identity/head/checks/origin.
    const status = await prStatus(ctx.tower, { missionId: 'M1' })
    assert.equal(status.landingOrigin, 'pr-tower')
    assert.equal(status.pr.state, 'merged')
    assert.equal(status.checks.state, 'passing')
  })
}

test('a late review hold landing between gate evaluation and merge-intent CAS refuses retryable stale-base without calling provider.merge; a fresh evaluation then merges normally', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  const opened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const before = readState(ctx.tower)
  const originalEvaluateGate = ctx.tower.evaluateGate.bind(ctx.tower)
  let injected = false
  let lateReview = null
  let lateRevision = null
  let originalGateBlockers = null
  // Deterministic race hook: the gate passes on the old revision, and a late
  // clean/hold verdict is committed to state before mergePrLocked enters its
  // write-ahead intent CAS. No timers or sleeps are involved.
  ctx.tower.evaluateGate = async (input) => {
    const gate = await originalEvaluateGate(input)
    if (!injected && input?.action === 'merge' && input?.remote === true) {
      injected = true
      originalGateBlockers = [...(gate?.blockers ?? [])]
      lateReview = await ctx.tower.submitReview({
        missionId: 'M1',
        agentId: 'reviewer-late-hold',
        status: 'clean',
        merge: 'hold',
        findings: [],
        decision: 'late P1 hold landed after the merge gate was evaluated',
        actor: { name: 'tower', role: 'tower' },
        breakGlassReason: 'deterministic race regression fixture',
      })
      lateRevision = readState(ctx.tower).revision
    }
    return gate
  }
  assert.equal(injected, false, 'the hook is armed before the first merge call')
  const first = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(injected, true, 'the merge path evaluated the gate before attempting the intent CAS')
  assert.deepEqual(originalGateBlockers, [], 'the gate passed on the pre-mutation state')
  assert.equal(lateReview.missionStatus, 'completed', 'a clean/hold verdict leaves the mission completed but blocks approval')
  assert.equal(lateRevision, before.revision + 1, 'the late verdict advanced the state revision')
  assert.equal(first.ok, false, `stale gate must not merge: ${JSON.stringify(first)}`)
  const staleBase = first.blockers.find((blocker) => blocker.code === 'stale-base')
  assert.ok(staleBase, `expected stale-base refusal, got ${JSON.stringify(first.blockers)}`)
  assert.equal(staleBase.retryable, true)
  assert.match(staleBase.detail, new RegExp(`gate revision ${before.revision}`))
  assert.match(staleBase.detail, new RegExp(`current revision ${lateRevision}`))
  assert.deepEqual(staleBase.details, { expectedRevision: before.revision, actualRevision: lateRevision, retryable: true })
  assert.equal(ctx.fake.callsOf('merge').length, 0, 'provider.merge was never called with the stale gate')
  const afterRefusal = readState(ctx.tower)
  assert.equal(afterRefusal.revision, lateRevision, 'the stale-base refusal itself wrote no state')
  assert.equal(afterRefusal.forgeIntent ?? null, null, 'no merge intent was recorded')
  assert.equal(afterRefusal.mergeIntent ?? null, null, 'no local merge intent was recorded')
  let persisted = afterRefusal.missions.find((entry) => entry.id === 'M1')
  assert.equal(persisted.status, 'completed')
  assert.equal(persisted.mergedCommit ?? null, null, 'no merge commit was fabricated')
  assert.equal(persisted.landingOrigin ?? null, null)
  assert.equal(persisted.pr.state, 'open')
  assert.equal(persisted.pr.headSha, mission.tip)
  assert.equal(persisted.pr.stale ?? null, null)
  assert.equal(eventsOfType(afterRefusal, 'tower.mission.pr-merged').length, 0)
  assert.equal(eventsOfType(afterRefusal, 'mission.merged').length, 0)
  assert.equal(afterRefusal.reviews.at(-1).mergeVerdict, 'hold')

  // A fresh call re-reads state and re-evaluates the full gate: the late hold
  // is now a normal review refusal, not a stale-base race, and still never merges.
  const held = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(held.ok, false, JSON.stringify(held))
  assert.ok(held.blockers.some((blocker) => blocker.code === 'review-hold'), `expected fresh review-hold gate, got ${JSON.stringify(held.blockers)}`)
  assert.ok(!held.blockers.some((blocker) => blocker.code === 'stale-base'))
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  assert.equal(readState(ctx.tower).revision, lateRevision)
  assert.equal(readState(ctx.tower).forgeIntent ?? null, null)

  // Resolve the late hold with a newer clean/merge verdict at the same tip.
  await ctx.tower.submitReview({
    missionId: 'M1',
    agentId: 'reviewer-fresh-merge',
    status: 'clean',
    merge: 'merge',
    findings: [],
    decision: 'fresh clean/merge review after the late hold',
    actor: { name: 'tower', role: 'tower' },
    breakGlassReason: 'deterministic race regression fixture',
  })
  const fresh = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(fresh.ok, true, JSON.stringify(fresh))
  assert.equal(fresh.merged, true)
  assert.equal(fresh.landingOrigin, 'pr-tower')
  assert.equal(fresh.mergedCommit, fakeSha(`merged:${mission.tip}:merge`))
  assert.deepEqual(ctx.fake.callsOf('merge').map((call) => ({ method: call.method, headSha: call.headSha })), [{ method: 'merge', headSha: mission.tip }])
  const finalState = readState(ctx.tower)
  persisted = finalState.missions.find((entry) => entry.id === 'M1')
  assert.equal(persisted.status, 'merged')
  assert.equal(persisted.mergedCommit, fresh.mergedCommit)
  assert.equal(persisted.pr.state, 'merged')
  assert.equal(persisted.landingOrigin, 'pr-tower')
  assert.equal(finalState.forgeIntent ?? null, null)
  assert.equal(eventsOfType(finalState, 'tower.mission.pr-merged').length, 1)
  assert.equal(eventsOfType(finalState, 'mission.merged').length, 1)
})

test('a moved provider head blocks with stale-head naming both SHAs, emits pr-stale once, and never merges', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  const opened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(opened.ok, true)
  const movedHead = fakeSha('external push to PR branch')
  ctx.fake.setReadiness({ repo: 'acme/demo', number: 1, patch: { headSha: movedHead } })
  const refused = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(refused.ok, false)
  const stale = refused.blockers.find((b) => b.code === 'stale-head')
  assert.ok(stale, JSON.stringify(refused.blockers))
  assert.equal(stale.class, 'stale-head')
  assert.equal(stale.details.acceptedSha, mission.tip)
  assert.equal(stale.details.landedSha, movedHead)
  assert.ok(stale.detail.includes(mission.tip), 'detail names the accepted SHA')
  assert.ok(stale.detail.includes(movedHead), 'detail names the landed/provider SHA')
  assert.match(stale.remedy, /review|head/i)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  let state = readState(ctx.tower)
  const blocked = state.missions.find((m) => m.id === 'M1')
  assert.equal(blocked.status, 'completed')
  assert.deepEqual({ acceptedSha: blocked.pr.stale.acceptedSha, landedSha: blocked.pr.stale.landedSha }, { acceptedSha: mission.tip, landedSha: movedHead })
  assert.equal(eventsOfType(state, 'tower.mission.pr-stale').length, 1)
  const staleEvent = eventsOfType(state, 'tower.mission.pr-stale')[0]
  assert.equal(staleEvent.acceptedSha, mission.tip)
  assert.equal(staleEvent.landedSha, movedHead)
  // Repeated refusal does not append a second notice for the same pair.
  const again = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(again.ok, false)
  assert.ok(again.blockers.some((b) => b.code === 'stale-head'))
  state = readState(ctx.tower)
  assert.equal(eventsOfType(state, 'tower.mission.pr-stale').length, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
})

test('external/human merge reconciles to merged with pr-external origin, clears intents and never double-merges', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
  // Simulate a stale local merge intent record that reconciliation must clear too.
  await ctx.tower.withStateLock(async (_paths, held) => {
    const state = await ctx.tower.load()
    state.mergeIntent = { missionId: 'M1', baseTip: mission.tip, branchTip: mission.tip }
    state.revision += 1
    await ctx.tower.writeState(state, held)
  })
  const externalCommit = fakeSha('human merged via GitHub UI')
  ctx.fake.externalMerge({ repo: 'acme/demo', number: 1, commit: externalCommit, by: 'alice-human' })
  const synced = await refreshPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(synced.ok, true, JSON.stringify(synced))
  assert.equal(synced.merged, true)
  assert.equal(synced.reconciled, true)
  assert.equal(synced.mergedCommit, externalCommit)
  assert.equal(synced.landingOrigin, 'pr-external')
  assert.equal(synced.pr.state, 'merged')
  assert.equal(synced.pr.mergedBy, 'alice-human')
  let state = readState(ctx.tower)
  const merged = state.missions.find((m) => m.id === 'M1')
  assert.equal(merged.status, 'merged')
  assert.equal(merged.mergedCommit, externalCommit)
  assert.equal(merged.landingOrigin, 'pr-external')
  assert.equal(merged.pr.mergedCommit, externalCommit)
  assert.equal(state.forgeIntent ?? null, null)
  assert.equal(state.mergeIntent ?? null, null)
  assert.equal(eventsOfType(state, 'tower.mission.pr-merged').length, 1)
  assert.equal(eventsOfType(state, 'tower.mission.pr-merged')[0].landingOrigin, 'pr-external')
  assert.equal(eventsOfType(state, 'mission.merged').length, 1, JSON.stringify(state.events.map((event) => [event.type, event.key])))
  assert.equal(ctx.fake.callsOf('merge').length, 0, 'external landing was never merged by Tower')
  // Refresh again and call merge: already merged, no new events, no provider merge.
  const syncedAgain = await refreshPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(syncedAgain.ok, true)
  assert.equal(syncedAgain.alreadyMerged, true)
  const mergeAgain = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(mergeAgain.ok, true)
  assert.equal(mergeAgain.alreadyMerged, true)
  assert.equal(mergeAgain.mergedCommit, externalCommit)
  assert.equal(mergeAgain.landingOrigin, 'pr-external')
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  state = readState(ctx.tower)
  assert.equal(eventsOfType(state, 'tower.mission.pr-merged').length, 1)
  assert.equal(eventsOfType(state, 'mission.merged').length, 1)
  // Activity records landing origin and reconciled provider commit.
  assert.match(readActivity(ctx.tower), new RegExp(`${externalCommit.slice(0, 12)}.*pr-external|pr-external.*${externalCommit.slice(0, 12)}`, 's'))
  // A later local commit never gets pushed through landing.open for an already-merged PR.
  fs.writeFileSync(path.join(mission.wt, 'src', 'M1.txt'), 'post-merge local commit\n')
  git(mission.wt, ['add', '-A'])
  git(mission.wt, ['commit', '-m', 'post-merge local commit that must not be pushed'])
  const postTip = git(mission.wt, ['rev-parse', 'HEAD'])
  assert.notEqual(postTip, mission.tip)
  const reopened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(reopened.ok, true)
  assert.equal(reopened.alreadyOpened, true)
  assert.equal(reopened.pr.state, 'merged')
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), mission.tip, 'merged PR: no push happened')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
})

test('closed-unmerged PR reconciles without marking merged or falling back, emits pr-closed once and blocks explicitly', async (t) => {
  const ctx = await makeRepo(t)
  const closedMission = await readyMission(t, ctx)
  assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
  ctx.fake.externalClose({ repo: 'acme/demo', number: 1 })
  const synced = await refreshPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(synced.ok, false)
  assert.equal(synced.closed, true)
  assert.equal(synced.blockers[0].code, 'pr-closed')
  let state = readState(ctx.tower)
  let mission = state.missions.find((m) => m.id === 'M1')
  assert.equal(mission.status, 'completed', 'closed unmerged PR never fabricates a merged mission')
  assert.equal(mission.pr.state, 'closed')
  assert.equal(mission.mergedCommit ?? null, null)
  assert.equal(mission.landingOrigin ?? null, null)
  assert.equal(state.forgeIntent ?? null, null)
  assert.equal(eventsOfType(state, 'tower.mission.pr-closed').length, 1)
  const again = await refreshPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(again.ok, false)
  assert.equal(again.blockers[0].code, 'pr-closed')
  const merge = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(merge.ok, false)
  assert.ok(merge.blockers.some((b) => b.code === 'pr-closed'), JSON.stringify(merge.blockers))
  state = readState(ctx.tower)
  assert.equal(eventsOfType(state, 'tower.mission.pr-closed').length, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 0, 'closed PR is never merged or double-merged')
  // A new local commit is not pushed for a closed PR either.
  fs.writeFileSync(path.join(closedMission.wt, 'src', 'M1.txt'), 'post-close local commit\n')
  git(closedMission.wt, ['add', '-A'])
  git(closedMission.wt, ['commit', '-m', 'post-close local commit that must not be pushed'])
  const reopened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(reopened.ok, false)
  assert.equal(reopened.blockers[0].code, 'pr-closed')
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${closedMission.branch}`]), closedMission.tip, 'closed PR: no push happened')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  assert.equal(eventsOfType(readState(ctx.tower), 'tower.mission.pr-closed').length, 1)
})

test('unknown merge outcome retains the write-ahead intent and reconciles to pr-tower without resubmitting or double-merging', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
  ctx.fake.hooks.mergeError = new ForgeError('unreachable', 'socket hang up after provider accepted the merge', { retryable: true })
  ctx.fake.hooks.mergeErrorAfterApply = true
  const unknown = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(unknown.ok, false)
  assert.equal(unknown.blockers[0].code, 'unreachable')
  assert.equal(unknown.blockers[0].retryable, true)
  assert.match(unknown.blockers[0].remedy, /reconcil|resubmit|unknown/i)
  let state = readState(ctx.tower)
  assert.equal(state.missions[0].status, 'completed')
  assert.equal(state.forgeIntent.op, 'merge')
  assert.equal(state.forgeIntent.missionId, 'M1')
  assert.equal(state.forgeIntent.expectedHeadSha, mission.tip)
  assert.equal(state.forgeIntent.method, 'merge')
  assert.equal(state.forgeIntent.prNumber, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 1)
  // Next call reconciles with the provider: merged -> records landed commit and clears intent; no second merge call.
  const reconciled = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(reconciled.ok, true, JSON.stringify(reconciled))
  assert.equal(reconciled.merged, true)
  assert.equal(reconciled.reconciled, true)
  assert.equal(reconciled.landingOrigin, 'pr-tower')
  assert.equal(reconciled.mergedCommit, fakeSha(`merged:${mission.tip}:merge`))
  assert.equal(ctx.fake.callsOf('merge').length, 1, 'unknown outcome was reconciled, not resubmitted')
  state = readState(ctx.tower)
  assert.equal(state.forgeIntent ?? null, null)
  assert.equal(state.missions[0].status, 'merged')
  assert.equal(state.missions[0].landingOrigin, 'pr-tower')
  assert.equal(eventsOfType(state, 'tower.mission.pr-merged').length, 1)
  assert.equal(eventsOfType(state, 'mission.merged').length, 1)
})

test('protected checks, branch-protection errors, method-not-allowed, unauthenticated and unreachable are classified with remedies', async (t) => {
  // Required checks / branch protection readiness.
  {
    const ctx = await makeRepo(t)
    await readyMission(t, ctx)
    assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
    ctx.fake.setReadiness({
      repo: 'acme/demo', number: 1,
      patch: {
        mergeReady: false, mergeable: true, mergeableState: 'blocked',
        protectedReason: 'required status check build is failing',
        checks: { total: 3, passing: 1, failing: 1, pending: 1, state: 'failing' },
      },
    })
    const blocked = await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(blocked.ok, false)
    const b = blocked.blockers.find((entry) => entry.code === 'protected')
    assert.ok(b, JSON.stringify(blocked.blockers))
    assert.equal(b.class, 'protected')
    assert.match(b.detail, /required status check build is failing|checks: 1 failing/)
    assert.match(b.remedy, /protection|checks|reviews/i)
    assert.equal(b.details.checks.failing, 1)
    assert.equal(ctx.fake.callsOf('merge').length, 0)
    let state = readState(ctx.tower)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(state.missions[0].pr.checks.state, 'failing')
    assert.equal(state.forgeIntent ?? null, null)
    // Provider-side 403 branch protection on the merge call: definitive, intent cleared, no merge recorded.
    ctx.fake.setReadiness({ repo: 'acme/demo', number: 1, patch: { mergeReady: true, mergeableState: 'clean', protectedReason: null, checks: { total: 3, passing: 3, failing: 0, pending: 0, state: 'passing' } } })
    ctx.fake.hooks.mergeError = new ForgeError('protected', 'Repository rule violations found: required status check "ci" is expected.', { status: 403 })
    const refused = await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(refused.ok, false)
    assert.ok(refused.blockers.some((entry) => entry.code === 'protected' && /required status check/.test(entry.detail)))
    state = readState(ctx.tower)
    assert.equal(state.forgeIntent ?? null, null)
    assert.equal(state.missions[0].status, 'completed')
    assert.equal(ctx.fake.callsOf('merge').length, 1)
    assert.equal(ctx.fake.get({ repo: 'acme/demo', number: 1 }).state, 'open')
  }
  // method-not-allowed from readiness capability list (configured rebase, provider only merge/squash).
  {
    const ctx = await makeRepo(t, { config: BASE_CONFIG({ landing: { default: 'branch', mergeMethod: 'rebase' } }), fakeOptions: { mergeMethods: ['merge', 'squash'] } })
    await readyMission(t, ctx)
    assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
    const refused = await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(refused.ok, false)
    const b = refused.blockers.find((entry) => entry.code === 'method-not-allowed')
    assert.ok(b, JSON.stringify(refused.blockers))
    assert.equal(b.class, 'method-not-allowed')
    assert.match(b.detail, /rebase/)
    assert.match(b.remedy, /merge method|mergeMethod|supported/i)
    assert.deepEqual(b.details.availableMethods, ['merge', 'squash'])
    assert.equal(ctx.fake.callsOf('merge').length, 0)
  }
  // unauthenticated readiness failure.
  {
    const ctx = await makeRepo(t)
    await readyMission(t, ctx)
    assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
    const secret = 'ghp_1234567890abcdefghijklmnopqrstuvwxyz'
    ctx.fake.hooks.readinessErrors.push(new ForgeError('unauthenticated', `Bad credentials ${secret}`))
    const refused = await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(refused.ok, false)
    const b = refused.blockers[0]
    assert.equal(b.code, 'unauthenticated')
    assert.equal(b.class, 'unauthenticated')
    assert.match(b.remedy, /credential seam|gh auth login/i)
    assert.ok(!JSON.stringify(refused).includes(secret), 'token-shaped secrets never reach blockers or errors')
    assert.ok(!readActivity(ctx.tower).includes(secret))
    assert.equal(ctx.fake.callsOf('merge').length, 0)
  }
  // unreachable after bounded read retries: closed failure with remedy; no merge call.
  {
    const ctx = await makeRepo(t)
    await readyMission(t, ctx)
    assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
    ctx.fake.hooks.readinessErrors.push(
      new ForgeError('unreachable', 'fetch failed: ECONNREFUSED', { retryable: true }),
      new ForgeError('unreachable', 'fetch failed: ECONNREFUSED', { retryable: true }),
      new ForgeError('unreachable', 'fetch failed: ECONNREFUSED', { retryable: true }),
    )
    const beforeCalls = ctx.fake.callsOf('readiness').length
    const refused = await landPullRequest(ctx.tower, { missionId: 'M1' })
    assert.equal(refused.ok, false)
    const b = refused.blockers[0]
    assert.equal(b.code, 'unreachable')
    assert.equal(b.class, 'unreachable')
    assert.equal(b.retryable, true)
    assert.match(b.remedy, /network|reconcil|retry/i)
    assert.equal(ctx.fake.callsOf('readiness').length - beforeCalls, 3, 'transient read class retried with bounded attempts')
    assert.equal(ctx.fake.callsOf('merge').length, 0)
    assert.equal(readState(ctx.tower).missions[0].status, 'completed')
  }
})

test('tokens never enter blockers, state or activity and redaction strips token shapes and URL userinfo', async (t) => {
  const token = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const text = redactForgeSecrets(`Authorization: Bearer ${token} failed for https://x-access-token:${token}@github.com/acme/demo.git token=${token}`, [token])
  assert.ok(!text.includes(token))
  assert.match(text, /\[REDACTED\]/)
  const ctx = await makeRepo(t, {
    beforeOpen: (fake) => { fake.hooks.capabilitiesError = new ForgeError('unauthenticated', `Bad credentials for ${token} https://user:${token}@github.com/acme/demo.git`) },
  })
  const planned = await ctx.tower.plan({ missions: [{ title: 'secret redaction', scope: ['src/**'], landing: 'pr' }] }).catch((error) => ({ error }))
  assert.ok(planned.error, 'unauthenticated capability probe refuses planning')
  assert.ok(!String(planned.error.message).includes(token), 'error message is redacted')
  assert.ok(!readActivity(ctx.tower).includes(token))
  assert.ok(!fs.readFileSync(ctx.tower.paths.state, 'utf8').includes(token))
})

test('landing.open fast-forwards an already-open PR to a new tip without recreating it; gate still requires a clean review at B before landing', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  const opened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  assert.equal(opened.pr.number, 1)
  const tipA = mission.tip
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), tipA)
  const revisionAfterOpen = readState(ctx.tower).revision
  // Worker answers review with a new commit B on the mission branch.
  const tipB = commitFollowUp(mission.wt, 'M1.txt', 'M1 work B\n', 'M1: follow-up B')
  assert.notEqual(tipB, tipA)
  const refreshed = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed))
  assert.equal(refreshed.opened, false, 'no new PR is created')
  assert.equal(refreshed.alreadyOpened, true)
  assert.equal(refreshed.refreshed, true)
  assert.equal(refreshed.pushed, true)
  assert.equal(refreshed.previousHeadSha, tipA)
  assert.equal(refreshed.headSha, tipB)
  assert.equal(refreshed.pr.number, 1, 'same PR identity/number is kept')
  assert.equal(refreshed.pr.url, 'https://github.com/acme/demo/pull/1')
  assert.deepEqual({ acceptedSha: refreshed.stale.acceptedSha, landedSha: refreshed.stale.landedSha }, { acceptedSha: tipA, landedSha: tipB })
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), tipB, 'remote branch was fast-forwarded to B with a non-force push')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1, 'PR was not recreated')
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  let state = readState(ctx.tower)
  let bound = state.missions.find((m) => m.id === 'M1')
  assert.equal(bound.pr.number, 1)
  assert.equal(bound.pr.headSha, tipB, 'provider observation is reconciled into state at B')
  assert.equal(bound.pr.stale.acceptedSha, tipA)
  assert.equal(bound.pr.stale.landedSha, tipB)
  assert.equal(state.forgeIntent ?? null, null)
  assert.ok(state.revision > revisionAfterOpen)
  assert.equal(eventsOfType(state, 'tower.mission.pr-opened').length, 1, 'pr-opened is not emitted again')
  assert.equal(state.messages.filter((message) => message.eventType === 'tower.mission.pr-opened').length, 1)
  assert.equal(eventsOfType(state, 'tower.mission.pr-stale').length, 1, 'new unreviewed B is recorded stale against accepted A')
  // Repeated open at the same tip B is an idempotent no-op (no push, no state write, no new event).
  const rawBefore = fs.readFileSync(ctx.tower.paths.state, 'utf8')
  const again = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(again.ok, true)
  assert.equal(again.alreadyOpened, true)
  assert.equal(again.opened, false)
  assert.equal(fs.readFileSync(ctx.tower.paths.state, 'utf8'), rawBefore)
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), tipB)
  assert.equal(eventsOfType(readState(ctx.tower), 'tower.mission.pr-stale').length, 1)
  // Before review B the merge gate refuses: reviewed/accepted A != new tip B and B is unreviewed.
  const tooEarly = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(tooEarly.ok, false)
  assert.ok(tooEarly.blockers.some((b) => b.code === 'stale-head' && b.details.acceptedSha === tipA && b.details.landedSha === tipB), JSON.stringify(tooEarly.blockers))
  assert.ok(tooEarly.blockers.some((b) => b.code === 'tip-moved'), `existing local review drift blocker remains: ${JSON.stringify(tooEarly.blockers)}`)
  assert.equal(ctx.fake.callsOf('merge').length, 0, 'unreviewed B never reaches provider.merge')
  assert.equal(readState(ctx.tower).missions[0].status, 'completed')
  // Clean review at B binds acceptance to B; landing then merges with expectedHeadSha === B.
  await ctx.tower.submitReview({
    missionId: 'M1', agentId: 'reviewer-forge', status: 'clean', merge: 'merge', findings: [], decision: 'clean at B',
    actor: { name: 'tower', role: 'tower' }, breakGlassReason: 'PR refresh fixture',
  })
  const landed = await landPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(landed.ok, true, JSON.stringify(landed))
  assert.equal(landed.merged, true)
  assert.equal(landed.landingOrigin, 'pr-tower')
  assert.equal(landed.mergedCommit, fakeSha(`merged:${tipB}:merge`))
  assert.deepEqual(ctx.fake.callsOf('merge').map((call) => ({ method: call.method, headSha: call.headSha })), [{ method: 'merge', headSha: tipB }], 'provider merge is guarded by expectedHeadSha B')
  state = readState(ctx.tower)
  bound = state.missions.find((m) => m.id === 'M1')
  assert.equal(bound.status, 'merged')
  assert.equal(bound.mergedCommit, fakeSha(`merged:${tipB}:merge`))
  assert.equal(bound.landingOrigin, 'pr-tower')
  assert.equal(bound.pr.headSha, tipB)
  assert.equal(bound.pr.stale ?? null, null, 'clean review at B clears stale')
  assert.equal(bound.pr.number, 1)
  assert.equal(eventsOfType(state, 'tower.mission.pr-opened').length, 1)
  assert.equal(eventsOfType(state, 'tower.mission.pr-merged').length, 1)
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
})

test('landing.open refuses an already-open PR whose remote head ref is missing with retryable stale-head and leaves state, activity and remote untouched', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  const opened = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(opened.ok, true, JSON.stringify(opened))
  const tipA = mission.tip
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), tipA)
  // Delete the remote branch ref while the PR identity remains recorded open.
  git(ctx.repo, ['push', ctx.bare, `:refs/heads/${mission.branch}`])
  assert.equal(git(ctx.repo, ['ls-remote', '--heads', ctx.bare, mission.branch]), '', 'the bare remote head ref is absent before landing.open')
  const stateBefore = fs.readFileSync(ctx.tower.paths.state, 'utf8')
  const activityBefore = readActivity(ctx.tower)
  const revisionBefore = readState(ctx.tower).revision
  const readinessBefore = ctx.fake.callsOf('readiness').length
  let ancestorProbes = 0
  const originalIsAncestor = ctx.tower.isAncestor.bind(ctx.tower)
  ctx.tower.isAncestor = async (...args) => {
    ancestorProbes += 1
    return originalIsAncestor(...args)
  }
  const refused = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(refused.ok, false, JSON.stringify(refused))
  assert.equal(refused.blockers.length, 1, JSON.stringify(refused.blockers))
  const stale = refused.blockers[0]
  assert.equal(stale.code, 'stale-head')
  assert.equal(stale.class, 'stale-head')
  assert.equal(stale.retryable, true, 'missing remote state is a retryable stale-head refusal')
  assert.equal(stale.details.retryable, true)
  assert.equal(stale.details.remoteSha, null, 'missing remote head stays null in details')
  assert.equal(stale.details.landedSha, null)
  assert.equal(stale.details.localTip, tipA, 'local mission tip is named without inventing a remote SHA')
  assert.equal(stale.details.acceptedSha, tipA)
  assert.ok(stale.detail.includes(tipA), 'blocker names the full local tip SHA')
  assert.match(stale.detail, /remote branch is missing/i)
  assert.ok(typeof stale.remedy === 'string' && stale.remedy.length > 0)
  assert.equal(ancestorProbes, 0, 'the ancestor probe runs only when a non-null remote head exists')
  assert.equal(ctx.fake.callsOf('readiness').length, readinessBefore + 1, 'only the initial observation classified the open PR; no post-push provider refresh happened')
  assert.equal(git(ctx.repo, ['ls-remote', '--heads', ctx.bare, mission.branch]), '', 'the missing bare remote ref is still absent and was not recreated by a push')
  assert.equal(git(ctx.bare, ['for-each-ref', '--format=%(refname)', 'refs/heads']), '', 'no branch ref exists on the bare remote')
  assert.equal(git(mission.wt, ['rev-parse', mission.branch]), tipA, 'local mission branch is untouched')
  assert.equal(fs.readFileSync(ctx.tower.paths.state, 'utf8'), stateBefore, 'state is untouched on refusal')
  assert.equal(readState(ctx.tower).revision, revisionBefore)
  assert.equal(readActivity(ctx.tower), activityBefore, 'activity is untouched on refusal')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1, 'no replacement PR was created')
  assert.equal(ctx.fake.callsOf('updateChangeRequest').length, 0)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
})

test('landing.open refuses a diverged remote head with stale-head naming both SHAs and leaves state, activity and remote untouched', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
  const tipB = commitFollowUp(mission.wt, 'M1.txt', 'local B\n', 'local B')
  const remoteC = pushOtherActorCommit(ctx, mission, 'diverged remote')
  assert.notEqual(remoteC, tipB)
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), remoteC, 'other actor advanced the remote')
  const stateBefore = fs.readFileSync(ctx.tower.paths.state, 'utf8')
  const activityBefore = readActivity(ctx.tower)
  const refused = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.equal(refused.ok, false)
  const stale = refused.blockers.find((blocker) => blocker.code === 'stale-head')
  assert.ok(stale, JSON.stringify(refused.blockers))
  assert.equal(stale.class, 'stale-head')
  assert.equal(stale.details.localTip, tipB)
  assert.equal(stale.details.remoteSha, remoteC)
  assert.equal(stale.details.acceptedSha, tipB)
  assert.equal(stale.details.landedSha, remoteC)
  assert.ok(stale.detail.includes(tipB), 'blocker names the full local tip SHA')
  assert.ok(stale.detail.includes(remoteC), 'blocker names the full remote head SHA')
  assert.match(stale.remedy, /reconcile|rebase|review/i)
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), remoteC, 'remote is never overwritten or force-pushed')
  assert.equal(fs.readFileSync(ctx.tower.paths.state, 'utf8'), stateBefore, 'state is untouched on refusal')
  assert.equal(readActivity(ctx.tower), activityBefore, 'activity is untouched on refusal')
  assert.equal(git(mission.wt, ['rev-parse', mission.branch]), tipB, 'local mission branch is untouched')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  assert.equal(eventsOfType(readState(ctx.tower), 'tower.mission.pr-opened').length, 1)
})

test('landing.open turns a race-rejected non-fast-forward push into stale-head naming both SHAs with state and remote untouched', async (t) => {
  const ctx = await makeRepo(t)
  const mission = await readyMission(t, ctx)
  assert.equal((await openPullRequest(ctx.tower, { missionId: 'M1' })).ok, true)
  const tipB = commitFollowUp(mission.wt, 'M1.txt', 'local B racing remote\n', 'local B race')
  let raceCommit = null
  const originalGit = ctx.tower.git.bind(ctx.tower)
  // Move the remote after Tower's ls-remote/ancestry check but before the non-force push executes.
  ctx.tower.git = async (cwd, args, options = {}) => {
    if (raceCommit === null && Array.isArray(args) && args[0] === 'push') {
      raceCommit = pushOtherActorCommit(ctx, mission, 'race winner')
    }
    return originalGit(cwd, args, options)
  }
  const stateBefore = fs.readFileSync(ctx.tower.paths.state, 'utf8')
  const activityBefore = readActivity(ctx.tower)
  const refused = await openPullRequest(ctx.tower, { missionId: 'M1' })
  assert.ok(raceCommit, 'test moved the remote during the push attempt')
  assert.equal(refused.ok, false, JSON.stringify(refused))
  const stale = refused.blockers.find((blocker) => blocker.code === 'stale-head')
  assert.ok(stale, JSON.stringify(refused.blockers))
  assert.equal(stale.class, 'stale-head')
  assert.equal(stale.details.localTip, tipB)
  assert.equal(stale.details.remoteSha, raceCommit)
  assert.equal(stale.details.landedSha, raceCommit)
  assert.ok(stale.detail.includes(tipB) && stale.detail.includes(raceCommit), 'both full SHAs are named after the rejected push')
  assert.equal(git(ctx.bare, ['rev-parse', `refs/heads/${mission.branch}`]), raceCommit, 'remote keeps the racing commit; the rejected push overwrote nothing')
  assert.equal(git(mission.wt, ['rev-parse', mission.branch]), tipB, 'local branch keeps B')
  assert.equal(fs.readFileSync(ctx.tower.paths.state, 'utf8'), stateBefore, 'state is untouched after the rejected push')
  assert.equal(readActivity(ctx.tower), activityBefore, 'activity is untouched after the rejected push')
  assert.equal(ctx.fake.callsOf('createChangeRequest').length, 1)
  assert.equal(ctx.fake.callsOf('merge').length, 0)
  assert.equal(eventsOfType(readState(ctx.tower), 'tower.mission.pr-opened').length, 1)
})

test('forge landing surface is only tower_script resource methods with the settled ACL, strict inputs and no default-async growth', () => {
  assert.deepEqual([...FACADE_DEFAULT_ASYNC_METHODS].sort(), ['mission.complete', 'mission.merge', 'test.run', 'verify.run'])
  assert.ok(FACADE_NAMESPACES.includes('landing'))
  for (const verb of ['status', 'open', 'sync', 'land']) {
    const row = FACADE_ACL[`landing.${verb}`]
    assert.ok(row, `ACL row landing.${verb}`)
    assert.equal(row.namespace, 'landing')
    assert.equal(row.verb, verb)
    assert.equal(row.asyncDefault, false)
  }
  assert.equal(FACADE_ACL['landing.status'].access, 'read')
  assert.deepEqual([...FACADE_ACL['landing.status'].roles].sort(), ['reviewer', 'survey', 'survey-sandbox', 'tower', 'worker'])
  for (const verb of ['open', 'sync', 'land']) {
    assert.deepEqual([...FACADE_ACL[`landing.${verb}`].roles], ['tower'])
    assert.equal(checkFacadeAccess(`landing.${verb}`, 'worker').code, 'not-authorized')
    assert.equal(checkFacadeAccess(`landing.${verb}`, 'tower').ok, true)
  }
  assert.equal(checkFacadeAccess('landing.status', 'worker').ok, true)
  assert.equal(checkFacadeAccess('landing.wait', 'tower').code, 'unknown-method')
  assert.ok(methodsForRole('worker').includes('landing.status'))
  assert.ok(!methodsForRole('worker').includes('landing.land'))
  // landing.* never accepts async or repoRoot; inputs are strict camelCase.
  assert.throws(() => validateFacadeInput('landing.land', { missionId: 'M1', async: true }), /unknown input key/)
  assert.throws(() => validateFacadeInput('landing.open', { missionId: 'M1', repo_root: 'x' }), /strict camelCase/)
  assert.deepEqual(toLegacyArgs('landing.open', validateFacadeInput('landing.open', { missionId: 'M1', title: 'T' })), { missionId: 'M1', title: 'T' })
  // mission.update accepts landing only with the enum; mission.updateMany items carry it through.
  assert.equal(validateFacadeInput('mission.update', { missionId: 'M1', landing: 'pr' }).landing, 'pr')
  assert.throws(() => validateFacadeInput('mission.update', { missionId: 'M1', landing: 'auto' }), /branch, pr/)
  assert.equal(toLegacyArgs('mission.update', validateFacadeInput('mission.update', { missionId: 'M1', landing: 'pr' })).landing, 'pr')
  const many = toLegacyArgs('mission.updateMany', validateFacadeInput('mission.updateMany', { missions: [{ missionId: 'M1', landing: 'branch' }] }))
  assert.equal(many.missions[0].landing, 'branch')
  // Prerequisites missing in app-level preflight never return ok silently.
  assert.equal(FACADE_ACL['landing.open'].fields.title.maxLength, 256)
})
