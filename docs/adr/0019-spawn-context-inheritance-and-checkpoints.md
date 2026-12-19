# ADR 0019: Spawn context inheritance and tower-assigned checkpoints

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-12-16); proposed by the Tower lead
- Ref: #264

## Context

Every Tower worker starts fresh from a briefing. The spawn input has no context
option, the tower's own conversation and a stopped worker's session are never
inherited, and DSH `subagent` / `subagent_fork` are denied in Tower mode. A
worker that must know the tower's decisions receives a hand-written summary
that can lose reasoning; a mission resumed after quota exhaustion or a crash is
re-spawned from scratch and the worker re-derives state from the branch.

`tower_send(wake: true)` can start a turn for a stopped roster row by
cold-resuming that child's session, but it carries a message rather than a
controlled re-spawn and has no worktree, attempt-generation or checkpoint
policy. Worktree reuse exists only for the same mission; there is no
"reuse that checkout for a new attempt" contract and no recorded progress
marker that a resumed worker can start from. DSH local providers expose
continuation and fork primitives, but Tower has not adopted them for worker
spawning.

## Decision

Accepted by the Tower owner on 2026-12-16 after reading the complete draft; this record is the decision.

The owner's 2026-12-16 grilling answers settle the contract as follows.

1. **`context` is an explicit optional spawn parameter, with no global
   switch.** `tower_spawn` accepts `context: "fresh" | "tower" |
   "worker:<roster-name>"`. The default is `fresh`, preserving today's
   behaviour exactly. There is no new config key or enable flag; only calls
   that name `tower` or `worker:<name>` inherit anything. Plain
   `worker:<name>` semantics do not change.
2. **Phasing: worker inheritance and checkpoints first.** Phase 1 delivers
   `context:"worker:<name>"` — resuming or forking a stopped worker, with the
   attempt-record and checkpoint contracts. Phase 2 delivers
   `context:"tower"`. Both phases share this ADR and may become separate
   `ready-for-agent` issues.
3. **Worker inheritance: automatic choice with explicit override.** When the
   recorded environment is valid, Tower cold-resumes the same child session in
   place (same worktree and branch) and first validates that the checkout
   exists, is registered, is owned by this mission and its branch/HEAD match
   the recorded attempt; otherwise it refuses the in-place path. When the
   environment is gone or unverifiable, Tower forks the stopped session's
   context as a new attempt: the old roster row is retired with
   `previousOutcome`, the new attempt records `environment:"recreated"` and
   resumes from the newest valid checkpoint. The caller may explicitly request
   the other mode. Tower never silently attaches a worker to a checkout it does
   not own; stale or foreign checkouts are refused.
4. **`context:"tower"` passes a bounded Tower-generated summary — it does not
   fork the Tower conversation.** This deliberately departs from the original
   proposal's use of a DSH fork for tower context. The worker receives, as its
   briefing, a bounded summary written by the Tower covering the decisions and
   constraints the worker must know; no live or forked Tower transcript is
   inherited and DSH `subagent` / `subagent_fork` remain denied. The child
   still runs the worker preset and worker protocol sections, the spawn
   records the context source, and acceptance proves the worker knows a
   decision made in the Tower turn only to the extent the summary carried it.
5. **Checkpoints are Tower-assigned records plus bounded automatic ones.**
   `mission.checkpoints[]` entries are `{id, at, tip, tasks, note}`. The tower
   explicitly records checkpoints through `tower_mission` (tower-only entry);
   task completion or key steps also append bounded automatic checkpoints so a
   recovery always has an anchor. The list is bounded and visible in
   `tower_inspect`. Resume without a valid environment starts from the newest
   valid checkpoint whose tip is an ancestor of the recorded attempt tip; its
   briefing includes the checkpoint diff, the open tasks and the last worker
   report.
6. **Idempotency and ownership.** A resume token (`attemptId`) makes retries
   safe: the same token cannot start two workers. One live worker per mission
   still holds; the old row is retired with `previousOutcome` and the attempt is
   audited in the activity log.
7. **Failure and quota semantics.** Quota exhaustion, provider errors and
   crashes are classified by the attempt ledger; every classified failure
   records whether resume is possible, and recovery is one explicit call rather
   than an implicit retry. The recovery path replays the recorded failure cause
   in the new attempt's audit trail.
