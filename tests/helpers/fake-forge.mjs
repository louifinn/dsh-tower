// In-memory fake of the provider-neutral forge port (#266, ADR 0020).
// No network: used by fake-remote end-to-end tests. A local bare git repo is the
// real push remote (rewritten from a GitHub-looking URL via insteadOf); this
// object is the provider API side only.
import crypto from 'node:crypto'
import { ForgeError } from '../../domain/forge/model.js'

/** @param {string} label */
export function fakeSha(label) {
  return crypto.createHash('sha1').update(label).digest('hex')
}

/**
 * @param {{
 *   headShaFor?: (repo: string, headRef: string) => string | null,
 *   mergeMethods?: string[],
 *   mergedCommitFor?: (input: { repo: string, number: number, method: string, headSha: string }) => string,
 * }} [options]
 */
export function createFakeForge(options = {}) {
  let nextNumber = 1
  const prs = new Map()
  const calls = []
  const hooks = {
    capabilitiesError: null,
    findByHeadTransientFailures: 0,
    readinessErrors: [],
    createError: null,
    createErrorAfterStore: false,
    mergeError: null,
    mergeErrorAfterApply: false,
    mergeBeforeApply: null,
    defaultMergeReady: true,
    mergeMethods: options.mergeMethods ?? ['merge', 'squash', 'rebase'],
  }
  const key = (repo, number) => `${repo}#${number}`
  const clone = (value) => (value === null || value === undefined ? value : JSON.parse(JSON.stringify(value)))

  function record(pr) {
    prs.set(key(pr.repo, pr.number), pr)
    return pr
  }

  /**
   * Like GitHub, an open PR's head tracks its source branch: tests wire
   * headShaFor to `git rev-parse refs/heads/<branch>` on the bare remote, so a
   * Tower fast-forward push advances the observed provider head. An explicit
   * setReadiness({headSha}) overrides this to simulate an out-of-band head move.
   * @param {any} pr
   */
  function currentHead(pr) {
    if (pr.providerHeadOverride === true) return pr.headSha
    if (!pr.merged && pr.state === 'open' && typeof options.headShaFor === 'function') {
      const actual = options.headShaFor(pr.repo, pr.headRef)
      if (typeof actual === 'string' && /^[0-9a-f]{40}$/.test(actual)) return actual
    }
    return pr.headSha
  }

  /** @param {any} pr */
  function normalize(pr) {
    return {
      provider: 'github',
      repo: pr.repo,
      number: pr.number,
      url: pr.url,
      headSha: currentHead(pr),
      headRef: pr.headRef,
      baseRef: pr.baseRef,
      state: pr.merged ? 'merged' : pr.state,
      merged: pr.merged === true,
      mergedCommit: pr.merged ? pr.mergedCommit : null,
      mergedAt: pr.merged ? pr.mergedAt : null,
      mergedBy: pr.merged ? pr.mergedBy ?? null : null,
      draft: pr.draft === true,
      mergeable: pr.mergeable ?? true,
      mergeableState: pr.mergeableState ?? 'clean',
      checks: pr.checks ?? { total: 2, passing: 2, failing: 0, pending: 0, state: 'passing' },
      mergeReady: pr.mergeReady ?? hooks.defaultMergeReady,
      protectedReason: pr.protectedReason ?? null,
      ...(pr.mergeMethods ? { mergeMethods: [...pr.mergeMethods] } : { mergeMethods: [...hooks.mergeMethods] }),
    }
  }

  const port = {
    provider: 'github',
    calls,
    hooks,
    prs,
    async capabilities() {
      calls.push({ op: 'capabilities' })
      if (hooks.capabilitiesError) throw hooks.capabilitiesError
      return { ok: true, provider: 'github', auth: 'fake', mergeMethods: [...hooks.mergeMethods] }
    },
    async findByHead({ repo, headRef, baseRef }) {
      calls.push({ op: 'findByHead', repo, headRef, baseRef })
      if (hooks.findByHeadTransientFailures > 0) {
        hooks.findByHeadTransientFailures -= 1
        throw new ForgeError('unreachable', 'fake transient network failure during findByHead', { retryable: true })
      }
      const matches = [...prs.values()].filter((pr) => pr.repo === repo && pr.headRef === headRef && pr.baseRef === baseRef)
      if (matches.length === 0) return null
      const chosen = matches.find((pr) => pr.state === 'open' && !pr.merged) ?? matches[matches.length - 1]
      return normalize(chosen)
    },
    async getChangeRequest({ repo, number }) {
      calls.push({ op: 'getChangeRequest', repo, number })
      const pr = prs.get(key(repo, number))
      if (!pr) throw new ForgeError('unreachable', `fake: no PR #${number}`, { status: 404 })
      return normalize(pr)
    },
    async readiness({ repo, number }) {
      calls.push({ op: 'readiness', repo, number })
      if (hooks.readinessErrors.length > 0) {
        const next = hooks.readinessErrors.shift()
        if (next) throw next
      }
      const pr = prs.get(key(repo, number))
      if (!pr) throw new ForgeError('unreachable', `fake: no PR #${number}`, { status: 404 })
      return normalize(pr)
    },
    async diff({ repo, number }) {
      calls.push({ op: 'diff', repo, number })
      const pr = prs.get(key(repo, number))
      return pr ? `fake diff for #${number}\n` : ''
    },
    async fileText({ repo, number, path: file }) {
      calls.push({ op: 'fileText', repo, number, path: file })
      return prs.has(key(repo, number)) ? `fake text of ${file}` : null
    },
    async createChangeRequest({ repo, headRef, baseRef, title, body, draft }) {
      calls.push({ op: 'createChangeRequest', repo, headRef, baseRef })
      if (hooks.createError && !hooks.createErrorAfterStore) throw hooks.createError
      const existing = [...prs.values()].find((pr) => pr.repo === repo && pr.headRef === headRef && pr.baseRef === baseRef && pr.state === 'open' && !pr.merged)
      if (existing) throw new ForgeError('protected', `A pull request for branch ${headRef} into ${baseRef} already exists`, { status: 422, marker: 'already-exists' })
      const number = nextNumber
      nextNumber += 1
      const headSha = typeof options.headShaFor === 'function' ? options.headShaFor(repo, headRef) : null
      if (!headSha) throw new ForgeError('unreachable', `fake: no head SHA available for ${repo} ${headRef}`)
      const pr = {
        repo, number, url: `https://github.com/${repo}/pull/${number}`, headRef, baseRef, headSha, title, body,
        state: 'open', merged: false, draft: draft === true, mergeable: true, mergeableState: 'clean',
        checks: { total: 2, passing: 2, failing: 0, pending: 0, state: 'passing' },
        mergeReady: hooks.defaultMergeReady,
      }
      record(pr)
      if (hooks.createError && hooks.createErrorAfterStore) {
        const failure = hooks.createError
        hooks.createError = null
        hooks.createErrorAfterStore = false
        throw failure
      }
      return normalize(pr)
    },
    async updateChangeRequest({ repo, number, title, body, baseRef, state }) {
      calls.push({ op: 'updateChangeRequest', repo, number })
      const pr = prs.get(key(repo, number))
      if (!pr) throw new ForgeError('unreachable', `fake: no PR #${number}`, { status: 404 })
      if (title !== undefined) pr.title = title
      if (body !== undefined) pr.body = body
      if (baseRef !== undefined) pr.baseRef = baseRef
      if (state !== undefined) pr.state = state
      return normalize(pr)
    },
    async closeChangeRequest({ repo, number }) {
      calls.push({ op: 'closeChangeRequest', repo, number })
      const pr = prs.get(key(repo, number))
      if (!pr) throw new ForgeError('unreachable', `fake: no PR #${number}`, { status: 404 })
      pr.state = 'closed'
      return normalize(pr)
    },
    async submitReview({ repo, number, event, body, commitSha }) {
      calls.push({ op: 'submitReview', repo, number, event })
      return { id: 1, state: event === 'APPROVE' ? 'APPROVED' : 'COMMENTED', submittedAt: new Date().toISOString(), user: 'fake-reviewer', body, commitSha }
    },
    async merge({ repo, number, method, headSha }) {
      calls.push({ op: 'merge', repo, number, method, headSha })
      const pr = prs.get(key(repo, number))
      if (!pr) throw new ForgeError('unreachable', `fake: no PR #${number}`, { status: 404 })
      if (hooks.mergeBeforeApply) await hooks.mergeBeforeApply({ repo, number, method, headSha })
      if (hooks.mergeError && !hooks.mergeErrorAfterApply) {
        const failure = hooks.mergeError
        hooks.mergeError = null
        throw failure
      }
      if (pr.merged) throw new ForgeError('stale-head', 'Head branch was modified: pull request is already merged', { status: 409 })
      if (pr.state !== 'open') throw new ForgeError('protected', 'Pull Request is not mergeable', { status: 405 })
      if (!hooks.mergeMethods.includes(method)) throw new ForgeError('method-not-allowed', `${method} merging is not allowed for this repository`, { status: 405 })
      const head = currentHead(pr)
      if (headSha !== head) throw new ForgeError('stale-head', 'Head branch was modified. Review and try the merge again.', { status: 409, details: { acceptedSha: headSha, landedSha: head } })
      if (pr.mergeReady === false) throw new ForgeError('protected', pr.protectedReason ?? 'Required status checks are not satisfied', { status: 405 })
      pr.headSha = head
      const landed = typeof options.mergedCommitFor === 'function' ? options.mergedCommitFor({ repo, number, method, headSha }) : fakeSha(`merged:${head}:${method}`)
      pr.state = 'merged'
      pr.merged = true
      pr.mergedCommit = landed
      pr.mergedAt = Date.now()
      pr.mergedBy = 'tower-bot'
      pr.mergeableState = 'unknown'
      pr.mergeReady = false
      if (hooks.mergeError && hooks.mergeErrorAfterApply) {
        const failure = hooks.mergeError
        hooks.mergeError = null
        hooks.mergeErrorAfterApply = false
        throw failure
      }
      return { merged: true, commit: landed, method, headSha, mergedBy: pr.mergedBy, message: 'fake merged' }
    },
    // Test helpers (not part of the port).
    externalMerge({ repo, number, commit, by = 'alice' }) {
      const pr = prs.get(key(repo, number))
      if (!pr) throw new Error(`fake: no PR #${number}`)
      const head = currentHead(pr)
      pr.headSha = head
      pr.state = 'merged'
      pr.merged = true
      pr.mergedCommit = commit ?? fakeSha(`external:${head}`)
      pr.mergedAt = Date.now()
      pr.mergedBy = by
      pr.mergeReady = false
      return pr
    },
    externalClose({ repo, number }) {
      const pr = prs.get(key(repo, number))
      if (!pr) throw new Error(`fake: no PR #${number}`)
      pr.state = 'closed'
      pr.merged = false
      pr.mergeReady = false
      return pr
    },
    setReadiness({ repo, number, patch }) {
      const pr = prs.get(key(repo, number))
      if (!pr) throw new Error(`fake: no PR #${number}`)
      if (Object.hasOwn(patch, 'headSha')) pr.providerHeadOverride = true
      Object.assign(pr, patch)
    },
    get({ repo, number }) {
      return clone(prs.get(key(repo, number)))
    },
    callsOf(op) {
      return calls.filter((entry) => entry.op === op)
    },
    clone,
  }
  return port
}
