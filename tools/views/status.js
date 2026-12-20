// tower_inspect view: status — dashboard and mission detail.
import { SCHEMAS, output } from '../../domain/contracts/outputs.js'
import { TowerToolError, classifyError } from '../../domain/errors.js'
import { SCHEMA_VERSION } from '../../domain/mission.js'
import { inspectStateVersion } from '../../domain/state.js'
import { StatusInput } from '../../domain/contracts/tool-inputs/index.js'
import { INSPECT_REVIEW_PROJECTIONS } from '../../domain/contracts/tool-inputs/inspect.js'
import {
  PARENT_STATUS_OK,
  ROSTER_ACTIVITY,
  ROSTER_INACTIVE_STATES,
  baseMismatchMessage,
  isMarkdownFormat,
  isReservedState,
  isWorkerRole,
} from '../../domain/vocabulary.js'
import { isTerminal } from '../../domain/shapes/index.js'
import { inProgressTask } from '../../domain/missions/lifecycle.js'
import { pendingWidenRequestsView } from '../../domain/missions/widen.js'
import { deriveLiveness } from '../../domain/integration/liveness.js'
import { agentRowSummary, compactAgentSummary, compactMissionSummary, projectFields, rowChangedSince, selectAgentActivity } from '../../domain/read/views.js'
import { rosterEntryStale } from '../../domain/collab/roster.js'
import { archiveView } from '../../app/archive.js'
import { recentTurns } from '../../app/turns.js'
import { reviewPolicyView } from '../../domain/integration/review.js'
import { observationSummary } from '../../host/tool-observers.js'
import { cancellationsLastHour } from '../../host/tool-cancel-record.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'

/** #207: the bounded activity tail one agent-status call may scan. */
const STATUS_ACTIVITY_TAIL = 200
/** #207: default number of activity summaries returned for one agent. */
const STATUS_AGENT_ACTIVITY_DEFAULT = 5
/** #233: default page size for the status list (the documented 20). */
const STATUS_PAGE_LIMIT_DEFAULT = 20
/** #233: the documented upper bound on one status page. */
const STATUS_PAGE_LIMIT_MAX = 100
/** #295: how many turn records one mission-detail read carries. */
const STATUS_TURN_LIMIT = 3
/** #265: how many attempt/death records one mission-detail read carries. */
const STATUS_ATTEMPT_LIMIT = 10

/**
 * #233: the one place the status page size is decided. The effective value is
 * echoed back on every paged response so a caller can predict the next call
 * (`offset + limit`, or the response's `nextOffset`) from the response alone.
 * @param {unknown} requested
 * @returns {number}
 */
function statusPageLimit(requested) {
  return typeof requested === 'number' && Number.isInteger(requested)
    ? Math.max(1, Math.min(STATUS_PAGE_LIMIT_MAX, requested))
    : STATUS_PAGE_LIMIT_DEFAULT
}

/**
 * #268: the mission summary carries task counts, not the task list, so the
 * execution projection is derived here from the loaded state. A mission that is
 * absent from state (an archived summary) keeps no derived field.
 * @param {any} mission
 * @param {Map<string, any[]>} tasksById
 * @returns {any}
 */
function withExecution(mission, tasksById) {
  if (!tasksById.has(mission.id)) return mission
  const running = inProgressTask(tasksById.get(mission.id))
  return {
    ...mission,
    execution: running ? 'executing' : 'idle',
    taskInProgress: running ? running.text : null,
  }
}

/**
 * #250: `detailFields` selects top-level keys of the missionId detail after all
 * enrichment (turns, attempts, execution, projected reviews). Unknown keys are
 * omitted just like `fields`, so a caller may ask for a superset; `fields`
 * itself keeps projecting only the `missions` rows.
 * @param {any} detail
 * @param {unknown} detailFields
 * @returns {any}
 */
function projectDetailFields(detail, detailFields) {
  if (!detail || typeof detail !== 'object' || !Array.isArray(detailFields) || detailFields.length === 0) return detail
  return projectFields([detail], detailFields)[0]
}
/** @param {any} state @returns {Map<string, any[]>} */
function tasksByMission(state) {
  return new Map((state?.missions ?? []).map((mission) => [mission.id, mission.tasks]))
}

