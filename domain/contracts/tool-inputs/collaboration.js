// tower_spawn / tower_roster / tower_interrupt / tower_send / tower_inbox /
// tower_adopt input contracts. Pure TypeBox only; no I/O.
//
// #163/#277: no schema advertises or accepts `repoRoot` (the runtime resolves
// the calling session's repository from its cwd; an explicit `repoRoot` key is
// refused as undeclared since 3.0.0) and alias fields are no longer advertised;
// the server still accepts them through the tool definitions' `aliases` maps.
import { ROLES, SPAWN_ENVIRONMENTS, SPAWN_OPS } from '../../vocabulary.js'
import { Type, enumOf } from './shared.js'

export const SpawnInput = Type.Object({
  op: Type.Optional(enumOf(SPAWN_OPS, { description: 'spawn starts a new child (default). takeover explicitly takes ownership: on a plan node it transfers that node\'s live scheduler-owned attempt in place to manual ownership (same attempt id, worker keeps running, scheduler stops advancing only that node), or registers a fresh manual-owned attempt for an unstarted planned node and atomically supersedes its unclaimed scheduler intents; on non-plan legacy missions it replaces a live worker entry that is no longer running and increments ownerGeneration.' })),
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
  role: Type.Optional(enumOf(ROLES, { description: 'worker executes; reviewer audits the mission branch.' })),
  name: Type.Optional(Type.String({ description: 'Unique roster name; defaults to <role>-<missionId>.' })),
  instructions: Type.Optional(Type.String({ description: 'Extra tower instructions appended to the briefing. With context:"tower" this is required and is the only source of the bounded Tower-authored summary: non-blank, at most 8,000 characters (Unicode code points). It is then rendered once in a dedicated Tower-authored context section (labelled not an old transcript) and is not repeated as Extra tower instructions; no session transcript is read or forked.' })),
  worktreeRoot: Type.Optional(Type.String({ description: 'Optional absolute parent directory for the worktree.' })),
  includeDirtyBase: Type.Optional(Type.Boolean({ description: 'Use the recorded snapshotCommit baseline when true (default true).' })),
  // #264 (ADR 0019): explicit context mode and environment policy. The default
  // is fresh and preserves the historical spawn; "worker:<name>" is Phase 1
  // resume/recreate; "tower" is Phase 2, a bounded Tower-authored summary passed
  // as `instructions` to a NEW worker (never a transcript fork, never a wake).
  context: Type.Optional(Type.String({
    maxLength: 240,
    description: 'Context mode: "fresh" (default, a brand-new worker), "worker:<roster-name>" for a stopped worker of this mission, or "tower" for a new worker with a bounded Tower-authored summary. "worker:<name>" (worker role on a branch-worktree build-shaped mission only) continues the same child session and checkout in place when the recorded environment proves valid (same branch, owned/registered worktree, HEAD descended from the recorded attempt tip; dirty/untracked work allowed); otherwise it starts a fresh worker in a NEW checkout at the newest valid checkpoint (auto), and never silently falls back to fresh. "tower" (same worker role/shape only) requires instructions as the non-blank bounded summary (at most 8,000 characters); it starts a NEW worker under the worker preset, never reads or forks the Tower conversation or any transcript, never sends a warm message, and refuses environment. Reviewer/survey/other roles or shapes and op:"takeover" are rejected with invalid-argument without writes; missing/blank/oversized tower summaries are refused before any repository read or write.',
  })),
  environment: Type.Optional(enumOf(SPAWN_ENVIRONMENTS, {
    description: 'Environment policy, only with context:"worker:<name>" (default "auto"): "auto" resumes in place only when the recorded checkout proves valid and otherwise recreates from the newest valid checkpoint; "reuse" always resumes in place and refuses an invalid environment (no fallback, no writes); "recreate" never wakes the old child and always starts a fresh worker in a new branch/worktree at the newest valid checkpoint or refuses when none is valid. Explicit environment with context:"fresh" or "tower" is refused without writes.',
  })),
  attemptId: Type.Optional(Type.String({
    minLength: 1,
    maxLength: 120,
    pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$',
    description: 'Optional caller-supplied idempotency token for tower_spawn: non-empty, at most 120 characters from A-Z a-z 0-9 . _ : - and starting alphanumeric. One token can start/activate at most one worker across all missions and roster names: the first durable attempt write consumes it. A retry or reuse with the same token is refused deterministically (invalid-transition with details.existing/attemptId and a remedy to retry without the token or use a new one) before any activation; refused pre-flight calls before that write consume nothing. Stored on the attempt as requestId (distinct from Tower\'s generated attemptId).',
  })),
  spawnModel: Type.Optional(Type.String({
    minLength: 1,
    description: 'Per-spawn model selection for tower_script agent.spawn and agent.takeover: a profile-defined spawn.models alias, or "inherit" to follow the tower/parent current model. Omit to use the role default. Never accepted by mission.plan or any other method.',
  })),
  reason: Type.Optional(Type.String({
    maxLength: 400,
    description: 'Optional bounded audit reason recorded in the plan ownership audit action this spawn, wake, warm resume or takeover registers or transfers; ignored on non-plan legacy missions.',
  })),
  callRef: Type.Optional(Type.String({
    maxLength: 200,
    description: 'Optional bounded call/session reference recorded in the plan ownership audit action this spawn registers or this takeover transfers. Omit on live takeover to record the calling operator session reference; ignored on non-plan legacy missions.',
  })),
}, { additionalProperties: false })

