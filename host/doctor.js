// Read-only environment contract and health checks for a Tower repository.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { fsp, freeSpace } from '../adapters/store-fs.js'
import { inspectActivityLog, readStateLock, readStateCommitLock, readGitLock, gitLockView } from '../adapters/store.js'
import { inspectArchive } from '../adapters/archive.js'
import { inspectStateVersion } from '../domain/state.js'
import { SCHEMA_VERSION } from '../domain/mission.js'
import { DEFAULT_MAX_REPORT_BYTES, completionReportBytes } from '../domain/missions/completion.js'
import { comparisonMode } from '../domain/scope.js'
import { hasTestReceipts } from '../domain/evidence.js'
import { configSurface } from '../domain/config/schema.js'
import { reviewPolicyView, reviewRequired } from '../domain/integration/review.js'
import { rosterDoctorFacts } from '../domain/integration/liveness.js'
import { parseBaseline, surfaceLine, SURFACE_BASELINE_FILE } from '../domain/surface.js'
import { assessHostVersion, diagnoseHostVersion, readCompatibility, resolveHostVersion } from './compatibility.js'
import { lockHoldsCheck } from './doctor-locks.js'
import { perfLatencyCheck } from './doctor-perf.js'
import { gitVersion, inspectDoctorWorktrees } from './doctor-worktrees.js'
import { budgetDegradeFields, budgetDegradeRow, createInspectBudget } from './inspect-budget.js'
import { profileConfig } from './config.js'
import { readOwnership } from './ownership.js'
import { workspaceIdentityCheck } from './doctor-identity.js'
import { agentKey, modeState } from './mode-state.js'
import { componentReport, componentSummary } from './capability-registry.js'
import { COMPONENT_ENABLE_HINTS, LEGACY_TOOL_REPLACEMENTS, isSubsystemRow } from './tool-profiles.js'
import {
  artifactAcceptanceCheck,
  commitLockFacts,
  diskSpaceCheck,
  foreignCapabilityCheck,
  loaderConflictCheck,
  orphanWorktreeCheck,
  readLoaderRows,
  stateLockFacts,
} from './doctor-acceptance.js'
import { observationTickCheck, observationTickStatus } from './tool-observers.js'
import { toolMaskCheck } from './tool-masks.js'
import { ralphStanceDoctorFact } from './ralph-stance.js'
import { forgeDoctorFacts } from '../domain/forge/doctor.js'
import { resolveBaseTip } from '../app/landing.js'
import { inspectHostPtcRuntime } from './ptc-floor.js'
import { modelRoutingCheck } from './doctor-model-routing.js'
import { planReviewCheck } from './doctor-plan-review.js'
import { planOwnershipRowsForDoctor } from './doctor-plan-ownership.js'
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
/** Read the committed concept-budget baseline read-only; null when absent. */
async function readSurfaceBaseline() {
  try {
    return parseBaseline(await fsp.readFile(path.join(PACKAGE_ROOT, SURFACE_BASELINE_FILE), 'utf8'))
  } catch {
    return null
  }
}

// #349: worktree health probes and the cached git version live in
// ./doctor-worktrees.js (size and budget boundary).
function check(id, status, detail, action) {
  return { id, status, detail, ...(action ? { action } : {}) }
}
/** #F69: name the preset row the reader sees, not the internal preset id. */
const presetLabel = (id) =>
  ({ 'tower-worker': 'Tower Worker preset', 'tower-reviewer': 'Tower Reviewer preset', 'tower-survey': 'Tower Survey preset', 'tower-survey-sandbox': 'Tower Survey Sandbox preset' }[id] ?? id)
/** Render a lock age the same way the state-lock checker does. */
function durationText(ms) {
  if (!Number.isFinite(ms)) return 'an unknown duration'
  return `${Math.max(0, Math.round(ms / 1000))} s`
}

/** Read the on-disk state version without loading, migrating, or locking. */
async function inspectStateSchema(paths) {
  try {
    const text = await fsp.readFile(paths.state, 'utf8')
    return inspectStateVersion(JSON.parse(text), paths.state)
  } catch (error) {
    return {
      status: 'invalid',
      currentVersion: null,
      supportedVersion: SCHEMA_VERSION,
      migrations: [],
      message: `tower state could not be inspected: ${String(error?.message ?? error)}`,
    }
  }
}

/**
 * Report the on-disk schema version and the migration that a write would apply.
 * Doctor never migrates: a read-only call must leave the file byte-identical.
 */
