import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { SendInput } from '../domain/contracts/tool-inputs/index.js'
import { ROLE, ROSTER_INACTIVE_STATES, isBroadcast, isTowerRecipient, isTowerRole, isUnknownRole } from '../domain/vocabulary.js'
import { ACTIVITY, activityUnknownReason, classifyActivity, isNotResumable, notResumableFailure, recordTurnInterrupt, reconcileWokenTurnOrFail } from '../app/spawn.js'
import { observeDelivery } from '../host/tool-observers.js'
import { abortRace, cancelledError, isCancelled } from '../host/tool-deadline.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'
import { preflightPlanWake, registerManualWakeAttempt, settleFailedManualWakeAttempt } from '../app/plan-ownership.js'
export const SEND_DELIVERY_DEADLINE_MS = 20000
const TOOL = 'tower_send', PHASE = 'deliver'
const DELIVERED = Symbol('delivered'), DEADLINE = Symbol('deadline')
const cancelledDelivery = (reason, waitedMs, startedAt) => cancelledError({
  tool: TOOL, phase: PHASE, reason, startedAt,
  message: `tower_send was cancelled in phase deliver after ${waitedMs}ms; the message stays persisted in the inbox and no delivery receipt was recorded`,
  details: { deadlineMs: SEND_DELIVERY_DEADLINE_MS, waitedMs, phase: PHASE },
})
const timeoutReceipt = (target, waitedMs, interrupted) => ({
  target, pushed: false, interrupted, woke: false, delivered: false, timedOut: true,
  reason: `the recipient's host did not answer within ${SEND_DELIVERY_DEADLINE_MS} ms; the message is persisted in its inbox, the roster row was not repaired, and no wake is claimed${interrupted ? '; the turn stop requested before delivery was recorded' : ' and no interrupt is claimed'}`,
  details: { deadlineMs: SEND_DELIVERY_DEADLINE_MS, waitedMs, phase: PHASE },
})
const recordSend = (tower, target, message, outcome, waitedMs) => tower.appendActivity({
  at: Date.now(), type: 'send', phase: PHASE, outcome, target, messageId: message.id, deadlineMs: SEND_DELIVERY_DEADLINE_MS, waitedMs,
  text: outcome === 'timeout' ? `delivery to ${target} did not answer within ${SEND_DELIVERY_DEADLINE_MS} ms (message ${message.id} is persisted; no wake was claimed)` : `delivery to ${target} was cancelled after ${waitedMs} ms (message ${message.id} is persisted)`,
})
async function awaitDelivery(subagents, exec, entry, text, startedAt) {
  const facts = { tool: TOOL, phase: PHASE, startedAt }
  if (isCancelled(exec?.signal)) throw cancelledDelivery(exec?.signal?.reason, 0, startedAt)
  const aborted = abortRace(exec?.signal, facts)
  let timer = null
  const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(DEADLINE), SEND_DELIVERY_DEADLINE_MS); timer?.unref?.() })
  const delivery = Promise.resolve().then(() =>
    subagents.sendMessage(exec.agent, entry.agentId, [{ type: 'text', text }], { signal: exec.signal }))
  delivery.catch(() => {}) // a race the deadline wins must not leave a crashing rejection behind
  try {
    return (await Promise.race([delivery.then(() => DELIVERED), deadline, aborted.promise])) === DELIVERED
  } catch (error) {
    const cancelled = isCancelled(exec?.signal) || error?.name === 'AbortError' || error?.code === 'ABORT_ERR' ||
      (error instanceof TowerToolError && error.code === 'cancelled')
    if (cancelled) throw cancelledDelivery(error, Math.max(0, Date.now() - startedAt), startedAt)
    throw error
  } finally {
    if (timer !== null) clearTimeout(timer)
    aborted.dispose()
  }
}
/** @param {any} ctx @param {{ define: import('../types/index.js').DefineTool, openTower: any, actorFor: any, checkSendRate: any, observeActivity?: any }} deps */
export function registerSendTool(ctx, deps) {
  const { define, actorFor, checkSendRate } = deps
  define(ctx, {
    name: 'tower_send',
    description: 'Message any roster name, "tower", or "all". A running agent is steered; a stopped one queues unless wake:true starts a turn and repairs its terminal row. interrupt:true (tower only) stops the turn but keeps the row live; only tower_interrupt records interrupted.',
    parameters: SendInput,
    aliases: { consentRef: ['consent_ref'] },
    output: output(SCHEMAS.send),
    async execute(args, exec) {
      const tower = await deps.openTower(resolvedRepoRoot(args))
      checkSendRate(tower.config, resolvedRepoRoot(args))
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
        const allowed = isTowerRecipient(args.to) || (self && target && target.agentId !== self.agentId && target.missionId === self.missionId)
        if (!allowed) throw new TowerToolError('not-authorized', `${actor.name} may only message the tower or agents on the same mission`)
      }
      if (typeof args.subject !== 'string' || args.subject.trim().length === 0) throw new TowerToolError('invalid-argument', 'tower_send requires a subject')
      if (typeof args.body !== 'string' || args.body.trim().length === 0) throw new TowerToolError('invalid-argument', 'tower_send requires a body')
      if (wake) await preflightPlanWake(tower, { actor, to: args.to, roster: view.roster, config: tower.config })
      const message = await tower.recordMessage({ from, to: args.to, subject: args.subject.trim(), body: args.body, scope: args.scope, consentRef: args.consentRef })
      const subagents = ctx.get('subagents')
      /** Targets whose persisted message cannot start a turn. */
      const results = [], notResumable = []
      const fail = (target, reason, interrupted = false, pushed = false) => ({ target, pushed, interrupted, woke: false, reason })
      // #239: read only the rows this send decides about; one bounded reader for their parents.
      const roster = view.roster
      const recipients = isBroadcast(args.to) ? roster : roster.filter((entry) => entry.name === args.to && !isTowerRecipient(entry.name))
      const delivery = subagents ? await observeDelivery(ctx, tower, recipients, { signal: exec?.signal, observe: deps.observeActivity, tool: TOOL }) : null
      if (!subagents) {
        results.push(fail('*', 'subagents service unavailable; the message is persisted, but nothing can deliver or start a turn for it'))
      } else {
        const { activity, catalogs } = /** @type {any} */ (delivery)
        const classify = (entry) => classifyActivity(entry, activity)
        const unknownReason = (entry) => `activity is unknown: ${activityUnknownReason(entry, catalogs)}; cannot verify the recipient is stopped`
        const targets = isBroadcast(args.to) ? roster.map((entry) => entry.name) : [args.to]
        for (const targetName of targets) {
          if (isTowerRecipient(targetName)) { results.push(fail(ROLE.tower, 'tower reads its inbox on its next turn; wake does not apply to the tower')); continue }
          const entry = roster.find((candidate) => candidate.name === targetName)
          if (!entry) { results.push(fail(targetName, 'not in roster; no agent will read this message and wake cannot start one')); continue }
          const state = classify(entry)
          const notes = []
          if (state === ACTIVITY.unknown) notes.push(unknownReason(entry))
          if (state === ACTIVITY.unknown && wake) notes.push('wake:true was requested, but no wake is claimed without an observed stopped state')
          if (state === ACTIVITY.stopped && interrupt) notes.push('the recipient is not running, so interrupt:true had nothing to interrupt')
          let interrupted = false
          // An explicit interrupt is never silently skipped: unknown activity still receives the call.
          if (interrupt && state !== ACTIVITY.stopped) {
            try {
              subagents.interrupt(entry.agentId, { kind: 'ancestor', agent: exec.agent })
              interrupted = true
              const reason = `tower_send${message?.id ? ` ${message.id}` : ''}: ${args.subject.trim().slice(0, 120)}`
              // #244: stamp the turn stop on the live row; only tower_interrupt terminates.
              // #295: an unknown catalog read is not proof the turn stopped (#287/R248),
              // so the turn stays open for a later authoritative ending.
              await recordTurnInterrupt(tower, { agentId: entry.agentId, reason, unconfirmed: state === ACTIVITY.unknown })
              if (state === ACTIVITY.unknown) notes.push('interrupt:true was requested explicitly and was applied')
            } catch (error) {
              const note = state === ACTIVITY.unknown ? `${unknownReason(entry)}; ` : ''
              results.push(fail(targetName, `interrupt failed: ${String(error?.message ?? error)}; ${note}the message is persisted but not delivered`))
              continue
            }
          }
          // #243 R224: refuse a wake the catalog cannot prove stopped, before sendMessage starts an unrecordable turn.
          if (!interrupted && wake && state === ACTIVITY.unknown && ROSTER_INACTIVE_STATES.includes(entry.state)) {
            results.push(fail(targetName, `${unknownReason(entry)}; the message is persisted in its inbox, but wake:true was refused because the catalog cannot observe this agent, so a turn started for this row could not be recorded; run tower.agent.roster({}) inside tower_script to check the row, and retry wake:true once the catalog answers`))
            continue
          }
          // Known running => steer; known stopped => only an explicit wake; unknown => only when wake/interrupt was explicit.
          const deliver = state === ACTIVITY.running || (state === ACTIVITY.unknown && (wake || interrupted)) || (state === ACTIVITY.stopped && wake)
          if (!deliver) {
            const reason = state === ACTIVITY.unknown
              ? `${unknownReason(entry)}; the message is persisted in its inbox and will not be read until the catalog is readable or the recipient runs again — wake:true would attempt delivery, but it cannot confirm a wake in this state`
              : `not running${interrupt ? ', so interrupt:true had nothing to interrupt' : ''}; the message is persisted in its inbox for the agent's next turn — pass wake:true to start a turn now`
            results.push(fail(targetName, reason))
            continue
          }
          const startedAt = Date.now()
          // #446: waking a stopped plan worker registers a fresh manual-owned attempt before Host sendMessage.
          let planReceipt = null
          if (!interrupted && state === ACTIVITY.stopped && wake) {
            planReceipt = await registerManualWakeAttempt(tower, { missionId: entry.missionId, role: entry.role, actor, ref: message.id, config: tower.config, rosterName: entry.name, agentId: entry.agentId, requestToken: message.id, ...(typeof args.reason === 'string' ? { reason: args.reason } : {}) })
          }
          // #446/R481 F365-1: a failed/timed-out/cancelled wake must not leave its pre-registered manual attempt active.
          const abandonWake = (code, detail) => planReceipt ? settleFailedManualWakeAttempt(tower, { attemptId: planReceipt.planAttemptId, missionId: entry.missionId, code, detail }).catch(() => {}) : Promise.resolve()
          try {
            if (!(await awaitDelivery(subagents, exec, entry, `[tower inbox ${message.id}] ${message.subject}\n\n${message.body}`, startedAt))) {
              // #296: the host never answered. The message is persisted, the row and node gate are untouched.
              const waitedMs = Math.max(0, Date.now() - startedAt)
              await abandonWake('send-timeout', `wake delivery to ${targetName} timed out after ${SEND_DELIVERY_DEADLINE_MS} ms; the message stays persisted and no wake is claimed`)
              await recordSend(tower, targetName, message, 'timeout', waitedMs)
              results.push(timeoutReceipt(targetName, waitedMs, interrupted))
              continue
            }
          } catch (error) {
            const cancelled = error instanceof TowerToolError && error.code === 'cancelled'
            const detail = String(error?.message ?? error)
            const unresumable = wake && state === ACTIVITY.stopped && isNotResumable(error)
            await abandonWake(cancelled ? 'send-cancelled' : unresumable ? 'agent-not-resumable' : 'delivery-failed', `wake delivery to ${targetName} ${cancelled ? 'was cancelled' : 'failed'}: ${detail}`)
            if (cancelled) {
              // #296/#245: record the abort once, then stop before recordDelivery.
              await recordSend(tower, targetName, message, 'cancelled', Number(/** @type {any} */ (error).details?.waitedMs) || 0).catch(() => {})
              throw error
            }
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
          const woke = state === ACTIVITY.stopped && wake
          if (woke) {
            try {
              await reconcileWokenTurnOrFail(tower, { agentId: entry.agentId, target: targetName, messageId: message.id })
            } catch (error) {
              // #243 R224: one target's failed repair must not throw out of the loop.
              const nextStep = String(error?.nextAction ?? 'inspect the target row with tower.agent.roster({}) inside tower_script')
              results.push(fail(targetName, `${String(error?.message ?? error)}; ${nextStep}`, interrupted, true))
              continue
            }
          }
          results.push({ target: targetName, pushed: true, interrupted, woke, ...(planReceipt ?? {}), ...(notes.length > 0 ? { reason: notes.join('; ') } : {}) })
        }
      }
      if (results.length > 0) await tower.recordDelivery(message.id, results)
      const notResumableError = notResumableFailure(notResumable, message.id)
      if (notResumableError) throw notResumableError
      const result = { message: { id: message.id, from, to: message.to, subject: message.subject }, deliveries: results }
      // #239: name any recipient whose parent catalog did not answer.
      return delivery?.partial ? { ...result, observation: delivery.partial } : result
    },
  })
}
