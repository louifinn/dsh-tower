// #454 privacy boundary for durable plan audit text and derived operator-facing
// display rows. Ledgers may retain bounded operator reasons, outcome summaries
// and identifiers only: never credentials/tokens/secrets, rendered prompts,
// tool payload/output bodies, transcripts or hidden reasoning. This helper is
// deliberately conservative: credential-shaped substrings and control bytes
// are removed before any reason/detail reaches a ledger, activity row, doctor
// row or built view. Clean ordinary reasons are preserved verbatim.
// @ts-check

const SECRET_IN_LABELED_VALUE = /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|authorization|credential)s?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi
const BEARER = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi
const GITHUB_TOKEN = /\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g
const PREFIXED_KEY = /\b(?:sk|pk|rk)-(?:proj-|live-|test-)?[A-Za-z0-9_-]{8,}\b/g
const URL_USERINFO = /(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g

/**
 * Sanitize one bounded operator/ledger text value. Returns a string no longer
 * than `maxChars`; never throws and never mutates its input.
 * @param {unknown} value
 * @param {number} [maxChars]
 * @returns {string}
 */
export function sanitizePlanAuditText(value, maxChars = 400) {
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 400
  let text = typeof value === 'string' ? value : value === null || value === undefined ? '' : String(value)
  if (text.length === 0) return ''
  text = text
    .replace(PRIVATE_KEY_BLOCK, '[redacted]')
    .replace(BEARER, (match) => `${match.split(/\s+/)[0]} [redacted]`)
    .replace(GITHUB_TOKEN, '[redacted]')
    .replace(PREFIXED_KEY, '[redacted]')
    .replace(SECRET_IN_LABELED_VALUE, '$1[redacted]')
    .replace(URL_USERINFO, '$1[redacted]@')
    // Strip control bytes except normalized LF/TAB so existing newline-bearing
    // operator revision reasons keep their recorded shape while NUL/CR/escape
    // bytes cannot corrupt ledgers, activity lines or terminal output.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, ' ')
  return text.length <= limit ? text : text.slice(0, limit)
}

/**
 * Sanitize an optional stored reason without inventing one for absent/empty
 * input. Returns undefined when there is nothing to retain.
 * @param {unknown} value
 * @param {number} [maxChars]
 * @returns {string | undefined}
 */
export function sanitizeOptionalPlanAuditText(value, maxChars = 400) {
  if (typeof value !== 'string') return undefined
  const clean = sanitizePlanAuditText(value, maxChars).trim()
  return clean.length > 0 ? clean : undefined
}
