// Strict raw validation for the #266 forge/landing config groups (ADR 0020).
//
// Schemastery treats null as absent, so a null provider or unknown enum would
// silently fall back to a default inside the schema. This pre-check keeps the
// values explicit and fail-closed. It lives in its own pure module so the
// config schema stays inside the file-size budget. No token or credential key
// is accepted: assertKnownKeys refuses unknown keys before this runs.
// @ts-check
import { TowerToolError } from '../errors.js'

/** @param {unknown} value @returns {value is Record<string, any>} */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {any} raw
 * @param {string} [label]
 */
export function assertForgeValues(raw, label = 'Tower config') {
  if (!isRecord(raw)) return
  /** @param {string} group @param {string[]} allowed @param {string} key @param {string} [note] */
  const check = (group, allowed, key, note) => {
    const value = raw[group]?.[key]
    if (value === undefined) return
    if (!allowed.includes(value)) {
      throw new TowerToolError('config-invalid', `${label} ${group}.${key} must be one of ${allowed.join(', ')} (got ${JSON.stringify(value)})${note ? `; ${note}` : ''}`)
    }
  }
  if (raw.forge !== undefined && !isRecord(raw.forge)) throw new TowerToolError('config-invalid', `${label} forge must be an object`)
  if (raw.landing !== undefined && !isRecord(raw.landing)) throw new TowerToolError('config-invalid', `${label} landing must be an object`)
  check('forge', ['none', 'github'], 'provider')
  if (raw.forge?.remote !== undefined) {
    if (typeof raw.forge.remote !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(raw.forge.remote)) {
      throw new TowerToolError('config-invalid', `${label} forge.remote must be a valid git remote name`)
    }
  }
  check('landing', ['branch', 'pr'], 'default', 'PR landing requires forge.provider, forge.remote, a credential and the Tower review gate')
  check('landing', ['merge', 'squash', 'rebase'], 'mergeMethod')
}
