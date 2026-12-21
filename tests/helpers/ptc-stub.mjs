// Test-only fake Host PTC service for legacy mock Cordis contexts.
// Production startup still requires the real ctx.ptcRuntime (host/ptc-floor.js).
const PTC_RUNTIME_STUB = Object.freeze({
  language: 'typescript',
  isolation: 'process',
  programFormat: 'function-body',
  timeout: Object.freeze({ defaultMs: 60000, maxMs: 120000 }),
  executionInstructions: '',
  resolve(request) { return Object.freeze({ ...request }) },
  async run() { return { output: [], outputTruncated: false, error: { kind: 'protocol', message: 'test stub only' } } },
  async release() {},
})

const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, 'ptcRuntime')
if (!descriptor || descriptor.configurable !== false) {
  Object.defineProperty(Object.prototype, 'ptcRuntime', {
    configurable: true,
    enumerable: false,
    get() {
      // Only plain mock Host contexts with Cordis-like tools/effect methods inherit the stub.
      return this && typeof this === 'object' && typeof this.get === 'function' && this.tools && typeof this.tools.register === 'function' ? PTC_RUNTIME_STUB : undefined
    },
  })
}
export { PTC_RUNTIME_STUB }
