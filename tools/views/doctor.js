// tower_inspect view: doctor — read-only health check.
import { SCHEMAS, output } from '../../domain/contracts/outputs.js'
import { DoctorInput } from '../../domain/contracts/tool-inputs/index.js'
import {
  DOCTOR_STATUS,
  ROSTER_INACTIVE_STATES,
  ROSTER_STATE,
  UNEXPECTED_DEATH_CAUSES,
} from '../../domain/vocabulary.js'
import { doctorProjection } from '../../domain/read/views.js'
import { summarizeOpenReviewNotes } from '../../domain/missions/review.js'
import { catalogObservationCheck, observationTickStatus } from '../../host/tool-observers.js'

/** #265: the same 24h window `domain/integration/liveness.js` uses. */
const DEAD_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000
/** #265: an open attempt younger than this can still be between beginAttempt and reserveRoster. */
const ATTEMPT_ORPHAN_GRACE_MS = 60_000
/** Mission statuses in which a dead attempt is settled, not awaiting recovery. */
const SETTLED_MISSION_STATUSES = Object.freeze(['completed', 'merged', 'abandoned', 'paused'])

/**
 * The config the degraded doctor runs against. The profile layer is used only
 * while it still resolves; a live `.volatile()` write can invalidate it after
 * `apply()`, and calling runtimeConfig() then would throw inside the fallback.
 * The repository layer is omitted because it is the layer that failed. Never
 * throws: the report must describe the broken config, not the repair.
 *
 * @param {() => any} runtimeConfig
 * @param {(raw: any) => any} resolveTowerConfig
 */
function diagnosticConfig(runtimeConfig, resolveTowerConfig) {
  let base
  try {
    base = runtimeConfig()
  } catch {
    base = resolveTowerConfig({})
  }
  return { ...base, configPath: null, repoConfigPresent: false }
}

/**
 * Replace the doctor's own `config` row with the resolution failure. The normal
 * row only reports whether a repo config file is present; when resolution
 * failed that is misleading, and two `config` rows would make the report
 * ambiguous.
 *
 * @param {any[]} checks
 * @param {string} detail
 */
function configFailureChecks(checks, detail) {
  const failure = {
    id: 'config',
    status: DOCTOR_STATUS.fail,
    detail,
    action: 'repair the config named in the detail (profile config or <git-common-dir>/dsh-tower/config.json), then re-run tower_inspect with view: "doctor"',
  }
  const list = Array.isArray(checks) ? checks.slice() : []
  const at = list.findIndex((entry) => entry?.id === 'config')
  if (at === -1) return [...list, failure]
  list[at] = failure
  return list
}

/**
 * #221: open review notes are release-prep work, never a gate. The row warns
 * while a note is open and passes when every review row is note-free; it never
 * reports `fail`, so `ok` can never depend on a note. Aggregation is pure and
 * bounded (domain/missions/review.js), and an unreadable state simply omits the
 * row: the existing `state` check already reports that failure.
 *
 * @param {any} report
 * @param {any} tower
 */
async function withReviewNotes(report, tower) {
  let state
  try {
    state = await tower.load()
  } catch {
    return report
  }
  const { total, missions, sample } = summarizeOpenReviewNotes(state?.reviews)
  const row =
    total === 0
      ? { id: 'review-notes', status: DOCTOR_STATUS.pass, detail: 'no open review notes' }
      : {
          id: 'review-notes',
          status: DOCTOR_STATUS.warn,
          detail: `${total} open review note${total === 1 ? '' : 's'} on ${missions.join(', ')} (${sample}); notes never block a merge`,
          action: 'fold them at release prep with tower_mission fold_notes:true (single-mission form), or address them in a later round',
        }
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const at = checks.findIndex((entry) => entry?.id === 'state')
  return { ...report, checks: at === -1 ? [...checks, row] : [...checks.slice(0, at + 1), row, ...checks.slice(at + 1)] }
}

/**
 * #265: "dead without recovery". The existing `dead-attempts` check only warns
 * while the mission is still `active`; a death now blocks the mission, which is
 * exactly why a second check is needed: the mission state is honest, but the
 * work may still have no owner. A dead unexpected attempt is unrecovered when
 * its mission is not settled and no newer roster row was spawned to replace it.
 * An open attempt older than the orphan grace with no roster row at all is the
 * other shape of the same hole.
 * Pure read, bounded, never fails the report.
 * @param {any} report
 * @param {any} tower
 */
