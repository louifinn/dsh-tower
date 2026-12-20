// Durable job ledger use cases (#259, ADR 0013).
//
// Every acceptance, settlement and crash reconciliation is one short state-lock
// transaction. Acceptance mints `job-<n>` and advances `jobSeq`; settlement is
// first-wins running -> one terminal status and appends one durable inbox
// notice from `tower-jobs`; reconciliation rewrites untrusted running rows to
// `unknown` with the same event/notice path; every terminal settlement
// (including reconciled unknown) gets at most one post-commit best-effort wake
// from the runtime, never from the state transaction itself. The background
// task and plugin boot identity live in host/job-runtime.js.
import { validateState } from '../domain/state.js'
import { TowerToolError } from '../domain/errors.js'
import { appendAutomaticEventInState, jobSettledEvent } from '../domain/automatic-events.js'
import { assertActionSupported } from '../domain/shapes/index.js'
import { missionMissingResult } from '../domain/integration/merge.js'
import { noWorktreeBlocker } from '../domain/integration/gate.js'
import {
  JOB_KINDS,
  JOB_NOTICE_FROM,
  REPO_CODE_JOB_KINDS,
  RUNNING_JOB_STATUS,
  TERMINAL_JOB_STATUSES,
  boundJobError,
  boundJobResult,
  createJobRow,
  jobAcceptanceKey,
  jobAcceptedResponse,
  jobHostTrusted,
  jobNotice,
  pruneJobs,
} from '../domain/jobs.js'

/** @param {string} message */
function fail(message) {
  throw new TowerToolError('invalid-argument', message)
}

/** The catalogued single-flight refusal, naming the active holder.
 * @param {any} holder
 * @param {{ tool?: string, requested?: { kind?: string, missionId?: string } }} [options]
 */
export function jobActiveError(holder, { tool = `tower_${holder.kind}`, requested = {} } = {}) {
  const requestedKind = requested.kind && requested.kind !== holder.kind ? ` a ${requested.kind} job` : ' this call'
  return new TowerToolError(
    'job-active',
    `${tool} refused with job-active: ${holder.id} (${holder.kind} for ${holder.missionId}) is already running for ${holder.agentName}; ${tool} cannot start${requestedKind} without duplicating the work or waiting behind the active job, and jobs are not queued in this release`,
    {
      details: {
        holder: {
          id: holder.id,
          kind: holder.kind,
          missionId: holder.missionId,
          agentId: holder.agentId,
          agentName: holder.agentName,
          requestedAt: holder.requestedAt,
        },
        requested: { kind: requested.kind ?? holder.kind, ...(requested.missionId ? { missionId: requested.missionId } : {}) },
      },
    },
  )
}

/**
 * Default liveness probe: a pid exists when signal 0 is accepted; EPERM still
 * means it exists. Only ESRCH/invalid pid is provably gone. Matches the state
 * lock's pid convention; the runtime injects the adapter probe in production.
 * @param {number} pid
 * @returns {boolean | null}
 */
function defaultIsAlive(pid) {
  const value = Number(pid)
  if (!Number.isInteger(value) || value <= 0) return null
  try {
    process.kill(value, 0)
    return true
  } catch (error) {
    if (error?.code === 'ESRCH') return false
    return true
  }
}

/**
 * Emit one job-settlement automatic event in the same state draft: `evt-<n>`
 * row, a durable `tower-jobs` notice paired to it and the job's `noticeId`.
 * Dedupe is by the job id (`job:<id>:settled`), so a duplicate/late emit can
 * never append a second notice. A notice-store failure is contained here so it
 * can never hide or roll back the terminal row: noticeId stays null, no event
 * row is left behind and the outcome is still persisted.
 * @param {Record<string, any>} state
 * @param {Record<string, any>} job
 * @param {number} now
 * @returns {{ notice: any, event: any } | null}
 */
function appendJobNotice(state, job, now) {
  const eventsBefore = Array.isArray(state.events) ? state.events.length : 0
  const eventSeqBefore = state.eventSeq
  const messageSeqBefore = state.messageSeq
  try {
    const draft = jobSettledEvent(state, job)
    if (!draft) {
      job.noticeId = null
      return null
    }
    const result = appendAutomaticEventInState(state, draft, now)
    job.noticeId = result.notice?.id ?? result.event.noticeId ?? null
    return result.notice ? { notice: result.notice, event: result.event } : null
  } catch {
    // Roll back any partial envelope so a failed notice leaves neither event
    // nor message behind; the terminal row remains authoritative.
    if (Array.isArray(state.events)) state.events.length = eventsBefore
    if (eventSeqBefore === undefined) delete state.eventSeq
    else state.eventSeq = eventSeqBefore
    if (messageSeqBefore === undefined) delete state.messageSeq
    else state.messageSeq = messageSeqBefore
    job.noticeId = null
    return null
  }
}

