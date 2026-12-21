// #266 / ADR 0020 pure domain tests: config defaults/validation, provider
// vocabulary, URL/branch/identity validation, failure classification, secret
// redaction, additive state validation, pure PR transforms, the explicit
// automatic PR event catalog/notices and doctor facts. No I/O or network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, resolveTowerConfig } from '../domain/config/schema.js'
import { configSurface } from '../domain/config/schema.js'
import {
  FORGE_FAILURE_REMEDIES,
  ForgeError,
  classifyForgeFailure,
  classifyGitHubHttp,
  forgeBlocker,
  forgeConfigOf,
  isValidBranchRef,
  isValidPullRequestUrl,
  isValidRemoteName,
  missionLandingMode,
  normalizeChecks,
  normalizeForgeObservation,
  parseForgeRemoteUrl,
  redactForgeSecrets,
  toForgeError,
} from '../domain/forge/model.js'
import {
  acceptedHeadOf,
  applyPrClosed,
  applyPrMerged,
  applyPrOpen,
  buildForgeIntent,
  buildPrRecord,
  forgeIntentProblem,
  forgeStateError,
  landingEditRefusal,
  markPrStale,
  pullRequestRecordProblem,
} from '../domain/forge/state.js'
import {
  AUTOMATIC_EVENT_CATALOG,
  AUTOMATIC_EVENT_SOURCES,
  AUTOMATIC_EVENT_TYPES,
  appendAutomaticEventInState,
  automaticEventLedgerError,
  automaticEventNotice,
} from '../domain/automatic-events.js'
import { prClosedEvent, prMergedEvent, prOpenedEvent, prStaleEvent } from '../domain/forge/events.js'
import { forgeDoctorFacts } from '../domain/forge/doctor.js'
import { stateShapeError } from '../domain/state/schema.js'

const SHA_A = 'a'.repeat(40)
const SHA_B = 'b'.repeat(40)
const SHA_C = 'c'.repeat(40)
const PR_ONE = { provider: 'github', repo: 'acme/demo', number: 1, url: 'https://github.com/acme/demo/pull/1', headSha: SHA_A, baseRef: 'main' }
const OBS_OPEN = {
  provider: 'github', repo: 'acme/demo', number: 1, url: PR_ONE.url, headSha: SHA_A, headRef: 'tower/m1', baseRef: 'main',
  state: 'open', merged: false, draft: false, mergeable: true, mergeableState: 'clean', mergeReady: true, protectedReason: null,
  checks: { total: 2, passing: 2, failing: 0, pending: 0, state: 'passing' }, mergeMethods: ['merge', 'squash', 'rebase'],
}

test('forge/landing config: off by default, four counted keys, strict raw enums, no credential or token keys', () => {
  const resolved = resolveTowerConfig({})
  assert.equal(resolved.forge.provider, 'none')
  assert.equal(resolved.forge.remote, 'origin')
  assert.equal(resolved.landing.default, 'branch')
  assert.equal(resolved.landing.mergeMethod, 'merge')
  assert.deepEqual(Object.keys(Config.dict.forge.dict), ['provider', 'remote'])
  assert.deepEqual(Object.keys(Config.dict.landing.dict), ['default', 'mergeMethod'])
  const surface = configSurface()
  for (const key of ['forge.provider', 'forge.remote', 'landing.default', 'landing.mergeMethod']) assert.ok(surface.keys.includes(key), key)
  for (const key of surface.keys) assert.ok(!/token|credential|secret/i.test(key), `no secret-bearing config key: ${key}`)
  // Strict raw validation: unknown enums/types and null are refused rather than defaulted.
  assert.throws(() => resolveTowerConfig({ forge: { provider: 'gitlab' } }), /forge\.provider must be one of/)
  assert.throws(() => resolveTowerConfig({ forge: { provider: null } }), /forge\.provider must be one of/)
  assert.throws(() => resolveTowerConfig({ forge: { remote: '--upload-pack=x' } }), /forge\.remote must be a valid git remote/)
  assert.throws(() => resolveTowerConfig({ forge: { remote: null } }), /forge\.remote must be a valid git remote/)
  assert.throws(() => resolveTowerConfig({ landing: { default: 'auto' } }), /landing\.default must be one of/)
  assert.throws(() => resolveTowerConfig({ landing: { default: null } }), /landing\.default must be one of/)
  assert.throws(() => resolveTowerConfig({ landing: { mergeMethod: 'fast-forward' } }), /landing\.mergeMethod must be one of/)
  assert.throws(() => resolveTowerConfig({ forge: { provider: 'none', token: 'x' } }), /forge\.token/)
  assert.throws(() => resolveTowerConfig({ landing: { tokens: {} } }), /landing\.tokens/)
  // Explicit configuration is reflected without adding credentials.
  const configured = resolveTowerConfig({ forge: { provider: 'github', remote: 'upstream' }, landing: { default: 'pr', mergeMethod: 'squash' } })
  assert.deepEqual({ ...configured.forge, ...configured.landing }, { provider: 'github', remote: 'upstream', default: 'pr', mergeMethod: 'squash' })
  assert.equal(forgeConfigOf({}).provider, 'none')
  assert.equal(forgeConfigOf(configured).mergeMethod, 'squash')
  assert.equal(missionLandingMode({}), 'branch')
  assert.equal(missionLandingMode({ landing: 'pr' }), 'pr')
})

