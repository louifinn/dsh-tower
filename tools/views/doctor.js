// tower_inspect view: doctor — read-only health check.
import { resolveBaseTip } from '../../app/landing.js'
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
import { findingAdvisory, FINDING_STALE_DAYS } from '../../domain/missions/findings.js'
import { catalogObservationCheck, observationTickStatus } from '../../host/tool-observers.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'

/** #265: the same 24h window `domain/integration/liveness.js` uses. */
const DEAD_ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000
/** #265: an open attempt younger than this can still be between beginAttempt and reserveRoster. */
const ATTEMPT_ORPHAN_GRACE_MS = 60_000
/** Mission statuses in which a dead attempt is settled, not awaiting recovery. */
const SETTLED_MISSION_STATUSES = Object.freeze(['completed', 'merged', 'abandoned', 'paused'])
/** #294: the activity tail a doctor read scans for the newest full-gate row. */
const AGGREGATE_ACTIVITY_TAIL = 200
/** A recorded commit is a full lowercase sha; anything else cannot bound a wave. */
const RECORDED_SHA = /^[0-9a-f]{40}$/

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
    action: 'repair the config named in the detail (profile config or <git-common-dir>/dsh-tower/config.json), then re-run tower.repo.doctor({}) inside tower_script',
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
          action: 'fold them at release prep with tower.mission.foldNotes({ missionId }) inside tower_script for each affected mission, or address them in a later round',
        }
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const at = checks.findIndex((entry) => entry?.id === 'state')
  return { ...report, checks: at === -1 ? [...checks, row] : [...checks.slice(0, at + 1), row, ...checks.slice(at + 1)] }
}

/**
 * #343: warn-only advisory for high-severity findings that are still open or
 * triaged while a merged mission claims to fix them (legacy inconsistent data),
 * or that have gone more than FINDING_STALE_DAYS without an update. The row
 * never fails health and never blocks a merge; it points at the backfill call.
 * @param {any} report
 * @param {any} tower
 */
async function withFindingAdvisory(report, tower) {
  let state
  try {
    state = await tower.load()
  } catch {
    return report
  }
  const advisory = findingAdvisory(state, Date.now())
  const row =
    advisory.total === 0
      ? { id: 'findings', status: DOCTOR_STATUS.pass, detail: 'no high-severity open finding is stale or claimed by a merged mission' }
      : {
          id: 'findings',
          status: DOCTOR_STATUS.warn,
          detail: `${advisory.total} high-severity open finding${advisory.total === 1 ? '' : 's'} need attention: ${advisory.items
            .slice(0, 5)
            .map((entry) =>
              entry.reason === 'claimed'
                ? `${entry.id} (${entry.severity}, ${entry.status}, claimed by merged ${entry.missionId})`
                : `${entry.id} (${entry.severity}, ${entry.status}, stale ${entry.ageDays}d)`,
            )
            .join('; ')}${advisory.total > 5 ? `; +${advisory.total - 5} more` : ''} (threshold ${FINDING_STALE_DAYS} days)`,
          action:
            'advisory only: backfill the record with tower.finding.update({ id, status: "fixed", fixCommit, resolvedBy }) inside tower_script, or declare resolves on the fixing mission; nothing here blocks a merge',
        }
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const anchorAt = checks.findIndex((entry) => entry?.id === 'review-notes')
  const at = anchorAt === -1 ? checks.findIndex((entry) => entry?.id === 'state') : anchorAt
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
          action: 'spawn a replacement with tower.agent.spawn({ missionId, role: "worker" }) inside tower_script (the replacement clears the worker-died blocker), clear the blocker with tower.mission.update({ missionId, clearBlockers: true }) after deciding no replacement is needed, or settle the mission with tower.mission.update({ missionId, status: "completed" }) or tower.mission.update({ missionId, status: "abandoned" }) inside tower_script',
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
 * Whether `ancestor` is reachable from `descendant`, without letting a git
 * failure escape the doctor. A rewritten base simply has no row to report.
 * @param {any} tower
 * @param {string} ancestor
 * @param {string} descendant
 * @returns {Promise<boolean>}
 */
async function isAncestorOrEqual(tower, ancestor, descendant) {
  if (ancestor === descendant) return true
  try {
    if (typeof tower?.isAncestor === 'function') {
      return (await tower.isAncestor(tower.root, ancestor, descendant)) === true
    }
    if (typeof tower?.git === 'function') {
      await tower.git(tower.root, ['merge-base', '--is-ancestor', ancestor, descendant])
      return true
    }
  } catch {
    return false
  }
  return false
}

/**
 * #294: "has a full gate read this base before the wave landed?" The newest
 * `gate.aggregate` activity row records the base it compared against; a base
 * that moved since is reported by how many merge commits landed on top of it.
 * The row is advisory: it never reports `fail`, never changes health, and a
 * repository with no usable row simply says so. A full evaluation that found
 * blockers says `completed with blockers`, never `passed`: a refusal is not a
 * pass. Every read is guarded, because a diagnostic must describe a broken
 * repository rather than break on it.
 * @param {any} tower
 * @returns {Promise<{ id: string, status: string, detail: string, action?: string }>}
 */
async function aggregateGateCheck(tower) {
  const missing = () => ({
    id: 'aggregate',
    status: DOCTOR_STATUS.warn,
    detail: 'aggregate: no recorded full gate',
    action:
      'advisory only: run tower.mission.preflight({ missionId }) inside tower_script for each mission before landing a wave; nothing waits for this row',
  })
  let state
  let entries
  try {
    state = await tower.load()
    const store = tower.deps?.store
    if (!store || typeof store.readActivityTail !== 'function' || typeof tower.paths?.activity !== 'string') {
      return missing()
    }
    entries = await store.readActivityTail(tower.paths.activity, AGGREGATE_ACTIVITY_TAIL)
  } catch {
    return missing()
  }
  let currentBase
  try {
    currentBase = (await resolveBaseTip(tower, state)).commit
  } catch {
    return missing()
  }
  /** @type {string | null} */
  let recorded = null
  /** Whether the recorded full evaluation found no blockers. */
  let recordedOk = false
  for (let index = (Array.isArray(entries) ? entries.length : 0) - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry?.type !== 'gate.aggregate') continue
    const base = typeof entry.base === 'string' ? entry.base.trim() : ''
    if (!RECORDED_SHA.test(base)) continue
    // A row without a verdict cannot be reported as either a pass or a refusal.
    if (typeof entry.ok !== 'boolean') continue
    if (await isAncestorOrEqual(tower, base, currentBase)) {
      recorded = base
      recordedOk = entry.ok
      break
    }
  }
  if (!recorded) return missing()
  let merged = 0
  if (recorded !== currentBase) {
    try {
      const counted = Number.parseInt(
        String(await tower.git(tower.root, ['rev-list', '--count', '--merges', `${recorded}..${currentBase}`])).trim(),
        10,
      )
      merged = Number.isFinite(counted) && counted > 0 ? counted : 0
    } catch {
      return missing()
    }
  }
  return {
    id: 'aggregate',
    status: DOCTOR_STATUS.warn,
    detail: `aggregate: last full gate ${recordedOk ? 'passed' : 'completed with blockers'} at ${recorded}; ${merged} mission(s) merged since`,
    action:
      'advisory only: this row reports the last complete preflight and gates nothing; re-run tower.mission.preflight({ missionId }) inside tower_script for each mission after the wave for a fresh read',
  }
}

