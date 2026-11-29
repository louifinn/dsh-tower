// #245 R234 P2-3: the caller's signal and tool name are ambient for one tool
// call, so every lock wait is cancellable even where no signal is threaded.
//
// Kept out of adapters/store.js because that module is at its 800-line ceiling
// (scripts/architecture.mjs), and because two call-scoped facts belong together:
// the signal a call inherited, and the rollback tail that must ignore it.
import { AsyncLocalStorage } from 'node:async_hooks'

const CALL_CONTEXT = new AsyncLocalStorage()

/**
 * Run `fn` as one tool call. The context is ambient for every lock wait inside.
 * @param {{ signal?: any, tool?: string, cancellationSuppressed?: boolean }} context
 * @param {() => any} fn
 */
export function withCallContext(context, fn) {
  return CALL_CONTEXT.run(context ?? {}, fn)
}

/**
 * Disarm cancellation for the rest of the CURRENT call only.
 * A spawn rollback must release a lock the caller already abandoned, but the
 * suppression has to die with the call: a process-level flag (or one written on
 * the shared Tower paths object) would silently disarm every later call.
 */
export function suppressCancellationForRest() {
  const ambient = CALL_CONTEXT.getStore() ?? null
  if (ambient) CALL_CONTEXT.enterWith({ ...ambient, cancellationSuppressed: true })
}

/** The live call context, or null outside a tool call. */
export function callContext() {
  return CALL_CONTEXT.getStore() ?? null
}

/** The signal a lock wait should inherit; undefined in a rollback tail. */
export function callSignal(ambient) {
  return ambient?.cancellationSuppressed === true ? undefined : ambient?.signal
}