test('remote, branch, PR URL and observation validation fail closed on unsafe or mismatched identities', () => {
  assert.deepEqual(parseForgeRemoteUrl('https://github.com/acme/demo.git'), { provider: 'github', owner: 'acme', repo: 'demo', slug: 'acme/demo' })
  assert.equal(parseForgeRemoteUrl('https://github.com/acme/demo/').slug, 'acme/demo')
  assert.equal(parseForgeRemoteUrl('git@github.com:acme/demo.git').slug, 'acme/demo')
  assert.equal(parseForgeRemoteUrl('ssh://git@github.com/acme/demo').slug, 'acme/demo')
  for (const bad of [
    'https://user:ghp_secret@github.com/acme/demo.git', 'http://github.com/acme/demo.git', 'https://gitlab.com/acme/demo.git',
    'https://github.com/acme/demo?x=1', 'https://github.com/acme/demo#x', 'https://github.com/acme/demo/tree/main',
    'https://github.com/-bad/demo.git', 'https://github.com/acme/..', 'C:/tmp/remote.git', '/tmp/remote.git', '', null,
    'https://github.com.evil.example/acme/demo.git', 'git@evil.example:acme/demo.git', 'ssh://root@github.com/acme/demo.git',
  ]) assert.equal(parseForgeRemoteUrl(bad), null, `rejects ${String(bad)}`)
  assert.equal(isValidBranchRef('tower/m1-feature'), true)
  for (const bad of ['', '../main', 'a..b', 'a//b', '/main', 'main/', 'main.lock', 'a/.b', '-force', 'a\\b', '@', 'a@{1}']) assert.equal(isValidBranchRef(bad), false, `rejects branch ${bad}`)
  assert.equal(isValidRemoteName('origin'), true)
  assert.equal(isValidRemoteName('upstream-1'), true)
  for (const bad of ['', '-origin', '--upload-pack=x', 'a b', 'a/b', 'a'.repeat(65), null]) assert.equal(isValidRemoteName(bad), false)
  assert.equal(isValidPullRequestUrl(PR_ONE.url, PR_ONE), true)
  assert.equal(isValidPullRequestUrl('https://github.com/acme/demo/pull/2', PR_ONE), false)
  assert.equal(isValidPullRequestUrl('https://user:pass@github.com/acme/demo/pull/1', PR_ONE), false)
  assert.equal(isValidPullRequestUrl('http://github.com/acme/demo/pull/1', PR_ONE), false)
  assert.equal(isValidPullRequestUrl('https://github.com/acme/other/pull/1', PR_ONE), false)
  assert.equal(isValidPullRequestUrl('javascript:alert(1)', PR_ONE), false)
  assert.equal(normalizeForgeObservation({ ...OBS_OPEN, url: 'https://evil.example/acme/demo/pull/1' }), null)
  assert.equal(normalizeForgeObservation({ ...OBS_OPEN, headSha: 'not-a-sha' }), null)
  assert.equal(normalizeForgeObservation({ ...OBS_OPEN, provider: 'none' }), null)
  assert.equal(normalizeForgeObservation({ ...OBS_OPEN, state: 'merged', merged: true, mergedCommit: 'short' }), null)
  const merged = normalizeForgeObservation({ ...OBS_OPEN, state: 'closed', merged: true, mergedCommit: SHA_C, mergedBy: 'alice' })
  assert.equal(merged.state, 'merged')
  assert.equal(merged.merged, true)
  assert.equal(merged.mergedCommit, SHA_C)
  assert.equal(merged.mergedBy, 'alice')
  assert.equal(normalizeForgeObservation({ ...OBS_OPEN, state: 'closed', merged: false }).state, 'closed')
  assert.equal(normalizeChecks({ total: 3, passing: 1, failing: 1, pending: 1 }).state, 'failing')
  assert.equal(normalizeChecks({ total: 2, passing: 1, failing: 0, pending: 1 }).state, 'pending')
  assert.equal(normalizeChecks({ total: 2, passing: 2, failing: 0, pending: 0 }).state, 'passing')
  assert.equal(normalizeChecks(undefined).state, 'none')
})

