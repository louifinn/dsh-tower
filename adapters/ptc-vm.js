// Tower-owned isolated PTC provider runtime (ADR 0026, #358).
//
// The Host floor requires ctx.ptcRuntime to be present (DSH 0.3.0-rc.2+), but
// Tower executes tower_script in its OWN VM-backed runtime so the model sees
// only the generated, role-filtered tower.* bindings. No Node globals
// (process/require/module/Buffer/fetch) are placed in the context, code
// generation from strings/Wasm is disabled, dynamic import has no loader, and
// host functions are captured in closures and deleted from the global before
// user code runs. As ADR 0026 states, node:vm is not a security boundary;
// these flags plus explicit budgets are mandatory limits, not OS confinement.
// @ts-check
import vm from 'node:vm'
import util from 'node:util'
import {
  FACADE_DEFAULT_TIMEOUT_MS,
  FACADE_MAX_CALLS,
  FACADE_MAX_CODE_CHARS,
  FACADE_MAX_CODE_LINES,
  FACADE_MAX_OUTPUT_CHARS,
  FACADE_MAX_OUTPUT_LINES,
  FACADE_MAX_TIMEOUT_MS,
  FACADE_MIN_TIMEOUT_MS,
  countLines,
} from '../domain/facade/limits.js'

/** @param {string} name */
function nullProtoFunction(name, fn) {
  const wrapped = function () {
    return fn.apply(undefined, arguments)
  }
  Object.defineProperty(wrapped, 'name', { value: name, configurable: true })
  Object.setPrototypeOf(wrapped, null)
  Object.freeze(wrapped)
  return wrapped
}

/** Marker for a host-built runtime result. */
const RESULT = Symbol('tower.ptc.result')

/** Model-facing execution guidance appended to the tower_script description. */
export const TOWER_SCRIPT_EXECUTION_INSTRUCTIONS = [
  'Write JavaScript with top-level await inside an async function body; use return or inspect(...values) to show a result.',
  'Only the generated tower.* methods exist: they are async and each takes exactly one plain camelCase object argument.',
  'No Node API, require, import, fetch or filesystem API is available. There is no sleep, poll or subscribe helper; work settles through automatic events.',
  `At most ${FACADE_MAX_CALLS} tower.* calls per script; timeout default ${FACADE_DEFAULT_TIMEOUT_MS} ms, maximum ${FACADE_MAX_TIMEOUT_MS} ms; output at most ${FACADE_MAX_OUTPUT_CHARS} characters and ${FACADE_MAX_OUTPUT_LINES} lines; code at most ${FACADE_MAX_CODE_CHARS} characters and ${FACADE_MAX_CODE_LINES} lines. Over-limit execution is interrupted.`,
].join(' ')

/**
 * Tower's isolated PTC provider. It implements the consumer-facing seam
 * (`language`, `isolation`, `programFormat`, `timeout`, `executionInstructions`,
 * `resolve`, `run`, `release`, `retainsState`) used by DSH PTC consumers, while
 * `runVmProgram` is the concrete bound-API runner.
 */
export function createTowerPtcProvider() {
  /** @type {WeakSet<object>} */
  const resolved = new WeakSet()
  return {
    language: 'typescript',
    isolation: 'vm',
    programFormat: 'function-body',
    retainsState: false,
    sandboxMode: undefined,
    executionInstructions: TOWER_SCRIPT_EXECUTION_INSTRUCTIONS,
    timeout: Object.freeze({ defaultMs: FACADE_DEFAULT_TIMEOUT_MS, maxMs: FACADE_MAX_TIMEOUT_MS }),
    /**
     * Validate and default one request. Only caller misuse rejects; script
     * failures resolve from run().
     * @param {any} request
     */
    resolve(request) {
      if (!request || typeof request !== 'object') throw new TypeError('tower-ptc: resolve requires a request object')
      if (typeof request.program !== 'string') throw new TypeError('tower-ptc: program must be a string')
      const timeoutMs = request.timeoutMs === undefined ? FACADE_DEFAULT_TIMEOUT_MS : request.timeoutMs
      if (!Number.isInteger(timeoutMs) || timeoutMs < FACADE_MIN_TIMEOUT_MS || timeoutMs > FACADE_MAX_TIMEOUT_MS) {
        throw new TypeError(`tower-ptc: timeoutMs must be an integer ${FACADE_MIN_TIMEOUT_MS}-${FACADE_MAX_TIMEOUT_MS}`)
      }
      const spec = Object.freeze({ ...request, timeoutMs, programFormat: 'function-body' })
      resolved.add(spec)
      return spec
    },
    /** @param {any} spec */
    async run(spec) {
      if (!resolved.has(spec)) throw new TypeError('tower-ptc: run requires a spec returned by this provider resolve()')
      const facade = spec.facade
      if (!facade || typeof facade.dispatch !== 'function') throw new TypeError('tower-ptc: run requires facade bindings and a dispatch function')
      return runVmProgram({
        code: spec.program,
        timeoutMs: spec.timeoutMs,
        signal: spec.signal,
        limits: facade.limits,
        allowedMethods: facade.allowedMethods,
        knownMethods: facade.knownMethods,
        namespaces: facade.namespaces,
        dispatch: facade.dispatch,
      })
    },
    async release() {},
  }
}