/**
 * Read the on-disk state version without loading, migrating, or locking it — the
 * same read-only inspection `tower_doctor` performs (F40).
 * @param {any} tower
 * @returns {Promise<{ raw: any, info: any }>}
 */
async function inspectOnDiskState(tower) {
  try {
    const raw = await tower.deps.store.readJson(tower.paths.state)
    return { raw, info: inspectStateVersion(raw, tower.paths.state) }
  } catch (error) {
    return {
      raw: null,
      info: {
        status: 'invalid',
        currentVersion: null,
        supportedVersion: SCHEMA_VERSION,
        migrations: [],
        message: `tower state could not be inspected: ${String(error?.message ?? error)}`,
      },
    }
  }
}

/**
 * F40: a public read-only row must report an unreadable state file instead of
 * failing in the handler. The dashboard keeps its required shape (empty
 * collections) and adds the classified load error plus the on-disk schema, so a
 * `newer` or corrupt `state.json` is diagnosable. The helper only reads: it
 * never migrates, writes, or creates a backup.
 * @param {any} tower
 * @param {any} args
 * @param {{ error: any, components: any, boardPath: string, mode: any, review: any, headView?: { head: string | null, headDetached: boolean } }} context
 */
async function degradedStatus(tower, args, { error, components, boardPath, mode, review, headView }) {
  const { raw, info } = await inspectOnDiskState(tower)
  // A corrupt document has no base/revision to trust; the branch this checkout
  // resolved from is still a useful, non-fabricated fallback.
  const base = typeof raw?.base === 'string' && raw.base.length > 0 ? raw.base : tower.branch ?? ''
  const revision = Number.isInteger(raw?.revision) && raw.revision >= 0 ? raw.revision : 0
  const { head = null, headDetached = false } = headView ?? {}
  const common = {
    ok: false,
    repoRoot: tower.root,
    commonDir: tower.commonDir,
    statePath: tower.paths.state,
    base,
    head,
    pendingWidenRequests: { count: 0, oldestAgeMs: 0 },
    headDetached,
    ...(head !== null && head !== base
      ? { baseWarning: baseMismatchMessage({ base, head, detached: headDetached, action: 'tower_plan and tower_spawn' }) }
      : {}),
    revision,
    counts: {},
    missions: [],
    activity: [],
    stateError: classifyError(error).message,
    stateSchema: {
      currentVersion: info.currentVersion,
      supportedVersion: info.supportedVersion,
      migrations: info.migrations ?? [],
      status: info.status,
      ...(info.message ? { message: info.message } : {}),
    },
    boardPath,
    mode,
    review,
    components,
  }
  if (args.missionId) return { ...common, missionId: args.missionId, detail: null }
  // #233: the paging frame stays describable even when there is no page to show:
  // `limit` is the effective (clamped) page size, so a caller can predict the
  // next call from the response alone.
  return { ...common, total: 0, offset: 0, limit: statusPageLimit(args.limit), nextOffset: null }
}

/**
 * #210: a terminal mission's checkout is a diagnostic for the doctor, not a
 * live-work fact, so it carries no dirty fields. A missing path has none either.
 * @param {any} mission
 * @returns {boolean}
 */
function missionTerminal(mission) {
  try {
    return isTerminal(mission.kind, mission.status)
  } catch {
    // An unknown kind cannot be proven non-terminal: be silent, never throw.
    return true
  }
}

/**
 * #210: at most one bounded `git status` read per non-terminal mission. Failures
 * are reported as unknown (null) instead of failing the whole dashboard.
 * @param {any} tower
 * @param {any} mission
 * @returns {Promise<{ worktreeDirty?: boolean | null, uncommittedPathCount?: number | null }>}
 */
async function worktreeDiagnostics(tower, mission) {
  const path = mission?.worktree?.path
  if (typeof path !== 'string' || path.length === 0) return {}
  if (missionTerminal(mission)) return {}
  try {
    const vcs = tower.deps?.vcs
    /** @type {unknown} */
    let changes
    if (vcs && typeof vcs.worktreeChanges === 'function') {
      changes = await vcs.worktreeChanges(path)
    } else {
      const porcelain = await tower.git(path, ['status', '--porcelain'])
      changes = String(porcelain ?? '')
        .split('\n')
        .filter((line) => line.length > 0)
    }
    const count = Array.isArray(changes) ? changes.length : 0
    return { worktreeDirty: count > 0, uncommittedPathCount: count }
  } catch {
    return { worktreeDirty: null, uncommittedPathCount: null }
  }
}

