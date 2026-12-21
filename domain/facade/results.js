// Result contract for tower_script methods (ADR 0026).
//
// Reads return structured objects unchanged. Actions always return
// `{ ok, output, fields }`, plus `detached: true` with `fields.jobId` for an
// accepted default-async job. Operational refusals are `ok: false` values and
// never throw; protocol errors are thrown by the dispatcher before this layer.
// @ts-check
import { detachedJobHandle, JOB_BACKED_METHODS } from '../facade-contract.js'

/** @param {unknown} value @returns {string} */
function shortText(value, max = 6000) {
  let text
  if (typeof value === 'string') text = value
  else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * Turn one accepted job handle from the internal job layer into the facade's
 * detached contract. Returns null when the value is not an accepted handle.
 * @param {string} method
 * @param {any} raw
 */
export function facadeDetachedHandle(method, raw) {
  if (!Object.hasOwn(JOB_BACKED_METHODS, method)) return null
  if (!raw || typeof raw !== 'object' || raw.accepted !== true || !raw.job || typeof raw.job.id !== 'string') return null
  return detachedJobHandle(raw.job)
}

/**
 * Normalize one successful/refused handler result for an action method.
 * @param {string} method
 * @param {any} raw
 */
export function actionOutcome(method, raw) {
  const detached = facadeDetachedHandle(method, raw)
  if (detached) return detached
  let fields
  if (raw === undefined || raw === null) fields = {}
  else if (typeof raw === 'object' && !Array.isArray(raw)) fields = raw
  else fields = { value: raw }
  if (method === 'mission.accept' && raw && typeof raw === 'object' && raw.accepted === false) {
    // Synchronous human gate: internal mission.accept returns the unchanged
    // mission with accepted:false for a declined/cancelled dialog. The facade
    // contract is an approval-declined operational refusal, never ok:true.
    const cancelled = raw.cancelled === true
    const message = cancelled
      ? 'mission.accept was not approved: the human cancelled or did not answer the acceptance dialog; acceptance was not recorded'
      : 'mission.accept was not approved: the human declined acceptance; acceptance was not recorded'
    return { ok: false, output: message, fields: { ...raw, code: 'approval-declined', message } }
  }
  if (raw && typeof raw === 'object' && raw.ok === false) {
    const reason = typeof raw.error === 'string'
      ? raw.error
      : typeof raw.reason === 'string'
        ? raw.reason
        : Array.isArray(raw.blockers) && raw.blockers.length > 0
          ? raw.blockers.map((blocker) => shortText(blocker, 800)).join('; ')
          : Array.isArray(raw.diagnostics) && raw.diagnostics.length > 0
            ? raw.diagnostics.map((entry) => shortText(entry, 800)).join('; ')
            : shortText(fields)
    return { ok: false, output: reason, fields }
  }
  let output
  if (typeof raw?.output === 'string' && raw.output.length > 0) output = shortText(raw.output)
  else if (typeof raw?.summary === 'string' && raw.summary.length > 0) output = shortText(raw.summary)
  else if (typeof raw?.message === 'string' && raw.message.length > 0) output = shortText(raw.message)
  else output = shortText(fields)
  return { ok: true, output, fields }
}

/**
 * Operational/business refusal value from a thrown Tower error. Protocol
 * errors (invalid-argument, not-authorized, unknown-method, tool-internal)
 * never pass through here: the dispatcher rethrows them whole-script.
 * @param {any} error
 */
export function refusalOutcome(error) {
  const code = typeof error?.code === 'string' ? error.code : 'tool-internal'
  const message = String(error?.message ?? error)
  const details = error?.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : null
  return {
    ok: false,
    output: message,
    fields: { code, message, ...(details ? { details: { ...details } } : {}) },
  }
}

/**
 * Build the detached accepted handle directly from a job id (used by tests and
 * custom verification paths that already own a job row).
 * @param {string} jobId
 */
export function detachedHandle(jobId) {
  return detachedJobHandle({ id: jobId })
}