/**
 * Execute one already validated script in a fresh isolated VM context and
 * return a PTC-shaped result: `{ output: [{type:'text',text}], error? }`.
 * @param {{
 *   code: string,
 *   timeoutMs?: number,
 *   signal?: AbortSignal | { aborted?: boolean, addEventListener?: Function, removeEventListener?: Function },
 *   limits?: Partial<{ maxCalls: number, maxOutputChars: number, maxOutputLines: number, maxCodeChars: number, maxCodeLines: number }>,
 *   allowedMethods?: readonly string[],
 *   knownMethods?: readonly string[],
 *   namespaces?: readonly string[],
 *   dispatch: (method: string, args: unknown[], signal: AbortSignal, callIndex: number) => Promise<any>,
 * }} input
 */
export async function runVmProgram(input) {
  const limits = {
    maxCalls: input.limits?.maxCalls ?? FACADE_MAX_CALLS,
    maxOutputChars: input.limits?.maxOutputChars ?? FACADE_MAX_OUTPUT_CHARS,
    maxOutputLines: input.limits?.maxOutputLines ?? FACADE_MAX_OUTPUT_LINES,
    maxCodeChars: input.limits?.maxCodeChars ?? FACADE_MAX_CODE_CHARS,
    maxCodeLines: input.limits?.maxCodeLines ?? FACADE_MAX_CODE_LINES,
  }
  const timeoutMs = input.timeoutMs ?? FACADE_DEFAULT_TIMEOUT_MS
  if (typeof input.code !== 'string') return failure('exception', 'tower_script code must be a string')
  if (input.code.length > limits.maxCodeChars || countLines(input.code) > limits.maxCodeLines) {
    return failure('invalid-output', `tower_script code exceeds ${limits.maxCodeChars} characters or ${limits.maxCodeLines} lines`)
  }
  const allowedMethods = [...(input.allowedMethods ?? [])]
  const knownMethods = [...new Set([...(input.knownMethods ?? []), ...allowedMethods])]
  const namespaces = [...(input.namespaces ?? [])]
  const allowedSet = new Set(allowedMethods)

  const controller = new AbortController()
  let settled = false
  let aborted = false
  /** @type {{ kind: string, message: string } | null} */
  let failureReason = null
  /** @type {{ code: string, message: string } | null} */
  let fatalRefusal = null
  let outputText = ''
  let outputLines = 0
  let callCount = 0
  let nextTimerId = 1
  /** @type {Map<number, any>} */
  const timerHandles = new Map()
  // In-flight tower.* dispatches. When the VM budget aborts a script, the
  // provider waits for these handlers to settle before returning the timeout:
  // an interrupted script must never be reported while a late mutation can
  // still commit after that report.
  const pendingCalls = new Set()
  let resolveAbort
  /** @type {Promise<{ kind: string, message: string }>} */
  const abortPromise = new Promise((resolve) => { resolveAbort = resolve })

  /** @param {string} kind @param {string} message */
  const abort = (kind, message) => {
    if (aborted || settled) return
    aborted = true
    failureReason = { kind, message }
    try { controller.abort(new Error(message)) } catch { /* ignore */ }
    resolveAbort?.(failureReason)
  }

  /** @param {string} text @returns {string | null} error message when over budget */
  const appendOutput = (text) => {
    if (aborted || settled) return null
    const nextChars = outputText.length + text.length
    const nextLines = outputLines + Math.max(0, countLines(text) - 1)
    if (nextChars > limits.maxOutputChars) {
      const message = `tower_script output exceeded ${limits.maxOutputChars} characters; execution was interrupted`
      abort('output-limit', message)
      return message
    }
    if (nextLines > limits.maxOutputLines) {
      const message = `tower_script output exceeded ${limits.maxOutputLines} lines; execution was interrupted`
      abort('output-limit', message)
      return message
    }
    outputText += text
    outputLines = nextLines
    return null
  }

  const callHost = async (method, argsJson) => {
    if (aborted || settled) {
      return JSON.stringify({ ok: false, error: { code: failureReason?.kind ?? 'protocol', message: failureReason?.message ?? 'script already ended' } })
    }
    if (typeof method !== 'string' || typeof argsJson !== 'string') {
      fatalRefusal = { code: 'invalid-argument', message: 'tower_script bridge expects a method name and JSON-encoded arguments' }
      abort('protocol', fatalRefusal.message)
      return JSON.stringify({ ok: false, error: fatalRefusal })
    }
    if (callCount >= limits.maxCalls) {
      const message = `tower_script exceeded the ${limits.maxCalls}-call tower.* limit; execution was interrupted`
      abort('call-limit', message)
      return JSON.stringify({ ok: false, error: { code: 'call-limit', message } })
    }
    callCount += 1
    let args
    try {
      args = JSON.parse(argsJson)
    } catch {
      fatalRefusal = { code: 'invalid-argument', message: `${method} arguments must be JSON-serializable` }
      abort('protocol', fatalRefusal.message)
      return JSON.stringify({ ok: false, error: fatalRefusal })
    }
    if (!Array.isArray(args)) args = [args]
    const pending = Promise.resolve().then(() => input.dispatch(method, args, controller.signal, callCount))
    pendingCalls.add(pending)
    try {
      const value = await pending
      // Once interrupted, late host completions are ignored by the stopped
      // script. Resolve them as null instead of rejecting the VM-side promise:
      // an unawaited tower.* call must not surface as an unhandled rejection
      // after the provider has already reported timeout/abort.
      if (aborted || settled) return JSON.stringify({ ok: true, value: null })
      try {
        return JSON.stringify({ ok: true, value: value === undefined ? null : value })
      } catch (error) {
        const message = `${method} returned a value that could not cross the VM boundary: ${String(error?.message ?? error)}`
        fatalRefusal = { code: 'tool-internal', message }
        abort('invalid-output', message)
        return JSON.stringify({ ok: false, error: { code: 'tool-internal', message } })
      }
    } catch (error) {
      // Cancellation of an in-flight handler is expected after a timeout/abort;
      // it must not be reclassified as a fatal script refusal or reject an
      // unawaited VM promise after the script has stopped.
      if (aborted || settled) return JSON.stringify({ ok: true, value: null })
      const code = typeof error?.code === 'string' ? error.code : 'tool-internal'
      const message = String(error?.message ?? error)
      fatalRefusal = { code, message }
      abort('refusal', message)
      return JSON.stringify({ ok: false, error: { code, message } })
    } finally {
      pendingCalls.delete(pending)
    }
  }

  const emitHost = (kind, values) => {
    if (aborted || settled) return
    let text
    try {
      if (kind === 'inspect') {
        text = values.map((value) => (typeof value === 'string' ? value : util.inspect(value, { depth: null, colors: false, maxArrayLength: null, maxStringLength: null, breakLength: Infinity }))).join(' ') + '\n'
      } else {
        text = util.format(...values) + '\n'
      }
    } catch (error) {
      text = `[unformattable value: ${String(error?.message ?? error)}]\n`
    }
    const over = appendOutput(text)
    if (over) {
      const error = new Error(over)
      Object.setPrototypeOf(error, null)
      throw error
    }
  }

  const clearTimer = (id) => {
    const handle = timerHandles.get(Number(id))
    if (handle === undefined) return
    timerHandles.delete(Number(id))
    clearTimeout(handle)
    clearInterval(handle)
  }

  const scheduleHost = (kind, delay, callback, args) => {
    if (aborted || settled || typeof callback !== 'function') return 0
    const id = nextTimerId
    nextTimerId += 1
    const ms = Math.max(0, Number(delay) || 0)
    const runCallback = () => {
      if (aborted || settled) return
      try {
        const result = callback(...(Array.isArray(args) ? args : []))
        if (result && typeof result.then === 'function') result.catch((error) => abort('exception', String(error?.message ?? error)))
      } catch (error) {
        abort('exception', String(error?.message ?? error))
      }
    }
    const handle = kind === 'interval'
      ? setInterval(runCallback, Math.max(1, ms))
      : setTimeout(() => { timerHandles.delete(id); runCallback() }, ms)
    timerHandles.set(id, handle)
    return id
  }

  const sandbox = Object.create(null)
  Object.defineProperties(sandbox, {
    __towerCall: { value: nullProtoFunction('__towerCall', callHost), enumerable: false, configurable: true, writable: true },
    __towerEmit: { value: nullProtoFunction('__towerEmit', emitHost), enumerable: false, configurable: true, writable: true },
    __towerSchedule: { value: nullProtoFunction('__towerSchedule', scheduleHost), enumerable: false, configurable: true, writable: true },
    __towerClearTimer: { value: nullProtoFunction('__towerClearTimer', clearTimer), enumerable: false, configurable: true, writable: true },
  })
  const context = vm.createContext(sandbox, {
    name: 'tower_script',
    codeGeneration: { strings: false, wasm: false },
    microtaskMode: undefined,
  })

  let timeoutHandle
  /** @type {Promise<any>} */
  let runPromise
  // One wall-clock budget starts at script execution. The synchronous
  // runInContext timeout and the asynchronous timer both spend from this same
  // start time; a near-limit sync phase must not grant a second full timeoutMs.
  const startedAt = Date.now()
  try {
    const prelude = buildPrelude({ allowedMethods, knownMethods, namespaces })
    const preludeBudget = Math.max(1, Math.min(1000, timeoutMs - (Date.now() - startedAt)))
    new vm.Script(prelude, { filename: 'tower-script-prelude.js' }).runInContext(context, { timeout: preludeBudget })
    const wrapped = `(async () => {\n${input.code}\n})()`
    const script = new vm.Script(wrapped, {
      filename: 'tower-script.js',
      lineOffset: 0,
      importModuleDynamically: () => {
        const failure = /** @type {any} */ (new Error('dynamic import is unavailable inside tower_script: no Node API, module loader or fetch is exposed'))
        failure.code = 'ERR_VM_DYNAMIC_IMPORT_CALLBACK_MISSING'
        throw failure
      },
    })
    const syncBudget = Math.max(1, timeoutMs - (Date.now() - startedAt))
    runPromise = Promise.resolve(script.runInContext(context, { timeout: syncBudget, breakOnSigint: false, displayErrors: true }))
  } catch (error) {
    const isSyncTimeout = error?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
    const kind = isSyncTimeout ? 'timeout' : 'exception'
    const message = isSyncTimeout
      ? `tower_script exceeded its ${timeoutMs} ms execution budget; execution was interrupted`
      : String(error?.message ?? error)
    // Synchronous runInContext rejection ends the VM before the normal race
    // path below. The controller must still abort every queued/in-flight host
    // call, and the provider must wait for their settlement before reporting
    // failure: an unawaited tower.* mutation queued in a microtask must never
    // start with a live signal or commit after this report.
    abort(kind, message)
    settled = true
    if (pendingCalls.size > 0) await Promise.allSettled([...pendingCalls])
    return failure(kind, message)
  }

  const remainingBudget = Math.max(0, timeoutMs - (Date.now() - startedAt))
  const timeoutPromise = new Promise((resolve) => {
    timeoutHandle = setTimeout(() => {
      const message = `tower_script exceeded its ${timeoutMs} ms execution budget; execution was interrupted`
      abort('timeout', message)
      resolve({ kind: 'timeout', message })
    }, remainingBudget)
  })
  const externalSignal = input.signal
  const onExternalAbort = () => abort('abort', 'tower_script was cancelled by the calling turn')
  if (externalSignal?.aborted === true) onExternalAbort()
  else if (typeof externalSignal?.addEventListener === 'function') externalSignal.addEventListener('abort', onExternalAbort, { once: true })

  let returnedValue
  let rejected
  try {
    returnedValue = await Promise.race([
      runPromise.then((value) => ({ value }), (error) => ({ error })),
      abortPromise.then((reason) => ({ aborted: reason })),
      timeoutPromise.then((reason) => ({ aborted: reason })),
    ])
    if (returnedValue && 'error' in returnedValue) {
      rejected = returnedValue.error
    } else if (returnedValue && 'value' in returnedValue && !aborted && !fatalRefusal) {
      const value = returnedValue.value
      if (value !== undefined) {
        let text
        try {
          text = typeof value === 'string' ? `${value}\n` : `${util.inspect(value, { depth: null, colors: false, maxArrayLength: null, maxStringLength: null, breakLength: Infinity })}\n`
        } catch (error) {
          text = `[uninspectable return value: ${String(error?.message ?? error)}]\n`
        }
        appendOutput(text)
      }
    }
  } finally {
    settled = true
    clearTimeout(timeoutHandle)
    if (typeof externalSignal?.removeEventListener === 'function') externalSignal.removeEventListener('abort', onExternalAbort)
    for (const handle of timerHandles.values()) {
      clearTimeout(handle)
      clearInterval(handle)
    }
    timerHandles.clear()
  }
  // The VM has stopped (timeout/abort/protocol). Its abort signal is already
  // delivered to every in-flight handler; wait for them to settle before the
  // provider reports interruption so no handler can commit after that report.
  if (pendingCalls.size > 0) await Promise.allSettled([...pendingCalls])

  const logs = outputText.length > 0 ? [{ type: 'text', text: outputText }] : []
  const fatal = /** @type {any} */ (fatalRefusal)
  if (fatal) {
    return /** @type {any} */ ({ [RESULT]: true, output: logs, outputTruncated: false, error: { kind: 'refusal', fatal: true, code: fatal.code, message: fatal.message } })
  }
  const reason = /** @type {any} */ (failureReason)
  if (aborted && reason) {
    return /** @type {any} */ ({ [RESULT]: true, output: logs, outputTruncated: false, error: { ...reason } })
  }
  if (rejected) {
    const kind = rejected?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? 'timeout' : 'exception'
    return /** @type {any} */ ({ [RESULT]: true, output: logs, outputTruncated: false, error: { kind, message: String(rejected?.message ?? rejected) } })
  }
  return /** @type {any} */ ({ [RESULT]: true, output: logs, outputTruncated: false })
}