async function withDeathRecovery(report, tower) {
  let state
  try {
    state = await tower.load()
  } catch {
    return report
  }
  const now = Date.now()
  const attempts = Array.isArray(state?.attempts) ? state.attempts : []
  const roster = Array.isArray(state?.roster) ? state.roster : []
  const missionById = new Map((state?.missions ?? []).map((mission) => [mission.id, mission]))
  const dead = attempts.filter((attempt) => {
    if (attempt.state !== 'ended' || !UNEXPECTED_DEATH_CAUSES.includes(attempt.cause)) return false
    const at = Number(attempt.at ?? attempt.endedAt ?? 0)
    if (!Number.isFinite(at) || now - at > DEAD_ATTEMPT_WINDOW_MS) return false
    const mission = missionById.get(attempt.missionId)
    if (!mission || SETTLED_MISSION_STATUSES.includes(mission.status)) return false
    const replaced = roster.some(
      (row) =>
        row.missionId === attempt.missionId &&
        row.name !== attempt.rosterName &&
        Number(row.spawnedAt ?? 0) > at &&
        !ROSTER_INACTIVE_STATES.includes(row.state) &&
        row.state !== ROSTER_STATE.reserved,
    )
    return !replaced
  })
  const orphans = attempts.filter((attempt) => {
    if (attempt.state !== 'started') return false
    if (now - Number(attempt.startedAt ?? now) < ATTEMPT_ORPHAN_GRACE_MS) return false
    // A reserved row older than the grace still belongs to a spawn that may be
    // waiting on the provider, so only the absence of any row is an orphan.
    return !roster.some(
      (row) =>
        (attempt.agentId !== null && attempt.agentId !== undefined && row.agentId === attempt.agentId) ||
        (row.missionId === attempt.missionId && row.name === attempt.rosterName),
    )
  })
  const total = dead.length + orphans.length
  const row =
    total === 0
      ? {
          id: 'dead-attempts-recovery',
          status: DOCTOR_STATUS.pass,
          detail: 'no dead attempt is awaiting recovery',
        }
      : {
          id: 'dead-attempts-recovery',
          status: DOCTOR_STATUS.warn,
          detail: `${total} dead or unresolved attempt${total === 1 ? '' : 's'} without recovery (${[...dead, ...orphans]
            .slice(0, 3)
            .map((attempt) => `${attempt.rosterName} on ${attempt.missionId}: ${attempt.cause ?? 'open'}`)
            .join('; ')})`,
          action: 'spawn a replacement with tower_spawn (the replacement clears the worker-died blocker), clear the blocker after deciding no replacement is needed, or settle the mission with tower_mission status completed/abandoned',
        }
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const anchor = checks.findIndex((entry) => entry?.id === 'dead-attempts')
  const at = anchor === -1 ? checks.findIndex((entry) => entry?.id === 'state') : anchor
  return { ...report, checks: at === -1 ? [...checks, row] : [...checks.slice(0, at + 1), row, ...checks.slice(at + 1)] }
}

/**
 * #239: add the warn-only `catalog-observations` row. The watchdog's in-process
 * counters are the only place a skipped or hung catalog pass is visible; this
 * row never fails health, it only names the degradation and what to inspect.
 * @param {any} report
 */
function withCatalogObservations(report, tower) {
  const row = catalogObservationCheck(observationTickStatus(tower?.root ?? null))
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const anchor = checks.findIndex((entry) => entry?.id === 'observation')
  const at = anchor === -1 ? checks.findIndex((entry) => entry?.id === 'state') : anchor
  return { ...report, checks: at === -1 ? [...checks, row] : [...checks.slice(0, at + 1), row, ...checks.slice(at + 1)] }
}

/**
 * @param {any} ctx
 * @param {{ define: import('../../types/index.js').DefineTool, openTower: any, createTower: any, resolveRepo: any, runtimeConfig: () => any, resolveTowerConfig: (raw: any) => any, isConfigResolutionError: (error: any) => boolean, runDoctor: any, surface?: () => { tools?: number } }} deps
 */
export async function runDoctorView(ctx, args, exec, deps) {
  const { createTower, resolveRepo, runtimeConfig, resolveTowerConfig, isConfigResolutionError, runDoctor } = deps
  {
      let tower
      let configError = null
      try {
        tower = await deps.openTower(args.repoRoot)
      } catch (error) {
        if (!isConfigResolutionError(error)) throw error
        configError = String(error?.message ?? error)
        const repo = await resolveRepo(args.repoRoot)
        tower = createTower(repo, diagnosticConfig(runtimeConfig, resolveTowerConfig))
      }
      const report = await runDoctor(/** @type {any} */ ({ tower, ctx, agent: exec.agent, surface: deps.surface?.() }))
      const noted = await withReviewNotes(report, tower)
      const withDeaths = await withDeathRecovery(noted, tower)
      const merged = configError
        ? {
            ...withDeaths,
            ok: false,
            configError,
            checks: configFailureChecks(withDeaths.checks, configError),
          }
        : withDeaths
      // #239: the catalog watchdog counters are additive diagnostics; the row
      // is warn-only and never changes `ok`.
      const observed = withCatalogObservations(merged, tower)
      // #211: projections are opt-in; the default report is byte-for-byte the
      // full diagnostic.
      return doctorProjection(observed, { checks: args.checks === true, compact: args.compact === true })
  }
}