/** Best-effort job activity line; the state row and notice are authoritative. */
async function recordJobActivity(tower, entry) {
  try {
    await tower.appendActivity(entry)
  } catch {
    // A failed diagnostic append must never turn a committed job transition
    // into a tool error or an unhandled background rejection.
  }
}

/**
 * Transition every untrusted running row in one state draft to `unknown`,
 * append its one notice and collect activity lines. Mutates state only; the
 * caller owns the lock and the write. Idempotent: terminal rows are untouched.
 * @param {Record<string, any>} state
 * @param {{ host: { pid: number, boot: string }, isAlive: (pid: number) => boolean | null, now: number }} context
 * @returns {Array<{ job: Record<string, any>, notice: any, event: any, previousHost: { pid: number, boot: string } }>}
 */
function reconcileStaleInState(state, { host, isAlive, now }) {
  if (!Array.isArray(state.jobs) || state.jobs.length === 0) return []
  /** @type {Array<{ job: Record<string, any>, notice: any, event: any, previousHost: { pid: number, boot: string } }>} */
  const changed = []
  for (const job of state.jobs) {
    if (!job || job.status !== RUNNING_JOB_STATUS) continue
    if (jobHostTrusted(job.host, host, isAlive)) continue
    const previousHost = { pid: job.host?.pid, boot: job.host?.boot }
    job.status = 'unknown'
    job.settledAt = now
    job.result = null
    job.error = null
    job.notifiedAt = null
    settleAttempts(job, now)
    const emitted = appendJobNotice(state, job, now)
    changed.push({ job, notice: emitted?.notice ?? null, event: emitted?.event ?? null, previousHost })
  }
  return changed
}

/**
 * Reflect the single first-wins settlement on the job's bounded attempt list.
 * Legacy rows without attempts stay without (job.get derives the one implied
 * attempt); a running attempt is the only one ever updated.
 * @param {Record<string, any>} job
 * @param {number} now
 */
function settleAttempts(job, now) {
  if (!Array.isArray(job.attempts) || job.attempts.length === 0) return
  const last = job.attempts[job.attempts.length - 1]
  last.status = job.status
  last.settledAt = now
}

/** @param {any} change */
function reconcileActivity(change, now) {
  const job = change.job
  return {
    at: now,
    type: 'job',
    missionId: job.missionId,
    text: `reconciled ${job.id} (${job.kind} ${job.missionId}) running -> unknown: recorded host pid ${String(change.previousHost?.pid ?? 'unknown')} boot ${String(change.previousHost?.boot ?? 'unknown')} is not this live plugin instance${change.notice ? `; notice ${change.notice.id}` : '; notice unavailable'}; wake is one best-effort attempt after commit`,
  }
}

/**
 * Crash/reload reconciliation primitive. Intended to run once per repository at
 * an authorized, non-cancelled mutating tool call of the plugin instance
 * (host/tool-runtime define -> host/job-runtime reconcileAuthorizedMutation),
 * never on pure reads, authorization pre-opens, denied calls or cancelled
 * calls. The caller must pass a non-memoized Tower (stateMemo false / fresh
 * parse): reconcileStaleInState mutates that draft in place before the locked
 * write, so a read-only shared snapshot is never a valid target. A no-op when
 * no running row is untrusted, so ordinary mutations do not write here.
 * Concurrent calls serialize on the state lock; the second sees terminal rows
 * and writes nothing, so no notice is duplicated.
 * @param {any} tower
 * @param {{ host: { pid: number, boot: string }, isAlive?: (pid: number) => boolean | null, now?: number }} options
 */
