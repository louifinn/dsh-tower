// Tower configuration: process-local profile snapshot and repository layer.
//
// The pure Schemastery schema, default resolution, and raw-config validation
// live in domain/config/schema.js (#56 P2a). This module keeps only the layers
// that need process or filesystem state:
//
//   profile -> the raw config `apply()` received, resolved with code defaults
//              on every read (runtimeConfig)
//   repo    -> <git-common-dir>/dsh-tower/config.json merged over the profile
//
// `Config` and `resolveTowerConfig` are re-exported for compatibility; new
// code should import them from domain/config/schema.js.
import { fsp } from '../adapters/store-fs.js'
import path from 'node:path'
import {
  Config,
  DEFAULT_DENY_TOOLS,
  assertKnownKeys,
  assertAutoCleanupValues,
  assertForgeValues,
  assertPerfValues,
  assertSafeKeys,
  assertUiValues,
  clone,
  deepMerge,
  isPlainObject,
  normalizeLegacy,
  resolveTowerConfig,
} from '../domain/config/schema.js'
import { TowerToolError } from '../domain/errors.js'
import { materializeVolatile, resolveReviewPolicy, reviewUnavailable } from '../domain/integration/review.js'
import { assertSpawnConfigAllowed, resolveRepoRoutingSelection, validateRepoRoutingLayer } from '../domain/routing/model-pool.js'

export { Config, DEFAULT_DENY_TOOLS, resolveTowerConfig }

const REPO_CONFIG_MAX_BYTES = 1024 * 1024

// The last raw profile config `apply()` received; repository config is merged
// over it so a repo can tune spawn/merge/review without editing the profile.
//
// #M40: this must stay the *raw* object. A `.volatile()` field arrives as a
// live reference that Cordis updates in place on a settings write, and cloning
// (JSON) would freeze a copy and hide the new value from runtimeConfig(). Only
// readers that need plain data (profileConfig) materialize it.
let profileRaw = {}

// Live Host allowed-route policy reader supplied by the composition root for
// load-time validation (ADR 0027). Null in pure embedder/test resolution.
let hostPolicyReader = null

/**
 * Configure the process-local profile snapshot. When the Host composition
 * supplies `options.hostPolicy`, the resolved profile's model pool is checked
 * against the current Host subagent allowed-route set at load; a violation
 * fails with `model-route-not-allowed` naming alias, route and remedy.
 * @param {any} config
 * @param {{ hostPolicy?: () => any }} [options]
 */
export function configureRuntime(config, options = {}) {
  profileRaw = config ?? {}
  hostPolicyReader = typeof options?.hostPolicy === 'function' ? options.hostPolicy : null
  const resolved = resolveTowerConfig(profileRaw)
  if (hostPolicyReader) {
    const policy = hostPolicyReader()
    assertSpawnConfigAllowed(resolved.spawn, policy, { label: 'Tower config' })
  }
  return resolved
}

export function runtimeConfig() {
  return resolveTowerConfig(profileRaw)
}

/** Raw profile config before defaults are materialized (for doctor warnings). */
export function profileConfig() {
  return clone(materializeVolatile(profileRaw)) ?? {}
}

export function repoConfigPath(commonDir) {
  return path.join(commonDir, 'dsh-tower', 'config.json')
}

/**
 * Read and validate <git-common-dir>/dsh-tower/config.json.
 * Returns the raw (legacy-normalized) object plus its path; missing is not an error.
 */
