// #266 / ADR 0020 GitHub adapter tests: REST through the Host credential seam
// (fake fetch + fake credentials service), per-call token resolution, gh CLI
// fallback through a real fake executable, sanitized argv/log/errors, and an
// optional live smoke that is skipped unless explicitly enabled.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { removeTemp } from './helpers/cleanup.mjs'
import { createGitHubForge, runGhCommand } from '../adapters/forge-github.js'
import { ForgeError } from '../domain/forge/model.js'

const TOKEN = 'ghp_UnitTestToken0123456789abcdefghijklmnop'
const HEAD_A = 'a'.repeat(40)
const HEAD_B = 'b'.repeat(40)
const LANDED = 'c'.repeat(40)

function prJson(overrides = {}) {
  return {
    number: 1, html_url: 'https://github.com/acme/demo/pull/1', state: 'open', merged: false, draft: false,
    head: { sha: HEAD_A, ref: 'tower/m1' }, base: { sha: '0'.repeat(40), ref: 'main' },
    mergeable: true, mergeable_state: 'clean', merged_at: null, merge_commit_sha: null, merged_by: null,
    ...overrides,
  }
}

function jsonResponse(status, value, statusText = '') {
  return { ok: status >= 200 && status < 300, status, statusText, text: async () => (typeof value === 'string' ? value : JSON.stringify(value)) }
}

