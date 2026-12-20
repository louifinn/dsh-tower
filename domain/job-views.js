// Bounded job read model and ACL descriptors (ADR 0025/0026, #357).
//
// Pure projections over `state.jobs` for the future tower_script `job.list` /
// `job.get` methods (M323 exposes them through the facade). Today's existing
// tools are unchanged. Reads are restricted to the tower or the submitting job
// owner; summaries never copy result.data or error.details, and a record stays
// inside the persisted 8 KiB payload bounds.
// @ts-check
import { JOB_KINDS, JOB_STATUSES, jobSequence } from './jobs.js'
import { isTowerRole } from './vocabulary.js'
import { isKnownFacadeRole } from './facade-contract.js'

/** Default page size for job.list. */
export const JOB_LIST_DEFAULT_LIMIT = 20
/** Maximum page size for job.list. */
export const JOB_LIST_MAX_LIMIT = 100
/** Fields a job.list summary may carry (never result.data or error.details). */
export const JOB_SUMMARY_FIELDS = Object.freeze([
  'id', 'kind', 'status', 'missionId', 'agentId', 'agentName', 'requestedAt', 'startedAt',
  'settledAt', 'noticeId', 'notifiedAt', 'outcome',
])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Whether an actor may read a job: the tower, or the job's submitting owner
 * (session id and roster name must both agree when the actor carries a name).
 * @param {any} actor resolved actor from host/authorization.js resolveActor
 * @param {any} job
 * @returns {boolean}
 */
export function canReadJob(actor, job) {
  if (!actor || !job) return false
  if (isTowerRole(actor.role) || actor.access === 'tower') return true
  if (!isKnownFacadeRole(actor.role) || isTowerRole(actor.role)) return false
  if (typeof actor.agentId !== 'string' || actor.agentId.length === 0) return false
  if (job.agentId !== actor.agentId) return false
  if (typeof actor.name === 'string' && actor.name.length > 0 && job.agentName !== actor.name) return false
  return true
}

/**
 * Whether an actor may list jobs at all. The five facade roles are recognized
 * (`survey` and `survey-sandbox` included, alongside real worker/reviewer
 * projections); unknown actors see nothing. tower sees every job, every other
 * known role only its own rows.
 * @param {any} actor
 * @returns {boolean}
 */
export function canListJobs(actor) {
  if (!actor) return false
  if (isTowerRole(actor.role) || actor.access === 'tower') return true
  return isKnownFacadeRole(actor.role) && !isTowerRole(actor.role) && typeof actor.agentId === 'string' && actor.agentId.length > 0
}

/**
 * One bounded job summary. `outcome` is a short human fact (result summary or
 * error code/message) capped at 240 characters, never a payload copy.
 * @param {any} job
 * @returns {Record<string, any>}
 */
export function jobSummary(job) {
  const outcome = job?.status === 'completed'
    ? String(job.result?.summary ?? '')
    : job?.status === 'running'
      ? ''
      : job?.error
        ? `${String(job.error.code ?? '')}: ${String(job.error.message ?? '')}`
        : ''
  const bounded = outcome.length > 240 ? `${outcome.slice(0, 239)}…` : outcome
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    missionId: job.missionId,
    agentId: job.agentId,
    agentName: job.agentName,
    requestedAt: job.requestedAt,
    startedAt: job.startedAt,
    settledAt: job.settledAt ?? null,
    noticeId: job.noticeId ?? null,
    notifiedAt: job.notifiedAt ?? null,
    outcome: bounded,
  }
}

/**
 * The complete bounded record for job.get: identity, lifecycle facts, bounded
 * result/error and the attempt list. Legacy rows without a stored `attempts`
 * array get the one attempt implied by startedAt/host. Returns a deep copy so a
 * caller cannot mutate live state.
 * @param {any} job
 * @returns {Record<string, any>}
 */
export function jobRecord(job) {
  const attempts = Array.isArray(job.attempts) && job.attempts.length > 0
    ? job.attempts.map((attempt) => ({ ...attempt, ...(isPlainObject(attempt?.host) ? { host: { ...attempt.host } } : {}) }))
    : [{
        attempt: 1,
        status: job.status,
        startedAt: job.startedAt,
        settledAt: job.settledAt ?? null,
        host: isPlainObject(job.host) ? { ...job.host } : job.host ?? null,
      }]
  return structuredClone({
    id: job.id,
    kind: job.kind,
    status: job.status,
    missionId: job.missionId,
    agentId: job.agentId,
    agentName: job.agentName,
    inputDigest: job.inputDigest,
    requestedAt: job.requestedAt,
    startedAt: job.startedAt,
    settledAt: job.settledAt ?? null,
    host: job.host,
    result: job.result ?? null,
    error: job.error ?? null,
    noticeId: job.noticeId ?? null,
    notifiedAt: job.notifiedAt ?? null,
    attempts,
  })
}

