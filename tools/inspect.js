// tower_inspect (#163 Phase 3): one read-only tool whose views each keep their
// own module and pure projection; this module only routes. #406 adds cleanup.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { InspectInput } from '../domain/contracts/tool-inputs/index.js'
import { INSPECT_REVIEW_PROJECTIONS } from '../domain/contracts/tool-inputs/inspect.js'
import { legacyReviewFindings, reviewFindings } from '../domain/missions/review.js'
import { INSPECT_VIEW, INSPECT_VIEWS } from '../domain/vocabulary.js'
import { runCleanupView } from './views/cleanup.js'
import { runDiffView } from './views/diff.js'
import { runDoctorView } from './views/doctor.js'
import { runPreflightView } from './views/preflight.js'
import { runRosterView } from './views/roster.js'
import { runStatusView } from './views/status.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

// #163: the description budget is 300 characters. The long form lives in
// docs/reference/tools.md; this string only has to make the choice possible.
// #207: status and roster also take `agent`/`tail` for one agent's bounded
// activity, so the advertised line names that mode without the whole table.
// #301: preflight answers partial at its own budget, so the line says so.
// #250: a missionId status detail returns review verdicts by default; the
// advertised line names the reviews projection inside the 300-char budget.
// #406: cleanup is the seventh view. The line stays exactly at the 300-character
// budget while naming all seven and keeping the reviews/detail wording pinned
// by the contract tests.
export const INSPECT_DESCRIPTION =
  'Read-only Tower views: status (dashboard, one mission [reviews: none|verdicts|full, default verdicts] or one agent), roster (activity), diff (patch), preflight (merge gate; 60s partial), findings (open/closed ids), doctor (health), cleanup (settings, inventory, orphan advisory); no state/git writes.'

const AGENT_VIEWS = /** @type {Set<string>} */ (new Set([INSPECT_VIEW.status, INSPECT_VIEW.roster]))
const MISSION_VIEWS = /** @type {Set<string>} */ (
  new Set([INSPECT_VIEW.diff, INSPECT_VIEW.preflight, INSPECT_VIEW.findings])
)

/**
 * #282: the findings projection for one mission. One row per Tower-assigned id
 * carries the severity, location, the round that opened it and the round that
 * closed it (null while open); rounds recorded before the structured shape are
 * returned as `findingsLegacy` prose, never backfilled with ids.
 * @param {any} args
 * @param {{ openTower: any }} deps
 * @returns {Promise<any>}
 */
async function runFindingsView(args, deps) {
  const tower = await deps.openTower(resolvedRepoRoot(args))
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === args.missionId)
  if (!mission) throw new TowerToolError('invalid-argument', `unknown mission "${args.missionId}"`)
  const findings = reviewFindings(state.reviews, mission.id)
  const findingsLegacy = legacyReviewFindings(state.reviews, mission.id)
  const open = (severity) =>
    findings.filter((finding) => finding.status === 'open' && finding.severity === severity).map((finding) => finding.id)
  return {
    missionId: mission.id,
    findings,
    findingsLegacy,
    open: { p1: open('p1'), p2: open('p2'), p3: open('p3') },
    total: findings.length,
    legacyRounds: findingsLegacy.length,
  }
}

/**
 * #420: the collected internal handler's real routing table. `execute` dispatches
 * only through this table, and the production-surface contract derives
 * reachable views from the facade ACL + toLegacyArgs + these keys together, so
 * a declared view cannot silently fall through to another runner. Each runner
 * has the uniform shape (ctx, args, exec, actor, deps).
 */
export const INSPECT_VIEW_RUNNERS = Object.freeze({
  [INSPECT_VIEW.status]: (ctx, args, exec, _actor, deps) => runStatusView(ctx, args, exec, deps),
  [INSPECT_VIEW.roster]: (ctx, args, exec, _actor, deps) => runRosterView(ctx, args, exec, deps),
  [INSPECT_VIEW.diff]: (_ctx, args, exec, actor, deps) => runDiffView(args, exec, actor, deps),
  [INSPECT_VIEW.preflight]: (ctx, args, exec, _actor, deps) => runPreflightView(ctx, args, exec, deps),
  [INSPECT_VIEW.findings]: (_ctx, args, _exec, _actor, deps) => runFindingsView(args, deps),
  [INSPECT_VIEW.doctor]: (ctx, args, exec, _actor, deps) => runDoctorView(ctx, args, exec, deps),
  [INSPECT_VIEW.cleanup]: (ctx, args, exec, _actor, deps) => runCleanupView(args, exec, deps, ctx),
})

