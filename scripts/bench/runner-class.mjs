// Portable runner-class provenance for the #417 perf gate.
//
// A wall-clock baseline is only comparable with a measurement taken on the
// same kind of runner. This module names that class from stable, portable
// inputs (CI provider, runner label, normalised image family, OS family,
// architecture and Node major) and records richer, non-identifying context
// (runner image version, CPU model/count/memory and load average when the OS
// exposes one). CPU model and instantaneous load are context for a human
// reading the provenance; they are deliberately not part of the class id,
// because a shared runner fleet varies both between allocations of the same
// labelled class. Volatile timestamps never enter this record.
import os from 'node:os'

export const RUNNER_CLASS_VERSION = 1

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmpty(value, max = 160) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max
}

/** Normalise a Node `process.platform` value to a portable OS family. */
export function normalizeOs(platform) {
  const value = String(platform ?? '').trim().toLowerCase()
  if (value === 'win32' || value === 'windows') return 'windows'
  if (value === 'darwin' || value === 'macos' || value === 'mac') return 'macos'
  if (value === 'linux') return 'linux'
  if (value === 'freebsd') return 'freebsd'
  return value || 'unknown'
}

/** Normalise a Node `process.arch` value to the architecture CI labels use. */
export function normalizeArch(arch) {
  const value = String(arch ?? '').trim().toLowerCase()
  if (value === 'x86_64' || value === 'amd64' || value === 'x64') return 'x64'
  if (value === 'aarch64' || value === 'arm64') return 'arm64'
  if (value === 'ia32' || value === 'x86' || value === 'i386') return 'x86'
  return value || 'unknown'
}

/** Major line of a Node version such as `v24.9.0`, or `null` when unusable. */
export function nodeMajorOf(node) {
  const match = /^v?(\d+)(?:\.|$)/.exec(String(node ?? '').trim())
  return match ? match[1] : null
}

/**
 * Normalise a hosted-runner image name to a stable family token. The image
 * version changes on every runner roll and is kept as context only; the
 * family (for example `ubuntu-26`) identifies the OS generation whose timing
 * behaviour differs from the next.
 */
export function normalizeImageFamily(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (!value) return null
  const compact = value.replace(/[_\s]+/g, '-')
  const ubuntu = /^ubuntu-?(\d+)(?:\.\d+)?$/.exec(compact)
  if (ubuntu) return `ubuntu-${ubuntu[1]}`
  const windows = /^(?:windows|win)-?(\d+)(?:\.\d+)*$/.exec(compact)
  if (windows) return `windows-${windows[1]}`
  const macos = /^(?:macos|mac-os|osx)-?(\d+)(?:\.\d+)*$/.exec(compact)
  if (macos) return `macos-${macos[1]}`
  const linux = /^linux-(\d+)(?:\.\d+)*$/.exec(compact)
  if (linux) return `linux-${linux[1]}`
  return compact.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || null
}

function classToken(value, fallback) {
  const text = String(value ?? '').trim().toLowerCase()
  if (!text) return fallback
  return text.replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || fallback
}

function imageInfo({ env, isGithub, osFamily, release, platform }) {
  const explicit = typeof env.DSH_PERF_RUNNER_IMAGE === 'string' ? env.DSH_PERF_RUNNER_IMAGE.trim() : ''
  if (explicit) {
    return {
      id: normalizeImageFamily(explicit),
      label: explicit,
      version: nonEmpty(env.DSH_PERF_RUNNER_IMAGE_VERSION, 120) ? env.DSH_PERF_RUNNER_IMAGE_VERSION.trim() : null,
      source: 'env:DSH_PERF_RUNNER_IMAGE',
    }
  }
  if (isGithub) {
    const rawId = nonEmpty(env.ImageOS, 120) ? env.ImageOS.trim() : null
    const rawVersion = nonEmpty(env.ImageVersion, 120) ? env.ImageVersion.trim() : null
    if (rawId || rawVersion) {
      return {
        id: rawId
          ? normalizeImageFamily(rawId)
          : rawVersion && /ubuntu/i.test(rawVersion)
            ? normalizeImageFamily(rawVersion.split(/[-_@ ]/)[0] ?? rawVersion)
            : null,
        label: rawId ?? rawVersion,
        version: rawVersion,
        source: 'github-actions:ImageOS/ImageVersion',
      }
    }
    return null
  }
  const raw = `${platform === 'win32' ? 'windows' : osFamily}-${String(release ?? '').trim()}`
  if (!release) return null
  return {
    id: normalizeImageFamily(raw),
    label: raw,
    version: String(release).trim(),
    source: 'node:os.release',
  }
}

