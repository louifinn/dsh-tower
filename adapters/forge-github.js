// Tower-owned GitHub forge adapter (#266, ADR 0020).
//
// Provider REST through Node fetch when a token resolves, with a `gh api` CLI
// fallback that uses the gh CLI's own credential store. Tokens are resolved
// per call through the injected Host credential seam (`ctx.get('credentials')`)
// or, when no service is mounted, the configured GITHUB_TOKEN environment
// reference. A token never lives on the adapter object, in argv, in results,
// state, activity or error text: every failure passes through
// redactForgeSecrets/ForgeError before it escapes this module.
// @ts-check
import { spawn } from 'node:child_process'
import {
  ForgeError,
  classifyForgeFailure,
  classifyGitHubHttp,
  isFullSha,
  isValidBranchRef,
  isValidForgeRepo,
  normalizeForgeObservation,
  redactForgeSecrets,
  toForgeError,
} from '../domain/forge/model.js'

const JSON_ACCEPT = 'application/vnd.github+json'
const DEFAULT_API = 'https://api.github.com'
const DEFAULT_CREDENTIAL_REF = 'GITHUB_TOKEN'
const MERGE_METHODS = Object.freeze(['merge', 'squash', 'rebase'])
const REVIEW_EVENTS = Object.freeze(['APPROVE', 'COMMENT', 'REQUEST_CHANGES'])

/** @param {any} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param {string} repo */
function repoParts(repo) {
  if (!isValidForgeRepo(repo)) throw new ForgeError('unreachable', 'forge repository must be owner/repo')
  const [owner, name] = repo.split('/')
  return { owner, name }
}

/** @param {unknown} text @param {unknown} statusText @returns {string} */
function extractErrorMessage(text, statusText) {
  const raw = typeof text === 'string' ? text.trim() : ''
  if (raw.length > 0) {
    try {
      const parsed = JSON.parse(raw)
      if (isObject(parsed)) {
        const parts = []
        if (typeof parsed.message === 'string') parts.push(parsed.message)
        if (Array.isArray(parsed.errors)) {
          for (const entry of parsed.errors.slice(0, 5)) {
            if (typeof entry === 'string') parts.push(entry)
            else if (isObject(entry) && typeof entry.message === 'string') parts.push(entry.message)
            else if (isObject(entry) && typeof entry.code === 'string') parts.push(entry.code)
          }
        }
        if (parts.length > 0) return parts.join('; ').slice(0, 700)
      }
    } catch {
      // plain text (git/gh/diff/raw content)
    }
    return raw.slice(0, 700)
  }
  return typeof statusText === 'string' ? statusText.slice(0, 200) : ''
}

/**
 * Default gh runner. Uses spawn without writing anything to Tower logs; gh
 * receives endpoint/method args only, request bodies travel on stdin, and no
 * token ever enters argv or env.
 * @param {string} command
 * @param {string[]} args
 * @param {string | undefined} input
 * @param {number} timeoutMs
 * @returns {Promise<{ ok: boolean, status: number | null, stdout: string, stderr: string, code?: string | number | null }>}
 */