export async function readRepoConfig(commonDir) {
  const file = repoConfigPath(commonDir)
  let stat
  try {
    stat = await fsp.stat(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return { config: {}, path: file, present: false }
    throw new TowerToolError('config-invalid', `repo config at ${file} could not be read: ${String(error?.message ?? error)}`)
  }
  if (stat.size > REPO_CONFIG_MAX_BYTES) {
    throw new TowerToolError(
      'config-invalid',
      `repo config at ${file} is too large (${stat.size} bytes; limit ${REPO_CONFIG_MAX_BYTES})`,
    )
  }
  let text
  try {
    text = await fsp.readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { config: {}, path: file, present: false }
    throw new TowerToolError('config-invalid', `repo config at ${file} could not be read: ${String(error?.message ?? error)}`)
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new TowerToolError('config-invalid', `repo config at ${file} is not valid JSON: ${String(error?.message ?? error)}`)
  }
  if (!isPlainObject(parsed)) {
    throw new TowerToolError('config-invalid', `repo config at ${file} must be a JSON object`)
  }
  assertSafeKeys(parsed, `repo config at ${file}`)
  assertKnownKeys(parsed, `repo config at ${file}`)
  // ADR 0027 layering: a repository may only select spawn.defaults.{worker,
  // reviewer,survey}; it cannot define models, rules, followMain or permissions.
  validateRepoRoutingLayer(parsed.spawn, `repo config at ${file}`)
  try {
    // #348: perf thresholds are strict integers; schemastery alone would treat
    // an explicit null as absent and let the schema default win.
    assertPerfValues(parsed, `repo config at ${file}`)
    assertUiValues(parsed, `repo config at ${file}`)
    assertForgeValues(parsed, `repo config at ${file}`)
    // #406: the nested worktrees.autoCleanup section is strictly boolean per
    // layer; null/string/number values are refused instead of defaulted.
    assertAutoCleanupValues(parsed, `repo config at ${file}`)
    // Validate value types without letting the schema's defaults win over the
    // profile layer: merge into an empty raw object and discard the result.
    Config(parsed)
    // #M39: `review.mode` is the only review policy key since 2.8.0. Validate
    // its value here, before the layer can be merged; the removed boolean alias
    // is already rejected as an unknown key by `assertKnownKeys` above.
    resolveReviewPolicy(parsed.review)
  } catch (error) {
    throw new TowerToolError('config-invalid', `repo config at ${file} is invalid: ${String(error?.message ?? error)}`)
  }
  // #276: `ui.enabled` is a profile-wide Web Client switch; one browser page
  // serves every repository, so a repository layer cannot own it. Refuse the
  // key explicitly instead of accepting and silently ignoring it.
  if (parsed.ui !== undefined) {
    throw new TowerToolError(
      'config-invalid',
      `repo config at ${file} cannot set ui: the Web UI switch is profile-only; move ui.enabled to the profile config and remove the repository ui section`,
    )
  }
  return { config: normalizeLegacy(parsed), path: file, present: true }
}

/**
 * Effective config for one repository: profile config (already resolved with
 * code defaults) overridden by the repository config file. Tool arguments are
 * applied by the tool layer on top of this snapshot.
 */
export async function resolveRepoConfig(repo) {
  const base = runtimeConfig()
  const livePolicy = hostPolicyReader ? hostPolicyReader() : { mode: 'unavailable', routes: [] }
  const layer = await readRepoConfig(repo.commonDir)
  // ADR 0027: repository spawn.defaults selections must name profile-defined
  // pool aliases (or inherit) and satisfy the live Host allowed-route set.
  const repoDefaults = resolveRepoRoutingSelection(layer.config, base.spawn, {
    label: `repo config at ${layer.path}`,
    policy: livePolicy,
  })
  // An effective profile loaded earlier is re-checked against the live Host
  // allowed-route setting whenever a repository config resolves; the more
  // specific repository-selection refusal above is reported first.
  if (hostPolicyReader) assertSpawnConfigAllowed(base.spawn, livePolicy, { label: 'Tower config' })
  // The mode guard is a session/profile concern. A repository checkout may
  // only tighten it, never weaken denyTools, workspaceLock, allowAgentControl,
  // plan policy, or resume authorization.
  const repoLayer = { ...layer.config }
  delete repoLayer.mode
  delete repoLayer.section
  delete repoLayer.allowAgentControl
  const merged = deepMerge(base, repoLayer)
  const repoMode = layer.config.mode
  if (repoMode && typeof repoMode === 'object' && !Array.isArray(repoMode)) {
    merged.mode = { ...(merged.mode ?? {}) }
    if (repoMode.requireResumeAuthorization === true) merged.mode.requireResumeAuthorization = true
    if (repoMode.workspaceLock === true) merged.mode.workspaceLock = true
    if (repoMode.autoPauseGoal === true) merged.mode.autoPauseGoal = true
    if (repoMode.workspaceLockScope === 'all') merged.mode.workspaceLockScope = 'all'
    if (repoMode.planModePolicy === 'refuse') merged.mode.planModePolicy = 'refuse'
    if (repoMode.ralphPolicy === 'refuse') merged.mode.ralphPolicy = 'refuse'
    if (repoMode.allowAgentControl === false) merged.mode.allowAgentControl = false
    if (Array.isArray(repoMode.denyTools)) {
      merged.mode.denyTools = [...new Set([...(base.mode?.denyTools ?? DEFAULT_DENY_TOOLS), ...repoMode.denyTools])]
    }
    // The cross-process lock wait is tuning, not a mode-guard control, so the
    // repository layer may set it (for example a loaded CI checkout raises it).
    // `readRepoConfig` already validated the schema range; allowing it here is
    // what makes `mode.lockTimeoutMs` reach the state lock (Tower.withStateLock)
    // and the mode store (modes.lock) from a repository checkout.
    if (Number.isFinite(repoMode.lockTimeoutMs)) merged.mode.lockTimeoutMs = repoMode.lockTimeoutMs
  }
  if (!Array.isArray(merged.mode?.denyTools) || merged.mode.denyTools.length === 0) {
    merged.mode = { ...(merged.mode ?? {}), denyTools: [...DEFAULT_DENY_TOOLS] }
  }
  // #M39: the review policy is resolved per layer instead of deep-merging two
  // resolved shapes. A repository layer that names `review.mode` wins as a
  // whole; a layer that names no review key inherits the profile policy
  // untouched. `review.mode` is the only policy key since 2.8.0, so the
  // resolved object needs no alias mirror.
  const repoReview = repoLayer.review
  if (repoReview && typeof repoReview === 'object' && !Array.isArray(repoReview) && repoReview.mode !== undefined) {
    const repoPolicy = resolveReviewPolicy(repoReview)
    if (reviewUnavailable(base) && repoPolicy.mode !== 'off') {
      // The tool surface is fixed when the plugin applies: a profile with
      // review off never registered tower_review, so a repository may relax
      // review further but cannot re-enable a tool that does not exist.
      throw new TowerToolError(
        'config-invalid',
        `review.mode is off in the profile, so tower_review is not registered; repository config cannot set review.mode:${repoPolicy.mode}. Set review.mode in the profile instead.`,
      )
    }
    merged.review = {
      ...(merged.review ?? {}),
      mode: repoPolicy.mode,
    }
  }
  // Only the validated selection reaches the effective routing layer; the
  // profile's models/followMain/rule/permissions are never replaced here.
  merged.spawn = {
    ...(base.spawn ?? {}),
    ...(merged.spawn ?? {}),
    defaults: { ...(base.spawn?.defaults ?? {}), ...repoDefaults },
    models: base.spawn?.models ?? {},
    rule: base.spawn?.rule ?? {},
    followMain: base.spawn?.followMain === true,
    agentCanEditRule: base.spawn?.agentCanEditRule === true,
  }
  merged.section = merged.mode?.promptSection ?? merged.section ?? ''
  return {
    ...merged,
    configPath: layer.path,
    repoConfigPresent: layer.present,
    profileConfigured: Object.keys(profileRaw).length > 0,
  }
}
