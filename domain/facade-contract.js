// Reusable contract descriptors for the upcoming tower_script facade (ADR 0026,
// #358) that belong to this mission's job/event/inbox layer. M323 consumes
// these; the current 2.16 tools do not change their defaults here.
// @ts-check
import { TowerToolError } from './errors.js'

/**
 * The four job-backed facade methods and their durable job kind. Only these
 * four default to async in tower_script; every other method stays synchronous.
 */
export const JOB_BACKED_METHODS = Object.freeze({
  'verify.run': 'verify',
  'test.run': 'test',
  'mission.complete': 'complete',
  'mission.merge': 'merge',
})

/** Methods that default to async inside tower_script (ADR 0025/0026). */
export const DEFAULT_ASYNC_METHODS = Object.freeze(Object.keys(JOB_BACKED_METHODS))

/**
 * Human-confirmed synchronous exceptions (ADR 0025). They stay synchronous
 * fast paths and fail `approval-unavailable` when the channel is missing; no
 * generic pending/resume API is introduced. `repo.init` is gated only when
 * autoGitInit needs the #275 authorization.
 */
export const SYNC_HUMAN_GATED_METHODS = Object.freeze(['mission.accept', 'rule.set', 'repo.init', 'tower_mode'])

/**
 * The five roles of the future facade ACL. `survey-sandbox` is an independent
 * role with identical read/action permissions to `survey`; actual roster rows
 * may still carry the legacy `worker` role with `access:'survey'`.
 */
export const FACADE_ROLES = Object.freeze(['tower', 'worker', 'reviewer', 'survey', 'survey-sandbox'])

/**
 * Whether a role name is one of the five facade roles; the read predicates use
 * this vocabulary helper rather than comparing role literals themselves.
 * @param {unknown} role
 * @returns {boolean}
 */
export function isKnownFacadeRole(role) {
  return typeof role === 'string' && FACADE_ROLES.includes(role)
}

/**
 * Role ACL descriptors for the methods this layer owns. M323 merges these into
 * the single tower_script method matrix; the enum names follow ADR 0026. The
 * tower may call every method, subject to per-call ownership. survey and
 * survey-sandbox are independent roles with identical permissions here.
 */
export const FACADE_METHOD_ACL = Object.freeze({
  'inbox.list': Object.freeze({ access: 'read', roles: FACADE_ROLES, ownership: 'own inbox' }),
  'inbox.ack': Object.freeze({ access: 'action', roles: FACADE_ROLES, ownership: 'own inbox' }),
  'event.list': Object.freeze({ access: 'read', roles: FACADE_ROLES, ownership: 'tower sees all; other roles only events addressed to them' }),
  'job.list': Object.freeze({ access: 'read', roles: FACADE_ROLES, ownership: 'tower sees all; other roles only jobs they submitted' }),
  'job.get': Object.freeze({ access: 'read', roles: FACADE_ROLES, ownership: 'tower or the job owner only' }),
})

/** @param {unknown} method @returns {boolean} */
export function isJobBackedMethod(method) {
  return typeof method === 'string' && Object.prototype.hasOwnProperty.call(JOB_BACKED_METHODS, method)
}

/**
 * Resolve a job-backed method's async mode. In the future facade the default is
 * async (`async:true`); an explicit `async:false` selects the synchronous
 * result, and any non-boolean value is invalid-argument. Unknown methods are
 * refused: only the four adjudicated methods own the job layer.
 * @param {unknown} method
 * @param {{ async?: unknown }} [args]
 * @returns {{ method: string, kind: string, detached: boolean, explicit: boolean }}
 */
export function resolveJobBackedDispatch(method, args = {}) {
  if (!isJobBackedMethod(method)) {
    throw new TypeError(`unknown job-backed method "${String(method)}"; only ${DEFAULT_ASYNC_METHODS.join(', ')} are async by default`)
  }
  const raw = args && typeof args === 'object' ? /** @type {any} */ (args).async : undefined
  if (raw !== undefined && typeof raw !== 'boolean') {
    throw new TowerToolError('invalid-argument', `${String(method)} async must be a boolean (true or false)`)
  }
  return {
    method: /** @type {string} */ (method),
    kind: JOB_BACKED_METHODS[/** @type {keyof typeof JOB_BACKED_METHODS} */ (method)],
    detached: raw === undefined ? true : raw,
    explicit: raw !== undefined,
  }
}

/**
 * The accepted handle tower_script returns for a default-async method
 * (ADR 0026): `{ ok: true, detached: true, fields: { jobId } }`. Details are
 * read through job.get; completion arrives as an automatic event notice.
 * @param {any} job
 */
export function detachedJobHandle(job) {
  return { ok: true, detached: true, fields: { jobId: job.id } }
}

/**
 * Whether a facade role may call a descriptor method. `survey-sandbox` is an
 * independent role with the same permissions as `survey`.
 * @param {string} method
 * @param {string} role
 * @returns {boolean}
 */
export function facadeRoleAllowed(method, role) {
  const row = /** @type {Record<string, any>} */ (FACADE_METHOD_ACL)[method]
  return Boolean(row && row.roles.includes(role))
}