function stateSchemaReport(info) {
  const stateSchema = {
    currentVersion: info.currentVersion,
    supportedVersion: info.supportedVersion,
    migrations: info.migrations ?? [],
    status: info.status,
  }
  if (info.status === 'current') {
    return {
      stateSchema,
      check: check('state-schema', 'pass', `schemaVersion ${info.currentVersion} is current`),
    }
  }
  if (info.status === 'migratable') {
    return {
      stateSchema,
      check: check(
        'state-schema',
        'warn',
        `schemaVersion ${info.currentVersion} is older than ${info.supportedVersion}; the next locked write migrates it and keeps state.json.v${info.currentVersion}.bak`,
        'a write tool applies the migration; a read-only tool only migrates in memory',
      ),
    }
  }
  if (info.status === 'newer') {
    return {
      stateSchema,
      check: check(
        'state-schema',
        'fail',
        `schemaVersion ${info.currentVersion} is newer than this build supports (${info.supportedVersion}); state was written by a newer dsh-tower`,
        'upgrade dsh-tower; this build refuses to downgrade state.json',
      ),
    }
  }
  if (info.status === 'unmigratable') {
    return {
      stateSchema,
      check: check(
        'state-schema',
        'fail',
        `schemaVersion ${info.currentVersion} has no migration to ${info.supportedVersion}`,
        'restore a state.json written by a supported dsh-tower; this build will not guess at an unknown schema',
      ),
    }
  }
  return {
    stateSchema,
    check: check(
      'state-schema',
      'fail',
      info.message ?? 'state schemaVersion is unreadable',
      'restore a state.json this build can read, or initialize a new Tower repository',
    ),
  }
}

/**
 * Run every read-only diagnostic; never writes state or takes the state lock.
 * Rework N372.2: a budget this call creates owns a timer; dispose it in a
 * finally so a long-lived host does not keep an armed 10 s abort timer after
 * the run returned. A caller-provided budget stays owned by that caller.
 */
export async function runDoctor(input) {
  const providedBudget = input?.budget
  const ownedBudget = providedBudget ? null : createInspectBudget({ budgetMs: input?.budgetMs, now: input?.now, timer: input?.timer })
  const budget = providedBudget ?? ownedBudget
  try {
    return await runDoctorWithBudget({ ...input, now: input?.now }, budget)
  } finally {
    ownedBudget?.dispose()
  }
}