test('GitHub REST adapter resolves the token per call through the credential seam, normalizes PR/readiness/diff/file/merge/review, and never stores or leaks it', async () => {
  const requests = []
  const checks = []
  let tokenIndex = 0
  const resolveCalls = []
  const credentials = {
    async resolve(ref) {
      resolveCalls.push(ref)
      tokenIndex += 1
      return { value: tokenIndex % 2 === 1 ? TOKEN : `${TOKEN}-rotated` }
    },
    async describe(ref) { return { configured: true, source: 'fake-seam', ref } },
  }
  const fetchImpl = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null })
    checks.push({ authorization: init.headers.Authorization, tokenLength: init.headers.Authorization.length })
    const u = new URL(url)
    const p = u.pathname
    const m = init.method
    if (m === 'GET' && p === '/repos/acme/demo/pulls') return jsonResponse(200, [prJson()])
    if (m === 'GET' && p === '/repos/acme/demo/pulls/1' && init.headers.Accept === 'application/vnd.github.diff') return jsonResponse(200, 'diff --git a/x b/x\n')
    if (m === 'GET' && p === '/repos/acme/demo/pulls/1') return jsonResponse(200, prJson())
    if (m === 'GET' && p === `/repos/acme/demo/commits/${HEAD_A}/check-runs`) {
      return jsonResponse(200, { total_count: 3, check_runs: [
        { id: 1, status: 'completed', conclusion: 'success' },
        { id: 2, status: 'completed', conclusion: 'failure' },
        { id: 3, status: 'in_progress', conclusion: null },
      ] })
    }
    if (m === 'GET' && p === '/repos/acme/demo') return jsonResponse(200, { allow_merge_commit: true, allow_squash_merge: false, allow_rebase_merge: true })
    if (m === 'GET' && p === '/repos/acme/demo/pulls/1' && init.headers.Accept === 'application/vnd.github.diff') return jsonResponse(200, 'diff --git a/x b/x\n')
    if (m === 'GET' && p === '/repos/acme/demo/contents/src/a.txt') return jsonResponse(200, 'raw file text\n')
    if (m === 'POST' && p === '/repos/acme/demo/pulls') return jsonResponse(201, prJson({ number: 2, html_url: 'https://github.com/acme/demo/pull/2' }))
    if (m === 'PATCH' && p === '/repos/acme/demo/pulls/1') return jsonResponse(200, prJson({ state: 'closed' }))
    if (m === 'PUT' && p === '/repos/acme/demo/pulls/1/merge') return jsonResponse(200, { merged: true, sha: LANDED, message: 'Pull Request successfully merged' })
    if (m === 'POST' && p === '/repos/acme/demo/pulls/1/reviews') return jsonResponse(200, { id: 42, state: 'APPROVED', submitted_at: '2026-12-21T00:00:00Z', user: { login: 'octo' } })
    return jsonResponse(404, { message: `unrouted ${m} ${p}` })
  }
  const forge = createGitHubForge({ credentials, env: {}, fetchImpl, apiBase: 'https://api.github.test' })
  assert.equal(forge.provider, 'github')
  const caps = await forge.capabilities()
  assert.deepEqual(caps, { ok: true, provider: 'github', auth: 'rest', mergeMethods: null })
  assert.deepEqual(resolveCalls, ['GITHUB_TOKEN'], 'capability probe resolves the reference once, per call')
  const found = await forge.findByHead({ repo: 'acme/demo', headRef: 'tower/m1', baseRef: 'main' })
  assert.equal(found.number, 1)
  assert.equal(found.url, 'https://github.com/acme/demo/pull/1')
  assert.equal(found.headSha, HEAD_A)
  assert.equal(found.baseRef, 'main')
  assert.equal(found.state, 'open')
  assert.equal(resolveCalls.length, 2, 'each request resolves again; no cross-operation token cache')
  assert.ok(requests[0].url.includes('/repos/acme/demo/pulls?'))
  assert.ok(requests[0].url.includes(`head=${encodeURIComponent('acme:tower/m1')}`))
  assert.ok(requests[0].headers.Authorization.startsWith('Bearer ghp_'))
  assert.equal(requests.length, 1)
  await forge.getChangeRequest({ repo: 'acme/demo', number: 1 }) // next request resolves the rotated token
  assert.notEqual(requests[0].headers.Authorization, requests[1].headers.Authorization, 'rotated token is used on the next call')
  // Readiness: checks counts, merge methods from repo settings, protected reason names failing/pending counts.
  const readiness = await forge.readiness({ repo: 'acme/demo', number: 1 })
  assert.deepEqual(readiness.checks, { total: 3, passing: 1, failing: 1, pending: 1, state: 'failing' })
  assert.deepEqual(readiness.mergeMethods, ['merge', 'rebase'])
  assert.equal(readiness.mergeReady, true, 'unstable/clean GitHub mergeability drives mergeReady; required-check blockers arrive as mergeable_state=blocked')
  assert.equal(readiness.protectedReason, null)
  // Merge sends method + exact head SHA and returns the provider landed commit.
  const merged = await forge.merge({ repo: 'acme/demo', number: 1, method: 'squash', headSha: HEAD_A })
  assert.deepEqual({ merged: merged.merged, commit: merged.commit, method: merged.method, headSha: merged.headSha }, { merged: true, commit: LANDED, method: 'squash', headSha: HEAD_A })
  const mergeRequest = requests.find((r) => r.method === 'PUT')
  assert.deepEqual(mergeRequest.body, { merge_method: 'squash', sha: HEAD_A })
  // diff / fileText raw content.
  assert.match(await forge.diff({ repo: 'acme/demo', number: 1 }), /diff --git/)
  assert.equal(await forge.fileText({ repo: 'acme/demo', number: 1, path: 'src/a.txt' }), 'raw file text\n')
  const fileRequest = requests.find((r) => r.url.includes('/contents/src/a.txt'))
  assert.equal(fileRequest.headers.Accept, 'application/vnd.github.raw')
  // create / update / close / review submissions.
  const created = await forge.createChangeRequest({ repo: 'acme/demo', headRef: 'tower/m2', baseRef: 'main', title: 'T', body: 'B' })
  assert.equal(created.number, 2)
  assert.equal(created.url, 'https://github.com/acme/demo/pull/2')
  const createRequest = requests.find((r) => r.method === 'POST' && r.url.endsWith('/pulls'))
  assert.deepEqual(createRequest.body, { title: 'T', head: 'tower/m2', base: 'main', body: 'B' })
  const updated = await forge.updateChangeRequest({ repo: 'acme/demo', number: 1, title: 'New title' })
  assert.equal(updated.number, 1)
  const closed = await forge.closeChangeRequest({ repo: 'acme/demo', number: 1 })
  assert.equal(closed.state, 'closed')
  const review = await forge.submitReview({ repo: 'acme/demo', number: 1, event: 'APPROVE', body: 'ok', commitSha: HEAD_A })
  assert.deepEqual({ id: review.id, state: review.state, user: review.user }, { id: 42, state: 'APPROVED', user: 'octo' })
  const reviewRequest = requests.find((r) => r.url.endsWith('/reviews'))
  assert.deepEqual(reviewRequest.body, { event: 'APPROVE', body: 'ok', commit_id: HEAD_A })
  // The adapter object stores no token; nothing serializable contains it.
  assert.ok(!JSON.stringify(forge).includes(TOKEN))
  assert.ok(!JSON.stringify(caps).includes(TOKEN))
  assert.ok(!JSON.stringify(found).includes(TOKEN))
  assert.ok(!JSON.stringify(merged).includes(TOKEN))
  assert.ok(resolveCalls.every((ref) => ref === 'GITHUB_TOKEN'))
})

