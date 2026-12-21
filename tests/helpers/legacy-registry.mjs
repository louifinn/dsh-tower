// Test-only legacy bridge for pre-3.0 test suites (M323 rework).
//
// Production registers ONLY tower_script + tower_mode + optional tower_reload
// (see host/tool-capabilities.js and index.js). Legacy behavioral suites still
// invoke the former tool names; this bridge re-registers the already-collected
// internal command definitions through the existing define() wrapper so those
// suites keep exercising their original behavioral coverage. No production
// entry imports this helper, and it adds no compatibility alias to the plugin.
import * as real from '../../host/tool-registry.js'
import { define, runtimeState } from '../../host/tool-runtime.js'
import { apply as applyReal } from '../../index.js'

export { inject } from '../../index.js'
export * from '../../host/tool-registry.js'

/** Real production registerTowerTools() without legacy bridge definitions. */
export function registerTowerToolsFacadeOnly(ctx, options) {
  return real.registerTowerTools(ctx, options)
}

/** Real production apply() without the legacy bridge, for surface/doctor truth tests. */
export function applyFacadeOnly(ctx, config) {
  return applyReal(ctx, config)
}

/** Test-only legacy bridge for suites that mount the real plugin with apply(). */
export function apply(ctx, config) {
  const result = applyReal(ctx, config)
  registerLegacy(ctx)
  return result
}

function registerLegacy(ctx) {
  const previous = runtimeState.collectOnly
  runtimeState.collectOnly = false
  try {
    for (const definition of [...runtimeState.facadeHandlers.values()]) {
      if (!definition || typeof definition.name !== 'string' || definition.name === 'tower_script') continue
      try { define(ctx, definition) } catch { /* a fixture context may omit optional Host services */ }
    }
  } finally {
    runtimeState.collectOnly = previous
  }
}

export function registerTowerTools(ctx, options) {
  const result = real.registerTowerTools(ctx, options)
  registerLegacy(ctx)
  return result
}

export function registerCoreTowerTools(ctx, options) {
  const result = real.registerCoreTowerTools(ctx, options)
  registerLegacy(ctx)
  return result
}

export function registerAllCapabilities(ctx, options) {
  const result = real.registerAllCapabilities(ctx, options)
  registerLegacy(ctx)
  return result
}

export function registerBatchCapability(ctx) {
  const result = real.registerBatchCapability(ctx)
  registerLegacy(ctx)
  return result
}

export function registerImportCapability(ctx) {
  const result = real.registerImportCapability(ctx)
  registerLegacy(ctx)
  return result
}

export function registerLeasesCapability(ctx) {
  const result = real.registerLeasesCapability(ctx)
  registerLegacy(ctx)
  return result
}

export function registerTestsCapability(ctx) {
  const result = real.registerTestsCapability(ctx)
  registerLegacy(ctx)
  return result
}

export function registerHmrCapability(ctx, options) {
  const result = real.registerHmrCapability(ctx, options)
  registerLegacy(ctx)
  return result
}
