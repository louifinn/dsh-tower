// tower_interrupt — stop one running roster agent.
//
// Input: InterruptInput (name/agentId/id) from domain contracts.
// Output: interrupted agent and updated roster observation.
// Authorization: tower or the worker parent for its own child.
// Side effects: interrupts the subagent and persists state.
// Failure modes: unknown agent, not running, not authorized.
// Roster state policy is pure and lives in domain/collab.
// See docs/reference/tools.generated.md for the public shape.
//
// #287/R248: an interrupt may only assert `inactive` from strong evidence. The
// catalog verdict decides: `live` keeps the pre-#287 behaviour; `quiet` delivers
// the stop but records only the turn stop, never the terminal `interrupted`
// state, and says the request could not be confirmed; `gone` is an idempotent
// no-op that writes nothing (the catalog is exactly what can be wrong here, so a
// tower may still ask to stop an agent the catalog calls inactive); only
// `unknown` refuses, because there is no agent id to act on and no evidence (the
// #241/F73 lesson: absence of evidence is not evidence of absence).
// tower_interrupt: interrupt one running roster agent.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { InterruptInput } from '../domain/contracts/tool-inputs/index.js'
import { deriveLiveness } from '../domain/integration/liveness.js'
import { LIVENESS_VERDICT } from '../domain/vocabulary.js'
import { recordTurnInterrupt } from '../app/spawn.js'
import { observeActivity } from '../host/tool-observers.js'

/** @param {{ reason: string }} liveness */
function unknownRemedy(liveness) {
  return `the catalog could not prove this agent gone (${liveness.reason}); retry after a catalog read succeeds, or inspect the roster with tower_inspect view:"roster"`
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
      'Interrupt one running tower roster agent (worker or reviewer) and record it as interrupted in the roster. Only the tower may interrupt. Idempotent: an agent that is not running returns interrupted:false. Use it before takeover after a runaway worker, or to stop work that is no longer wanted.',
    parameters: InterruptInput,
    aliases: { agentId: ['agent_id'] },
    output: output(SCHEMAS.interrupt),
    async execute(args, exec) {
      const tower = await deps.openTower(args.repoRoot)
      const actor = await actorFor(tower, exec)
      requireTowerActor(actor, 'interrupt tower agents')
      if (!args.to && !args.agentId) throw new TowerToolError('invalid-argument', 'tower_interrupt requires to (roster name) or agentId')
      const view = await tower.rosterView()
      const entry = view.roster.find((row) =>
        args.agentId ? String(row.agentId) === String(args.agentId) : row.name === String(args.to),
      )
      // An unknown target keeps the observer's own message and remedy.
      if (!entry) {
        return { ok: true, ...(await interruptRosterAgent(ctx, tower, exec, { to: args.to, agentId: args.agentId, reason: args.reason })) }
      }
      // A service that cannot interrupt cannot answer this request at all, so
      // refuse before judging liveness instead of recording a state nobody could
      // have acted on (#287 keeps the old capability refusal).
      const subagents = ctx.get('subagents')
      if (!subagents || typeof subagents.interrupt !== 'function') {
        throw new TowerToolError('spawn-unavailable', 'subagents service is unavailable; cannot interrupt')
      }
      const state = await tower.load()
      const observation = await observeActivity(ctx, tower, { signal: exec?.signal })
      const liveness = deriveLiveness({
        row: entry,
        observation,
        attempts: state.attempts,
        now: Date.now(),
        quietAfterMs: Number(tower.config?.spawn?.staleMs) || 0,
      })
      if (liveness.verdict === LIVENESS_VERDICT.unknown) {
        const remedy = unknownRemedy(liveness)
        throw new TowerToolError(
          'invalid-argument',
          `tower_interrupt refuses ${entry.name} because liveness is unknown: ${liveness.reason}`,
          { details: { liveness, remedy }, nextAction: remedy },
        )
      }
      // #287 rework: `gone` is an idempotent no-op, not a refusal. The tool's own
      // contract promises interrupted:false for an agent that is not running,
      // and the catalog is exactly what can be wrong here: a tower must be able
      // to ask to stop an agent the catalog already calls inactive. Nothing is
      // written and no subagent is interrupted; the receipt carries the evidence
      // and the next action.
      if (liveness.verdict === LIVENESS_VERDICT.gone) {
        return {
          ok: true,
          interrupted: false,
          reason: `agent is not running: liveness is gone (${liveness.reason})`,
          entry,
          liveness,
          details: { liveness },
          nextAction: 'no interrupt was needed; spawn a replacement with tower_spawn, or let the mission close',
        }
      }
      // #287/R248: quiet is accepted, but the catalog read cannot prove the
      // agent is running. Deliver the stop like the send path does, then stamp
      // only the turn stop: a weak read must never become the terminal
      // `interrupted` state or close an open attempt (#241/F73). The receipt says
      // explicitly that the stop could not be confirmed.
      if (liveness.verdict === LIVENESS_VERDICT.quiet) {
        const reason = `liveness is quiet: ${liveness.reason}`
        try {
          subagents.interrupt(entry.agentId, { kind: 'ancestor', agent: exec.agent })
        } catch (error) {
          const detail = String(error?.message ?? error)
          return {
            ok: false,
            interrupted: false,
            reason,
            entry,
            liveness,
            details: { liveness, error: detail },
            note: `the stop could not be requested: ${detail}; the roster row and any open attempt were left unchanged`,
          }
        }
        const recorded = await recordTurnInterrupt(tower, {
          agentId: entry.agentId ?? undefined,
          name: entry.name,
          reason: args.reason,
          unconfirmed: true,
        })
        return {
          ok: true,
          interrupted: false,
          requested: true,
          reason,
          entry: recorded,
          liveness,
          details: { liveness },
          note: 'the stop was requested from the catalog, but it could not be confirmed; the roster row and any open attempt were left unchanged',
        }
      }
      const result = await interruptRosterAgent(ctx, tower, exec, { to: args.to, agentId: args.agentId, reason: args.reason })
      return { ok: true, ...result, liveness }
    },
  })
}