function cpuInfo(cpus, totalMemoryBytes) {
  if (!Array.isArray(cpus) || cpus.length === 0) return null
  const first = cpus[0] && typeof cpus[0] === 'object' ? cpus[0] : {}
  const model = typeof first.model === 'string' && first.model.trim().length > 0 ? first.model.trim().slice(0, 160) : null
  const count = cpus.length
  const memory =
    typeof totalMemoryBytes === 'number' && Number.isFinite(totalMemoryBytes) && totalMemoryBytes > 0
      ? Math.round(totalMemoryBytes)
      : null
  return { model, count, totalMemoryBytes: memory }
}

function loadInfo(platform, loadavg) {
  if (normalizeOs(platform) === 'windows') return null
  if (!Array.isArray(loadavg) || loadavg.length < 3) return null
  const [oneMinute, fiveMinutes, fifteenMinutes] = loadavg
  if (![oneMinute, fiveMinutes, fifteenMinutes].every((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)) {
    return null
  }
  return {
    oneMinute: Math.round(oneMinute * 100) / 100,
    fiveMinutes: Math.round(fiveMinutes * 100) / 100,
    fifteenMinutes: Math.round(fifteenMinutes * 100) / 100,
  }
}

/** Canonical runner-class id derived from a runner context or its parts. */
export function runnerClassId(context) {
  if (!isPlainObject(context)) throw new TypeError('runner context must be an object')
  const provider = classToken(context.provider, 'local')
  const label = classToken(context.label, 'local')
  const osFamily = classToken(context.os ?? normalizeOs(context.platform), 'unknown')
  const arch = classToken(context.arch ?? 'unknown', 'unknown')
  const major = nodeMajorOf(context.nodeMajor ?? context.node) ?? classToken(context.nodeMajor, 'unknown')
  const imageFamily = normalizeImageFamily(context.image?.id ?? context.imageFamily ?? null)
  const segments = [provider, label]
  if (imageFamily) segments.push(imageFamily)
  segments.push(`${osFamily}-${arch}`, `node${major}`)
  return segments.join(':')
}

/**
 * Collect the runner provenance for the current process (or injected inputs
 * in tests). Never performs I/O; the only inputs are explicit options and the
 * standard `os`/`process` observations.
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   arch?: string,
 *   release?: string,
 *   type?: string,
 *   node?: string,
 *   cpus?: Array<{model?: string}>,
 *   totalmem?: number,
 *   loadavg?: number[] | null,
 * }} [options]
 */
export function collectRunnerContext(options = {}) {
  const env = isPlainObject(options.env) ? options.env : process.env ?? {}
  const platform = String(options.platform ?? process.platform)
  const arch = normalizeArch(options.arch ?? process.arch)
  const release = String(options.release ?? (typeof os.release === 'function' ? os.release() : ''))
  const type = String(options.type ?? (typeof os.type === 'function' ? os.type() : ''))
  const node = String(options.node ?? process.version)
  const nodeMajor = nodeMajorOf(node) ?? 'unknown'
  const cpus = options.cpus !== undefined ? options.cpus : typeof os.cpus === 'function' ? os.cpus() : []
  const totalMemoryBytes = options.totalmem !== undefined ? options.totalmem : typeof os.totalmem === 'function' ? os.totalmem() : null
  let loadavg = options.loadavg
  if (loadavg === undefined) {
    try {
      loadavg = typeof os.loadavg === 'function' ? os.loadavg() : null
    } catch {
      loadavg = null
    }
  }
  const isGithub =
    env.GITHUB_ACTIONS === 'true' ||
    (env.GITHUB_ACTIONS !== 'false' && typeof env.GITHUB_WORKFLOW === 'string' && env.GITHUB_WORKFLOW.trim().length > 0 && env.CI === 'true')
  const provider = isGithub ? 'github-actions' : 'local'
  let label = nonEmpty(env.DSH_PERF_RUNNER_LABEL, 120) ? env.DSH_PERF_RUNNER_LABEL.trim() : ''
  if (!label) {
    if (isGithub) {
      const runnerOs = nonEmpty(env.RUNNER_OS, 40) ? env.RUNNER_OS.trim().toLowerCase() : normalizeOs(platform)
      const runnerArch = normalizeArch(env.RUNNER_ARCH ?? arch)
      label = `${runnerOs}-${runnerArch}`
    } else {
      label = 'local'
    }
  }
  const osFamily = normalizeOs(platform)
  const image = imageInfo({ env, isGithub, osFamily, release, platform })
  const context = {
    schemaVersion: RUNNER_CLASS_VERSION,
    runnerClass: '',
    provider,
    label,
    os: osFamily,
    platform,
    arch,
    node,
    nodeMajor,
    image,
    cpu: cpuInfo(cpus, totalMemoryBytes),
    load: loadInfo(platform, loadavg),
    ci: isGithub
      ? {
          provider: 'github-actions',
          hosted:
            nonEmpty(env.RUNNER_ENVIRONMENT, 80)
              ? env.RUNNER_ENVIRONMENT.trim()
              : nonEmpty(env.RUNNER_NAME, 80) && /^GitHub Actions /i.test(String(env.RUNNER_NAME))
                ? 'github-hosted'
                : null,
          workflow: nonEmpty(env.GITHUB_WORKFLOW, 160) ? env.GITHUB_WORKFLOW.trim() : null,
          job: nonEmpty(env.GITHUB_JOB, 160) ? env.GITHUB_JOB.trim() : null,
          event: nonEmpty(env.GITHUB_EVENT_NAME, 80) ? env.GITHUB_EVENT_NAME.trim() : null,
        }
      : null,
  }
  context.runnerClass = runnerClassId(context)
  return context
}

/**
 * Validate a stored runner provenance object. Returns an array of problems
 * ([] when valid). A valid baseline capture needs a non-empty class id plus
 * the recorded OS and runner label; image/cpu/load context is optional for
 * captures recorded before those observations were added.
 * @param {any} runner
 * @returns {string[]}
 */
export function validateRunnerContext(runner) {
  const problems = []
  if (!isPlainObject(runner)) return ['runner provenance must be an object']
  if (!nonEmpty(runner.runnerClass, 240)) problems.push('runner.runnerClass must be a non-empty string')
  if (!nonEmpty(runner.os, 40)) problems.push('runner.os must be a non-empty string')
  if (!nonEmpty(runner.label, 120)) problems.push('runner.label must be a non-empty string')
  if (runner.arch !== undefined && !nonEmpty(runner.arch, 40)) problems.push('runner.arch must be a non-empty string when present')
  if (runner.node !== undefined && !nonEmpty(runner.node, 80)) problems.push('runner.node must be a non-empty string when present')
  if (runner.image !== undefined && runner.image !== null) {
    if (!isPlainObject(runner.image)) problems.push('runner.image must be an object or null')
    else if (runner.image.id !== null && runner.image.id !== undefined && !nonEmpty(runner.image.id, 120)) {
      problems.push('runner.image.id must be a non-empty string or null')
    }
  }
  if (runner.cpu !== undefined && runner.cpu !== null) {
    if (!isPlainObject(runner.cpu)) problems.push('runner.cpu must be an object or null')
    else if (runner.cpu.model !== null && runner.cpu.model !== undefined && !nonEmpty(runner.cpu.model, 200)) {
      problems.push('runner.cpu.model must be a non-empty string or null')
    }
  }
  if (runner.load !== undefined && runner.load !== null) {
    if (!isPlainObject(runner.load)) problems.push('runner.load must be an object or null')
    else {
      for (const key of ['oneMinute', 'fiveMinutes', 'fifteenMinutes']) {
        if (runner.load[key] !== undefined && runner.load[key] !== null) {
          if (typeof runner.load[key] !== 'number' || !Number.isFinite(runner.load[key]) || runner.load[key] < 0) {
            problems.push(`runner.load.${key} must be a finite non-negative number or null`)
          }
        }
      }
    }
  }
  return problems
}

/**
 * Derive a stable runner class from an older report's `meta.environment`
 * when no explicit runner provenance exists (for example a report produced
 * by an older harness or a synthetic test fixture). Returns null when even the
 * environment is absent.
 * @param {any} environment
 */
export function runnerClassFromEnvironment(environment) {
  if (!isPlainObject(environment)) return null
  const osFamily = normalizeOs(environment.platform ?? environment.os ?? '')
  if (!osFamily || osFamily === 'unknown') return null
  const arch = normalizeArch(environment.arch ?? 'unknown')
  const major = nodeMajorOf(environment.node ?? environment.nodeVersion) ?? 'unknown'
  return `environment:unlabelled:${osFamily}-${arch}:node${major}`
}
