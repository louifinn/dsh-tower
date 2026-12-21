// tower_inspect view: roster — authoritative roster activity.
//
// #207: with `agent` the view returns that one agent's bounded recent activity
// (`{at, event, text}` rows) instead of the whole roster table. Without
// `agent` the output is unchanged.
import { TowerToolError } from '../../domain/errors.js'
import { rosterEntryStale, rosterStallVerdict } from '../../domain/collab/roster.js'
import { deriveLiveness } from '../../domain/integration/liveness.js'
import { agentRowSummary, compactAgentSummary, selectAgentActivity, selectRosterRows } from '../../domain/read/views.js'
import { PARENT_STATUS_OK, ROSTER_ACTIVITY } from '../../domain/vocabulary.js'
import { observationSummary, observeActivity } from '../../host/tool-observers.js'
import { readModelHealth } from '../../host/model-health.js'
import { STALLED_WINDOW_MS, formatProgressAge, progressNumbersText } from '../../host/tool-progress.js'
import { resolvedRepoRoot } from '../../host/tool-repo.js'
import { modelAssignmentView } from '../../domain/routing/provenance.js'

/** The activity tail is read bounded so one agent view never walks the log. */
export const ROSTER_ACTIVITY_TAIL = 200
/** Default number of activity summaries returned for one agent. */
export const AGENT_ACTIVITY_TAIL_DEFAULT = 5

/**
 * #309: the progress fields one roster row carries. The verdict is derived here,
 * at read time, from the facts the watchdog recorded — not copied from the
 * persisted `stalled` flag — so a row that crossed the window since the last
 * tick is flagged on the next read instead of waiting for the recorder to catch
 * up. The persisted flag is what the recorder uses to write exactly one
 * transition row; this is what a caller reads.
 * @param {any} entry
 * @param {number} now
 * @returns {{ stalled: boolean, progress?: any, stalledReason?: string, stalledAt?: number | null }}
 */
function stallFields(entry, now) {
  const verdict = rosterStallVerdict(entry, { now, windowMs: STALLED_WINDOW_MS })
  /** @type {any} */
  const fields = { stalled: verdict.stalled }
  if (verdict.stalled) fields.stalledAt = Number.isFinite(Number(entry?.stalledAt)) ? Number(entry.stalledAt) : null
  if (verdict.live && verdict.known) {
    fields.progress = {
      edits: verdict.edits,
      commits: verdict.commits,
      lastWriteAt: verdict.lastWriteAt,
      lastEventAt: verdict.lastEventAt,
      lastWrite: formatProgressAge(verdict.lastWriteAt, now),
      lastEvent: formatProgressAge(verdict.lastEventAt, now),
      sinceMs: verdict.sinceMs,
      // The one line that justifies the flag: `edits: 0, commits: 0, last
      // write: never, last event: 41 min ago`.
      summary: progressNumbersText(verdict, now),
    }
  }
  if (verdict.reason === 'facts-unknown') {
    fields.stalledReason = `facts unknown: ${verdict.detail ?? 'sample failed'}`
  } else if (verdict.reason === 'no-sample') {
    fields.stalledReason = 'no progress sample yet'
  } else if (verdict.reason === 'window-disabled') {
    fields.stalledReason = `stalled window disabled (${STALLED_WINDOW_MS} ms)`
  }
  return fields
}

/**
 * @param {any} ctx
 * @param {{ define: import('../../types/index.js').DefineTool, openTower: any, observeActivity?: any }} deps
 */