export async function reconcileJobs(tower, options) {
  const host = options?.host
  if (!host || !Number.isInteger(host.pid) || typeof host.boot !== 'string') fail('reconcileJobs requires the current host {pid, boot}')
  const isAlive = typeof options?.isAlive === 'function' ? options.isAlive : defaultIsAlive
  const requestedNow = Number(options?.now)
  const now = Number.isFinite(requestedNow) ? requestedNow : Date.now()
  const outcome = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const changed = reconcileStaleInState(state, { host, isAlive, now })
    if (changed.length === 0) return { reconciled: [], notices: [], events: [], changed: false }
    pruneJobs(state)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { reconciled: changed.map((change) => change.job), notices: changed.map((change) => change.notice).filter(Boolean), events: changed.map((change) => change.event).filter(Boolean), changed, wrote: true }
  })
  if (outcome.wrote) {
    for (const change of outcome.changed) await recordJobActivity(tower, reconcileActivity(change, now))
  }
  return { reconciled: outcome.reconciled, notices: outcome.notices, events: outcome.events }
}

/**
 * Accept one async call under a single short state lock.
 *
 * Order inside the lock: reconcile stale running rows, then deduplicate on the
 * `(kind, missionId, inputDigest)` acceptance key, then refuse a conflicting
 * single-flight holder with `job-active`, then mint `job-<n>` and prune. A
 * matching settled row never deduplicates: a fresh id is minted. Returns
 * `{created, deduplicated, job, response}`; the caller starts the task only
 * when `created` is true and the lock has been released.
 * @param {any} tower
 * @param {{ kind: string, missionId: string, agentId: string, agentName: string, inputDigest: string, host: { pid: number, boot: string }, isAlive?: (pid: number) => boolean | null, now?: number }} input
 */
export async function acceptJob(tower, input) {
  const { kind, missionId, agentId, agentName, inputDigest, host } = input ?? {}
  if (!JOB_KINDS.includes(kind)) fail(`unknown job kind "${String(kind)}"`)
  if (typeof missionId !== 'string' || missionId.trim().length === 0) fail('a job requires missionId')
  if (typeof agentId !== 'string' || agentId.trim().length === 0) fail('a job requires the submitting owner agentId')
  if (typeof agentName !== 'string' || agentName.trim().length === 0) fail('a job requires the submitting owner roster name')
  if (typeof inputDigest !== 'string' || !/^[0-9a-f]{64}$/.test(inputDigest)) fail('a job requires a sha256 hex inputDigest')
  if (!host || !Number.isInteger(host.pid) || typeof host.boot !== 'string' || host.boot.length === 0) fail('acceptJob requires the current host {pid, boot}')
  const isAlive = typeof input?.isAlive === 'function' ? input.isAlive : defaultIsAlive
  const requestedNow = Number(input?.now)
  const now = Number.isFinite(requestedNow) ? requestedNow : Date.now()
  const outcome = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const reconciled = reconcileStaleInState(state, { host, isAlive, now })
    const jobs = Array.isArray(state.jobs) ? state.jobs : []
    const key = jobAcceptanceKey({ kind, missionId, inputDigest })
    const matching = jobs.find((job) => job.status === RUNNING_JOB_STATUS && jobAcceptanceKey(job) === key)
    const activities = reconciled.map((change) => reconcileActivity(change, now))
    const reconciledEvents = reconciled.map((change) => change.event).filter(Boolean)
    /** Persist reconciliation changes (if any) inside this acceptance transaction; returns write flag. */
    const writeReconciled = async () => {
      if (reconciled.length === 0) return false
      pruneJobs(state)
      state.revision += 1
      state.updatedAt = now
      validateState(state, tower.paths.state)
      await tower.writeState(state, held)
      // Emit the reconciled lines before this call reports a dedupe/refusal.
      for (const entry of activities) await recordJobActivity(tower, entry)
      return true
    }
    if (matching) {
      const wrote = await writeReconciled()
      return { created: false, deduplicated: true, job: matching, response: jobAcceptedResponse(matching, { deduplicated: true }), wrote, events: reconciledEvents }
    }
    const holder = kind === 'merge'
      ? jobs.find((job) => job.status === RUNNING_JOB_STATUS && job.kind === 'merge')
      : jobs.find((job) => job.status === RUNNING_JOB_STATUS && REPO_CODE_JOB_KINDS.includes(job.kind) && job.missionId === missionId)
    if (holder) {
      await writeReconciled()
      return { conflict: holder, events: reconciledEvents }
    }
    const seq = (Number.isInteger(state.jobSeq) ? state.jobSeq : 0) + 1
    if (!Array.isArray(state.jobs)) state.jobs = []
    const job = createJobRow({ seq, kind, missionId, agentId, agentName, inputDigest, host, now })
    state.jobSeq = seq
    state.jobs.push(job)
    pruneJobs(state)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    for (const entry of activities) await recordJobActivity(tower, entry)
    await recordJobActivity(tower, {
      at: now,
      type: 'job',
      missionId: job.missionId,
      text: `${job.id} ${job.kind} accepted for ${job.missionId} by ${job.agentName} (${job.agentId}); running on host pid ${job.host.pid}`,
    })
    return { created: true, deduplicated: false, job, response: jobAcceptedResponse(job), wrote: true, events: reconciledEvents }
  })
  if (outcome.conflict) {
    const conflictError = jobActiveError(outcome.conflict, { tool: `tower_${kind}${kind === 'merge' ? '' : ''}`, requested: { kind, missionId } })
    Reflect.set(conflictError, 'events', outcome.events ?? [])
    throw conflictError
  }
  return { created: outcome.created === true, deduplicated: outcome.deduplicated === true, job: outcome.job, response: outcome.response, events: outcome.events ?? [] }
}

