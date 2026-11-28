// tower_send: durable inbox message delivery.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { SendInput } from '../domain/contracts/tool-inputs/index.js'
import { ROLE, ROSTER_INACTIVE_STATES, isBroadcast, isTowerRecipient, isTowerRole, isUnknownRole } from '../domain/vocabulary.js'
import {
  ACTIVITY,
  activityUnknownReason,
  classifyActivity,
  collectActivity,
  isNotResumable,
  notResumableFailure,
  recordTurnInterrupt,
  reconcileWokenTurnOrFail,
} from '../app/spawn.js'

/** @param {any} ctx @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, checkSendRate: any }} deps */
export function registerSendTool(ctx, deps) {
  const { define, actorFor, checkSendRate } = deps
  define(ctx, {
    name: 'tower_send',
    description:
      'Message any roster name, "tower", or "all". A running agent is steered; a stopped one queues unless wake:true starts a turn and repairs its terminal row. interrupt:true (tower only) stops the turn but keeps the row live; only tower_interrupt records interrupted.',
    parameters: SendInput,
    aliases: { consentRef: ['consent_ref'] },
    output: output(SCHEMAS.send),
    async execute(args, exec) {
      const tower = await deps.openTower(args.repoRoot)
      checkSendRate(tower.config, args.repoRoot)
      const actor = await actorFor(tower, exec)
      const view = await tower.rosterView()
      const from = isTowerRole(actor.role) ? ROLE.tower : actor.name
      if (isUnknownRole(actor.role)) throw new TowerToolError('not-authorized', 'tower_send requires a registered roster agent or the tower')
      if (isBroadcast(args.to) && !isTowerRole(actor.role)) throw new TowerToolError('not-authorized', 'only the tower may broadcast to "all"')
      const interrupt = args.interrupt === undefined ? (tower.config.send ?? {}).interruptDefault === true : args.interrupt === true
      const wake = args.wake === true
      if (interrupt && !isTowerRole(actor.role)) throw new TowerToolError('not-authorized', 'only the tower may interrupt a recipient with tower_send')
      if (!isTowerRole(actor.role)) {
        const self = view.roster.find((entry) => entry.agentId === actor.agentId)
        const target = view.roster.find((entry) => entry.name === args.to)
        const allowed =
          isTowerRecipient(args.to) || (self && target && target.agentId !== self.agentId && target.missionId === self.missionId)
        if (!allowed) throw new TowerToolError('not-authorized', `${actor.name} may only message the tower or agents on the same mission`)
      }
      if (typeof args.subject !== 'string' || args.subject.trim().length === 0) throw new TowerToolError('invalid-argument', 'tower_send requires a subject')
      if (typeof args.body !== 'string' || args.body.trim().length === 0) throw new TowerToolError('invalid-argument', 'tower_send requires a body')
      const message = await tower.recordMessage({
        from, to: args.to, subject: args.subject.trim(), body: args.body, scope: args.scope, consentRef: args.consentRef,
      })

      const subagents = ctx.get('subagents')
      const results = []
      /** Targets whose persisted message cannot start a turn. */
      const notResumable = []
      const fail = (target, reason, interrupted = false, pushed = false) => ({ target, pushed, interrupted, woke: false, reason })
      if (!subagents) {
        results.push(fail('*', 'subagents service unavailable; the message is persisted, but nothing can deliver or start a turn for it'))
      } else {
        const roster = view.roster
        // #239: read only the rows this send decides about (all rows on a broadcast).
        const recipients = isBroadcast(args.to) ? roster : roster.filter((entry) => entry.name === args.to && !isTowerRecipient(entry.name))
        const { activity, catalogs } = await collectActivity(subagents, recipients)
        const classify = (entry) => classifyActivity(entry, activity)
        const unknownReason = (entry) => `activity is unknown: ${activityUnknownReason(entry, catalogs)}; cannot verify the recipient is stopped`
        const targets = isBroadcast(args.to) ? roster.map((entry) => entry.name) : [args.to]
        for (const targetName of targets) {
          if (isTowerRecipient(targetName)) {
            results.push(fail(ROLE.tower, 'tower reads its inbox on its next turn; wake does not apply to the tower'))
            continue
          }
          const entry = roster.find((candidate) => candidate.name === targetName)
          if (!entry) {
            results.push(fail(targetName, 'not in roster; no agent will read this message and wake cannot start one'))
            continue
          }
          const state = classify(entry)
          const notes = []
          if (state === ACTIVITY.unknown) {
            notes.push(unknownReason(entry))
            if (wake) notes.push('wake:true was requested, but no wake is claimed without an observed stopped state')
          }
          if (state === ACTIVITY.stopped && interrupt) {
            notes.push('the recipient is not running, so interrupt:true had nothing to interrupt')
          }
          let interrupted = false
          // An explicit interrupt is never silently skipped: unknown activity still receives the call.
          if (interrupt && state !== ACTIVITY.stopped) {
            try {
              subagents.interrupt(entry.agentId, { kind: 'ancestor', agent: exec.agent })
              interrupted = true
              const reason = `tower_send${message?.id ? ` ${message.id}` : ''}: ${args.subject.trim().slice(0, 120)}`
              // #244: stamp the turn stop on the live row; only tower_interrupt terminates.
              await recordTurnInterrupt(tower, { agentId: entry.agentId, reason })
              if (state === ACTIVITY.unknown) notes.push('interrupt:true was requested explicitly and was applied')
            } catch (error) {
              const detail = String(error?.message ?? error)
              const note = state === ACTIVITY.unknown ? `${unknownReason(entry)}; ` : ''
              results.push(fail(targetName, `interrupt failed: ${detail}; ${note}the message is persisted but not delivered`))
              continue
            }
          }
          // #243 R224: a wake is only safe when the catalog proved the recipient
          // stopped, because only then can the started turn be recorded on the
          // row. A non-live row plus an unobservable catalog is the combination
          // that used to deliver and leave the row terminal, hiding a running
          // child from prechecks, the watchdog and tower_inspect: refuse it
          // before sendMessage so no invisible turn can start. An explicit
          // interrupt above is already a reason to deliver (#244), so that
          // deliberate behaviour keeps reaching an unknown recipient.
          if (!interrupted && wake && state === ACTIVITY.unknown && ROSTER_INACTIVE_STATES.includes(entry.state)) {
            results.push(
              fail(
                targetName,
                `${unknownReason(entry)}; the message is persisted in its inbox, but wake:true was refused because the catalog cannot observe this agent, so a turn started for this row could not be recorded; run tower_inspect view:"roster" to check the row, and retry wake:true once the catalog answers`,
              ),
            )
            continue
          }
          // Known running => steer; known stopped => only an explicit wake; unknown => only
          // when wake/interrupt was explicit (never claim a wake the catalog cannot prove).
          const deliver =
            state === ACTIVITY.running ||
            (state === ACTIVITY.unknown && (wake || interrupted)) ||
            (state === ACTIVITY.stopped && wake)
          if (!deliver) {
            const reason =
              state === ACTIVITY.unknown
                ? `${unknownReason(entry)}; the message is persisted in its inbox and will not be read until the catalog is readable or the recipient runs again — wake:true would attempt delivery, but it cannot confirm a wake in this state`
                : `not running${
                    interrupt ? ', so interrupt:true had nothing to interrupt' : ''
                  }; the message is persisted in its inbox for the agent's next turn — pass wake:true to start a turn now`
            results.push(fail(targetName, reason))
            continue
          }
          let delivered = false
          try {
            await subagents.sendMessage(
              exec.agent,
              entry.agentId,
              [{ type: 'text', text: `[tower inbox ${message.id}] ${message.subject}\n\n${message.body}` }],
              { signal: exec.signal },
            )
            delivered = true
          } catch (error) {
            const detail = String(error?.message ?? error)
            const unresumable = wake && state === ACTIVITY.stopped && isNotResumable(error)
            if (unresumable) notResumable.push(targetName)
            const tail = unresumable
              ? 'the message is persisted but wake cannot start a turn'
              : state === ACTIVITY.running
                ? 'the message is persisted but was not steered into the running turn'
                : state === ACTIVITY.unknown
                  ? wake
                    ? `${unknownReason(entry)}; the delivery attempt failed, so the message is persisted but no wake can be claimed`
                    : `${unknownReason(entry)}; the delivery attempt failed and the message is persisted`
                  : wake
                    ? 'wake:true was requested but could not start a turn; the message is persisted in its inbox and will not be read until the agent runs again or is resumed'
                    : "the message is persisted in its inbox for the agent's next turn — pass wake:true to start a turn now"
            results.push(fail(targetName, `${detail}; ${tail}`, interrupted))
            continue
          }
          // #243: repair the row only after the turn started, so a failed wake leaves it untouched.
          const woke = state === ACTIVITY.stopped && wake
          if (delivered && woke) {
            try {
              await reconcileWokenTurnOrFail(tower, { agentId: entry.agentId, target: targetName, messageId: message.id })
            } catch (error) {
              // #243 R224 (N224.2): one target's failed repair must not throw out
              // of the loop, or a broadcast loses the receipts of every target
              // already delivered before recordDelivery runs. The message did
              // reach the agent, but no durable wake can be claimed while the
              // roster does not record the turn.
              const detail = String(error?.message ?? error)
              const nextStep = String(error?.nextAction ?? 'inspect the target row with tower_inspect view:"roster"')
              results.push(fail(targetName, `${detail}; ${nextStep}`, interrupted, true))
              continue
            }
          }
          results.push({
            target: targetName,
            pushed: true,
            interrupted,
            woke,
            ...(notes.length > 0 ? { reason: notes.join('; ') } : {}),
          })
        }
      }
      if (results.length > 0) await tower.recordDelivery(message.id, results)
      const notResumableError = notResumableFailure(notResumable, message.id)
      if (notResumableError) throw notResumableError
      return {
        message: { id: message.id, from, to: message.to, subject: message.subject },
        deliveries: results,
      }
    },
  })
}