/**
 * #294: add the warn-only `aggregate` row after the `base` row. The row is
 * additive; it is never a `fail`, so `ok` can never depend on it.
 * @param {any} report
 * @param {any} tower
 */
async function withAggregateGate(report, tower) {
  const row = await aggregateGateCheck(tower)
  const checks = Array.isArray(report?.checks) ? report.checks : []
  const anchor = checks.findIndex((entry) => entry?.id === 'aggregate')
  const base = checks.findIndex((entry) => entry?.id === 'base')
  const at = anchor !== -1 ? anchor : base !== -1 ? base : checks.findIndex((entry) => entry?.id === 'state')
  return { ...report, checks: at === -1 ? [...checks, row] : [...checks.slice(0, at + 1), row, ...checks.slice(at + 1)] }
}

/**
 * @param {any} ctx
 * @param {{ define: import('../../types/index.js').DefineTool, openTower: any, createTower: any, resolveRepo: any, runtimeConfig: () => any, resolveTowerConfig: (raw: any) => any, isConfigResolutionError: (error: any) => boolean, runDoctor: any, surface?: () => { tools?: number }, doctorBudgetMs?: number, doctorNow?: () => number, doctorBudgetTimer?: boolean }} deps
 */
export async function runDoctorView(ctx, args, exec, deps) {
  const { createTower, resolveRepo, runtimeConfig, resolveTowerConfig, isConfigResolutionError, runDoctor } = deps
  {
      let tower
      let configError = null
      try {
        tower = await deps.openTower(resolvedRepoRoot(args))
      } catch (error) {
        if (!isConfigResolutionError(error)) throw error
        configError = String(error?.message ?? error)
        const repo = await resolveRepo(resolvedRepoRoot(args))
        tower = createTower(repo, diagnosticConfig(runtimeConfig, resolveTowerConfig))
      }
      const report = await runDoctor(/** @type {any} */ ({
        tower,
        ctx,
        agent: exec.agent,
        surface: deps.surface?.(),
        // #349: bounded read. Embedders/tests may override the budget through
        // deps; production uses the default doctor budget. Explicit markers are
        // added only when the budget is actually exceeded.
        budgetMs: deps.doctorBudgetMs,
        now: deps.doctorNow,
        timer: deps.doctorBudgetTimer,
      }))
      if (report?.budgetExceeded === true) {
        // A partial run stops here: the optional advisory passes below can
        // read state or spawn git, which would overrun the budget the report
        // already named. The catalog tick row is in-process and cheap.
        const partial = configError
          ? { ...report, ok: false, configError, checks: configFailureChecks(report.checks, configError) }
          : report
        return doctorProjection(withCatalogObservations(partial, tower), { checks: args.checks === true, compact: args.compact === true })
      }
      const noted = await withReviewNotes(report, tower)
      // #343: stale or claimed-fixed high-severity findings are advisory only.
      const advised = await withFindingAdvisory(noted, tower)
      // #294: the last complete preflight is reported, never enforced.
      const aggregated = await withAggregateGate(advised, tower)
      const withDeaths = await withDeathRecovery(aggregated, tower)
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
      // #211/#368: projections are opt-in; the default report is byte-for-byte
      // the full diagnostic. checks:true alone keeps every row; compact:true
      // returns the counts summary with non-passing rows only (and wins over checks).
      return doctorProjection(observed, { checks: args.checks === true, compact: args.compact === true })
  }
}