test('failure classifier maps GitHub/gh/network failures to the five classes with remedies and no token leakage', () => {
  const secret = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789'
  const cases = [
    [classifyGitHubHttp(401, 'Bad credentials', { secrets: [secret] }), 'unauthenticated'],
    [classifyGitHubHttp(403, 'Resource not accessible by integration', {}), 'unauthenticated'],
    [classifyGitHubHttp(403, 'Protected branch update failed: required status check "ci" is expected', {}), 'protected'],
    [classifyGitHubHttp(403, 'API rate limit exceeded', {}), 'unreachable'],
    [classifyGitHubHttp(405, 'Pull Request is not mergeable', {}), 'protected'],
    [classifyGitHubHttp(405, 'Rebase merging is not allowed for this repository', {}), 'method-not-allowed'],
    [classifyGitHubHttp(409, 'Head branch was modified. Review and try the merge again.', {}), 'stale-head'],
    [classifyGitHubHttp(422, 'Validation Failed: head sha does not match', {}), 'stale-head'],
    [classifyGitHubHttp(422, 'Validation Failed: branch protection requires reviews', {}), 'protected'],
    [classifyGitHubHttp(500, 'Internal Server Error', {}), 'unreachable'],
    [classifyGitHubHttp(429, 'Too Many Requests', {}), 'unreachable'],
    [classifyGitHubHttp(404, 'Not Found', {}), 'unreachable'],
    [classifyGitHubHttp(0, 'Get "https://api.github.com": dial tcp: lookup api.github.com: no such host', {}), 'unreachable'],
    [classifyGitHubHttp(0, 'To get started with GitHub CLI, please run:  gh auth login', {}), 'unauthenticated'],
    [toForgeError(new ForgeError('stale-head', `rejected Authorization: Bearer ${secret}`, {}), [secret]), 'stale-head'],
    [toForgeError(Object.assign(new Error('fetch failed: ECONNREFUSED'), { code: 'ECONNREFUSED' })), 'unreachable'],
    [toForgeError(Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' })), 'unauthenticated'],
  ]
  for (const [failure, expected] of cases) {
    assert.ok(failure instanceof ForgeError)
    assert.equal(failure.failureClass, expected, `${failure.message} -> ${expected}`)
    assert.equal(typeof failure.remedy, 'string')
    assert.ok(failure.remedy.length > 10)
    assert.ok(!String(failure.message).includes(secret), 'token never survives classification')
  }
  assert.equal(cases[3][0].retryable, true)
  assert.equal(cases[9][0].retryable, true)
  assert.equal(cases[5][0].retryable, false)
  const exists = classifyGitHubHttp(422, 'A pull request for branch tower/m1 already exists', {})
  assert.equal(exists.marker, 'already-exists')
  assert.equal(classifyForgeFailure('fatal: Authentication failed for https://github.com/acme/demo.git').failureClass, 'unauthenticated')
  assert.equal(classifyForgeFailure('fatal: unable to access https://github.com/acme/demo.git: Could not resolve host: github.com').failureClass, 'unreachable')
  assert.equal(classifyForgeFailure('error: failed to push some refs (non-fast-forward)').failureClass, 'stale-head')
  assert.equal(classifyForgeFailure('quiet unrelated prose'), null)
  const blocker = forgeBlocker(new ForgeError('unauthenticated', `Bad credentials ${secret} visited https://user:${secret}@github.com/acme/demo`, { details: { status: 401, token: secret } }), { details: { prNumber: 1 } })
  assert.equal(blocker.code, 'unauthenticated')
  assert.equal(blocker.class, 'unauthenticated')
  assert.equal(blocker.remedy, FORGE_FAILURE_REMEDIES.unauthenticated)
  assert.ok(blocker.detail.includes(blocker.remedy))
  assert.deepEqual({ status: blocker.details.status, prNumber: blocker.details.prNumber }, { status: 401, prNumber: 1 })
  assert.ok(!JSON.stringify(blocker).includes(secret))
  assert.ok(!redactForgeSecrets(`x ${secret}`, [secret]).includes(secret))
})

test('additive state validation accepts legacy documents and rejects malformed landing, PR identity and forge intent', () => {
  assert.equal(forgeStateError({ schemaVersion: 5, missions: [] }), null)
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'auto' }] }).includes('invalid landing mode'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'survey', landing: 'pr' }] }).includes('may not select a landing mode'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'branch', pr: PR_ONE }] }).includes('not in landing mode pr'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, url: 'https://evil.example/acme/demo/pull/1' } }] }).includes('url is invalid'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, number: 0 } }] }).includes('number is not a positive integer'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, repo: 'bad repo' } }] }).includes('repo is invalid'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, headRef: '../x' } }] }).includes('headRef is not a valid branch'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, token: 'ghp_x' } }] }).includes('unknown field token'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, state: 'merged', mergedCommit: null } }] }).includes('merged without a landed commit'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, stale: { acceptedSha: 'x', landedSha: SHA_B, at: 1 } } }] }).includes('stale record is invalid'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', status: 'completed', landing: 'pr', landingOrigin: 'pr-external', pr: { ...PR_ONE, state: 'open' } }] }).includes('landingOrigin'))
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', status: 'merged', landing: 'pr', landingOrigin: 'pr-external', mergedCommit: SHA_A, pr: { ...PR_ONE, state: 'merged', mergedCommit: SHA_A } }] }) === null)
  assert.ok(forgeStateError({ missions: [{ id: 'M1', kind: 'build', landing: 'pr', pr: { ...PR_ONE, state: 'open' } }], forgeSeq: 1, forgeIntent: { id: 'forge-1', op: 'open', missionId: 'M1', provider: 'github', repo: 'acme/demo', remote: 'origin', headRef: 'tower/m1', baseRef: 'main', localTip: SHA_A, startedAt: 1 } }) === null)
  assert.ok(forgeIntentProblem({ id: 'forge-0', op: 'open' }).includes('id is invalid'))
  assert.ok(forgeStateError({ forgeSeq: 0, forgeIntent: { id: 'forge-1', op: 'open', missionId: 'M1', provider: 'github', repo: 'acme/demo', remote: 'origin', headRef: 'tower/m1', baseRef: 'main', localTip: SHA_A, startedAt: 1 } }).includes('forgeSeq is below'))
  assert.ok(forgeIntentProblem({ id: 'forge-1', op: 'merge', missionId: 'M1', provider: 'github', repo: 'acme/demo', remote: 'origin', headRef: 'tower/m1', baseRef: 'main', localTip: SHA_A, startedAt: 1 }).includes('prNumber is required'))
  assert.ok(forgeIntentProblem({ id: 'forge-1', op: 'merge', missionId: 'M1', provider: 'github', repo: 'acme/demo', remote: 'origin', headRef: 'tower/m1', baseRef: 'main', localTip: SHA_A, expectedHeadSha: SHA_A, method: 'bogus', prNumber: 1, startedAt: 1 }).includes('method is invalid'))
  assert.equal(pullRequestRecordProblem({ ...PR_ONE, stale: null }), null)
  // stateShapeError surfaces the forge contract before the generic fallback.
  const issue = stateShapeError({ schemaVersion: 5, revision: 0, missions: [{ id: 'M1', kind: 'build', tasks: [], deps: [], landing: 'pr', pr: { ...PR_ONE, url: 'http://bad' } }] })
  assert.ok(issue && issue.includes('url is invalid'), String(issue))
})