/**
 * First-wins terminal settlement under one state lock. Only a `running` row
 * owned by the same plugin boot can settle; a late producer sees
 * `{settled:false, reason:'already-terminal'|'foreign-host'|'missing'}` and
 * neither overwrites the row nor appends another notice. The result or error
 * is bounded here again so no caller can persist an unbounded payload.
 * @param {any} tower
 * @param {{ jobId: string, boot?: string, status: 'completed'|'failed'|'cancelled'|'unknown', result?: any, error?: any, now?: number }} input
 */
export async function settleJob(tower, input) {
  const { jobId, boot, status } = input ?? {}
  if (!TERMINAL_JOB_STATUSES.includes(status)) fail(`settleJob status must be one of ${TERMINAL_JOB_STATUSES.join(', ')}`)
  const requestedNow = Number(input?.now)
  const now = Number.isFinite(requestedNow) ? requestedNow : Date.now()
  const outcome = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const job = (Array.isArray(state.jobs) ? state.jobs : []).find((entry) => entry.id === jobId)
    if (!job) return { settled: false, reason: 'missing' }
    if (job.status !== RUNNING_JOB_STATUS) return { settled: false, reason: 'already-terminal', job }
    if (typeof boot === 'string' && job.host?.boot !== boot) return { settled: false, reason: 'foreign-host', job }
    let result = null
    let error = null
    if (status === 'completed') {
      const candidate = input?.result
      if (!candidate || typeof candidate !== 'object' || candidate.ok !== true || typeof candidate.summary !== 'string') {
        throw new TowerToolError('tool-internal', `completed job ${job.id} requires a bounded result with ok:true and a summary`)
      }
      result = boundJobResult(candidate)
      if (result.ok !== true) throw new TowerToolError('tool-internal', `completed job ${job.id} result lost ok:true`)
    } else if (status === 'failed' || status === 'cancelled') {
      const candidate = input?.error
      if (!candidate || typeof candidate !== 'object' || typeof candidate.code !== 'string' || candidate.code.length === 0) {
        throw new TowerToolError('tool-internal', `${status} job ${job.id} requires an error with a code and message`)
      }
      error = boundJobError({ code: candidate.code, message: typeof candidate.message === 'string' ? candidate.message : String(candidate.message ?? ''), ...(candidate.details !== undefined ? { details: candidate.details } : {}) })
    }
    job.status = status
    job.settledAt = now
    job.result = result
    job.error = error
    // The terminal transaction never wakes an owner and leaves notifiedAt
    // null: ADR 0025's one best-effort wake attempt runs only after this commit
    // and lock release, for every terminal settlement status, then records its
    // outcome in a second short write.
    job.notifiedAt = null
    settleAttempts(job, now)
    const emitted = appendJobNotice(state, job, now)
    const notice = emitted?.notice ?? null
    const event = emitted?.event ?? null
    pruneJobs(state)
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    const detail = status === 'completed'
      ? String(result?.summary ?? '').slice(0, 240)
      : status === 'unknown'
        ? 'host lost while running'
        : `${String(error?.code ?? '')}: ${String(error?.message ?? '').slice(0, 240)}`
    await recordJobActivity(tower, {
      at: now,
      type: 'job',
      missionId: job.missionId,
      text: `${job.id} ${job.kind} ${job.missionId} settled as ${status}: ${detail}${notice ? `; notice ${notice.id}` : '; notice unavailable'}`,
    })
    return { settled: true, job, notice, event }
  })
  return outcome
}

