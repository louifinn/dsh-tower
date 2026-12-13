# ADR 0015: A child's inbox note rides on its next tool result

- Status: Accepted
- Date: 2026-12-13
- Deciders: Tower owner (accepted 2026-12-13); proposed by the lead from issue #280
- Ref: #280, #203, #253

## Context

`tower_send` persists a message and, with `wake: true`, starts a turn for an idle child. A child in the
middle of a turn never learns about it: it sees the message only if it happens to call `tower_inbox`,
and most briefs never tell it to. The remaining lever for a running child that is going wrong is
`tower_interrupt`, which throws away everything it had produced.

#203 already removed the default interruption; this ADR adds the other half — delivery that a running
child can observe without being stopped.

The pieces already exist: `unreadMessages(state, name)` (`domain/collab/messages.js:200`) is a
read-only projection, and `host/tool-timing.js` is the precedent for an envelope field attached
centrally in `define()` without touching a single tool body.

## Decision

When a child (worker, reviewer or survey) calls any Tower tool and has unread mail, the returned
object carries one extra field:

```json
"inbox": { "unread": 2, "latest": [
  { "from": "tower", "subject": "steer: stop after the current file", "at": 1797…, "broadcast": false }
] }
```

1. **Children only.** The tower reads its inbox as work; a note on every tower call would be noise
   measured in dozens of entries.
2. **Bounded.** At most three entries, subject truncated to 60 characters, never a body. The envelope
   is a signal, not a reader.
3. **Read-only.** The note writes nothing: no `readBy`, no `ackAt`. Only `tower_inbox` consumes mail,
   so a note cannot silently acknowledge on the child's behalf and cannot repeat what a read removed.
4. **Broadcasts count.** A message to `"all"` reaches the child like any other; it is marked
   `broadcast: true` so the reader knows it was not addressed to it by name.
5. **Skipped on `tower_inbox` itself**, whose result already is the reader.
6. **Attached values only, never refusals.** A refused call keeps its exact bytes (#245); a denial is
   not a delivery channel.
7. **No config key.** Always on for children: a key would add surface for an invariant we want always
   true, and a child that is being steered benefits every time.

## Consequences

- Every child tool result may grow by ~130 B (three subjects). Across a mission of 30 calls this is a
  few kilobytes — inside the noise of one briefing.
- The advertised input surface does not move; the output contract gains one optional field, described
  once in `domain/contracts/outputs.js` rather than per tool.
- A child that ignores the note keeps working. That is the point: the note widens the choice from
  "queue a message nobody reads or kill the turn" to "queue a message the child may notice".
- `tower_inbox` stays the only place mail is consumed, so the #253 acknowledgement semantics are
  untouched.

## Rejected alternatives

- **Interrupt and respawn by default.** Destroys work and is what #203 removed.
- **Text prefix instead of a field.** Tower results are structured objects; a prefix would break the
  JSON shape for every consumer and could not be tested as a field.
- **Inject for the tower too.** Dozens of unread entries on every call, and the tower already reads
  its inbox as first-class work.
- **A configuration key.** Surface budget is a real constraint, and a switch that can turn steering
  off invites a child to be steered into a wall.