async function runDoctorWithBudget({ tower, ctx, agent, hostVersion, compatibilityFile, loaderRows, surface, now }, budget) {
  const checks = []
  let reportsReport = null
  let stateLockReport = null
  let commitLockReport = null
  let version = null
  if (!budget.expired) {
    version = await gitVersion({ signal: budget.signal, timeoutMs: Math.max(1, Math.min(5000, budget.remaining() || 1)) })
    if (version === null && budget.expired) budget.skip('git-version')
  } else {
    budget.skip('git-version')
  }
  checks.push(version ? check('git', 'pass', version) : budget.expired ? check('git', 'warn', 'git version was not checked before the doctor budget expired') : check('git', 'fail', 'git is not available', 'install Git and retry'))

  // #F65: an empty host version is absent and an install inside app.asar is unreadable by ordinary fs; resolve with provenance, then let diagnoseHostVersion judge it.
  const callerHostVersion = typeof hostVersion === 'string' && hostVersion.trim() ? hostVersion.trim() : null
  const hostReport = callerHostVersion
    ? { version: callerHostVersion, source: 'caller', authoritative: true, detail: `${callerHostVersion} was supplied to doctor by the caller`, probes: [], asar: null }
    : resolveHostVersion(ctx)
  const hostAssessment = assessHostVersion(hostReport.version, readCompatibility(compatibilityFile))
  const hostDiagnosis = diagnoseHostVersion(hostReport, hostAssessment)
  checks.push(check('host-version', hostDiagnosis.status, hostDiagnosis.detail, hostDiagnosis.action))
  // ADR 0026 hard floor: doctor reports a missing/unsupported ctx.ptcRuntime
  // as a failure with the same remedy startup uses; never a legacy fallback.
  const ptcRuntime = inspectHostPtcRuntime(ctx)
  checks.push(check('ptc-runtime', ptcRuntime.status, ptcRuntime.detail, ptcRuntime.action))

  const rows = Array.isArray(loaderRows)
    ? loaderRows
    : (() => {
        try {
          return readLoaderRows(ctx?.get?.('loader') ?? ctx?.loader)
        } catch {
          // loader inventory is optional
          return null
        }
      })()
  if (rows === null) {
    checks.push(check('loader-conflicts', 'warn', 'loader inventory unavailable; cannot detect co-installed Tower packages'))
  } else {
    checks.push(loaderConflictCheck(rows))
  }
  // #276: one-minor compatibility warning for a legacy separate UI bundle row.
  const legacyUi = Array.isArray(rows)
    ? rows.filter((row) => row && (row.id === 'tower-ui' || row.name === 'dsh-tower-ui' || (typeof row.name === 'string' && row.name.startsWith('dsh-tower-ui/'))))
    : null
  checks.push(
    legacyUi === null
      ? check('legacy-ui-bundle', 'warn', 'loader inventory unavailable; cannot detect a legacy separate Tower UI bundle row')
      : legacyUi.length === 0
        ? check('legacy-ui-bundle', 'pass', 'no legacy separate Tower UI bundle row')
        : check(
            'legacy-ui-bundle',
            'warn',
            `legacy separate Tower UI bundle row(s) still listed (${legacyUi.map((row) => `${row.id ?? '?'} (${row.name ?? '?'})`).join(', ')}); 3.0.0 merges the Web UI into dsh-tower, and this one-minor compatibility window (3.0.x; remove before 3.1.0) suppresses duplicate root UI registration; the explicit upgrade script surfaces and cleans the dependent profile entries with backups`,
            'run the explicit profile upgrade (`node scripts/upgrade-profile.mjs --profile <profile-dir> --version <version> --apply`) to detect and clean the legacy dsh-tower' + '-ui dependency, dsh.profile.bundles entry and loader row with backups, or remove the legacy dsh-tower' + '-ui row and package from the profile (pnpm remove dsh-tower' + '-ui in that profile, or dsh plugin --profile <name> remove dsh-tower' + '-ui), then reload the profile; keep only dsh-tower and use its configuration toggle only if the Web UI itself should be hidden',
          ),
  )
  // F188: the mask record the tool registration seam left behind, read-only.
  checks.push(toolMaskCheck(ctx))
  checks.push(check('repository', 'pass', `${tower.root} (common ${tower.commonDir})`))
  // The git mutex can legally be held for a whole merge (15 min default); report the holder so a stall has a cause (#93).
  const gitLock = gitLockView(await readGitLock(tower.paths))
  checks.push(
    gitLock.held
      ? check(
          'git-lock',
          'warn',
          `held by pid ${gitLock.pid ?? 'unknown'}${gitLock.phase ? ` (${gitLock.phase})` : ''} for ${durationText(gitLock.heldMs)}; the repo-scoped git mutex is busy`,
          'wait for the git mutation to finish; the Tower status report shows the same holder',
        )
      : check('git-lock', 'pass', 'free'),
  )
  const schemaInfo = await inspectStateSchema(tower.paths)
  let state = null
  /** @type {Awaited<ReturnType<typeof readOwnership>> | null} */
  let ownershipFacts = null
  /** @type {any} */
  let ownershipError = null
  try {
    state = await tower.load()
    checks.push(check('state', 'pass', `${tower.paths.state} revision ${state.revision}`))
    // One read of the same facts feeds the tower-owner and workspace-lock checks: doctor describes the lock/roster a takeover would see, without a second rule.
    try {
      ownershipFacts = await readOwnership(tower, { caller: null, state })
    } catch (error) {
      ownershipError = error
    }
    if (!state.towerAgentId) {
      checks.push(check('tower-owner', 'warn', 'state has no towerAgentId; write tools will fail closed', 're-run repository initialization with the restored session to re-claim ownership'))
    } else if (!ownershipFacts) {
      checks.push(
        check(
          'tower-owner',
          'warn',
          `ownership facts could not be read: ${String(ownershipError?.message ?? ownershipError ?? 'unknown error')}`,
          'inspect the mode store and workspace lock files, then re-run the environment health check',
        ),
      )
    } else {
      const ownership = ownershipFacts.snapshot
      const corrupt = ownership.blockers.find((blocker) => blocker.code === 'mode-store-corrupt')
      const live = ownership.blockers.find((blocker) => blocker.code === 'owner-live')
      if (corrupt) {
        // A corrupt mode store makes every mode save fail and makes takeover
        // fail closed: report it as a failure, not as an inactive-looking owner.
        checks.push(check('tower-owner', 'fail', corrupt.detail, 'action' in corrupt ? corrupt.action : undefined))
      } else if (live) {
        checks.push(check('tower-owner', 'pass', `bound to ${ownership.owner}; Tower mode is active${ownership.ownerLock ? ' with a live workspace lock' : ''}`))
      } else {
        const busy = ownership.blockers.filter((blocker) => blocker.code === 'owner-busy').map((blocker) => blocker.detail)
        const workspaceLock = ownershipFacts.lock
        const detail = busy.length > 0
          ? `owner ${ownership.owner} appears inactive (Tower mode ${ownership.ownerMode}) but ${busy.join('; ')}`
          : `owner ${ownership.owner} appears inactive (Tower mode ${ownership.ownerMode}${workspaceLock?.held ? `, ${workspaceLock.stale ? 'stale' : 'live'} workspace lock` : ''})`
        checks.push(check(
          'tower-owner',
          'warn',
          detail,
          busy.length > 0
            ? 'stop the live roster agents or release the foreign workspace lock, then take over the repository (give a reason)'
            : 'in the new session, take over the repository (give a reason) to claim it without deleting its history',
        ))
      }
    }
  } catch (error) {
    checks.push(check('state', 'fail', String(error?.message ?? error), 'initialize the repository or restore the state file'))
  }
  const sessionKey = agentKey(agent)
  const lockCommonDir = (sessionKey ? modeState.get(sessionKey)?.lock?.commonDir : null)
    ?? (sessionKey ? ownershipFacts?.modes?.[sessionKey]?.lock?.commonDir : null)
    ?? null
  checks.push(await workspaceIdentityCheck({ tower, state, agent, lockCommonDir }))
  const schemaReport = stateSchemaReport(schemaInfo)
  checks.push(schemaReport.check)
  // #249: a deleted base branch is not a dead repository while the recorded anchor still resolves; warn with the runnable recreate route, never fail.
  if (state) try {
    const anchor = await resolveBaseTip(tower, state)
    const short = anchor.commit.slice(0, 12)
    checks.push(anchor.source === 'base'
      ? check('base', 'pass', `base "${anchor.base}" resolves to ${short}`)
      : check('base', 'warn', `base "${anchor.base}" has no local refs/heads/${anchor.base}; the recorded ${anchor.ref} still resolves at ${short}. To recreate it: git branch ${anchor.base} ${anchor.commit} then run tower.repo.init({ base: "${anchor.base}", reanchor: true }) inside tower_script`))
  } catch { /* both anchors gone: the merge gate already fails with the runnable steps */ }
  // Scope matching is only as good as the detected filesystem mode (#90).
  // Doctor never probes: a read-only call must not create files. A legacy state
  // that has not been re-initialized therefore reports the safe exact default.
  const caseInsensitive =
    state && (state.caseInsensitive === true || state.caseInsensitive === false) ? state.caseInsensitive : null
  const comparison = comparisonMode(caseInsensitive)
  checks.push(
    caseInsensitive === null
      ? check(
          'case-mode',
          'warn',
          `caseInsensitive: not detected; scope matching uses ${comparison} comparison`,
          'initialize the repository on a writable checkout to probe and record the filesystem mode',
        )
      : check(
          'case-mode',
          'pass',
          `caseInsensitive: ${caseInsensitive}; scope matching uses ${comparison} comparison`,
        ),
  )
  const config = tower.config ?? {}
  const profile = profileConfig()
  const staleDefaults = []
  // #M66: `review.mode` is the only review policy key now; the one-release
  // `review.requireReview` alias is removed and rejected at resolution. A
  // profile that names no mode relies on the default (optional), so say so
  // rather than letting a reader assume review is enforced.
  if (profile.review && profile.review.mode === undefined) {
    staleDefaults.push('review.mode defaults to optional')
  }
  if (profile.mode && profile.mode.allowAgentControl === undefined) {
    staleDefaults.push('mode.allowAgentControl now defaults to true (2.0.4)')
  }
  checks.push(
    staleDefaults.length > 0
      ? check('default-reversals', 'warn', staleDefaults.join('; '), 'pin the key explicitly in the profile if the old posture is required')
      : check('default-reversals', 'pass', 'profile does not rely on a reversed default'),
  )
  checks.push(
    check(
      'config',
      config.configPath && config.repoConfigPresent ? 'pass' : 'warn',
      config.repoConfigPresent ? `repo config ${config.configPath}` : `repo config not present (${config.configPath ?? 'unknown'})`,
      'optional: add the Tower config file under <git-common-dir>/dsh-tower/',
    ),
  )
  // ADR 0027 (#359): read-only model pool/routes/legacy-key diagnostics.
  checks.push(await modelRoutingCheck({ ctx, config: tower.config, profile }))
  // ADR 0021 (#267): plan auto-review row only when enabled; default-off doctor output is unchanged.
  const planReviewRow = planReviewCheck(state, tower.config)
  if (planReviewRow) checks.push(planReviewRow)
  checks.push(...(await planOwnershipRowsForDoctor(tower, state, { now }))) // #454 read-only plan ownership discrepancy row
  const forgeDoctor = forgeDoctorFacts(state, tower.config)

  if (forgeDoctor.check) checks.push(forgeDoctor.check)
  // #M76: report the bounding policy and the live/rotated bytes so an unexpectedly
  // large log has a visible cause; a missing path is a fixture limit, not a failure.
  const activityLog =
    typeof tower.paths.activity === 'string'
      ? await inspectActivityLog(tower.paths.activity, config.activity ?? {}).catch((error) => ({
          error: String(error?.message ?? error),
        }))
      : { error: 'activity log path is not available' }
  if ('error' in activityLog) {
    checks.push(check('activity-log', 'warn', `activity log could not be inspected: ${activityLog.error}`))
  } else {
    const segmentCount = activityLog.segments.length
    const rotation = activityLog.rotationEnabled
      ? `cap ${activityLog.maxBytes} B, retention ${activityLog.retention}`
      : 'rotation disabled (activity.maxBytes is 0)'
    checks.push(
      check(
        'activity-log',
        activityLog.rotationEnabled ? 'pass' : 'warn',
        `activity.jsonl ${activityLog.liveBytes} B live + ${segmentCount} rotated segment(s) ${activityLog.rotatedBytes} B (${rotation})`,
        activityLog.rotationEnabled
          ? undefined
          : 'raise the activity-log size cap above 0 in the profile or repository configuration to bound the log',
      ),
    )
  }
  // #228: one free-space reading of the state directory covers state, activity, archive and locks.
  checks.push(diskSpaceCheck(await freeSpace(tower.paths.dir ?? tower.commonDir)))
  // #M39: the resolved review mode is its own diagnostic fact. `off` is a
  // supported, intentional posture (not a degradation), so it is a pass whose
  // detail says exactly what is unavailable.
  const reviewPolicy = reviewPolicyView(config)
  checks.push(check('review', 'pass', reviewPolicy.detail))
  // #84: report the concept-budget surface instead of implying it. The counts
  // are the live schema/tool surface; the date is the committed baseline, so a
  // reader sees both the number and the decision it was frozen at.
  const configCounts = configSurface()
  const baseline = await readSurfaceBaseline()
  const toolCount = Number.isInteger(surface?.tools) ? surface.tools : null
  const surfaceCounts = {
    configKeys: configCounts.count,
    sections: configCounts.sections.length,
    tools: toolCount,
  }
  const surfaceReport = {
    ...surfaceCounts,
    baselineDate: baseline?.date ?? null,
    line: surfaceLine(surfaceCounts),
  }
  checks.push(
    toolCount === null
      ? check('surface', 'warn', `${surfaceReport.line} (tool count unavailable; pass the registered surface)`)
      : check(
          'surface',
          'pass',
          `${surfaceReport.line}${baseline?.date ? ` (baseline ${baseline.date})` : ''}`,
          baseline?.date ? undefined : `commit ${SURFACE_BASELINE_FILE} so growth is compared against a decision`,
        ),
  )
  const presets = ctx.get?.('agentPresets')
  const reviewerRequired = reviewRequired(config)
  if (presets && typeof presets.list === 'function') {
    try {
      const available = (await presets.list()).map((entry) => String(entry.id))
      const worker = config.spawn?.workerPreset ?? 'tower-worker'
      const reviewer = config.spawn?.reviewerPreset ?? 'tower-reviewer'
      const required = reviewerRequired ? [worker, reviewer] : [worker]
      const missing = required.filter((id) => !available.includes(id))
      // #121/#M39: `preset-tower-reviewer` is a conditional component. Its off
      // state is supported while review is off or optional; with
      // `review.mode:required` it is a fail, because no independent review can
      // be dispatched.
      if (missing.length === 0) {
        const reviewerNote = available.includes(reviewer)
          ? `reviewer=${presetLabel(reviewer)}`
          : `reviewer=${presetLabel(reviewer)} (Tower Reviewer preset switched off in the plugin page)`
        checks.push(check('presets', 'pass', `worker=${presetLabel(worker)} ${reviewerNote}`))
      } else {
        const requiredNote =
          reviewerRequired && missing.includes(reviewer)
            ? ' (review before merging is required, so the Tower Reviewer preset may not be switched off)'
            : ''
        checks.push(
          check(
            'presets',
            'fail',
            `missing preset(s): ${missing.map(presetLabel).join(', ')}${requiredNote}`,
            'switch the missing preset row back on in the plugin page and restart DSH, or choose a registered preset on the plugin configuration form',
          ),
        )
      }
    } catch (error) {
      checks.push(check('presets', 'warn', `preset registry unavailable: ${String(error?.message ?? error)}`))
    }
  } else {
    checks.push(check('presets', 'warn', 'agentPresets service is unavailable'))
  }
  // #121: report a disabled optional row with its exact "disabled by component <id>"
  // reason instead of letting it vanish from the tool surface.
  const components = await componentReport(ctx)
  // #163 Phase 5: a default-off subsystem is reported per row with the exact
  // enable step, so "off" never reads as "deleted". The same table is in
  // docs/reference/tools.md and docs/reference/component-surface.md.
  const subsystemRows = components.disabled
    .filter((entry) => isSubsystemRow(entry.id))
    .map((entry) => ({ id: entry.id, tool: COMPONENT_ENABLE_HINTS[entry.id]?.tool ?? null, enable: COMPONENT_ENABLE_HINTS[entry.id]?.enable ?? ('remove `disabled: true` from the ' + entry.id + ' row in cordis.patch.yml and restart DSH') }))
  checks.push(
    components.disabled.length > 0
      ? check(
          'components',
          'warn',
          componentSummary(components) + (subsystemRows.length > 0 ? '; ' + subsystemRows.map((entry) => entry.id + ' (' + (entry.tool ?? 'no tool') + ') is off, not deleted: ' + entry.enable).join('; ') : ''),
          'switch the row named in the detail back on in the plugin page (remove its disabled setting) and restart DSH',
        )
      : check('components', 'pass', componentSummary(components)),
  )

  // #163 Phase 5 / #422 R470: an old tool name in mode.denyTools is not
  // silently ignored, but the row never echoes the retired tool id as advice.
  // It reports the offending config indexes and the callable 3.0 replacement
  // surface only: a registered direct tool or an existing tower_script facade
  // call from LEGACY_TOOL_REPLACEMENTS.
  const deniedTools = Array.isArray(config.mode?.denyTools) ? config.mode.denyTools.map(String) : []
  const legacyDenied = deniedTools
    .map((name, index) => ({ index, replacement: Object.hasOwn(LEGACY_TOOL_REPLACEMENTS, name) ? LEGACY_TOOL_REPLACEMENTS[name] : null }))
    .filter((entry) => entry.replacement !== null)
  const legacyReplacements = legacyDenied.map((entry) => `mode.denyTools[${entry.index}] -> ${entry.replacement}`).join('; ')
  checks.push(
    legacyDenied.length > 0
      ? check(
          'deprecated-tool-names',
          'warn',
          `mode.denyTools entries ${legacyDenied.map((entry) => `[${entry.index}]`).join(', ')} are legacy removed tool names that no longer exist and deny nothing; replace each entry with the callable 3.0 surface: ${legacyReplacements}`,
          `replace each legacy entry with its callable 3.0 surface shown in the detail (${legacyReplacements}); the removed tool no longer exists, so the entry denies nothing`,
        )
      : check('deprecated-tool-names', 'pass', 'mode.denyTools names no removed tool'),
  )

  // #131: `spawn.requireLease` is acquired through `tower_resource`, which belongs
  // to the tower-leases row. The runtime preconditions refuse this combination, so
  // the doctor reports it first and names both remedies instead of letting it
  // surface as a lease-busy from every spawn.
  const requiredLease = String(config.spawn?.requireLease ?? '').trim()
  if (requiredLease) {
    const leasesDisabled = components.disabled.some((entry) => entry.id === 'tower-leases')
    checks.push(
      leasesDisabled
        ? check(
            'spawn-lease',
            'fail',
            `A lease "${requiredLease}" is required before an execution agent starts, but Lease coordination is switched off in the plugin page, so no lease can be acquired`,
            'switch Lease coordination back on in the plugin page and restart DSH, or clear the lease requirement on the plugin configuration form',
          )
        : check('spawn-lease', 'pass', `A lease "${requiredLease}" is required and Lease coordination is on`),
    )
  }

  const subagents = ctx.get?.('subagents')
  checks.push(subagents ? check('subagents', 'pass', 'service mounted') : check('subagents', 'fail', 'subagents service is unavailable', 'enable the subagent bundle'))
  const hmr = ctx.get?.('hmr')
  checks.push(hmr ? check('hmr', 'pass', 'service mounted') : check('hmr', 'warn', 'HMR is not mounted; /tower reload is unavailable'))
  checks.push(observationTickCheck(observationTickStatus()))
  if (state) {
    const stateLock = stateLockFacts(await readStateLock(tower.paths))
    stateLockReport = stateLock.report
    checks.push(stateLock.check)
    // #F71: a leftover commit mutex makes every state write fail with
    // state-commit-busy; report it next to the state lock so the recovery
    // command is visible instead of requiring a manual file deletion.
    const commitLock = commitLockFacts(await readStateCommitLock(tower.paths))
    commitLockReport = commitLock.report
    checks.push(commitLock.check)
    const lockDir = path.join(tower.commonDir, 'dsh-tower', 'tower.lock')
    // Same ownership facts as the tower-owner check above: no second lock read
    // with a different rule, and no duplicated roster/mode logic.
    const workspaceLock = ownershipFacts?.lock ?? null
    if (!workspaceLock) {
      checks.push(
        check(
          'workspace-lock',
          'warn',
          `workspace lock ${lockDir} could not be inspected${ownershipError ? `: ${String(ownershipError?.message ?? ownershipError)}` : ''}`,
          'inspect the lock path and re-run the environment health check',
        ),
      )
    } else if (workspaceLock.corrupt) {
      checks.push(
        check(
          'workspace-lock',
          'warn',
          `workspace lock ${lockDir} is unreadable or corrupt; ownership cannot be proven from it`,
          'confirm no writer is running, then move the corrupt lock file aside',
        ),
      )
    } else if (!workspaceLock.held) {
      checks.push(check('workspace-lock', 'pass', 'free'))
    } else {
      const holder = workspaceLock.holder?.sessionId ?? workspaceLock.holder?.agentId ?? 'unknown session'
      checks.push(
        check(
          'workspace-lock',
          workspaceLock.stale ? 'warn' : 'pass',
          `held by ${holder}${workspaceLock.stale ? ' (stale)' : ''}`,
          workspaceLock.stale
            ? 'a live holder is never stolen automatically; confirm the owning session exited, then take over the repository (give a reason) to claim it and release the orphan lock'
            : undefined,
        ),
      )
    }

    // #265/#287: the roster count and the unhandled-death warning share one
    // liveness policy, derived in domain/integration/liveness.js.
    const { live, checks: rosterChecks } = rosterDoctorFacts(state)
    checks.push(...rosterChecks)
    // #182: a terminal mission whose checkout is still on disk and whose agent
    // is gone is waiting for teardown. The roster approximation is deliberate:
    // doctor has no activity map, so any non-inactive roster row counts as live.
    const liveMissionIds = new Set(
      live.map((entry) => entry.missionId).filter((missionId) => typeof missionId === 'string'),
    )
    // #349: bounded worktree health probes. Normal inputs produce the same two
    // rows and details; a budget hit yields explicit partial rows and markers.
    const worktreeBudgetRow = (id, name) => check(id, 'warn', `not checked: the doctor budget expired before ${name} ran`, 'retry the health check when the repository is quieter; this partial report is not a clean pass')
    if (!budget.expired) {
      const health = await inspectDoctorWorktrees({ tower, state, liveMissionIds, budget })
      checks.push(...health.checks)
      if (!budget.expired) {
        checks.push(await orphanWorktreeCheck(tower, state, budget))
      } else {
        budget.skip('worktrees-orphans')
        checks.push(worktreeBudgetRow('worktrees-orphans', 'the orphan worktree inventory'))
      }
    } else {
      budget.skip('worktrees')
      budget.skip('worktree-links')
      budget.skip('worktrees-orphans')
      checks.push(worktreeBudgetRow('worktrees', 'the worktree health probes'))
      checks.push(worktreeBudgetRow('worktree-links', 'the worktree link audit'))
      checks.push(worktreeBudgetRow('worktrees-orphans', 'the orphan worktree inventory'))
    }
    const testConfigured = state.missions?.some((mission) => hasTestReceipts(mission))
    // #136: the `tower-tests` component row is the only switch (there is no
    // tests.enabled), so this check reads the registry and nothing else.
    const testsDisabled = components.disabled.some((entry) => entry.id === 'tower-tests')
    checks.push(
      check(
        'tests',
        testsDisabled ? 'warn' : 'pass',
        testsDisabled
          ? 'test discovery disabled (disabled by component tower-tests; enable the tower-tests row and restart DSH)'
          : `admission=${config.tests?.admission ?? 'complete'} timeoutMs=${config.tests?.timeoutMs ?? 60000}${testConfigured ? '; receipts present' : ''}`,
      ),
    )

    checks.push(artifactAcceptanceCheck(state))
    checks.push(check('legacy', 'pass', `${state.legacySnapshots?.length ?? 0} legacy snapshot(s)`))
    checks.push(check('batches', 'pass', `${state.batches?.length ?? 0} batch(es)`))

    // #133: whether MISSIONS.md is written is the `tower-board` row, not a config
    // key, so name the component when it is off instead of a phantom key.
    const boardDisabled = components.disabled.some((entry) => entry.id === 'tower-board')
    const boardPath =
      config.docs?.boardLocation === 'repo'
        ? path.join(tower.root, 'MISSIONS.md')
        : path.join(tower.paths.dir, 'MISSIONS.md')
    checks.push(
      check(
        'board',
        boardDisabled ? 'warn' : 'pass',
        boardDisabled
          ? `MISSIONS.md is not written (disabled by component tower-board); expected at ${boardPath}`
          : `MISSIONS.md refreshes after mission changes at ${boardPath}`,
        boardDisabled
          ? 'switch the Mission board capability back on in the plugin page and restart DSH, or accept a stale board; every state tool and gate still works'
          : undefined,
      ),
    )

    // Completion reports are the largest model-supplied strings in state.json: report the biggest so growth is visible.
    const reportSizes = (state.missions ?? [])
      .map((mission) => ({ missionId: mission.id, bytes: completionReportBytes(mission.completionReport) }))
      .filter((entry) => entry.bytes !== null)
    const largestReport = reportSizes.reduce(
      (best, entry) => (best === null || entry.bytes > best.bytes ? entry : best),
      null,
    )
    const reportCap = Number(tower.config?.gates?.maxReportBytes) || DEFAULT_MAX_REPORT_BYTES
    reportsReport = { count: reportSizes.length, largest: largestReport, capBytes: reportCap }
    checks.push(
      largestReport
        ? check(
            'reports',
            largestReport.bytes > reportCap ? 'warn' : 'pass',
            `${reportSizes.length} completion report(s); largest ${largestReport.bytes} B on ${largestReport.missionId} (cap ${reportCap} B)`,
            largestReport.bytes > reportCap
              ? 'existing reports predate the cap; reads are unchanged and no rewrite happens'
              : undefined,
          )
        : check('reports', 'pass', `no completion reports (cap ${reportCap} B)`),
    )
  }

  try {
    const { inspectLeases } = await import('../adapters/leases.js')
    const leases = await inspectLeases(tower.commonDir)
    checks.push(check('leases', leases.leases?.length ? 'warn' : 'pass', `${leases.leases?.length ?? 0} active lease(s)`))
  } catch (error) {
    const corrupt = error?.code === 'state-corrupt'
    checks.push(
      check(
        'leases',
        corrupt ? 'fail' : 'warn',
        corrupt ? `lease ledger is corrupt: ${String(error?.message ?? error)}` : 'lease module unavailable',
        corrupt ? 'inspect the lease ledger in the Tower state directory and repair or remove it' : undefined,
      ),
    )
  }

  // #303: lock-holds sampling and per-operation p95 attribution live in ./doctor-locks.js (size budget).
  checks.push(await lockHoldsCheck(tower, config))

  // #348: the latest recorded benchmark run is advisory (warn at most, never fail) and bounded.
  checks.push(await perfLatencyCheck(tower, config))

  // Archive inventory (#73): size, count and the configured trigger policy.
  // A missing directory is a healthy empty archive; a corrupt file is a warn.
  const archiveInventory = await inspectArchive(tower.paths)
  const stateBytes = await fsp.stat(tower.paths.state).then((stat) => stat.size).catch(() => null)
  const archivePolicy = config.archive ?? {}
  // #135: archival is the `tower-archive` row. Name the component when it is off;
  // the documented consequence is that terminal missions stay hot.
  const archiveEnabled = !components.disabled.some((entry) => entry.id === 'tower-archive')
  const policyText = `afterDays=${archivePolicy.afterDays ?? 30} maxMissions=${archivePolicy.maxMissions ?? 100}${
    archiveEnabled ? '' : ' (disabled by component tower-archive: terminal missions stay hot and state.json keeps growing)'
  }`
  if (!archiveInventory.exists) {
    checks.push(check('archive', 'pass', `no archived missions; ${policyText}`))
  } else if (archiveInventory.unreadable.length > 0) {
    checks.push(
      check(
        'archive',
        'warn',
        `${archiveInventory.missions} archived mission(s), ${archiveInventory.bytes} bytes; unreadable: ${archiveInventory.unreadable[0]}`,
        'inspect the archive directory in the Tower state directory and repair or move the corrupt file; archiving is paused until it is readable',
      ),
    )
  } else {
    checks.push(
      check(
        'archive',
        'pass',
        `${archiveInventory.missions} archived mission(s) in ${archiveInventory.years.length} year file(s), ${archiveInventory.bytes} bytes; ${policyText}`,
      ),
    )
  }

  // #162 D5: a live Ralph loop is an environment fact — this repository has a
  // loop in progress, and Tower cannot co-own it. Rounds are matched to this
  // checkout by their parent session's cwd; workflow runs carry no cwd, so a
  // run without scoped rounds is reported as process-wide rather than hidden.
  const ralphStance = ralphStanceDoctorFact(tower.root)
  const ralphLoop = ralphStance.ralphLoop
  checks.push(check('ralph-stance', ralphStance.row.status, ralphStance.row.detail, ralphStance.row.action))

  // #188/#189: the stance inventory for non-Tower capabilities that can
  // orchestrate agents or land changes. It is a report, not a guard: Tower does
  // not deny what it does not replace, and a type it cannot detect is a warning.
  const foreign = foreignCapabilityCheck({ ctx, agent, rows })
  checks.push(foreign.check)

  const degraded = budget.expired
  if (degraded) {
    if (budget.phase === null) budget.markExceeded('doctor')
    checks.push(budgetDegradeRow(budget))
  }
  const failed = checks.filter((item) => item.status === 'fail').length
  return {
    ok: failed === 0 && !degraded,
    ...(degraded ? budgetDegradeFields(budget) : {}),
    checks,
    // The exact facts the owner/workspace-lock checks used, exposed so callers
    // can compare doctor with tower_status instead of re-deriving the rules.
    ownership: ownershipFacts?.snapshot ?? null,
    stateLock: stateLockReport,
    commitLock: commitLockReport,
    gitLock,
    stateSchema: schemaReport.stateSchema,
// reports (from #89) and archive (from #73) are both kept
    reports: reportsReport,
    surface: surfaceReport,
    activityLog,
    review: reviewPolicy,
    forge: forgeDoctor.report,
    components,
    // #188/#189: each non-Tower capability, its stance and the cost of denying it.
    foreignCapabilities: foreign.report,
    // Every default-off subsystem, with the tool it owns and the exact enable
    // step, so a client can render "off, and here is how to turn it on".
    subsystems: Object.keys(COMPONENT_ENABLE_HINTS).map((id) => ({
      id,
      enabled: components.enabled.includes(id),
      tool: COMPONENT_ENABLE_HINTS[id].tool,
      enable: COMPONENT_ENABLE_HINTS[id].enable,
    })),
    archive: {
      missions: state ? state.missions.length : null,
      archivedMissions: archiveInventory.missions,
      stateBytes,
      archiveBytes: archiveInventory.bytes,
      dir: archiveInventory.dir,
      years: archiveInventory.years,
      files: archiveInventory.files.length,
      unreadable: archiveInventory.unreadable,
      policy: {
        enabled: archiveEnabled,
        afterDays: archivePolicy.afterDays ?? 30,
        maxMissions: archivePolicy.maxMissions ?? 100,
      },
    },
    environmentContract: {
      platform: process.platform,
      gitVersion: version,
      repoRoot: tower.root,
      commonDir: tower.commonDir,
      stateDir: tower.paths.dir,
      caseInsensitive,
      comparisonMode: comparison,
      gitTimeoutMs: Number(tower.config.git?.timeoutMs) || 15000,
      mergeTimeoutMs: Number(tower.config.merge?.timeoutMs) || 900000,
      testsAdmission: tower.config.tests?.admission ?? 'off',
      ...hostDiagnosis.contract,
      hostCompatibility: hostAssessment.verdict,
      hostCompatibilityDetail: hostAssessment.detail,
      ralphLoop,
    },
    mode: agent ? 'ready' : 'unknown',
  }
}