8. **Safety.** Fork/resume inherit the parent's captured permission policy per
   DSH rules (`approvalPolicy: "never"` for delegated children); a resumed
   session keeps its recorded preset/descriptor; sandbox and workspace limits
   and the mission worktree fence still apply. The `context:"tower"` summary is
   produced by existing Tower code with a bounded size; it never copies hidden
   transcripts.
9. **Capability verification before implementation.** Phase 1's first task is a
   live capability probe on the supported DSH host for cold-resuming a stopped
   child session and for the documented worktree derivation; if the host lacks
   a required primitive, the implementation reports that evidence instead of
   inventing a private continuation channel or silently falling back to a fresh
   worker.

## Consequences

- `SpawnInput` and `types` gain the `context` mode; spawn, attempt and roster
  paths gain attempt tokens, environment outcomes and previous outcomes; old
  default-fresh callers keep byte-identical behaviour.
- Missions gain a bounded `checkpoints[]` list and `tower_mission` gains a
  tower-only checkpoint record entry (and/or automatic capture on task
  completion). Checkpoint entries reference a commit tip and task snapshot;
  they can grow state, so count/size bounds and pruning are mandatory.
- `tower_inspect` must show checkpoint/attempt provenance; guidance must tell a
  resumed worker to read the checkpoint briefing first.
- The tower can hand a bounded summary instead of forking its full transcript;
  the quality of that summary is now part of whether `context:"tower"` is
  useful. No conversation transcript crosses the boundary.
- Tests must cover fork clone (worker context), in-place resume, recreated
  environment, missing checkpoint, stale/foreign checkout, quota-class failure,
  idempotent retry under the same token and a decision visible only when the
  bounded summary contains it.

## Implementation evidence (2026-12-18): Phases 1 and 2 on installed DSH 0.3.0-rc.4

M302 statically verified the installed Host `0.3.0-rc.4` (the title/earlier text
said rc.3; the installed asar reports rc.4). Stock managed
`subagents.startActivation` always creates a fresh independent child under a
chosen preset/cwd and accepts no fork/resume/source/seed parameter; a stopped
`tower-worker` child cannot be forked through stock managed APIs. The supported
managed continuation for the named stopped child is the existing `sendMessage`
path (the same effect `tower_send(wake:true)` uses). Tower therefore implements
the narrower Tower-owned Phase 1 seam and does not promise native transcript
cloning:

- `context:"fresh"` remains the default fresh managed spawn.
  `context:"worker:<name>"` is accepted only for a stopped Tower-owned worker
  row of the same mission on a branch-worktree build-shaped mission. The warm
  path is exactly one guarded `subagents.sendMessage(exec.agent,
  target.agentId, [briefing], {signal})` after Tower proves the recorded
  checkout valid (real registered directory, common git dir, recorded branch
  attached, ownership/realpath, roster cwd/branch match, HEAD descended from
  the prior attempt's recorded tip; dirty/untracked allowed). It keeps the row
  and `agentId`, records a new attempt/turn/generation and preserves the prior
  outcome as `previousOutcome`/previous facts. Undelivered messages leave the
  row `failed`, never active, and close the new attempt with classified
  resumable/remedy hints.
- Any invalid, missing, stale or foreign environment never wakes the old
  child. `auto` and explicit `recreate` retire the old row and start a fresh
  worker in a NEW branch/worktree cut from the newest valid checkpoint whose
  tip is an ancestor of the prior attempt's recorded tip; no valid checkpoint
  refuses cleanly. The recreated worker receives fresh context plus a bounded
  checkpoint briefing, not a transcript copy; uncommitted work in the old
  checkout is not carried over. Explicit `reuse` refuses an invalid environment
  with no fallback. Undelivered/refused paths write nothing before validation.
- `context:"tower"` (Phase 2) is implemented as a bounded Tower-authored
  summary supplied through the existing `instructions` input: required,
  non-blank, and at most <!-- tower-const:TOWER_SUMMARY_MAX_CHARS -->8,000<!-- /tower-const --> Unicode code points, checked before any
  repository read or state write. The fresh worker briefing contains it once
  in a dedicated "Tower-authored context summary" section that says it is not
  an old transcript, and never duplicates it as extra instructions. It takes
  only the fresh `startActivation` path (never `sendMessage`), records
  `context:"tower"`, `environment:"fresh"`, `summarySource:"tower"` and
  `summaryChars` on the result/roster/attempt/token/activity provenance, and
  never stores the summary body in state, the token index or activity. It is
  limited to worker roles on branch-worktree build-shaped missions; reviewers,
  surveys, takeover and explicit environment policies are refused before
  writes. Phase 1 deliberately rejected this mode until Phase 2 implemented it;
  no private host APIs or raw `ctx.agents.resume` were used.
- Checkpoints are Tower-owned optional `mission.checkpoints` entries
  `{id, seq, at, tip, tasks, note, source, attemptId?, rosterName?}` on schema
  v5 (bounded to <!-- tower-const:CHECKPOINT_LIMIT -->24<!-- /tower-const -->
  entries / <!-- tower-const:CHECKPOINT_TOTAL_BYTES_LIMIT -->32,768<!-- /tower-const -->
  UTF-8 bytes; up to <!-- tower-const:CHECKPOINT_TASK_LIMIT -->40<!-- /tower-const -->
  compact task rows with text clipped to
  <!-- tower-const:CHECKPOINT_TASK_TEXT_MAX -->160<!-- /tower-const --> chars; note
  ≤<!-- tower-const:CHECKPOINT_NOTE_MAX -->500<!-- /tower-const --> chars). Explicit capture is the
  tower-only single-mission `tower_mission({id, checkpoint:{note?}})` action;
  `task_done` captures automatically when a retrievable branch tip exists and
  records an honest skip activity line otherwise. Checkpoint provenance and `lastTip`
  advancement always target the mission's current worker roster attempt
  (`mission.owner` matching a worker row, else newest non-retired worker row),
  never a reviewer attempt; the `lastTip` advance is a compare-and-swap under the
  state lock against the recorded tip the lock-free ancestry proof saw, so a
  stale capture is recorded without rewinding a newer tip, and valid-candidate
  selection prefers the most advanced ancestor tip. `attempt.startTip` /
  `lastTip` and the additive attempt/roster provenance fields make the recorded
  tip real; `tower_inspect` shows bounded checkpoints and provenance in mission
  detail and agent views without growing the dashboard.
- `tower_spawn.attemptId` (1–120 safe characters) is persisted as
  `AttemptRecord.requestId` and mirrored into the additive durable
  `state.attemptTokens` index ({requestId, attemptId, missionId, rosterName,
  environment, context, agentId, state}); the first durable attempt write
  consumes it under the state lock and later retries are deterministically
  refused (`duplicate-attempt-token`, naming the existing attempt) before any
  second activation/send. The ordinary attempt ledger remains capped at 500
  ended records, but `attemptTokens` is intentionally never pruned, so a
  consumed token stays refused even after its owning attempt row leaves the
  ledger. Refusals before that first write consume nothing.
- Worker context refuses retired/superseded roster rows (use the mission's
  current owner worker row or fresh), while `retired` remains terminal history.
- Neither phase changes schema version 5, adds a config key/component/tool row,
  or forks a native transcript. Phase 2 implements the `context:"tower"`
  summary injection described above; it does not read or clone the Tower
  conversation.

## Rejected alternatives

- **Allow `subagent_fork` for workers.** Contradicts the deny rule (workers
  must not open children) and still lacks worktree, attempt and checkpoint
  policy.
- **Keep `tower_send(wake:true)` as the resume path.** A message is not a
  spawn: it cannot express environment re-creation, attempt generation or
  checkpoint choice, and it is not idempotent under retries.
- **Always start from a fresh session.** Loses the quota/crash recovery and
  context-sensitive use cases that motivated #264.
- **Fork the Tower conversation for `context:"tower"`.** The owner chose a
  bounded Tower-generated summary briefing instead; no transcript is
  inherited and `subagent`/`subagent_fork` stay denied.
- **Add a global config switch for context inheritance.** The owner chose
  per-call explicit opt-in with `fresh` as the default, so no new config key
  or component-surface row is needed.
- **Always attempt in-place resume and fail hard if the environment is gone.**
  Loses automatic recovery from a checkpoint; silently adopting any checkout
  is refused.
- **Allow implicit automatic retries on quota or crash.** Each recovery must be
  an explicit, audited attempt with its own token and record.
