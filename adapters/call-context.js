// #245 R234 P2-3: the caller's signal and tool name are ambient for one tool
// call, so every lock wait is cancellable even where no signal is threaded.
//
// Kept out of adapters/store.js because that module is at its 800-line ceiling
// (scripts/architecture.mjs).
import { AsyncLocalStorage } from 'node:async_hooks'

const CALL_CONTEXT = new AsyncLocalStorage()

/**
 * Run `fn` as one tool call. The context is ambient for every lock wait inside.
 * @param {{ signal?: any, tool?: string }} context
 * @param {() => any} fn
 */
export function withCallContext(context, fn) {
  return CALL_CONTEXT.run(context ?? {}, fn)
}

/** The live call context, or null outside a tool call. */
export function callContext() {
  return CALL_CONTEXT.getStore() ?? null
}

/** The signal a lock wait should inherit; undefined outside a call. */
export function callSignal(ambient) {
  return ambient?.signal
}

/**
 * #303: the operation that held a lock, for lock-hold telemetry. An explicit
 * `options.tool` wins over the ambient tool frame; a direct store call with
 * neither is honestly `'unknown'` rather than guessed as a real tool.
 * @param {{ tool?: string } | null} ambient
 * @param {{ tool?: string }} [options]
 */
export function lockOperation(ambient, options = {}) {
  const explicit = typeof options?.tool === 'string' ? options.tool.trim() : ''
  const ambientTool = typeof ambient?.tool === 'string' ? ambient.tool.trim() : ''
  return explicit || ambientTool || 'unknown'
}
