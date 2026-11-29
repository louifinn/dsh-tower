// #271: the opt-in per-call timing envelope.
//
// One implementation for every Tower registration path: `define()` and
// `tower_mode`'s direct `ctx.tools.register` are wrapped with `timedTool`, and
// the two `ctx.tools.guard` refusals with `timedGuard`. `diagnostics.timing` is
// read once when the plugin applies (`configureTiming`) and lives only in this
// module; the envelope is never persisted and never enters a state or activity
// record. The wrapper runs outside the tool body, so `ctx.emit` and the board
// refresh still see the value without the envelope.
//
// Channel per outcome, because the Host API decides what a caller can observe:
//   * a successful Tower call returns an object, so the value carries `timing`;
//   * a refused call throws, so the thrown error carries `timing` while its
//     message and `code` stay byte-identical to the disabled run;
//   * a guard can only return a reason string (`ToolGuard`), so a denial appends
//     ` [timing: {"requestedAt":...,"completedAt":...,"durationMs":...}]` and a
//     reason returned while disabled is byte-identical to before.

/** Process-local switch; apply() sets it from the profile config. */
let active = false

/**
 * Read the opt-in switch from a resolved (or raw) Tower config.
 * @param {any} config
 * @returns {boolean}
 */
export function timingEnabled(config) {
  return config?.diagnostics?.timing === true
}

/**
 * Record the profile switch for every registration path. Called from
 * `apply()`; returns the value for callers that want to log it.
 * @param {any} config
 * @returns {boolean}
 */
export function configureTiming(config) {
  active = timingEnabled(config)
  return active
}

/** Test-only reset so one test cannot enable timing for the next. */
export function __testResetTiming() {
  active = false
}

/**
 * The envelope itself. Integers in epoch milliseconds, `completedAt` never
 * before `requestedAt`, `durationMs` the exact difference.
 * @param {number} requestedAt
 * @param {number} [completedAt]
 * @returns {{ requestedAt: number, completedAt: number, durationMs: number }}
 */
export function timingEnvelope(requestedAt, completedAt = Date.now()) {
  const start = Number.isFinite(requestedAt) ? Math.trunc(requestedAt) : Date.now()
  const raw = Number.isFinite(completedAt) ? Math.trunc(completedAt) : Date.now()
  // #N232.2: a clock that steps backwards must not make `durationMs` disagree
  // with the two timestamps. The envelope promises `completedAt >= requestedAt`
  // and `durationMs === completedAt - requestedAt`, so clamp the completion.
  const end = Math.max(start, raw)
  return { requestedAt: start, completedAt: end, durationMs: end - start }
}

/**
 * Wrap one registration's `execute`. The switch is read per call, so a plugin
 * that loads a capability row before `apply()` cannot capture a stale value.
 * @template {{ execute?: Function }} T
 * @param {T} tool
 * @returns {T}
 */
export function timedTool(tool) {
  const execute = tool?.execute
  if (typeof execute !== 'function') return tool
  return {
    ...tool,
    async execute(args, exec) {
      return withTiming(active, () => execute.call(tool, args, exec))
    },
  }
}

/**
 * Wrap one `ctx.tools.guard`. A guard's only output channel is its reason, so
 * an enabled denial names the envelope in the reason text; the decision itself
 * is unchanged. Allowed calls (`undefined`) and the disabled path are exact.
 * @param {(execution: any) => string | undefined} guard
 * @returns {(execution: any) => string | undefined}
 */
export function timedGuard(guard) {
  return (execution) => {
    if (!active) return guard(execution)
    const requestedAt = Date.now()
    let reason
    try {
      reason = guard(execution)
    } catch (error) {
      attachToError(error, requestedAt)
      throw error
    }
    if (reason === undefined) return undefined
    return `${reason} [timing: ${JSON.stringify(timingEnvelope(requestedAt))}]`
  }
}

/**
 * Run `run` inside the envelope and attach it to the outcome. Disabled is an
 * exact pass-through: the same value or the same thrown error, untouched.
 * @template T
 * @param {boolean} enabled
 * @param {() => T | Promise<T>} run
 * @returns {Promise<T>}
 */
export async function withTiming(enabled, run) {
  if (!enabled) return await run()
  const requestedAt = Date.now()
  let value
  try {
    value = await run()
  } catch (error) {
    attachToError(error, requestedAt)
    throw error
  }
  return attachToValue(value, requestedAt)
}

/**
 * Add the envelope without touching any field the tool already returned. A
 * payload that already has its own `timing` key is a contract bug, not a field
 * to overwrite, so it fails loudly instead of being replaced.
 * @param {any} value
 * @param {number} requestedAt
 */
function attachToValue(value, requestedAt) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('#271: diagnostics.timing needs an object tool result; this tool returned a non-object value')
  }
  if (Object.hasOwn(value, 'timing')) {
    throw new TypeError('#271: tool result already carries a "timing" field; diagnostics.timing refuses to replace it')
  }
  return { ...value, timing: timingEnvelope(requestedAt) }
}

/**
 * Attach the envelope to a thrown refusal. The error object is the only
 * programmatic channel a refused call has; its message and code are untouched.
 * @param {any} error
 * @param {number} requestedAt
 */
function attachToError(error, requestedAt) {
  if (error === null || typeof error !== 'object') return
  if (Object.hasOwn(error, 'timing')) return
  try {
    Object.defineProperty(error, 'timing', {
      value: timingEnvelope(requestedAt),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  } catch {
    // A frozen or foreign error still surfaces unchanged; timing is diagnostics.
  }
}