export async function runRosterView(ctx, args, exec, deps) {
  const tower = await deps.openTower(resolvedRepoRoot(args))
  const view = await tower.rosterView()
  const agentRequested = typeof args.agent === 'string' && args.agent.length > 0
  // #211: `agent`/`tail` narrow the roster before the catalog is queried, so
  // a large roster costs one parent lookup instead of every parent's list. A
  // single-agent view takes the matching row whole; `tail` then counts activity
  // summaries, not roster rows (#207).
  const selected = selectRosterRows(view.roster, {
    agent: args.agent,
    tail: agentRequested ? undefined : args.tail,
  })
  const subagents = ctx.get('subagents')
  if (!subagents) throw new TowerToolError('spawn-unavailable', 'subagents service is unavailable; cannot observe roster')

  const parents = [...new Set(selected.map((entry) => entry.parentSessionId).filter(Boolean))]
  // #239: one bounded reader for every parent — concurrency-capped, with a
  // per-parent and a whole-run deadline. A parent that did not answer is named
  // in `unfinished` instead of making the roster view wait without a bound.
  const observed = await (deps.observeActivity ?? observeActivity)(ctx, tower, {
    parents,
    signal: exec?.signal,
    tool: 'tower_inspect',
  })
  const activity = new Map(Object.entries(observed.activity ?? {}))
  const parentStatus = observed.parentStatus ?? {}
  const parentAuthoritative = observed.parentAuthoritative ?? {}
  const observation = {
    activity: observed.activity ?? {},
    parentStatus,
    parentAuthoritative,
  }
  const partial = observationSummary(observed)
  const state = await tower.load()

  const staleMs = Number(tower.config.spawn?.staleMs) || 0
  const now = Date.now()
  const roster = selected.map((entry) => {
    const observed = activity.get(entry.agentId)
    const known = parentStatus[entry.parentSessionId] === PARENT_STATUS_OK
    // #160: the one shared spawn.staleMs rule (domain/collab/roster.js);
    // the /tasks panel renders the same verdict.
    const stale = rosterEntryStale(entry, { observed, parentKnown: known, staleMs, now })
    const row = {
      ...entry,
      // ADR 0027: every roster row exposes recorded actual-model provenance;
      // old rows without the additive field read explicitly as unknown.
      modelAssignment: modelAssignmentView(entry.modelAssignment),
      activity: observed ?? (known ? ROSTER_ACTIVITY.missing : ROSTER_ACTIVITY.unknown),
      observed: observed !== undefined,
      stale,
      // #287: one small verdict object per row so every dispatch caller reads
      // the same evidence instead of re-deriving it from `activity`/`state`.
      liveness: deriveLiveness({
        row: entry,
        observation,
        attempts: state.attempts,
        now,
        quietAfterMs: staleMs,
      }),
    }
    // #231: the residue a dead worker leaves behind is per-agent diagnostic
    // detail. The table (and the dashboard built from it) keeps exactly the
    // columns it had, so a long mission cannot grow the default page; the
    // single-agent read below adds the record back.
    delete row.residue
    delete row.predecessorResidue
    // #309: what the child has produced (or failed to produce). The persisted
    // flag is overridden by the read-time verdict; `stalledAt` belongs to the
    // recorded transition only.
    delete row.stalledAt
    // #365: inference health is a read-time projection of the live Host agent
    // and its `llmRetry` session projection, never a persisted roster field.
    // Drop anything inherited from the stored row before attaching the fresh
    // probe result, so only this read's bounded answer is visible.
    delete row.health
    delete row.modelRetries
    delete row.healthReason
    Object.assign(row, stallFields(entry, now), readModelHealth(ctx, entry.agentId))
    return row
  })

  if (agentRequested) {
    const target = roster[0]
    if (!target) {
      throw new TowerToolError(
        'invalid-argument',
        `unknown roster agent "${args.agent}"; omit agent to list every roster row`,
      )
    }
    const tail = Number.isInteger(Number(args.tail)) && Number(args.tail) > 0
      ? Number(args.tail)
      : AGENT_ACTIVITY_TAIL_DEFAULT
    const log = await tower.deps.store.readActivityTail(tower.paths.activity, ROSTER_ACTIVITY_TAIL)
    const summary = args.compact === true
      ? compactAgentSummary(target)
      : {
          ...agentRowSummary(target, {
            activity: target.activity,
            observed: target.observed,
            stale: target.stale,
          }),
          liveness: target.liveness,
          // #309: the single-agent read is where the numbers behind a stalled
          // verdict are worth carrying; `compact` stays identity-only (#207).
          ...stallFields(selected[0] ?? {}, now),
          // #365: the same read-time inference health as the table row. It is
          // copied from the already-probed selected row (one probe per row)
          // and is additive to the non-compact single-agent reply only.
          health: target.health,
          ...(target.modelRetries !== undefined ? { modelRetries: target.modelRetries } : {}),
          ...(target.healthReason !== undefined ? { healthReason: target.healthReason } : {}),
        }
    return {
      revision: view.revision,
      // #207: `compact` keeps the identity a caller needs to name the agent
      // (name/role/missionId/state) without the observation, stale or outcome
      // fields; the bounded activity tail stays separate.
      // #231: the residue a dead worker left behind is diagnostic detail, so it
      // rides only on this per-agent read — never on the roster array above, so
      // the default page and the dashboard do not grow.
      agent: selected[0]?.residue && args.compact !== true
        ? { ...summary, residue: selected[0].residue }
        : summary,
      activity: selectAgentActivity(log, target, tail),
      parentStatus,
      ...(partial ? { observation: partial } : {}),
    }
  }

  return {
    revision: view.revision,
    roster,
    parentStatus,
    missions: view.missions,
    ...(partial ? { observation: partial } : {}),
  }
}
