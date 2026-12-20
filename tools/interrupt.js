// tower_interrupt — stop one running roster agent.
//
// Input: InterruptInput (name/agentId/id) from domain contracts.
// Output: interrupted agent and updated roster observation.
// Authorization: tower or the worker parent for its own child.
// Side effects: one interrupt.requested activity row before any wait, then the
// subagent interrupt, the roster write and (for a catalog-gone row) retirement.
// Failure modes: unknown agent, not running, not authorized, pending.
// See docs/reference/tools.generated.md for the public shape.
//
// #287/R248: live keeps the pre-#287 behaviour; quiet delivers the stop but
// records only the turn stop; gone retires the row; only unknown refuses (#241).
// #319: one declared budget, evidence before the first wait, `pending:true` on
// expiry instead of a bare Host timeout, and a gone row retired via adopt.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { InterruptInput } from '../domain/contracts/tool-inputs/index.js'
import { deriveLiveness } from '../domain/integration/liveness.js'
import { LIVENESS_VERDICT } from '../domain/vocabulary.js'
import { recordInterruptRequest, retireGoneEntry } from '../app/attempts.js'
import { recordTurnInterrupt } from '../app/spawn.js'
import { observeActivity } from '../host/tool-observers.js'
import { deadlineFor, raceDeadline } from '../host/tool-deadline.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/** The Host kills tower_interrupt at its declared ToolDefinition.timeoutMs. */
export const INTERRUPT_BUDGET_MS = /** @type {{ timeoutMs: number }} */ (deadlineFor('tower_interrupt')).timeoutMs
/** Answer this long before the Host would cut the call with a bare timeout. */
export const INTERRUPT_DEADLINE_CUSHION_MS = 15_000
/** The one absolute work window every phase of a call shares. */
export const INTERRUPT_WORK_DEADLINE_MS = INTERRUPT_BUDGET_MS - INTERRUPT_DEADLINE_CUSHION_MS

/** @param {{ reason: string }} liveness */
function unknownRemedy(liveness) {
  return `the catalog could not prove this agent gone (${liveness.reason}); retry after a catalog read succeeds, or inspect the roster with tower_inspect view:"roster"`
}

/**
 * #319: a timeout is an answer, not a crash: say whether the stop was already
 * delivered and what to do next, so the Host never cuts a call with no payload.
 * @param {{ phase: string, entry: any, stopRequested: boolean }} progress
 * @param {number} startedAt
 */
function pendingReceipt(progress, startedAt) {
  const requested = progress.stopRequested === true
  return {
    ok: false,
    interrupted: false,
    pending: true,
    requested,
    ...(progress.entry ? { entry: progress.entry } : {}),
    reason: `the interrupt did not settle inside its ${INTERRUPT_WORK_DEADLINE_MS} ms work window (declared budget ${INTERRUPT_BUDGET_MS} ms; phase: ${progress.phase})`,
    details: { budgetMs: INTERRUPT_WORK_DEADLINE_MS, declaredBudgetMs: INTERRUPT_BUDGET_MS, waitedMs: Date.now() - startedAt, phase: progress.phase },
    nextAction: requested
      ? 'the stop was delivered but its state write did not finish; retry tower_interrupt, or let the next tower_spawn/reconcile retire the row'
      : 'the interrupt did not finish inside its budget; retry tower_interrupt, and if it stays pending the child is stuck in a tool call',
  }
}

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, requireTowerActor: any, interruptRosterAgent: any }} deps
 */