test('GitHub REST adapter classifies stale/method/protected/auth/unknown and collision errors, redacting tokens from messages', async () => {
  const token = TOKEN
  let mode = 'auth'
  const fetchImpl = async () => {
    if (mode === 'network') throw Object.assign(new TypeError('fetch failed'), { code: 'ECONNREFUSED' })
    if (mode === 'auth') return jsonResponse(401, { message: `Bad credentials ${token}` })
    if (mode === 'protected') return jsonResponse(403, { message: 'Protected branch update failed: required status check "ci" is expected' })
    if (mode === 'method') return jsonResponse(405, { message: 'Rebase merging is not allowed for this repository' })
    if (mode === 'stale') return jsonResponse(409, { message: 'Head branch was modified. Review and try the merge again.' })
    if (mode === 'collision') return jsonResponse(422, { message: 'Validation Failed: A pull request for branch tower/m1 already exists' })
    return jsonResponse(500, { message: `server error ${token}` })
  }
  const forge = createGitHubForge({ credentials: { async resolve() { return { value: token } } }, env: {}, fetchImpl })
  const expected = { auth: 'unauthenticated', protected: 'protected', method: 'method-not-allowed', stale: 'stale-head', network: 'unreachable', server: 'unreachable' }
  for (const [nextMode, failureClass] of Object.entries(expected)) {
    mode = nextMode
    await assert.rejects(() => forge.findByHead({ repo: 'acme/demo', headRef: 'tower/m1', baseRef: 'main' }), (error) => {
      assert.ok(error instanceof ForgeError, nextMode)
      assert.equal(error.failureClass, failureClass, nextMode)
      assert.ok(error.remedy.length > 10)
      assert.ok(!error.message.includes(token) && !JSON.stringify(error.details).includes(token), `${nextMode} message/details never include token`)
      return true
    })
  }
  mode = 'network'
  await assert.rejects(() => forge.readiness({ repo: 'acme/demo', number: 1 }), (error) => error.failureClass === 'unreachable' && error.retryable === true)
  mode = 'collision'
  await assert.rejects(() => forge.createChangeRequest({ repo: 'acme/demo', headRef: 'tower/m1', baseRef: 'main', title: 'x' }), (error) => error.marker === 'already-exists' && error.failureClass === 'protected')
  // Malformed provider data fails closed instead of persisting an invalid identity.
  const malformed = createGitHubForge({ credentials: null, env: { GITHUB_TOKEN: token }, fetchImpl: async () => jsonResponse(200, { number: 1, html_url: 'https://evil.example/acme/demo/pull/1', head: { sha: HEAD_A, ref: 'x' }, base: { ref: 'main' }, state: 'open' }) })
  await assert.rejects(() => malformed.getChangeRequest({ repo: 'acme/demo', number: 1 }), (error) => error.failureClass === 'unreachable' && /malformed|invalid identity/.test(error.message))
  // Environment fallback is used only when no Host credential service is mounted.
  assert.equal(await malformed.capabilities().then((caps) => caps.auth), 'rest')
})

