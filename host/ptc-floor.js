// Hard Host floor for 3.0.0 (ADR 0026, #278): DSH 0.3.0-rc.2+ with the PTC
// runtime service `ctx.ptcRuntime`. Measured against the installed 0.4.0-rc.1
// provider source (@deepseek-ai/dsh-ptc-runtime and dsh-ptc-runtime-node):
// PtcRuntime still subclasses Cordis Service with name "ptcRuntime" and still
// declares `language`, `isolation`, `programFormat`, `timeout`,
// `executionInstructions`, `retainsState`, `release(owner)`, `resolve(request)`
// and `run(spec)`. The 0.4 removals (executionMode, scriptPersistence,
// replScoped, ./configuration and writable PTC configuration) are fields Tower
// never reads. The 0.3.0-rc.4 source measured the same seam Tower requires:
// language + resolve + run; it never falls back to old native Tower tools.
// Tower's own VM-backed provider (adapters/ptc-vm.js) then runs tower_script
// behind isolated role-generated tower.* bindings.
// @ts-check
import { TowerToolError } from '../domain/errors.js'

/** Minimum DSH release carrying the PTC runtime service. */
export const REQUIRED_DSH_FLOOR = '0.3.0-rc.2'

/** Remedy copy shared by startup failure and the doctor row. */
export const PTC_RUNTIME_REMEDY =
  'upgrade DeepSeek Harness to DSH 0.3.0-rc.2 or newer (a composition that provides ctx.ptcRuntime, e.g. the desktop bundle), reload the Tower plugin, and run doctor again; dsh-tower 3.0 has no legacy tower_* tools to fall back to'

/**
 * Read the Host service without throwing from a partial/mock context.
 * @param {any} ctx
 */
export function readHostPtcRuntime(ctx) {
  if (!ctx) return undefined
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get('ptcRuntime')
      if (service !== undefined) return service
    }
  } catch {
    // fall through to the direct property read
  }
  try {
    return ctx.ptcRuntime
  } catch {
    return undefined
  }
}

/**
 * Inspect the Host PTC runtime floor. Shared by startup and doctor so the two
 * cannot disagree. `supported` means the 0.3.0-rc.2+ provider contract shape
 * still published in 0.4.0-rc.1: a service with a language descriptor and
 * resolve/run methods. A missing or reshaped service fails with
 * `host-unsupported`; it is never guessed to be usable.
 * @param {any} ctx
 * @returns {{ ok: boolean, status: 'pass'|'fail', code: string, supported: boolean, present: boolean, detail: string, action?: string }}
 */
export function inspectHostPtcRuntime(ctx) {
  const runtime = readHostPtcRuntime(ctx)
  if (runtime === undefined || runtime === null) {
    return {
      ok: false,
      status: 'fail',
      code: 'host-unsupported',
      supported: false,
      present: false,
      detail: `dsh-tower 3.0 requires DSH ${REQUIRED_DSH_FLOOR}+ with the Host PTC runtime service ctx.ptcRuntime; this Host exposes no ptcRuntime service, so tower_script cannot start and no legacy tool fallback exists`,
      action: PTC_RUNTIME_REMEDY,
    }
  }
  const language = typeof runtime.language === 'string' ? runtime.language : ''
  const supported = typeof runtime.resolve === 'function' && typeof runtime.run === 'function' && language.length > 0
  if (!supported) {
    return {
      ok: false,
      status: 'fail',
      code: 'host-unsupported',
      supported: false,
      present: true,
      detail: `dsh-tower 3.0 requires the DSH ${REQUIRED_DSH_FLOOR}+ ctx.ptcRuntime provider contract (language + resolve(request) + run(spec)); the service present on this Host is missing ${!language ? 'language ' : ''}${typeof runtime.resolve !== 'function' ? 'resolve ' : ''}${typeof runtime.run !== 'function' ? 'run' : ''}`.trim(),
      action: PTC_RUNTIME_REMEDY,
    }
  }
  const format = typeof runtime.programFormat === 'string' ? runtime.programFormat : 'unspecified'
  return {
    ok: true,
    status: 'pass',
    code: 'host-unsupported',
    supported: true,
    present: true,
    detail: `ctx.ptcRuntime present (DSH ${REQUIRED_DSH_FLOOR}+ seam; language ${language}, format ${format}); tower_script runs in Tower's isolated VM provider`,
  }
}

/**
 * Startup gate: throw a clear, actionable failure before registering tools.
 * @param {any} ctx
 */
export function assertHostPtcRuntime(ctx) {
  const info = inspectHostPtcRuntime(ctx)
  if (!info.ok) {
    throw new TowerToolError('host-unsupported', `${info.detail}. Remedy: ${info.action}`, {
      nextAction: info.action,
      details: { requiredDsh: REQUIRED_DSH_FLOOR, service: 'ctx.ptcRuntime' },
    })
  }
  return info
}