/**
 * @param {any} ctx
 * @param {{
 *   define: import('../types/index.js').DefineTool,
 *   openTower: any,
 *   workspaceHook: any,
 *   spawnBackoffView: any,
 *   spawnQueueView: any,
 *   observeActivity: any,
 *   componentReport: any,
 *   ownershipView: any,
 *   createTower: any,
 *   resolveRepo: any,
 *   runtimeConfig: () => any,
 *   resolveTowerConfig: (raw: any) => any,
 *   isConfigResolutionError: (error: any) => boolean,
 *   runDoctor: any,
 *   surface?: () => { tools?: number },
 * }} deps
 */
export function registerInspectTool(ctx, deps) {
  const { define } = deps
  define(ctx, {
    name: 'tower_inspect',
    description: INSPECT_DESCRIPTION,
    parameters: InspectInput,
    aliases: {
      missionId: ['id', 'mission_id'],
      includeGate: ['include_gate'],
      detailFields: ['detail_fields'],
      includeArchived: ['include_archived'],
      maxBytes: ['max_bytes'],
      sinceRevision: ['since_revision'],
    },
    // #259/F297-1: every inspect view is a pure read and must never reconcile jobs or write state.
    readOnly: true,
    output: output(SCHEMAS.inspect),
    validateArgs(args) {
      if (!INSPECT_VIEWS.includes(args.view)) {
        throw new TowerToolError('invalid-argument', `tower_inspect view must be one of ${INSPECT_VIEWS.join(', ')}`)
      }
      if (MISSION_VIEWS.has(args.view) && !(typeof args.missionId === 'string' && args.missionId.trim())) {
        throw new TowerToolError('invalid-argument', `tower_inspect view "${args.view}" requires missionId (alias: id)`)
      }
      // #207: `agent`/`tail` select one agent's bounded activity. They are
      // deliberately limited to status and roster so no other view silently
      // ignores them; a mission target and an agent target are exclusive.
      if (args.agent !== undefined && !AGENT_VIEWS.has(args.view)) {
        throw new TowerToolError('invalid-argument', `tower_inspect agent is available with view "status" or "roster"`)
      }
      if (args.agent !== undefined && args.missionId !== undefined) {
        throw new TowerToolError('invalid-argument', 'tower_inspect takes missionId or agent, not both')
      }
      // `tail` bounds one agent's activity (status/roster with `agent`) or the
      // newest roster rows (roster without `agent`). `status` without `agent`
      // renders the dashboard, which has no tail to bound, so reject the
      // combination instead of silently dropping the argument.
      if (args.tail !== undefined && args.view === INSPECT_VIEW.status && args.agent === undefined) {
        throw new TowerToolError(
          'invalid-argument',
          'tower_inspect view "status" takes tail only with agent; pass agent, use the roster view, or omit tail',
        )
      }
      if (args.tail !== undefined && !AGENT_VIEWS.has(args.view)) {
        throw new TowerToolError('invalid-argument', `tower_inspect tail is available with view "status" or "roster"`)
      }
      if (args.tail !== undefined && (!Number.isInteger(args.tail) || args.tail < 1 || args.tail > 50)) {
        throw new TowerToolError('invalid-argument', 'tower_inspect tail must be an integer between 1 and 50')
      }
      // #250: the review projection is a closed enum, refused before any view
      // runs. It is accepted on every view (only status with missionId uses it)
      // so a caller can pass the same projection arguments across views.
      if (args.reviews !== undefined && !INSPECT_REVIEW_PROJECTIONS.includes(args.reviews)) {
        throw new TowerToolError(
          'invalid-argument',
          `tower_inspect reviews must be one of ${INSPECT_REVIEW_PROJECTIONS.join(', ')}`,
        )
      }
      if (
        args.detailFields !== undefined &&
        (!Array.isArray(args.detailFields) ||
          args.detailFields.length === 0 ||
          args.detailFields.some((field) => typeof field !== 'string' || field.length === 0))
      ) {
        throw new TowerToolError(
          'invalid-argument',
          'tower_inspect detailFields must be a non-empty array of non-empty strings',
        )
      }
    },
    async execute(args, exec, actor) {
      const view = args.view
      const runView = /** @type {Record<string, any>} */ (INSPECT_VIEW_RUNNERS)[view]
      if (typeof runView !== 'function') {
        throw new TowerToolError('invalid-argument', `tower_inspect view "${String(view)}" has no routed handler`)
      }
      const value = await runView(ctx, args, exec, actor, deps)
      return { ...(value && typeof value === 'object' ? value : {}), view }
    },
  })
}