test('real gh CLI fallback through a fake executable: own auth, REST-equivalent output, argv/stdout/stderr sanitization', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-forge-gh-'))
  t.after(() => removeTemp(root))
  const logFile = path.join(root, 'gh-argv.log')
  const script = path.join(root, 'fake-gh.mjs')
  fs.writeFileSync(script, [
    "import fs from 'node:fs'",
    "const args = process.argv.slice(2)",
    "let stdin = ''",
    "if (args.includes('--input')) stdin = fs.readFileSync(0, 'utf8')",
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args, stdin }) + '\\n')`,
    "const mode = process.env.FAKE_GH_MODE || 'ok'",
    "if (args[0] === 'auth' && args[1] === 'status') {",
    "  if (mode === 'auth-fail') { process.stderr.write('You are not logged into any GitHub hosts. Run gh auth login\\n'); process.exit(1) }",
    "  process.stdout.write('github.com\\n  Logged in to github.com account fake-user\\n'); process.exit(0)",
    "}",
    "if (mode === 'http-401') { process.stderr.write('gh: Bad credentials (HTTP 401) ' + process.env.FAKE_GH_TOKEN + '\\n'); process.exit(1) }",
    "const ai = args.indexOf('api')",
    "const method = args[ai + 2]",
    "const endpoint = args.slice(ai + 3).find((arg) => arg.startsWith('/'))",
    "const pr = { number: 1, html_url: 'https://github.com/acme/demo/pull/1', state: 'merged', merged: true, draft: false, head: { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', ref: 'tower/m1' }, base: { ref: 'main' }, merged_at: '2026-12-21T01:02:03Z', merge_commit_sha: 'cccccccccccccccccccccccccccccccccccccccc', merged_by: { login: 'alice' } }",
    "if (method === 'GET' && endpoint.startsWith('/repos/acme/demo/pulls?')) { process.stdout.write(JSON.stringify([pr])); process.exit(0) }",
    "if (method === 'GET' && endpoint === '/repos/acme/demo/pulls/1') { process.stdout.write(JSON.stringify(pr)); process.exit(0) }",
    "process.stderr.write('gh: unexpected api call ' + method + ' ' + endpoint + '\\n'); process.exit(1)",
  ].join('\n'))
  const ghPath = path.join(root, process.platform === 'win32' ? 'gh.cmd' : 'gh.sh')
  if (process.platform === 'win32') fs.writeFileSync(ghPath, `@echo off\r\nnode "${script}" %*\r\n`)
  else { fs.writeFileSync(ghPath, `#!/bin/sh\nexec node "${script}" "$@"\n`); fs.chmodSync(ghPath, 0o755) }
  const saved = { ...process.env }
  t.after(() => { for (const key of ['FAKE_GH_MODE', 'FAKE_GH_TOKEN']) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key] } })
  delete process.env.FAKE_GH_MODE
  delete process.env.FAKE_GH_TOKEN
  // No Host credential service and no env token: gh's own authenticated session is used.
  const forge = createGitHubForge({ credentials: null, env: {}, ghCommand: ghPath, timeoutMs: 15000 })
  assert.equal((await forge.capabilities()).auth, 'gh-cli')
  const found = await forge.findByHead({ repo: 'acme/demo', headRef: 'tower/m1', baseRef: 'main' })
  assert.equal(found.state, 'merged')
  assert.equal(found.mergedCommit, 'cccccccccccccccccccccccccccccccccccccccc')
  assert.equal(found.mergedBy, 'alice')
  assert.equal(new Date(found.mergedAt).toISOString(), '2026-12-21T01:02:03.000Z')
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  assert.equal(log[0].args[0], 'auth')
  assert.equal(log[1].args[0], 'api')
  assert.ok(log[1].args.includes('-X') && log[1].args.includes('GET'))
  assert.ok(log[1].args.some((arg) => arg.startsWith('/repos/acme/demo/pulls?')))
  const argvText = JSON.stringify(log)
  assert.ok(!argvText.includes(TOKEN), 'no token in argv/log')
  assert.ok(!argvText.includes('Authorization') && !argvText.includes('Bearer'), 'no auth header in argv/log')
  // Error classification + redaction through the real spawned fake binary.
  process.env.FAKE_GH_MODE = 'http-401'
  process.env.FAKE_GH_TOKEN = TOKEN
  await assert.rejects(() => forge.findByHead({ repo: 'acme/demo', headRef: 'tower/m1', baseRef: 'main' }), (error) => {
    assert.equal(error.failureClass, 'unauthenticated')
    assert.ok(!error.message.includes(TOKEN), 'token-shaped stderr text is redacted')
    assert.ok(!JSON.stringify(error.remedy).includes(TOKEN))
    return true
  })
  const errorLog = fs.readFileSync(logFile, 'utf8')
  assert.ok(!errorLog.includes(TOKEN), 'fake binary never received the token in argv/stdin')
  process.env.FAKE_GH_MODE = 'auth-fail'
  delete process.env.FAKE_GH_TOKEN
  await assert.rejects(() => forge.capabilities(), (error) => error.failureClass === 'unauthenticated' && /gh auth login|not logged in|no usable auth/i.test(error.message))
  // Missing binary is unauthenticated with a remedy, never a crash.
  const missing = createGitHubForge({ credentials: null, env: {}, ghCommand: path.join(root, 'does-not-exist-gh'), timeoutMs: 5000 })
  await assert.rejects(() => missing.capabilities(), (error) => error.failureClass === 'unauthenticated' && error.remedy.length > 10)
  // The default runner is the same boundary: a bad binary reports ENOENT cleanly.
  const direct = await runGhCommand(path.join(root, 'nope-gh-binary'), ['auth', 'status'], undefined, 2000)
  assert.equal(direct.ok, false)
  assert.equal(direct.code, 'ENOENT')
})

test('optional live GitHub smoke is gated by credentials and skipped cleanly when absent', { skip: process.env.TOWER_FORGE_LIVE !== '1' || !process.env.GITHUB_TOKEN ? 'live GitHub smoke skipped: set TOWER_FORGE_LIVE=1, GITHUB_TOKEN and TOWER_FORGE_LIVE_REPO=owner/repo to enable (read-only)' : false }, async () => {
  const repo = process.env.TOWER_FORGE_LIVE_REPO
  assert.ok(repo && /^[\w.-]+\/[\w.-]+$/.test(repo), 'TOWER_FORGE_LIVE_REPO=owner/repo is required for the live smoke')
  const forge = createGitHubForge({ credentials: null, env: process.env })
  const caps = await forge.capabilities()
  assert.equal(caps.ok, true)
  // Read-only provider call only: never opens or merges a PR from the smoke.
  const change = await forge.getChangeRequest({ repo, number: 1 }).catch((error) => {
    assert.ok(error instanceof ForgeError)
    return null
  })
  assert.ok(change === null || typeof change.number === 'number')
})
