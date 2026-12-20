// tower_inbox — read inbound messages; explicitly acknowledge with ack:true.
//
// ADR 0025 (#357): the default read is pure — no lock, no state write and no
// incidental acknowledgement. `ack:true` is the minimal backward-compatible
// explicit acknowledgement path over the app `ackInbox` service; only direct
// messages become answered, broadcasts stay marked as such. Unacknowledged
// direct mail still blocks tower_complete. There is no wait/poll option.
// See docs/reference/tools.generated.md for the public shape.
import { SCHEMAS, output } from '../domain/contracts/outputs.js'
import { TowerToolError } from '../domain/errors.js'
import { InboxInput } from '../domain/contracts/tool-inputs/index.js'
import { ROLE, isTowerRole, isUnknownRole } from '../domain/vocabulary.js'
import { resolvedRepoRoot } from '../host/tool-repo.js'

/**
 * @param {any} ctx
 * @param {{ define: import('../types/index.js').DefineTool, openTower: any }} deps
 */
export function registerInboxTool(ctx, deps) {
  // openTower is injected by the composition root (#69).
  const { define } = deps
  define(ctx, {
    name: 'tower_inbox',
    description:
      'Read your inbox: messages to you plus broadcasts, newest first. Reading is pure: nothing is acknowledged unless ack:true explicitly acknowledges the returned unread page. Reports unreadRemaining and counts; include_read adds history. Unacknowledged direct mail still blocks tower_complete.',
    parameters: InboxInput,
    aliases: {"include_read":["includeRead"]},
    // ADR 0025: the ordinary read is pure — it must not take a lock, reconcile
    // stale jobs, write state or acknowledge mail. Only explicit ack:true is a
    // mutation. Pure reads are excluded from the authorized-mutation hook.
    readOnly: (args) => args?.ack !== true,
    output: output(SCHEMAS.inbox),
    async execute(args, _exec, actor) {
      // Defence in depth: the kernel already denied an unknown caller. There is
      // deliberately no fallback that promotes an unidentified caller to the
      // tower — the old fallback let any agent read and acknowledge all mail.
      if (!actor || isUnknownRole(actor.role) || typeof actor.name !== 'string' || actor.name.length === 0) {
        throw new TowerToolError('not-authorized', 'tower_inbox requires a registered roster agent or the tower')
      }
      // The reader is explicit: the tower reads the tower inbox; a known worker
      // or reviewer reads only messages addressed to its own roster name.
      const reader = isTowerRole(actor.role) ? ROLE.tower : actor.name
      const tower = await deps.openTower(resolvedRepoRoot(args))
      return tower.inbox({
        reader,
        limit: args.limit,
        includeRead: args.include_read === true,
        ...(args.ack === true ? { ack: true } : {}),
      })
    },
  })
}
