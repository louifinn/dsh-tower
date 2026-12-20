// tower_script input, budgets and the shared #263/#358 boundary (ADR 0026).
// Pure domain: no I/O, no runtime state. The VM provider in adapters/ enforces
// the same constants at execution time; this module is the single source.
// @ts-check
import { TowerToolError } from '../errors.js'

export const FACADE_MAX_CALLS = 64
export const FACADE_DEFAULT_TIMEOUT_MS = 60_000
export const FACADE_MIN_TIMEOUT_MS = 1
export const FACADE_MAX_TIMEOUT_MS = 120_000
export const FACADE_MAX_OUTPUT_CHARS = 12_000
export const FACADE_MAX_OUTPUT_LINES = 500
export const FACADE_MAX_CODE_CHARS = 12_000
export const FACADE_MAX_CODE_LINES = 500

/** Runtime failure kinds returned by the isolated PTC program runner. */
export const FACADE_RUNTIME_ERROR_KINDS = Object.freeze([
  'exception', 'timeout', 'abort', 'call-limit', 'output-limit', 'worker-exit', 'invalid-output', 'protocol',
])

/** Count source/output lines with CRLF, LF and lone CR handled as one break. */
export function countLines(text) {
  const value = String(text ?? '')
  if (value.length === 0) return 0
  let lines = 1
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 13) {
      if (value.charCodeAt(index + 1) === 10) index += 1
      lines += 1
    } else if (code === 10) lines += 1
  }
  return lines
}

/**
 * Validate the one model-facing program input. Strict: only `code` and the
 * optional `timeoutMs`; there is no repo selector or transport option.
 * @param {unknown} raw
 * @returns {{ code: string, timeoutMs: number }}
 */
export function validateTowerScriptInput(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TowerToolError('invalid-argument', 'tower_script takes one plain object argument { code, timeoutMs? }')
  }
  const input = /** @type {Record<string, any>} */ (raw)
  for (const key of Object.keys(input)) {
    if (key === 'code' || key === 'timeoutMs') continue
    if (key === 'repoRoot') {
      throw new TowerToolError('invalid-argument', 'tower_script does not accept repoRoot: the session cwd is the only repository identity (#277)')
    }
    throw new TowerToolError('invalid-argument', `tower_script does not declare input key "${key}"; accepted keys are code and optional timeoutMs`)
  }
  const code = input.code
  if (typeof code !== 'string') throw new TowerToolError('invalid-argument', 'tower_script code must be a string')
  if (code.trim().length === 0) throw new TowerToolError('invalid-argument', 'tower_script code must not be blank')
  if (code.length > FACADE_MAX_CODE_CHARS) {
    throw new TowerToolError('invalid-argument', `tower_script code is ${code.length} characters; the maximum is ${FACADE_MAX_CODE_CHARS}`)
  }
  const lines = countLines(code)
  if (lines > FACADE_MAX_CODE_LINES) {
    throw new TowerToolError('invalid-argument', `tower_script code has ${lines} lines; the maximum is ${FACADE_MAX_CODE_LINES}`)
  }
  const timeout = input.timeoutMs
  if (timeout !== undefined && (typeof timeout !== 'number' || !Number.isInteger(timeout) || timeout < FACADE_MIN_TIMEOUT_MS || timeout > FACADE_MAX_TIMEOUT_MS)) {
    throw new TowerToolError('invalid-argument', `tower_script timeoutMs must be an integer between ${FACADE_MIN_TIMEOUT_MS} and ${FACADE_MAX_TIMEOUT_MS} (default ${FACADE_DEFAULT_TIMEOUT_MS})`)
  }
  return { code, timeoutMs: timeout === undefined ? FACADE_DEFAULT_TIMEOUT_MS : timeout }
}

/** Runtime budgets handed to the isolated VM provider. */
export function facadeRuntimeLimits() {
  return Object.freeze({
    maxCalls: FACADE_MAX_CALLS,
    maxOutputChars: FACADE_MAX_OUTPUT_CHARS,
    maxOutputLines: FACADE_MAX_OUTPUT_LINES,
    maxCodeChars: FACADE_MAX_CODE_CHARS,
    maxCodeLines: FACADE_MAX_CODE_LINES,
  })
}