/**
 * Legacy job-row helper for #262: record the wake-attempt timestamp on any
 * terminal row of this plugin boot (`completed`, `failed`, `cancelled` or
 * `unknown`). The ADR 0025 runtime records ordinary automatic-event attempts
 * through `markAutomaticEventWake` on the event row and the paired job instead.
 * The caller invokes this only after the first-wins settlement (terminal row +
 * durable inbox notice) committed and the wake helper actually invoked
 * `followup` (idle) or `steer` (busy), never after a skipped lookup, and never
 * retries either the wake or this write. Only `notifiedAt` changes: status,
 * result, error, noticeId, messages, jobSeq and the retention set stay as the
 * terminal transaction wrote them, so no second notice is ever appended. A
 * second call for the same row is a no-op (`already-recorded`, first timestamp
 * wins); running rows and a foreign plugin boot are refused without a write.
 * A throw here is the caller's to contain; the terminal row remains authoritative.
 * @param {any} tower
 * @param {{ jobId: string, boot?: string, notifiedAt: number, now?: number }} input
 */
export async function markJobNotified(tower, input) {
  const { jobId, boot } = input ?? {}
  if (typeof jobId !== 'string' || jobId.trim().length === 0) fail('markJobNotified requires a jobId')
  const notifiedAt = Number(input?.notifiedAt)
  if (!Number.isFinite(notifiedAt)) fail('markJobNotified requires a finite notifiedAt timestamp')
  const requestedNow = Number(input?.now)
  const now = Number.isFinite(requestedNow) ? requestedNow : notifiedAt
  const outcome = await tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    const job = (Array.isArray(state.jobs) ? state.jobs : []).find((entry) => entry.id === jobId)
    if (!job) return { recorded: false, reason: 'missing' }
    if (typeof boot === 'string' && job.host?.boot !== boot) return { recorded: false, reason: 'foreign-host' }
    if (job.notifiedAt !== null) return { recorded: false, reason: 'already-recorded' }
    if (!TERMINAL_JOB_STATUSES.includes(job.status)) return { recorded: false, reason: 'not-wakeable' }
    job.notifiedAt = notifiedAt
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { recorded: true }
  })
  return outcome
}

/**
 * Read-only lookup of the active single-flight holder that conflicts with a
 * call. Synchronous tools call this before doing repository work; an authorized
 * non-cancelled mutation is reconciled once at the define ->
 * runtime.reconcileAuthorizedMutation point, and the synchronous job path's
 * assertSyncAllowed also reconciles before this lookup. Returns the row or null.
 * @param {any} tower
 * @param {{ kind: string, missionId?: string }} request
 */
export async function findActiveJob(tower, request) {
  const state = await tower.load()
  const jobs = Array.isArray(state.jobs) ? state.jobs : []
  const running = jobs.filter((job) => job && job.status === RUNNING_JOB_STATUS)
  if (running.length === 0) return null
  if (request.kind === 'merge') return running.find((job) => job.kind === 'merge') ?? null
  if (REPO_CODE_JOB_KINDS.includes(request.kind)) {
    return running.find((job) => REPO_CODE_JOB_KINDS.includes(job.kind) && job.missionId === request.missionId) ?? null
  }
  return null
}

/**
 * Pre-acceptance validation for tower_merge({async:true}). Runs after the
 * tower-only authorization and input validation, before any job row exists:
 * an unknown mission returns the existing synchronous mission-missing result;
 * a shape with no branch throws the existing invalid-transition from
 * assertActionSupported; a mission without a worktree returns the same
 * branch-missing blocker shape the gate uses. No gate, review or Git work is
 * done here — those are the job's work and settle as its outcome.
 * @param {any} tower
 * @param {string} missionId
 */
export async function precheckMergeJob(tower, missionId) {
  const state = await tower.load()
  let mission = state.missions.find((entry) => entry.id === missionId)
  if (!mission) {
    const archived = await tower.archivedMission(missionId)
    if (archived?.ok && archived.entry?.mission) mission = archived.entry.mission
    else return { earlyResult: missionMissingResult(missionId) }
  }
  assertActionSupported(mission, 'merge')
  if (!mission.worktree || typeof mission.worktree.path !== 'string') {
    return { earlyResult: { ok: false, missionId, blockers: [noWorktreeBlocker(missionId)] } }
  }
  return { earlyResult: null, missionId: mission.id }
}

/** Re-exported for tests and the host runtime: the synthetic notice sender. */
export { JOB_NOTICE_FROM }