/**
 * @param {any} tower
 * @param {any[]} missions
 * @returns {Promise<any[]>}
 */
async function withWorktreeDiagnostics(tower, missions) {
  return Promise.all(
    missions.map(async (mission) => {
      const diagnostics = await worktreeDiagnostics(tower, mission)
      return Object.keys(diagnostics).length > 0 ? { ...mission, ...diagnostics } : mission
    }),
  )
}

/**
 * #207: one agent's status is its roster row plus a bounded activity tail — never
 * the dashboard page. It reuses the same catalog-observation/staleness rule as
 * the roster view, and the state portrait is truthful even when the subagent
 * catalog is unavailable (activity `unknown`, `observed: false`).
 *
 * @param {any} ctx
 * @param {any} tower
 * @param {any} args
 * @param {any} state loaded state
 * @param {{ observeActivity?: (ctx: any, tower: any, options?: any) => Promise<any>, signal?: AbortSignal }} deps
 * @returns {Promise<Record<string, any>>}
 */
async function agentStatusView(ctx, tower, args, state, deps) {
  const needle = args.agent
  const entry = (state.roster ?? []).find(
    (row) =>
      row.name === needle ||
      (row.agentId !== null && row.agentId !== undefined && String(row.agentId) === needle),
  )
  if (!entry) {
    throw new TowerToolError(
      'invalid-argument',
      `unknown roster agent "${needle}"; omit agent for the dashboard or use tower_inspect view:"roster" without agent`,
    )
  }
  let observed
  let parentKnown = false
  let observation = null
  let partial = null
  try {
    const observedView = await deps.observeActivity?.(ctx, tower, { signal: deps.signal })
    observation = observedView ?? null
    // #239: a partial catalog read is reported next to the row it describes,
    // never folded into the row's activity (which stays "unknown").
    partial = observationSummary(observedView)
    observed = observedView?.activity?.[String(entry.agentId)]
    parentKnown = observedView?.parentStatus?.[entry.parentSessionId] === PARENT_STATUS_OK
  } catch {
    // Observation is best effort: the persisted row and its log stay reportable.
  }
  const staleMs = Number(tower.config.spawn?.staleMs) || 0
  const now = Date.now()
  const stale = rosterEntryStale(entry, { observed, parentKnown, staleMs, now })
  const liveness = deriveLiveness({
    row: entry,
    observation,
    attempts: state.attempts,
    now,
    quietAfterMs: staleMs,
  })
  const mission = (state.missions ?? []).find((row) => row.id === entry.missionId) ?? null
  const log = await tower.deps.store.readActivityTail(tower.paths.activity, STATUS_ACTIVITY_TAIL)
  const tail = Number.isInteger(Number(args.tail)) && Number(args.tail) > 0
    ? Number(args.tail)
    : STATUS_AGENT_ACTIVITY_DEFAULT
  const compact = args.compact === true
  return {
    revision: state.revision,
    repoRoot: tower.root,
    commonDir: tower.commonDir,
    statePath: tower.paths.state,
    // #207: `compact` keeps the agent identity and the bound mission's
    // id/status/kind only — no observation, stale or outcome fields.
    agent: compact
      ? compactAgentSummary(entry)
      : {
          ...agentRowSummary(entry, {
            activity: observed ?? (parentKnown ? ROSTER_ACTIVITY.missing : ROSTER_ACTIVITY.unknown),
            observed: observed !== undefined,
            stale,
          }),
          // #287: the same verdict every dispatch rule reads, with the
          // attempt ledger and the quiet window that decided it.
          liveness,
        },
    mission: mission
      ? compact
        ? compactMissionSummary(mission)
        : {
            id: mission.id,
            status: mission.status,
            title: mission.title ?? null,
            kind: mission.kind ?? null,
            owner: mission.owner ?? null,
          }
      : null,
    activity: selectAgentActivity(log, entry, tail),
    ...(partial ? { observation: partial } : {}),
  }
}