/**
 * Validate and normalize a job.list query. Unknown filters or out-of-range
 * pagination throw invalid-argument before any state is read.
 * @param {any} input
 * @param {{ fail: (message: string) => never }} helpers
 */
export function normalizeJobListQuery(input, helpers) {
  const raw = isPlainObject(input) ? input : {}
  const { fail } = helpers
  if (raw.status !== undefined && !JOB_STATUSES.includes(raw.status)) {
    fail(`job.list status must be one of ${JOB_STATUSES.join(', ')}`)
  }
  if (raw.kind !== undefined && !JOB_KINDS.includes(raw.kind)) {
    fail(`job.list kind must be one of ${JOB_KINDS.join(', ')}`)
  }
  if (raw.missionId !== undefined && (typeof raw.missionId !== 'string' || raw.missionId.trim().length === 0)) {
    fail('job.list missionId must be a non-empty string')
  }
  const limit = raw.limit === undefined ? JOB_LIST_DEFAULT_LIMIT : raw.limit
  if (!Number.isInteger(limit) || limit < 1 || limit > JOB_LIST_MAX_LIMIT) {
    fail(`job.list limit must be an integer between 1 and ${JOB_LIST_MAX_LIMIT} (default ${JOB_LIST_DEFAULT_LIMIT})`)
  }
  const offset = raw.offset === undefined ? 0 : raw.offset
  if (!Number.isInteger(offset) || offset < 0) fail('job.list offset must be a non-negative integer')
  return {
    ...(raw.status !== undefined ? { status: raw.status } : {}),
    ...(raw.kind !== undefined ? { kind: raw.kind } : {}),
    ...(raw.missionId !== undefined ? { missionId: raw.missionId.trim() } : {}),
    limit,
    offset,
  }
}

/**
 * Pure bounded job.list projection. tower sees all jobs; any other known actor
 * sees only jobs it submitted. Newest job id first. `total` counts filtered
 * visible rows before pagination; `nextOffset` is null on the last page.
 * @param {any} state
 * @param {any} actor
 * @param {{ status?: string, kind?: string, missionId?: string, limit?: number, offset?: number }} query normalized
 */
export function listJobsFromState(state, actor, query) {
  if (!canListJobs(actor)) return { jobs: [], total: 0, count: 0, limit: query.limit ?? JOB_LIST_DEFAULT_LIMIT, offset: query.offset ?? 0, nextOffset: null }
  const jobs = (Array.isArray(state?.jobs) ? state.jobs : []).filter((job) =>
    job &&
    canReadJob(actor, job) &&
    (query.status === undefined || job.status === query.status) &&
    (query.kind === undefined || job.kind === query.kind) &&
    (query.missionId === undefined || job.missionId === query.missionId),
  )
  const limit = query.limit ?? JOB_LIST_DEFAULT_LIMIT
  const offset = query.offset ?? 0
  const ordered = jobs.slice().sort((a, b) => jobSequence(b) - jobSequence(a))
  const page = ordered.slice(offset, offset + limit).map(jobSummary)
  const next = offset + page.length
  return {
    jobs: page,
    total: ordered.length,
    count: page.length,
    limit,
    offset,
    nextOffset: next < ordered.length ? next : null,
  }
}

/**
 * Pure job.get lookup. Returns `{found:false}` for a missing id,
 * `{found:true, authorized:false}` for a row the actor may not read, and the
 * complete bounded record when authorized.
 * @param {any} state
 * @param {string} jobId
 * @param {any} actor
 */
export function getJobFromState(state, jobId, actor) {
  const job = (Array.isArray(state?.jobs) ? state.jobs : []).find((entry) => entry && entry.id === jobId)
  if (!job) return { found: false, authorized: false, job: null }
  if (!canReadJob(actor, job)) return { found: true, authorized: false, job: null }
  return { found: true, authorized: true, job: jobRecord(job) }
}