test('pure PR transforms: open/stale/merged/closed, landing origin, single stale transition and editability', () => {
  const mission = { id: 'M1', kind: 'build', status: 'completed', landing: 'pr', tasks: [], deps: [], worktree: { branch: 'tower/m1' }, notes: [], blockers: [], updatedAt: 1 }
  const opened = applyPrOpen({ mission, observed: OBS_OPEN, now: 10, acceptedSha: SHA_A })
  assert.equal(opened.staleChanged, false)
  assert.equal(mission.pr.state, 'open')
  assert.equal(mission.pr.headSha, SHA_A)
  assert.equal(mission.pr.checks.state, 'passing')
  const moved = { ...OBS_OPEN, headSha: SHA_B }
  const stale = applyPrOpen({ mission, observed: moved, now: 20, acceptedSha: SHA_A })
  assert.equal(stale.staleChanged, true)
  assert.deepEqual({ acceptedSha: mission.pr.stale.acceptedSha, landedSha: mission.pr.stale.landedSha }, { acceptedSha: SHA_A, landedSha: SHA_B })
  assert.equal(applyPrOpen({ mission, observed: moved, now: 30, acceptedSha: SHA_A }).staleChanged, false, 'same accepted/landed pair emits once')
  assert.equal(applyPrOpen({ mission, observed: { ...moved, headSha: SHA_C }, now: 40, acceptedSha: SHA_A }).staleChanged, true, 'a new landed SHA is a new stale transition')
  const mergedExternal = applyPrMerged({ mission, observed: { ...OBS_OPEN, state: 'merged', merged: true, mergedCommit: SHA_C, mergedBy: 'alice' }, origin: 'pr-external', now: 50, note: 'external note' })
  assert.equal(mission.status, 'merged')
  assert.equal(mission.mergedCommit, SHA_C)
  assert.equal(mission.landingOrigin, 'pr-external')
  assert.equal(mission.pr.state, 'merged')
  assert.equal(mission.pr.stale, undefined)
  assert.equal(mergedExternal.events[0].type, 'merged')
  assert.equal(mergedExternal.events[0].commit, SHA_C)
  assert.ok(mission.notes.includes('external note'))
  // Already merged apply never rewrites the origin or duplicates the note.
  applyPrMerged({ mission, observed: { ...OBS_OPEN, state: 'merged', merged: true, mergedCommit: SHA_C }, origin: 'pr-tower', now: 60, note: 'external note' })
  assert.equal(mission.landingOrigin, 'pr-external')
  assert.equal(mission.notes.filter((n) => n === 'external note').length, 1)
  // Closed-unmerged never fabricates a merge.
  const closedMission = { id: 'M2', kind: 'build', status: 'completed', landing: 'pr', tasks: [], deps: [], notes: [] }
  applyPrOpen({ mission: closedMission, observed: OBS_OPEN, now: 10, acceptedSha: null })
  applyPrClosed({ mission: closedMission, observed: { ...OBS_OPEN, state: 'closed', merged: false }, now: 70 })
  assert.equal(closedMission.status, 'completed')
  assert.equal(closedMission.pr.state, 'closed')
  assert.equal(closedMission.mergedCommit, undefined)
  assert.equal(closedMission.landingOrigin, undefined)
  // Direct stale marker and buildPrRecord preserve identity and observed facts.
  const staleDirect = markPrStale({ mission: closedMission, observed: { ...OBS_OPEN, state: 'open' }, acceptedSha: SHA_A, landedSha: SHA_B, now: 80 })
  assert.equal(staleDirect.changed, true)
  assert.equal(closedMission.pr.headSha, SHA_B)
  assert.equal(staleDirect.stale.acceptedSha, SHA_A)
  assert.equal(buildPrRecord(null, OBS_OPEN, 5).createdAt, 5)
  // Editability matrix aligned with M326: only planned/paused/blocked and no recorded PR/intent.
  const planned = { id: 'M1', kind: 'build', status: 'planned', tasks: [], deps: [] }
  assert.equal(landingEditRefusal(planned, 'pr', {}), null)
  assert.equal(landingEditRefusal({ ...planned, status: 'paused' }, 'pr', {}), null)
  assert.equal(landingEditRefusal({ ...planned, status: 'blocked' }, 'pr', {}), null)
  for (const status of ['active', 'completed', 'merged', 'abandoned']) assert.equal(landingEditRefusal({ ...planned, status }, 'pr', {}).code, 'invalid-transition', status)
  assert.match(landingEditRefusal({ ...planned, landing: 'pr', status: 'active' }, 'branch', {}).message, /not in progress/)
  assert.match(landingEditRefusal({ ...planned, pr: PR_ONE, landing: 'pr' }, 'branch', {}).message, /locked/)
  assert.match(landingEditRefusal(planned, 'pr', { forgeIntent: { missionId: 'M1' } }).message, /locked/)
  assert.match(landingEditRefusal({ ...planned, kind: 'survey' }, 'pr', {}).message, /cannot select a landing mode/)
  assert.equal(landingEditRefusal(planned, 'auto', {}).code, 'invalid-argument')
  assert.equal(landingEditRefusal({ ...planned, landing: 'pr' }, 'pr', {}).code, 'invalid-argument')
  // Intent minting and acceptedHeadOf for reviews/acceptance.
  const intent = buildForgeIntent({ seq: 7, op: 'merge', missionId: 'M1', provider: 'github', repo: 'acme/demo', remote: 'origin', headRef: 'tower/m1', baseRef: 'main', localTip: SHA_A, expectedHeadSha: SHA_A, method: 'squash', prNumber: 1, now: 99 })
  assert.equal(intent.id, 'forge-7')
  assert.equal(intent.expectedHeadSha, SHA_A)
  assert.equal(intent.method, 'squash')
  assert.equal(forgeIntentProblem(intent), null)
  assert.equal(acceptedHeadOf({ reviews: [{ id: 'R1', missionId: 'M1', round: 1, seq: 1, status: 'clean', mergeVerdict: 'merge', reviewedCommit: SHA_B, branch: 'tower/m1' }] }, { kind: 'build', worktree: { branch: 'tower/m1' } }), SHA_B)
  assert.equal(acceptedHeadOf({}, { kind: 'artifact', acceptance: { tip: SHA_C } }), SHA_C)
})