export function runGhCommand(command, args, input, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    const done = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    let child
    try {
      // Windows .cmd/.bat shims (the real gh shim or a fake test binary) need
      // cmd.exe; arguments are quoted for cmd and passed verbatim, never via
      // shell:true (which would let `&` in an API query split the command).
      if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)) {
        const quote = (arg) => (/^[A-Za-z0-9_./:\\=?&%#+,@-]+$/.test(arg) && !/[&|<>^()%!]/.test(arg) ? arg : `"${String(arg).replace(/"/g, '""')}"`)
        const line = `"${command}" ${args.map(quote).join(' ')}`
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
          windowsVerbatimArguments: true,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env },
        })
      } else {
        child = spawn(command, args, {
          shell: false,
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env },
        })
      }
    } catch (error) {
      done({ ok: false, status: null, stdout: '', stderr: '', code: /** @type {any} */ (error)?.code ?? 'ESPAWN' })
      return
    }
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* best effort */ }
      done({ ok: false, status: null, stdout, stderr, code: 'ETIMEDOUT' })
    }, Math.max(1000, timeoutMs))
    timer.unref?.()
    child.stdout?.on('data', (chunk) => { if (stdout.length < 2 * 1024 * 1024) stdout += String(chunk) })
    child.stderr?.on('data', (chunk) => { if (stderr.length < 128 * 1024) stderr += String(chunk) })
    child.on('error', (error) => {
      clearTimeout(timer)
      done({ ok: false, status: null, stdout, stderr, code: /** @type {any} */ (error)?.code ?? 'ESPAWN' })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const statusMatch = /(?:HTTP|status(?:\s+code)?)[^\d]{0,6}(\d{3})/i.exec(stderr) || /\((\d{3})\)/.exec(stderr)
      done({ ok: code === 0, status: code === 0 ? 200 : statusMatch ? Number(statusMatch[1]) : null, stdout, stderr, code })
    })
    if (input !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      child.stdin.end(String(input))
    } else if (child.stdin) {
      child.stdin.end()
    }
  })
}

/**
 * Build the GitHub forge port implementation.
 * @param {{
 *   credentials?: { resolve?: (ref: string) => Promise<{ value?: string } | undefined>, describe?: (ref: string) => any } | null,
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   runGh?: (args: string[], input?: string) => Promise<{ ok: boolean, status?: number | null, stdout?: string, stderr?: string, code?: string | number | null }>,
 *   ghCommand?: string,
 *   apiBase?: string,
 *   credentialRef?: string,
 *   timeoutMs?: number,
 * }} [options]
 */