/**
 * @param {any} ctx
 * @param {{
 *   define: import('../../types/index.js').DefineTool,
 *   openTower: any,
 *   workspaceHook: any,
 *   spawnBackoffView: any,
 *   spawnQueueView: any,
 *   observeActivity: any,
 *   componentReport: (ctx: any) => Promise<{ enabled: string[], disabled: Array<{ id: string, reason: string }> }>,
 *   ownershipView?: (ctx: any, tower: any, exec: any) => Promise<any>,
 * }} deps
 */
export async function runStatusView(ctx, args, exec, deps) {
  const { define, workspaceHook, spawnBackoffView, spawnQueueView, observeActivity, componentReport, ownershipView } = deps
      const tower = await deps.openTower(resolvedRepoRoot(args))
      // #215: the live HEAD label is a read-only git fact, available even when
      // the state file itself is unreadable (degraded status below).
      const headView = await tower.currentHeadView()
      // #121: report the mounted optional components, including the exact
      // "disabled by component <id>" reason. A capability that is off must be a
      // visible fact of the dashboard, never a silent absence from the tools.
      const components = await componentReport(ctx)
      const boardPath = tower.boardFile()
      const mode = workspaceHook?.modeInfo?.(exec) ?? null
      // #M39: the resolved review policy (`{mode, available, required, detail}`)
      // is a first-class dashboard fact. In `off` the detail says review is
      // intentionally unavailable rather than leaving it as a silent absence.
      const review = reviewPolicyView(tower.config)
      let statusState
      try {
        statusState = await tower.load()
      } catch (error) {
        // A missing state file is an initialization error, not an unreadable
        // document: keep failing with `not-initialized` so callers run
        // tower_init. Every other load failure (a newer/corrupt schema, a
        // failed migration) degrades to an on-disk diagnostic instead (F40).
        if (error?.code === 'not-initialized') throw error
        return degradedStatus(tower, args, { error, components, boardPath, mode, review, headView })
      }
      // #207: `status {agent}` is one roster row plus its bounded activity, not
      // the dashboard. It is handled before the page/detail branches so it can
      // never accidentally include the whole mission table.
      if (args.agent !== undefined) {
        return agentStatusView(ctx, tower, args, statusState, { observeActivity, signal: exec?.signal })
      }
      const ownership = (await ownershipView?.(ctx, tower, exec)) ?? null
      const inflight = (statusState.roster ?? []).filter(
        (entry) => isWorkerRole(entry.role) && !ROSTER_INACTIVE_STATES.includes(entry.state) && !isReservedState(entry.state),
      ).length
      // #237: the spawn slot is a shared resource, so the dashboard reports the
      // bounded queue next to the throttling facts. `depth` counts the spawn
      // holding the slot plus the ones waiting for it, and `oldestWaitMs` is how
      // long the oldest waiter has been waiting — a live number that also says
      // whether a caller's `spawn.preflightTimeoutMs` is about to expire.
      const spawn = {
        ...spawnBackoffView(tower.root, tower.config.spawn?.maxLiveWorkers, inflight),
        ...spawnQueueView(tower.root),
      }
      if (args.missionId) {
        // #250: the mission detail defaults to the bounded verdict projection;
        // `full` returns the complete review rows as before, `none` omits them
        // while keeping reviewCount. The single-mission status path enriches
        // only this mission and never assembles the whole mission index; it
        // still reads the compact archive index so the reply keeps the
        // historical numeric archivedMissions and archive view (#250/R342).
        const reviews = INSPECT_REVIEW_PROJECTIONS.includes(args.reviews) ? args.reviews : 'verdicts'
        const [status, detail] = await Promise.all([
          tower.missionStatus(args.missionId),
          tower.missionDetail(args.missionId, { reviews }),
        ])
        const filtered = status.missions.filter((mission) => mission.id === args.missionId)
        // #285: last-hour cancellations per mission; the zero path reads nothing more.
        // The nonzero path is bounded: one read of the newest 500 activity rows,
        // so in-window cancellations older than that tail are not counted.
        const cancellationCounts = await cancellationsLastHour(tower, status.activity)
        // #210: one bounded worktree read per mission per call — the mission row
        // and the mission detail describe the same checkout, so share the probe.
        const diagnostics = await worktreeDiagnostics(tower, detail?.mission ?? filtered[0])
        const tasksById = tasksByMission(statusState)
        const missions = (Object.keys(diagnostics).length > 0
          ? filtered.map((mission) => ({ ...mission, ...diagnostics }))
          : filtered
        ).map((mission) => ({ ...withExecution(mission, tasksById), cancellationsLastHour: cancellationCounts[mission.id] ?? 0 }))
        // #295: the mission detail carries the newest turns for that mission,
        // projected to a small read-only window: who produced the work, when the
        // turn opened and how it ended are facts the completion cannot restate.
        const turns = recentTurns(statusState, args.missionId, STATUS_TURN_LIMIT).map((turn) => ({
          id: turn.id,
          agentId: turn.agentId,
          rosterName: turn.rosterName ?? null,
          reason: turn.reason,
          openedAt: turn.openedAt,
          closedAt: turn.closedAt ?? null,
          outcome: turn.outcome ?? null,
          tip: turn.tip ?? null,
          promptedBy: turn.promptedBy ?? null,
        }))
        // #265: the death history next to the turns. Newest first and bounded,
        // so a mission whose children died repeatedly still yields a cheap read:
        // one record per ending, with the cause, the remedy and whether the
        // work can be resumed from the same name.
        const attempts = (Array.isArray(statusState.attempts) ? statusState.attempts : [])
          .filter((attempt) => attempt.missionId === args.missionId)
          .sort((left, right) => Number(right.startedAt ?? 0) - Number(left.startedAt ?? 0))
          .slice(0, STATUS_ATTEMPT_LIMIT)
          .map((attempt) => ({
            attemptId: attempt.attemptId,
            agentId: attempt.agentId ?? null,
            rosterName: attempt.rosterName,
            startedAt: attempt.startedAt,
            endedAt: attempt.endedAt ?? null,
            at: attempt.at ?? attempt.endedAt ?? null,
            state: attempt.state ?? null,
            cause: attempt.cause ?? null,
            code: attempt.code ?? null,
            signal: attempt.signal ?? null,
            message: attempt.message ?? null,
            lastEvent: attempt.lastEvent ?? null,
            resumable: attempt.resumable ?? null,
            remedy: attempt.remedy ?? null,
            partialOutputRef: attempt.partialOutputRef ?? null,
            // #264 Phase 1: idempotency token and environment provenance.
            requestId: attempt.requestId ?? null,
            environment: attempt.environment ?? null,
            context: attempt.context ?? null,
            // #264 Phase 2: bounded-summary provenance (source + character length).
            summarySource: attempt.summarySource ?? null,
            summaryChars: attempt.summaryChars ?? null,
            checkpointId: attempt.checkpointId ?? null,
            resumeOf: attempt.resumeOf ?? null,
            priorCause: attempt.priorCause ?? null,
            priorResumable: attempt.priorResumable ?? null,
            startTip: attempt.startTip ?? null,
            lastTip: attempt.lastTip ?? null,
            tip: attempt.lastTip ?? attempt.startTip ?? null,
          }))
        // #264 Phase 1: mission detail shows the bounded checkpoint list
        // (max 24, oldest first) both on the mission record and as a dedicated
        // projection; the dashboard mission page never carries it.
        const checkpoints = Array.isArray(detail?.mission?.checkpoints)
          ? detail.mission.checkpoints.map((entry) => ({
              ...entry,
              tasks: Array.isArray(entry.tasks) ? entry.tasks.map((task) => ({ ...task })) : [],
            }))
          : []
        let enrichedDetail = detail ? { ...detail, turns, attempts, checkpoints } : detail
        if (detail?.mission && Object.keys(diagnostics).length > 0) {
          enrichedDetail = { ...enrichedDetail, mission: { ...detail.mission, ...diagnostics } }
        }
        if (detail?.mission) {
          const running = inProgressTask(detail.mission.tasks)
          enrichedDetail = {
            ...enrichedDetail,
            mission: {
              ...enrichedDetail.mission,
              execution: running ? 'executing' : 'idle',
              taskInProgress: running ? running.text : null,
              cancellationsLastHour: cancellationCounts[args.missionId] ?? 0,
            },
          }
        }
        return {
          ...status,
          missions: projectFields(missions, args.fields),
          missionId: args.missionId,
          detail: projectDetailFields(enrichedDetail, args.detailFields),
          pendingWidenRequests: pendingWidenRequestsView(statusState.missions, Date.now()),
          boardPath,
          mode,
          spawn,
          review,
          components,
          ownership,
        }
      }
      const state = await tower.load()
      const index = await tower.archiveIndex()
      const allActiveIds = state.missions.map((mission) => mission.id)
      // #211: sinceRevision filters before paging, the same way the dashboard
      // pages ids — otherwise `total`/`nextOffset` describe rows not returned.
      // Mission rows carry the per-row stamp written by the spawn/roster use
      // cases; archived summaries have none and are therefore excluded.
      const sinceProvided = args.sinceRevision !== undefined
      const activeIds = sinceProvided
        ? allActiveIds.filter((id) => rowChangedSince(state.missions.find((mission) => mission.id === id), args.sinceRevision))
        : allActiveIds
      const archivedIdsRaw = index.ok
        ? index.missions.map((entry) => entry.id).filter((id) => !allActiveIds.includes(id))
        : []
      const archivedIds = sinceProvided
        ? archivedIdsRaw.filter((id) => rowChangedSince(index.missions.find((entry) => entry.id === id), args.sinceRevision))
        : archivedIdsRaw
      // Hot state pages first, then archived summaries on demand (#73).
      const ids = args.includeArchived === true ? [...activeIds, ...archivedIds] : activeIds
      const total = ids.length
      const offset = typeof args.offset === 'number' && Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 0
      const limit = statusPageLimit(args.limit)
      const pageIds = ids.slice(offset, offset + limit)
      const status = await tower.status({ missionIds: pageIds, includeArchived: args.includeArchived === true })
      // #285: last-hour cancellations per mission; the zero path reads nothing more.
      // The nonzero path is bounded: one read of the newest 500 activity rows,
      // so in-window cancellations older than that tail are not counted.
      const cancellationCounts = await cancellationsLastHour(tower, status.activity)
      let page = status.missions
      let gateObservation = null
      if (args.includeGate === true) {
        // #239: the page's gates are only as good as the catalog behind them;
        // an incomplete read is reported rather than silently weakening gates.
        const observed = await observeActivity(ctx, tower, { signal: exec?.signal })
        gateObservation = observationSummary(observed)
        const { activity, parentStatus } = observed
        page = await Promise.all(
          page.map(async (mission) => {
            try {
              const gate = await tower.evaluateGate({ missionId: mission.id, activity, parentStatus })
              return {
                ...mission,
                gate: {
                  ok: gate.ok,
                  blockers: (gate.blockers ?? []).map((blocker) => ({ code: blocker.code, detail: blocker.detail })),
                },
              }
            } catch (error) {
              return { ...mission, gate: { ok: false, error: classifyError(error).message } }
            }
          }),
        )
      }
      const tasksById = tasksByMission(state)
      const result = {
        ...status,
        missions: projectFields(
          await withWorktreeDiagnostics(tower, page.map((mission) => ({ ...withExecution(mission, tasksById), cancellationsLastHour: cancellationCounts[mission.id] ?? 0 }))),
          args.fields,
        ),
        total,
        offset,
        limit,
        nextOffset: offset + page.length < total ? offset + page.length : null,
        pendingWidenRequests: pendingWidenRequestsView(state.missions, Date.now()),
        boardPath,
        mode,
        spawn,
        review,
        components,
        ownership,
        ...(gateObservation ? { observation: gateObservation } : {}),
      }
      // The roster count describes the same filtered view as `missions`.
      if (sinceProvided) {
        result.roster = (state.roster ?? []).filter((row) => rowChangedSince(row, args.sinceRevision)).length
      }
      if (isMarkdownFormat(args.format)) {
        const state = await tower.load()
        const output = /** @type {any} */ (result)
        output.markdown = tower.boardMarkdown(state, archiveView(index))
      }
      return result
}