/** @param {string} kind @param {string} message */
function failure(kind, message) {
  return /** @type {any} */ ({ [RESULT]: true, output: [], outputTruncated: false, error: { kind, message } })
}

/**
 * Generated VM prelude. It captures and deletes the host bridge globals, builds
 * the tower.* proxies from the allowed method list generated from the ACL and
 * installs only ECMAScript/timers/console/inspect/Image facilities.
 * @param {{ allowedMethods: string[], knownMethods: string[], namespaces: string[] }} input
 */
function buildPrelude({ allowedMethods, knownMethods, namespaces }) {
  return [
    "'use strict';",
    `const __allowed = new Set(${JSON.stringify(allowedMethods)});`,
    `const __known = new Set(${JSON.stringify(knownMethods)});`,
    `const __namespaces = ${JSON.stringify(namespaces)};`,
    'const __call = globalThis.__towerCall;',
    'const __emit = globalThis.__towerEmit;',
    'const __schedule = globalThis.__towerSchedule;',
    'const __clear = globalThis.__towerClearTimer;',
    'delete globalThis.__towerCall; delete globalThis.__towerEmit; delete globalThis.__towerSchedule; delete globalThis.__towerClearTimer;',
    'const __makeCall = (method) => async (...args) => {',
    '  if (args.length > 1) { const error = new Error(method + " takes exactly one plain object argument"); error.code = "invalid-argument"; throw error; }',
    '  const raw = await __call(method, JSON.stringify(args));',
    '  const message = JSON.parse(raw);',
    '  if (message && message.ok === true) return message.value;',
    '  const error = new Error(message && message.error ? message.error.message : "tower_script call failed");',
    '  error.code = message && message.error ? message.error.code : "tool-internal";',
    '  error.name = "TowerFacadeError";',
    '  throw error;',
    '};',
    'const __tower = {};',
    'for (const ns of __namespaces) {',
    '  const target = Object.create(null);',
    '  for (const full of __allowed) {',
    '    if (full.slice(0, ns.length + 1) !== ns + ".") continue;',
    '    const verb = full.slice(ns.length + 1);',
    '    Object.defineProperty(target, verb, { value: __makeCall(full), enumerable: true, writable: false, configurable: false });',
    '  }',
    '  const label = "tower." + ns;',
    '  const proxy = new Proxy(Object.freeze(target), {',
    '    get(t, prop, receiver) {',
    '      if (typeof prop === "symbol") {',
    '        if (prop === Symbol.toPrimitive) return () => label;',
    '        return Reflect.get(t, prop, receiver);',
    '      }',
    '      if (Object.prototype.hasOwnProperty.call(t, prop)) return t[prop];',
    '      // #469: language coercion, inspection and reflection probes must never',
    '      // become facade RPCs. Only genuine unknown method names reach __makeCall.',
    '      if (prop === "then" || prop === "toJSON" || prop === "inspect" || prop === "constructor" || prop === "prototype" || prop === "__proto__") return undefined;',
    '      if (prop === "toString" || prop === "toLocaleString") return () => label;',
    '      if (prop === "valueOf") return () => proxy;',
    '      if (prop === "hasOwnProperty" || prop === "isPrototypeOf" || prop === "propertyIsEnumerable" || prop === "__defineGetter__" || prop === "__defineSetter__" || prop === "__lookupGetter__" || prop === "__lookupSetter__") return Object.prototype[prop];',
    '      return __makeCall(ns + "." + prop);',
    '    },',
    '    has(t, prop) { return typeof prop === "string" && Object.prototype.hasOwnProperty.call(t, prop); },',
    '    set() { return false; },',
    '    deleteProperty() { return false; },',
    '    defineProperty() { return false; },',
    '  });',
    '  Object.defineProperty(__tower, ns, { value: proxy, enumerable: true, writable: false, configurable: false });',
    '}',
    'Object.freeze(__tower);',
    'Object.defineProperty(globalThis, "tower", { value: __tower, enumerable: true, writable: false, configurable: false });',
    'const __console = {};',
    'for (const name of ["log", "info", "debug", "warn", "error", "trace", "dir", "table"]) __console[name] = (...args) => __emit(name === "dir" || name === "table" ? "inspect" : "console", args);',
    'Object.defineProperty(globalThis, "console", { value: Object.freeze(__console), enumerable: false, writable: true, configurable: true });',
    'const __inspect = (...values) => __emit("inspect", values);',
    'Object.defineProperty(globalThis, "inspect", { value: __inspect, enumerable: false, writable: true, configurable: true });',
    'class Image { constructor(path, attachment) { this.path = path; this.attachment = attachment; Object.freeze(this); } }',
    'Object.defineProperty(globalThis, "Image", { value: Image, enumerable: false, writable: true, configurable: true });',
    'const __setTimeout = (callback, delay, ...args) => __schedule("timeout", delay, callback, args);',
    'const __setInterval = (callback, delay, ...args) => __schedule("interval", delay, callback, args);',
    'Object.defineProperties(globalThis, {',
    '  setTimeout: { value: __setTimeout, enumerable: false, writable: true, configurable: true },',
    '  setInterval: { value: __setInterval, enumerable: false, writable: true, configurable: true },',
    '  clearTimeout: { value: (id) => __clear(id), enumerable: false, writable: true, configurable: true },',
    '  clearInterval: { value: (id) => __clear(id), enumerable: false, writable: true, configurable: true },',
    '  queueMicrotask: { value: (callback) => Promise.resolve().then(callback), enumerable: false, writable: true, configurable: true },',
    '});',
  ].join('\n')
}