export function createGitHubForge(options = {}) {
  const credentials = options.credentials ?? null
  const env = options.env ?? /** @type {Record<string, string | undefined>} */ (process.env)
  const fetchImpl = options.fetchImpl ?? /** @type {any} */ (globalThis.fetch)
  const credentialRef = options.credentialRef ?? DEFAULT_CREDENTIAL_REF
  const apiBase = String(options.apiBase ?? DEFAULT_API).replace(/\/+$/, '')
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Math.max(1000, Number(options.timeoutMs)) : 15000
  const ghCommand = options.ghCommand ?? 'gh'
  const runGh = typeof options.runGh === 'function'
    ? options.runGh
    : (args, input) => runGhCommand(ghCommand, args, input, timeoutMs)

  /**
   * Resolve the token for exactly one call. Never cached on the adapter.
   * @returns {Promise<string | null>}
   */
  async function resolveToken() {
    let token = null
    if (credentials && typeof credentials.resolve === 'function') {
      try {
        const resolved = await credentials.resolve(credentialRef)
        if (resolved && typeof resolved.value === 'string') token = resolved.value
      } catch (error) {
        const text = redactForgeSecrets(/** @type {any} */ (error)?.message ?? error)
        throw new ForgeError('unauthenticated', `the DSH credential service refused ${credentialRef}: ${text.slice(0, 200)}`)
      }
    }
    if ((token === null || token.trim().length === 0) && env && typeof env[credentialRef] === 'string') {
      token = env[credentialRef]
    }
    return typeof token === 'string' && token.trim().length > 0 ? token.trim() : null
  }

  /** @param {string} [token] */
  function classifyTransportFailure(error, token) {
    const code = String(/** @type {any} */ (error)?.code ?? '')
    const message = redactForgeSecrets(/** @type {any} */ (error)?.message ?? error, token ? [token] : [])
    if (code === 'ENOENT' || /gg?h.*(not found|enoent)/i.test(message)) {
      return new ForgeError('unauthenticated', 'no GitHub credential resolved and the gh CLI is unavailable', { details: { code: 'ENOENT' } })
    }
    const classified = classifyForgeFailure(message, { secrets: token ? [token] : [] })
    if (classified) return classified
    return toForgeError(error, token ? [token] : [])
  }

  async function probeTransport() {
    const token = await resolveToken()
    if (token) return 'rest'
    let result
    try {
      result = await runGh(['auth', 'status'], undefined)
    } catch (error) {
      throw classifyTransportFailure(error, undefined)
    }
    if (result && result.ok === true) return 'gh-cli'
    const text = redactForgeSecrets(`${result?.stderr ?? ''} ${result?.stdout ?? ''}`.trim())
    if (result?.code === 'ENOENT') {
      throw new ForgeError('unauthenticated', 'no GitHub credential resolved and the gh CLI binary is not installed')
    }
    const classified = classifyForgeFailure(text, {})
    if (classified && classified.failureClass === 'unauthenticated') return /** @type {never} */ (Promise.reject(classified))
    return /** @type {never} */ (Promise.reject(new ForgeError('unauthenticated', `no GitHub token resolved through ${credentialRef} and gh CLI has no usable auth: ${text.slice(0, 300) || 'gh auth status failed'}`)))
  }

  /**
   * @param {{ method: string, endpoint: string, body?: any, accept?: string, op: string }} request
   * @returns {Promise<{ text: string, json: any }>}
   */
  async function send(request) {
    const token = await resolveToken()
    if (token) {
      const headers = {
        Accept: request.accept ?? JSON_ACCEPT,
        Authorization: `Bearer ${token}`,
        'User-Agent': 'dsh-tower-forge',
        'X-GitHub-Api-Version': '2022-11-28',
      }
      if (request.body !== undefined) headers['Content-Type'] = 'application/json'
      let response
      try {
        response = await fetchImpl(`${apiBase}${request.endpoint}`, {
          method: request.method,
          headers,
          ...(request.body !== undefined ? { body: JSON.stringify(request.body) } : {}),
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeoutMs) : undefined,
        })
      } catch (error) {
        throw classifyTransportFailure(error, token)
      }
      let text = ''
      try {
        text = await response.text()
      } catch (error) {
        throw classifyTransportFailure(error, token)
      }
      if (!response.ok) {
        const message = extractErrorMessage(text, response.statusText)
        throw classifyGitHubHttp(response.status, redactForgeSecrets(message, [token]), { op: request.op, secrets: [token] })
      }
      return parseResponse(text, request)
    }
    const args = ['api', '-X', request.method]
    if (request.accept && request.accept !== JSON_ACCEPT) args.push('-H', `Accept: ${request.accept}`)
    args.push(request.endpoint)
    const input = request.body !== undefined ? JSON.stringify(request.body) : undefined
    if (input !== undefined) args.push('--input', '-')
    let result
    try {
      result = await runGh(args, input)
    } catch (error) {
      throw classifyTransportFailure(error, undefined)
    }
    if (!result || result.ok !== true) {
      if (result?.code === 'ENOENT') throw new ForgeError('unauthenticated', 'gh CLI binary is not available for the fallback transport')
      const stdout = typeof result?.stdout === 'string' ? result.stdout : ''
      const stderr = typeof result?.stderr === 'string' ? result.stderr : ''
      const message = extractErrorMessage(stdout || stderr, '')
      const status = Number.isInteger(result?.status) ? Number(result?.status) : 0
      throw classifyGitHubHttp(status, redactForgeSecrets(message || stderr, []), { op: request.op })
    }
    return parseResponse(typeof result.stdout === 'string' ? result.stdout : '', request)
  }

  /** @param {string} text @param {{ accept?: string }} request */
  function parseResponse(text, request) {
    if (request.accept && request.accept !== JSON_ACCEPT && request.accept !== 'application/vnd.github+json') {
      return { text, json: null }
    }
    if (text.trim().length === 0) return { text, json: null }
    try {
      return { text, json: JSON.parse(text) }
    } catch {
      throw new ForgeError('unreachable', 'GitHub returned a response that is not valid JSON', { retryable: false })
    }
  }

  /** @param {any} data @param {string} repo */
  function pullObservation(data, repo) {
    if (!isObject(data) || typeof data.number !== 'number') throw new ForgeError('unreachable', 'GitHub returned malformed pull-request data')
    const merged = data.merged === true
    const rawState = merged ? 'merged' : data.state === 'closed' ? 'closed' : 'open'
    const mergedAt = typeof data.merged_at === 'string' ? Date.parse(data.merged_at) : null
    const observation = normalizeForgeObservation({
      provider: 'github',
      repo,
      number: data.number,
      url: data.html_url,
      headSha: data.head?.sha,
      headRef: data.head?.ref,
      baseRef: data.base?.ref,
      state: rawState,
      merged,
      mergedCommit: merged ? (data.merge_commit_sha || data.head?.sha) : null,
      mergedAt: merged && Number.isFinite(mergedAt) ? mergedAt : null,
      mergedBy: merged && typeof data.merged_by?.login === 'string' ? data.merged_by.login : null,
      draft: data.draft === true,
      mergeable: typeof data.mergeable === 'boolean' ? data.mergeable : null,
      mergeableState: typeof data.mergeable_state === 'string' ? data.mergeable_state : null,
    }, { provider: 'github', repo, number: data.number })
    if (!observation) throw new ForgeError('unreachable', 'GitHub returned a change request with an invalid identity or URL')
    return observation
  }

  /** @param {string} repo @param {number} number */
  function validatePrRef(repo, number) {
    repoParts(repo)
    if (!Number.isInteger(number) || number <= 0) throw new ForgeError('unreachable', 'change-request number must be a positive integer')
  }

  const port = {
    provider: 'github',
    /** Local capability/auth probe; never returns or stores the secret. */
    async capabilities() {
      const auth = await probeTransport()
      return { ok: true, provider: 'github', auth, mergeMethods: null }
    },
    /** @param {{ repo: string, headRef: string, baseRef: string }} input */
    async findByHead({ repo, headRef, baseRef }) {
      const { owner } = repoParts(repo)
      if (!isValidBranchRef(headRef) || !isValidBranchRef(baseRef)) throw new ForgeError('unreachable', 'findByHead requires valid branch names')
      const query = `state=all&head=${encodeURIComponent(`${owner}:${headRef}`)}&base=${encodeURIComponent(baseRef)}&per_page=100`
      const { json } = await send({ method: 'GET', endpoint: `/repos/${repo}/pulls?${query}`, op: 'findByHead' })
      if (!Array.isArray(json)) throw new ForgeError('unreachable', 'GitHub returned malformed pull-request list data')
      const matching = json.filter((entry) => isObject(entry) && entry.head?.ref === headRef && entry.base?.ref === baseRef && typeof entry.number === 'number')
      if (matching.length === 0) return null
      const chosen = matching.find((entry) => entry.state === 'open' && entry.merged !== true) ?? matching[0]
      return pullObservation(chosen, repo)
    },
    /** @param {{ repo: string, number: number }} input */
    async getChangeRequest({ repo, number }) {
      validatePrRef(repo, number)
      const { json } = await send({ method: 'GET', endpoint: `/repos/${repo}/pulls/${number}`, op: 'getChangeRequest' })
      return pullObservation(json, repo)
    },
    /** Readiness/checks/merge methods probe for one PR. @param {{ repo: string, number: number }} input */
    async readiness({ repo, number }) {
      validatePrRef(repo, number)
      const { json: data } = await send({ method: 'GET', endpoint: `/repos/${repo}/pulls/${number}`, op: 'readiness' })
      const base = pullObservation(data, repo)
      const headSha = base.headSha
      let checks = { total: 0, passing: 0, failing: 0, pending: 0, state: 'none' }
      const checkResult = await send({ method: 'GET', endpoint: `/repos/${repo}/commits/${headSha}/check-runs?per_page=100`, op: 'checks' })
      const runs = Array.isArray(checkResult.json?.check_runs) ? checkResult.json.check_runs : []
      let passing = 0
      let failing = 0
      let pending = 0
      for (const run of runs) {
        if (!isObject(run)) continue
        if (run.status !== 'completed') { pending += 1; continue }
        if (['success', 'neutral', 'skipped'].includes(run.conclusion)) passing += 1
        else failing += 1
      }
      checks = { total: runs.length, passing, failing, pending, state: failing > 0 ? 'failing' : pending > 0 ? 'pending' : runs.length > 0 ? 'passing' : 'none' }
      let mergeMethods
      try {
        const repoResult = await send({ method: 'GET', endpoint: `/repos/${repo}`, op: 'capabilities' })
        const repoData = repoResult.json ?? {}
        mergeMethods = []
        if (repoData.allow_merge_commit !== false) mergeMethods.push('merge')
        if (repoData.allow_squash_merge !== false) mergeMethods.push('squash')
        if (repoData.allow_rebase_merge !== false) mergeMethods.push('rebase')
      } catch {
        mergeMethods = undefined
      }
      const open = base.state === 'open'
      const stateText = base.mergeableState ?? ''
      const mergeReady = open && base.draft !== true && base.mergeable === true && ['clean', 'has_hooks', 'unstable'].includes(stateText)
      let protectedReason = null
      if (open && !mergeReady) {
        if (base.draft === true) protectedReason = 'the pull request is still a draft'
        else if (base.mergeable === false || stateText === 'dirty') protectedReason = 'the pull request has merge conflicts with its base'
        else if (stateText === 'blocked') protectedReason = `required reviews or required status checks are not satisfied (${checks.failing} failing, ${checks.pending} pending, ${checks.passing} passing of ${checks.total})`
        else if (stateText === 'behind') protectedReason = 'branch protection requires the head branch to be up to date with the base'
        else protectedReason = `GitHub reports mergeable_state=${stateText || 'unknown'} (mergeable=${String(base.mergeable)})`
      }
      return { ...base, checks, mergeReady, protectedReason, ...(mergeMethods ? { mergeMethods } : {}) }
    },
    /** @param {{ repo: string, number: number }} input */
    async diff({ repo, number }) {
      validatePrRef(repo, number)
      const { text } = await send({ method: 'GET', endpoint: `/repos/${repo}/pulls/${number}`, accept: 'application/vnd.github.diff', op: 'diff' })
      return text
    },
    /** @param {{ repo: string, number: number, path: string, ref?: string }} input */
    async fileText({ repo, number, path, ref }) {
      validatePrRef(repo, number)
      if (typeof path !== 'string' || path.length === 0 || path.startsWith('/') || path.includes('..') || path.includes('\\')) {
        throw new ForgeError('unreachable', 'fileText requires a repository-relative path')
      }
      let revision = typeof ref === 'string' && isFullSha(ref) ? ref : null
      if (!revision) revision = (await port.getChangeRequest({ repo, number })).headSha
      const encoded = path.split('/').map((part) => encodeURIComponent(part)).join('/')
      try {
        const { text } = await send({ method: 'GET', endpoint: `/repos/${repo}/contents/${encoded}?ref=${revision}`, accept: 'application/vnd.github.raw', op: 'fileText' })
        return text
      } catch (error) {
        if (error instanceof ForgeError && error.status === 404) return null
        throw error
      }
    },
    /** @param {{ repo: string, headRef: string, baseRef: string, title: string, body?: string, draft?: boolean }} input */
    async createChangeRequest({ repo, headRef, baseRef, title, body, draft }) {
      repoParts(repo)
      if (!isValidBranchRef(headRef) || !isValidBranchRef(baseRef)) throw new ForgeError('unreachable', 'createChangeRequest requires valid branch names')
      if (typeof title !== 'string' || title.trim().length === 0 || title.length > 256) throw new ForgeError('unreachable', 'pull request title must be 1-256 characters')
      if (body !== undefined && (typeof body !== 'string' || body.length > 60000)) throw new ForgeError('unreachable', 'pull request body is too large')
      const payload = { title: title.trim(), head: headRef, base: baseRef, ...(body ? { body } : {}), ...(draft === true ? { draft: true } : {}) }
      const { json } = await send({ method: 'POST', endpoint: `/repos/${repo}/pulls`, body: payload, op: 'createChangeRequest' })
      return pullObservation(json, repo)
    },
    /** @param {{ repo: string, number: number, title?: string, body?: string, baseRef?: string, state?: 'open'|'closed' }} input */
    async updateChangeRequest({ repo, number, title, body, baseRef, state }) {
      validatePrRef(repo, number)
      const payload = {}
      if (title !== undefined) {
        if (typeof title !== 'string' || title.trim().length === 0 || title.length > 256) throw new ForgeError('unreachable', 'pull request title must be 1-256 characters')
        payload.title = title.trim()
      }
      if (body !== undefined) {
        if (typeof body !== 'string' || body.length > 60000) throw new ForgeError('unreachable', 'pull request body is too large')
        payload.body = body
      }
      if (baseRef !== undefined) {
        if (!isValidBranchRef(baseRef)) throw new ForgeError('unreachable', 'updateChangeRequest baseRef is invalid')
        payload.base = baseRef
      }
      if (state !== undefined) {
        if (state !== 'open' && state !== 'closed') throw new ForgeError('unreachable', 'updateChangeRequest state must be open or closed')
        payload.state = state
      }
      if (Object.keys(payload).length === 0) throw new ForgeError('unreachable', 'updateChangeRequest requires at least one field')
      const { json } = await send({ method: 'PATCH', endpoint: `/repos/${repo}/pulls/${number}`, body: payload, op: 'updateChangeRequest' })
      return pullObservation(json, repo)
    },
    /** @param {{ repo: string, number: number }} input */
    async closeChangeRequest({ repo, number }) {
      return port.updateChangeRequest({ repo, number, state: 'closed' })
    },
    /** @param {{ repo: string, number: number, method: 'merge'|'squash'|'rebase', headSha: string }} input */
    async merge({ repo, number, method, headSha }) {
      validatePrRef(repo, number)
      if (!MERGE_METHODS.includes(method)) throw new ForgeError('method-not-allowed', `unsupported merge method ${String(method)}`)
      if (!isFullSha(headSha)) throw new ForgeError('unreachable', 'merge requires the accepted 40-hex head SHA')
      const { json } = await send({ method: 'PUT', endpoint: `/repos/${repo}/pulls/${number}/merge`, body: { merge_method: method, sha: headSha }, op: 'merge' })
      if (isObject(json) && json.merged === true && isFullSha(json.sha)) {
        return { merged: true, commit: json.sha, method, headSha, message: redactForgeSecrets(typeof json.message === 'string' ? json.message.slice(0, 300) : '') }
      }
      const detail = isObject(json) && typeof json.message === 'string' ? json.message : 'GitHub did not report a merged commit'
      const classified = classifyForgeFailure(detail, { secrets: [] })
      throw classified ?? new ForgeError('protected', redactForgeSecrets(detail))
    },
    /** @param {{ repo: string, number: number, event: 'APPROVE'|'COMMENT'|'REQUEST_CHANGES', body?: string, commitSha?: string }} input */
    async submitReview({ repo, number, event, body, commitSha }) {
      validatePrRef(repo, number)
      if (!REVIEW_EVENTS.includes(event)) throw new ForgeError('unreachable', 'submitReview event must be APPROVE, COMMENT or REQUEST_CHANGES')
      if (body !== undefined && (typeof body !== 'string' || body.length > 60000)) throw new ForgeError('unreachable', 'review body is too large')
      if (commitSha !== undefined && !isFullSha(commitSha)) throw new ForgeError('unreachable', 'review commitSha must be a 40-hex commit')
      const { json } = await send({ method: 'POST', endpoint: `/repos/${repo}/pulls/${number}/reviews`, body: { event, ...(body ? { body } : {}), ...(commitSha ? { commit_id: commitSha } : {}) }, op: 'submitReview' })
      if (!isObject(json) || typeof json.id !== 'number') throw new ForgeError('unreachable', 'GitHub returned malformed review data')
      return { id: json.id, state: typeof json.state === 'string' ? json.state : null, submittedAt: typeof json.submitted_at === 'string' ? json.submitted_at : null, user: typeof json.user?.login === 'string' ? json.user.login : null }
    },
  }
  return port
}