export function registerInterruptTool(ctx, deps) {
  const { define, actorFor, requireTowerActor, interruptRosterAgent } = deps
  define(ctx, {
    name: 'tower_interrupt',
    description:
      'Interrupt one running tower roster agent and record it. Only the tower may interrupt. A settled stop returns interrupted:true, an unsettled one returns pending:true with a receipt, and a catalog-gone row retires as retired:true. Use before takeover after a runaway worker, or to stop unwanted work.',
    parameters: InterruptInput,
    aliases: { agentId: ['agent_id'] },
    output: output(SCHEMAS.interrupt),
    async execute(args, exec) {
      const startedAt = Date.now()
      const workDeadline = startedAt + INTERRUPT_WORK_DEADLINE_MS
      const tower = await deps.openTower(resolvedRepoRoot(args))
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'interrupt tower agents')
      if (!args.to && !args.agentId) throw new TowerToolError('invalid-argument', 'tower_interrupt requires to (roster name) or agentId')
      /** @type {{ phase: string, entry: any, stopRequested: boolean }} */
      const progress = { phase: 'evidence', entry: null, stopRequested: false }
      return await raceDeadline(run(), workDeadline, () => pendingReceipt(progress, startedAt))

      /** One absolute deadline for the whole post-authorization path. */
      async function run() {
        // #319: evidence first, before any read or lock can wait (one row, no lock).
        await recordInterruptRequest(tower, { to: args.to, agentId: args.agentId, reason: args.reason, actor: actor.name })
        progress.phase = 'roster'
        const view = await tower.rosterView()
        const entry = view.roster.find((row) =>
          args.agentId ? String(row.agentId) === String(args.agentId) : row.name === String(args.to),
        )
        progress.entry = entry ?? null
        // An unknown target keeps the observer's own message and remedy.
        if (!entry) {
          progress.phase = 'catalog'
          return { ok: true, ...(await interruptRosterAgent(ctx, tower, exec, { to: args.to, agentId: args.agentId, reason: args.reason, requested: true, deadline: workDeadline })) }
        }
        const subagents = ctx.get('subagents')
        if (!subagents || typeof subagents.interrupt !== 'function') {
          throw new TowerToolError('spawn-unavailable', 'subagents service is unavailable; cannot interrupt')
        }
        progress.phase = 'catalog'
        const observation = await observeActivity(ctx, tower, { signal: exec?.signal, budgetMs: Math.max(1, workDeadline - Date.now()) })
        const state = await tower.load()
        let liveness = deriveLiveness({
          row: entry,
          observation,
          attempts: state.attempts,
          now: Date.now(),
          quietAfterMs: Number(tower.config?.spawn?.staleMs) || 0,
        })
        // #319: a timed-out read is weak evidence, not a crash; take quiet.
        if (liveness.verdict === LIVENESS_VERDICT.unknown && Number(observation.timedOut) > 0) {
          liveness = { ...liveness, verdict: LIVENESS_VERDICT.quiet, reason: `${liveness.reason}; the catalog read timed out` }
        }
        if (liveness.verdict === LIVENESS_VERDICT.unknown) {
          const remedy = unknownRemedy(liveness)
          throw new TowerToolError('invalid-argument', `tower_interrupt refuses ${entry.name} because liveness is unknown: ${liveness.reason}`, {
            details: { liveness, remedy },
            nextAction: remedy,
          })
        }
        // #319: gone now retires the row through the adopt path's own writer.
        if (liveness.verdict === LIVENESS_VERDICT.gone) {
          progress.phase = 'retire'
          const retired = await retireGoneEntry(tower, entry)
          return {
            ok: true,
            interrupted: false,
            retired: retired.retired,
            reason: `agent is not running: liveness is gone (${liveness.reason})`,
            entry: retired.entry ?? entry,
            liveness,
            details: { liveness, retired: retired.retired },
            nextAction: retired.retired
              ? 'the catalog said the agent was gone, so its roster row was retired; spawn a replacement with tower_spawn if the work is still needed'
              : 'the catalog said the agent was gone and its row was already inactive; spawn a replacement with tower_spawn if the work is still needed',
          }
        }
        // #287/R248: quiet delivers the stop but stamps only the turn stop.
        if (liveness.verdict === LIVENESS_VERDICT.quiet) {
          const reason = `liveness is quiet: ${liveness.reason}`
          progress.phase = 'stop'
          try {
            subagents.interrupt(entry.agentId, { kind: 'ancestor', agent: exec.agent })
          } catch (error) {
            const detail = String(error?.message ?? error)
            return { ok: false, interrupted: false, reason, entry, liveness, details: { liveness, error: detail }, note: `the stop could not be requested: ${detail}; the roster row and any open attempt were left unchanged` }
          }
          progress.stopRequested = true
          progress.phase = 'record'
          const recorded = await recordTurnInterrupt(tower, { agentId: entry.agentId ?? undefined, name: entry.name, reason: args.reason, unconfirmed: true })
          return { ok: true, interrupted: false, requested: true, reason, entry: recorded, liveness, details: { liveness }, note: 'the stop was requested from the catalog, but it could not be confirmed; the roster row and any open attempt were left unchanged' }
        }
        progress.phase = 'stop'
        const result = await interruptRosterAgent(ctx, tower, exec, {
          to: args.to,
          agentId: args.agentId,
          reason: args.reason,
          requested: true,
          observation,
          deadline: workDeadline,
          onRequested: () => {
            progress.stopRequested = true
            progress.phase = 'record'
          },
        })
        return { ok: true, ...result, liveness }
      }
    },
  })
}