test('automatic PR events are explicit finite catalog rows with tower routing, one notice per event and dedupe', () => {
  for (const type of ['tower.mission.pr-opened', 'tower.mission.pr-merged', 'tower.mission.pr-stale', 'tower.mission.pr-closed']) {
    assert.ok(AUTOMATIC_EVENT_TYPES.includes(type), type)
    assert.ok(AUTOMATIC_EVENT_SOURCES.forge.includes(type))
    assert.equal(AUTOMATIC_EVENT_CATALOG[type].source, 'forge')
    assert.match(AUTOMATIC_EVENT_CATALOG[type].relationship, /tower/)
  }
  // No generic/any-change PR stream.
  assert.equal(AUTOMATIC_EVENT_SOURCES.forge.length, 4)
  assert.equal(AUTOMATIC_EVENT_TYPES.filter((type) => type.startsWith('tower.mission.pr-')).length, 4)
  const state = { towerAgentId: 'tower-agent', messages: [], events: [], eventSeq: 0, messageSeq: 0 }
  const pr = { ...OBS_OPEN, state: 'open', createdAt: 1 }
  const opened = appendAutomaticEventInState(state, prOpenedEvent(state, pr, { missionId: 'M1' }), 100)
  assert.equal(opened.created, true)
  assert.equal(opened.event.type, 'tower.mission.pr-opened')
  assert.equal(opened.event.recipient, 'tower')
  assert.equal(opened.event.recipientAgentId, 'tower-agent')
  assert.equal(opened.event.prNumber, 1)
  assert.equal(opened.event.headSha, SHA_A)
  assert.equal(opened.notice.from, 'tower-events')
  assert.equal(opened.notice.to, 'tower')
  assert.equal(state.messages.length, 1)
  assert.equal(appendAutomaticEventInState(state, prOpenedEvent(state, pr, { missionId: 'M1' }), 101).created, false, 'duplicate pr-opened is a no-op')
  assert.equal(state.messages.length, 1)
  const mergedPr = { ...pr, state: 'merged', mergedCommit: SHA_C, mergedBy: 'alice' }
  const merged = appendAutomaticEventInState(state, prMergedEvent(state, mergedPr, { missionId: 'M1', landingOrigin: 'pr-external', mergedCommit: SHA_C }), 102)
  assert.equal(merged.created, true)
  assert.equal(merged.event.type, 'tower.mission.pr-merged')
  assert.equal(merged.event.landingOrigin, 'pr-external')
  assert.match(merged.notice.subject, /pr-external/)
  const staleDraft = prStaleEvent(state, pr, { missionId: 'M1', acceptedSha: SHA_A, landedSha: SHA_B })
  const stale = appendAutomaticEventInState(state, staleDraft, 103)
  assert.equal(stale.created, true)
  assert.equal(stale.event.acceptedSha, SHA_A)
  assert.equal(stale.event.landedSha, SHA_B)
  assert.ok(stale.event.key.includes(SHA_A) && stale.event.key.includes(SHA_B))
  assert.ok(stale.notice.body.includes(SHA_A) && stale.notice.body.includes(SHA_B), 'notice names both SHAs')
  assert.equal(appendAutomaticEventInState(state, prStaleEvent(state, pr, { missionId: 'M1', acceptedSha: SHA_A, landedSha: SHA_B }), 104).created, false)
  assert.equal(appendAutomaticEventInState(state, prStaleEvent(state, pr, { missionId: 'M1', acceptedSha: SHA_A, landedSha: SHA_C }), 105).created, true, 'a new landed SHA is a distinct stale event')
  const closedPr = { ...pr, state: 'closed' }
  const closed = appendAutomaticEventInState(state, prClosedEvent(state, closedPr, { missionId: 'M1' }), 106)
  assert.equal(closed.created, true)
  assert.equal(closed.event.type, 'tower.mission.pr-closed')
  assert.equal(appendAutomaticEventInState(state, prClosedEvent(state, closedPr, { missionId: 'M1' }), 107).created, false)
  assert.equal(state.messages.length, state.events.length, 'each event owns exactly one notice')
  assert.equal(automaticEventLedgerError(state), null)
  // Absent tower identity yields no descriptor; nothing invents a recipient.
  assert.equal(prOpenedEvent({}, pr, { missionId: 'M1' }), null)
  // Notice builders reject unknown event types (finite catalog).
  assert.throws(() => automaticEventNotice({ type: 'tower.mission.pr-reopened', recipient: 'tower', missionId: 'M1' }), /unknown automatic event type/)
})

