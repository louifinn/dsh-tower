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
// #287: an interrupt may only assert `inactive` from strong evidence. The
// catalog verdict decides: `live` keeps the pre-#287 behaviour; `quiet` is
// accepted but the receipt says the agent may not have answered; `gone` and
// `unknown` refuse with the evidence instead of writing a state the catalog did
// not prove (the #241/F73 lesson: absence of evidence is not evidence of absence).
// tower_interrupt: interrupt one running roster agent.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { InterruptInput } from '../domain/contracts/tool-inputs/index.js'
import { deriveLiveness } from '../domain/integration/liveness.js'
import { LIVENESS_VERDICT } from '../domain/vocabulary.js'
import { observeActivity } from '../host/tool-observers.js'

/** @param {string} verdict @param {{ reason: string }} liveness */
function remedyFor(verdict, liveness) {
  if (verdict === LIVENESS_VERDICT.gone) {
    return `no interrupt is needed: ${liveness.reason}. Spawn a replacement with tower_spawn or let the mission close`
  }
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
      if (liveness.verdict === LIVENESS_VERDICT.gone || liveness.verdict === LIVENESS_VERDICT.unknown) {
        const remedy = remedyFor(liveness.verdict, liveness)
        throw new TowerToolError(
          'invalid-argument',
          `tower_interrupt refuses ${entry.name} because liveness is ${liveness.verdict}: ${liveness.reason}`,
          { details: { liveness, remedy }, nextAction: remedy },
        )
      }
      // #287: quiet is accepted, but the observer's re-read cannot prove the
      // agent is running, so record the interrupt here and say in the receipt
      // that the child may not have answered.
      if (liveness.verdict === LIVENESS_VERDICT.quiet) {
        const interrupted = await tower.recordInterrupt({
          agentId: entry.agentId ?? undefined,
          name: entry.name,
          reason: args.reason,
        })
        return {
          ok: true,
          interrupted: true,
          previousActivity: entry.activity ?? 'quiet',
          entry: interrupted,
          liveness,
          note: `liveness is quiet: ${liveness.reason}; the agent may not have answered, so do not treat it as stopped`,
        }
      }
      const result = await interruptRosterAgent(ctx, tower, exec, { to: args.to, agentId: args.agentId, reason: args.reason })
      return { ok: true, ...result, liveness }
    },
  })
}