export const RosterInput = Type.Object({}, { additionalProperties: false })

export const InterruptInput = Type.Object({
  to: Type.Optional(Type.String({ description: 'Roster name to interrupt.' })),
  agentId: Type.Optional(Type.String({ description: 'Agent/session id to interrupt (alternative to to).' })),
  reason: Type.Optional(Type.String({ description: 'Why the agent is being interrupted (recorded in the roster).' })),
}, { additionalProperties: false })

export const SendInput = Type.Object({
  to: Type.String({ description: 'Recipient: a roster agent name, "tower", or "all".' }),
  subject: Type.String({ description: 'One-line subject.' }),
  body: Type.String({ description: 'Full message body (markdown).' }),
  scope: Type.Optional(Type.String({ description: 'Optional scope tag, e.g. the mission id.' })),
  interrupt: Type.Optional(
    Type.Boolean({
      description: 'Interrupt the recipient\'s running turn before delivering (tower only); default false. An idle recipient is never interrupted.',
    }),
  ),
  wake: Type.Optional(
    Type.Boolean({
      description: 'Start a turn for a stopped recipient by delivering the persisted message; fails when the agent cannot be resumed. Default false.',
    }),
  ),
  consentRef: Type.Optional(Type.String({ description: 'Optional audit reference recording who consented to this instruction.' })),
  reason: Type.Optional(Type.String({
    maxLength: 400,
    description: 'Optional bounded audit reason for the fresh manual-owned plan attempt a wake of a stopped/ended worker registers; plain steering leaves ownership unchanged and non-plan legacy missions are unchanged.',
  })),
}, { additionalProperties: false })

export const InboxInput = Type.Object({
  limit: Type.Optional(Type.Number({ description: 'Max messages to return (default 20), newest first.' })),
  include_read: Type.Optional(Type.Boolean({ description: 'Include previously acknowledged messages for history lookup.' })),
  ack: Type.Optional(Type.Boolean({ description: 'Explicitly acknowledge the returned unread page in one state write; default false makes this a pure read. Unacknowledged mail still blocks tower_complete.' })),
}, { additionalProperties: false })

export const AdoptInput = Type.Object({
  retire_missing: Type.Optional(Type.Boolean({ description: 'Retire provably gone agents (default true); false marks them missing instead.' })),
}, { additionalProperties: false })