test('doctor facts list unbound PRs, externally merged PRs and moved-head missions without touching the provider', () => {
  const mergedMission = { id: 'M2', kind: 'build', status: 'merged', landing: 'pr', landingOrigin: 'pr-external', mergedCommit: SHA_C, pr: { ...PR_ONE, number: 2, url: 'https://github.com/acme/demo/pull/2', state: 'merged', mergedCommit: SHA_C }, worktree: { branch: 'tower/m2' } }
  const staleMission = { id: 'M3', kind: 'build', status: 'completed', landing: 'pr', pr: { ...PR_ONE, number: 3, url: 'https://github.com/acme/demo/pull/3', stale: { acceptedSha: SHA_A, landedSha: SHA_B, at: 5 } }, worktree: { branch: 'tower/m3' } }
  const unbound = { id: 'M1', kind: 'build', status: 'completed', landing: 'pr', worktree: { branch: 'tower/m1' } }
  const state = { towerAgentId: 't', missions: [unbound, mergedMission, staleMission], events: [], messages: [] }
  const facts = forgeDoctorFacts(state, { forge: { provider: 'github', remote: 'origin' }, landing: { default: 'branch', mergeMethod: 'merge' } })
  assert.equal(facts.check.id, 'forge')
  assert.equal(facts.check.status, 'warn')
  assert.deepEqual(facts.report.unbound.map((e) => e.missionId), ['M1'])
  assert.deepEqual(facts.report.externallyMerged.map((e) => e.missionId), ['M2'])
  assert.deepEqual(facts.report.movedHead.map((e) => e.missionId), ['M3'])
  assert.match(facts.check.detail, /unbound PR-mode mission\(s\): M1/)
  assert.match(facts.check.detail, /pr-external: M2/)
  assert.match(facts.check.detail, /moved-head mission\(s\): M3/)
  assert.match(facts.check.action, /landing\.status|landing\.sync|landing\.open/)
  const quiet = forgeDoctorFacts({ missions: [], towerAgentId: 't' }, { forge: { provider: 'none' }, landing: { default: 'branch', mergeMethod: 'merge' } })
  assert.equal(quiet.check, null, 'branch-only default doctor output stays unchanged')
  assert.equal(quiet.report.active, false)
  const clean = forgeDoctorFacts({ missions: [{ id: 'M1', kind: 'build', status: 'completed', landing: 'pr', worktree: { branch: 'tower/m1' }, pr: { ...PR_ONE, state: 'open' } }] }, { forge: { provider: 'github' }, landing: { default: 'branch' } })
  assert.equal(clean.check.status, 'pass')
})
