# Autonomous mission-DAG scheduler and plan auto-review

[English](scheduler.md) | [简体中文](../zh/reference/scheduler.md)

Status: shipped in the 3.0.0-rc.1 pre-release (#263, #267; ADR 0018, ADR 0021,
implemented during 3.0.0 development on the 2.16.0 baseline plus the R424/R425
hardening rounds). All model-facing operations are
`tower_script` `resource.verb` methods; there is no dedicated scheduler/plan/
review tool and no `tower_wait` or polling primitive. The engine calls internal
Tower services directly and never goes through `tower_script`.

## Methods (only through `tower_script`)

| Method | Access/role | Meaning |
|---|---|---|
| `mission.planDag({ offset?, limit?, includeGraph?, revision?, revisionOffset?, revisionLimit? })` | read; all roles | Bounded read of the plan revision, graph `{nodes, edges}`, ready/blocked/running/queue, attempt counts, needs-human queue, holds and plan-review state. Default page 50, max 200 nodes; `total`/`truncated` reported. #444 adds bounded authoritative `planRevisions` metadata (default 20, max 100 entries; `total`/`truncated`/`nextOffset` still report the full retained count) and `planReplay` when `revision` is supplied. Tower sees full operator metadata; other roles see redacted metadata and the canonical snapshot only. |
| `mission.schedulerStatus({})` | read; all roles | Compact scheduler status without graph paging. |
| `mission.hotEdit({ expectedRevision, operations, note? })` | admin; tower only | One atomic plan-revision transaction with `expectedRevision` CAS. Each accepted edit appends exactly one immutable authoritative revision record; refusals/stale CAS append nothing. |
| `mission.pauseScheduler({ reason? })` | admin; tower only | Pauses automatic advancement; does not kill a running worker. |
| `mission.resumeScheduler({ note? })` | admin; tower only | Resumes automatic advancement; paused nodes still need an explicit hot-edit `resume`. |
| `mission.requestPlanReview({ expectedRevision? })` | action; tower only | When enabled, explicitly arms a pending/stale review for the current revision; never overrides a human decision. |
| `mission.revisePlan({ expectedRevision?, edits?, opinion? })` | action; tower only, **human gate** | Collects a human pass/revise/reject decision through Host `userQuestions`; see below. |

Existing gates and manual actions (`agent.spawn`, `mission.merge`,
`mission.complete`, `review.submit`, `mission.accept`, `repo.teardown`) keep
their contracts and share the same `state.json`, plan revision and gates. With
the scheduler enabled they are explicit manual/override paths and cannot
duplicate a scheduler spawn or bypass a gate.

`tower.plan.revised` and `tower.plan.reviewed` are process-local domain events.
Persistent automatic events add `plan.review.verdict` and
`scheduler.attention` (final automatic catalog: 9 sources / 16 typed automatic names;
28 generated process-local events in total). Plan revisions send no automatic self-notice, avoiding wake
loops. `tower.plan.reviewed` is emitted by reviewer rounds that commit a
`pass`/`needs-human` verdict and by human pass/reject decisions (with optional
`decision` and resolved `reviewerRoute` payload fields); human revise is a plan
edit and emits `tower.plan.revised`, never a fake verdict.

## Configuration keys (final surface: 78 keys / 24 sections; the scheduler and plan.autoReview settings)

- `scheduler.enabled` (default `true`): automatic advancement through internal
  services. `false` disables automatic ticks only; manual facade paths remain.
- `scheduler.autoMerge` (default `false`): when explicitly enabled and every
  existing merge gate already passes, invokes the internal merge use case.
  Default `false` surfaces a gate-clear mission as `merge-awaiting-human`.
  Never bypasses review, acceptance, blockers, tests or base gates.
- `scheduler.fallbackIntervalMs` (default `30000`, 1000–3600000): Host-internal
  bounded fallback timer; never a model-facing wait/poll API.
- `plan.autoReview.enabled` (default `false`): when off, plan/spawn behaviour is
  unchanged (no pending review, gate, reviewer round or review event).
- `plan.autoReview.reviewerPreset` (default `tower-reviewer`): must resolve to
  the verified built-in read-only Tower reviewer composition. Host 0.4.0-rc.1's
  `agentPresets.list()` still exposes only `{id, name?, description?, order?, broken?}`
  (no tool, permission or read-only metadata), so arbitrary/custom presets
  cannot be proven read-only and are refused. The active
  `agentPresets.compositionInventory()` rows (`{entryId, moduleName, enabled,
  condition?, fiberState?}`, `enabled` boolean or `'conditional'`) must include
  literally enabled `dsh-tower/reviewer` (which installs the read-only allow-list)
  and only the reviewed read-only file tool modules. Missing/broken/unreadable/extra-module
  definitions fail closed to `needs-human`.
- `plan.autoReview.reviewerModel` (default `""`): **must be explicitly set when
  auto-review is enabled** to a `spawn.models` alias. Empty, `"inherit"`,
  unknown aliases and routes equal to the live tower/planner route fail closed
  to `needs-human`. There is no fallback to `spawn.defaults.reviewer` or the
  parent route. The planned route is checked against the live owner Agent
  (`model.current()` with `options` fallback), then the actual live reviewer
  child's resolved route is read from `ctx.get('agents')` after activation; it
  must equal the planned route and differ from the owner route. The actual
  `{provider, model, reasoningEffort?}` is recorded on the review row
  (`reviewerRoute`), on `plan.review.reviewerRoute`, and on the emitted
  `tower.plan.reviewed` payload (not just the alias).
- `plan.autoReview.maxRounds` (default 3, range 1–10): total review rounds in
  one human-guided loop.
- `plan.autoReview.timeoutMs` (default `120000`): one reviewer round timeout;
  timeout fails closed.
- `plan.autoReview.onReviewerError` (only `needs-human`): errors/timeouts/
  malformed, refused or truncated output/missing or ambiguous reviewer
  configuration fail closed.

Surface baseline: the scheduler and plan.autoReview keys added four tuning keys
in two sections (74 config keys / 22 sections at that step); the later
forge/landing keys bring the final 3.0.0-rc.1 surface to **78 config keys / 24
sections**, with 3 tools and 12 visible components unchanged.
`scripts/component-surface.json`, `scripts/surface-baseline.json`, generated
references and `scripts/pack-manifest.txt` are updated together.

## Durable state (additive on schema v5)

`state.json` remains the single source of truth. Two optional additive root
keys are validated by `domain/state/schema.js` and `domain/plan/state.js`:

- `plan`: `{ revision, graph: { nodes, edges }, editSeq, reviewSeq, reviews[],
  review, digest, updatedAt, revisionLog?, attemptSeq?, attemptLog?,
  evidenceSeq?, evidenceLog? }`. Nodes carry `{ id, title, kind, status, deps,
  priority, deferred, paused, addedBy }`; edges are `{ from, to }` per
  dependency. Bounds: 200 nodes, 1000 edges, 50 retained review records.
  `revisionLog[]` (#444) is the authoritative plan-cycle history and is never
  capped or trimmed; `attemptLog[]`/`evidenceLog[]` (#445) are the authoritative
  scheduler-attempt and bound-evidence ledgers and are likewise never trimmed;
  `reviews[]` remains a bounded display projection.
- `scheduler`: `{ workflow: { status: idle|active|paused|completed, startedAt,
  pausedAt, pauseReason, campaignRevision }, ready[], blocked[],
  running[], queue[], attempts[], pending[], holds[], needsHuman[],
  attentionKeys[], lastDecision, decisions[], tickSeq, updatedAt }`. Bounds:
  64 queue entries, 200 attempt summaries, 50 needs-human rows, 20 decisions,
  200 holds (one most-recent hold per plan node), 100 attention keys, 200
  running rows, 264 pending intents.

`planStateError` validates the shapes and bounds of `holds` (missionId, kind,
reason, timestamp, planRevision/digest), `decisions` (timestamp/revision/
tickSeq, action/ready/blocked/running lists, summary, queueDepth), `attentionKeys`
(non-empty bounded strings), `pending` (unique actionId, kind, missionId,
planRevision, createdAt, role, digest, claimedAt, deferredAt), `running` (missionId, role,
phase, linked state attempt), `attempts`, `needsHuman`, `queue`, and the
plan-review `humanRequest` plus its `autoOpen`/`lastAnswer` dialog metadata.
Malformed on-disk state is rejected rather than silently accepted.

Legacy states without either key remain valid and read as plan revision 0 with
an idle scheduler; no schema-version bump or migration is needed. A tick never
evaluates a legacy state with no plan record, so upgrading never auto-spawns
existing manual missions. The first `mission.plan` or hot edit initializes the
plan at revision 1+ and activates the workflow.

`plan.digest` is the existing deterministic 16-hex FNV-style operational
fingerprint of selected plan-bearing mission fields (title, kind, scope, task
texts, deps, context, references, policy, artifacts, deferred) — never
operational lifecycle status, so spawning/working/merging does not invalidate a
pass. A pass is bound to `{revision, digest}`. Hot edits bump the revision; a
legacy `mission.update` that changes plan-bearing content without bumping the
revision makes the pass stale by digest and forces a fresh bounded review
round. `plan.digest` is retained for existing review/scheduler compatibility;
it is **not** the authoritative #444 revision digest. Each
`plan.revisionLog[].digest` is 64-hex SHA-256 over that record's canonical
snapshot (see "Authoritative plan revisions" below).

## Plan revisions and hot editing

`mission.plan` creates revision 1 and records its complete canonical snapshot as
the first authoritative ledger entry. Every `mission.hotEdit` and every human
`revise` is one transaction that increments `plan.revision` exactly once, embeds
one immutable revision record in the same durable state write, and persists
through one state write/revision bump. `expectedRevision` is a
compare-and-set: a mismatch returns/throws `plan-revision-conflict` with
`{expectedRevision, currentRevision}` and writes nothing. Concurrent edits
serialize on the state lock; the loser observes the conflict.

Operations (1–32 per transaction, applied in order, all-or-nothing):
`add` (fields of a plan entry + optional integer `priority` 0–9, default 1 for
hot-edit additions), `remove`, `rewire` (`deps`), `retitle`, `retask`
(`tasks?`, `context?`, `scope?`), `pause` (`cause?`), `resume`, `defer`
(`deferred: boolean`), `annotate` (`note`). `note?` on the transaction is the
operator-supplied reason for the revision record (normalized NFC/LF, bounded
4000, absent when not supplied) and the decision-log note in activity.

Refusals are stable `plan-edit-refused` errors whose message and `details`
name the reason and conflicting neighbours/dependants/cycle (`scope-conflict`,
`cycle`, `has-dependants`, `missing-dependency`, `in-progress-immutable`,
`completed-history`, `terminal-immutable`, `node-limit`, `edge-limit`, …).
The caller's state and revision are unchanged on refusal.

Validated atomically: dependency existence against **surviving live missions
plus archived terminal ids only** (removing a mission in the transaction also
removes its id from the live dependency allowance, so a later `add`/`rewire` in
the same transaction cannot depend on it), no self-dependency and acyclicity
over the resulting graph, scope ordering (overlapping open owning-path missions
must be ordered by a dependency path, otherwise refused naming both neighbours),
bounds, and the editability matrix:

| Mission state | Allowed |
|---|---|
| `planned`, `paused`, `blocked` | Fully editable: add/remove (if no dependants), rewire, retitle, retask (tasks/context/scope), pause, resume, defer, annotate. Removing names any dependants. |
| `active` (in progress) | Graph-wise immutable. Allowed: annotate; pause/resume as a **scheduling pause** of the node flag only — a live worker is never killed or orphaned and mission status/pauseCause do not change; interrupt remains the separate explicit control. |
| `completed` | History preserved: annotate and append-only tasks (existing task texts must be an unchanged prefix); no rewiring, retitle, scope/context change, pause or removal. The single exception is an explicit `resume` when a durable scheduler hold exists for that mission (for example a failed/dead reviewer or refused merge): it releases the hold without changing completed status, history or acceptance. `resume` on an unheld completed mission is refused. |
| `merged`, `abandoned` | Terminal, immutable (even annotate refused). |

An unresolved legacy active-unowned plan node (raw `active`, no durable
attempt) stays in the in-progress row: content edits (`rewire`, `retitle`,
`retask`, `defer`, `remove`) are refused with `plan-edit-refused`,
`details.reason:"in-progress-immutable"`, `details.legacyActiveUnowned:true`
and guidance to the explicit tower-only `agent.resolveLegacy` verb; annotate
and scheduling pause/resume keep their existing rules. Once resolved as
`stopped`, the node is an ordinary `paused` node and the editable row above
applies; resolved `abandoned` nodes are terminal. See #452 below.

Pausing a `planned` node sets status `paused` (`pauseCause` default `user`);
`resume` returns paused nodes to `planned`. A `blocked` node can be resumed only
when its blockers are worker-death (`worker-died`) blockers: blockers clear,
status returns to `planned` for a fresh recorded attempt. Other blockers must be
resolved by their owning flow first. Removing a node refuses and names
dependants.

Any explicit edit targeting a mission (resume, annotate, retask, retitle,
rewire, defer or remove) also releases that mission's durable scheduler holds;
editing an unrelated mission does not. A legacy `mission.update` on the mission
advances `updatedAt`, so holds older than the mission edit are treated as
released. Reviewer holds do not disappear merely because time passes.

Plan review invalidation: any hot edit invalidates a previous pass; with
`plan.autoReview.enabled` the new revision starts `pending` at round 1 (or the
next round for a human-driven revise). Without auto-review the review marker is
inert `off`.

## Admission and advancement policy

A node is **ready** when: status `planned`; every dependency is satisfied
(merged, abandoned, or a completed branchless survey); not deferred, paused or
blocked; no scope conflict with an in-flight owning-path mission; plan
auto-review passed for the revision when enabled; workflow active; and no
active scheduler hold on the mission. A pending spawn intent blocks a duplicate
spawn of the same mission.

Budget: `spawn.maxLiveWorkers` (default 4, max 64) shared with spawns; the
scheduler counts live scheduled agents (workers and reviewers, running,
spawning or `unverified`) and live roster workers/reviewers. There is no
separate concurrency knob.

Deterministic order: starvation-protected entries first (ready and not admitted
for at least 3 ticks, ordered by `enqueuedAt` oldest first), then priority
descending (hot-edit additions default 1, plan nodes 0; 0–9), then `enqueuedAt`,
then deterministic Kahn topological rank (numeric-id tie break), then mission id.
Queue depth cap is 64; overflowing ready nodes are surfaced as blocked
`queue-full`, never dropped. Waiting entries persist `waitedTicks` up to the
starvation threshold + 1 so idle fallback ticks stop mutating state once
protection is active.

Advancement: ready nodes receive a `spawn-worker` action through the internal
spawn pipeline with the action id as the attempt idempotency token. A completed
mission whose review is required and not exempt (`review.mode: required`, or
artifact acceptance remains a human gate) gets an automatic `spawn-reviewer`;
the reviewer is a role `reviewer` child on the mission branch. Only a clean
merge-recommended review advances to the merge gate; findings or hold verdicts
surface `review-findings` and never auto-loop. With review `optional`/`off` or
an allowed exemption the review is not required and the merge gate is evaluated
directly.

An artifact mission waits for explicit human `mission.accept`
(`awaiting-acceptance`). Completed missions are evaluated by the existing merge
gate. When the gate is clear:
- `scheduler.autoMerge: false` (default): blocked `merge-awaiting-human`, one
  `merge-awaiting-human` needs-human row and one `scheduler.attention` notice.
- `scheduler.autoMerge: true`: a `merge` action invokes the internal merge use
  case; a gate refusal records a durable `holds` entry and attention notice,
  never a bypass or retry loop. The hold can be released explicitly by
  `mission.hotEdit { op: "resume" }` or an edit targeting that mission; the next
  tick re-evaluates readiness and gates from scratch.

The scheduler does not automatically run `repo.teardown`; terminal worktrees are
removed by the explicit teardown path.

### Reviewer holds — never auto-respawned

A scheduled reviewer that cannot reach a verdict is **held**, not retried:
- spawn failure (`recordSchedulerActionFailure`): scheduler attempt `failed`,
  durable hold `kind: "reviewer-spawn-failed"`, attention/needs-human row;
  the mission remains `completed`.
- reviewer death, interruption or report without a verdict discovered by
  reconciliation: scheduler attempt closed (`died`/`cancelled`, cause recorded),
  durable hold `kind: "reviewer-died"`, attention/needs-human row.
- pending reviewer intent with no activation/roster record past the 60 s grace,
  or an ended attempt observed before promotion: durable hold
  `kind: "reviewer-crash-no-record"` or `reviewer-died`, one attention.

A hold blocks **both** reviewer spawn and merge in every subsequent evaluation,
regardless of how many ticks or unrelated state writes occur. No new reviewer
pending intent, attempt or action id is created while held. The hold is
released only by an explicit human/tower `mission.hotEdit` resume or edit of
that mission (for a completed held mission, `resume` is allowed solely to
release the hold). After release, the next tick may admit a fresh reviewer or
merge with a new action id. A hold is reused for a repeated same-kind condition
only while it is still active for the mission (`hold.at >= mission.updatedAt`),
preserving its original timestamp and attention key. If a legacy
`mission.update` advances `updatedAt` without deleting the stale hold row, a
later same-kind failure replaces it with a fresh timestamp instead of reusing
an already-inactive hold (which would let scheduling loop). Reviewer
reconciliation links the real durable state attempt and closes the tracked
attempt with the same settlement mapping as workers (interrupted/cancelled →
`cancelled`/`interrupted`; report without verdict → `died`/
`report-without-completion`; otherwise `died`/`crash`) while still writing the
durable `reviewer-died` hold. In the operational turn ledger (`state.turns`), a
reviewer turn that recorded an accepted verdict stays open while the reviewer is
still live and closes as `completed` only at its ordinary `report` ending; a
report without an accepted verdict, a crash, quota failure, cancellation or
interruption keeps its `died`/`cancelled`/`interrupted` outcome. Worker turn
endings are unchanged: `tower_complete` closes `completed`, and a worker report
without completion stays `died`.

### Workflow and control

One durable scheduler workflow exists per repository state. A new plan starts
or extends it; it becomes `completed` when every node is terminal/successful,
and reopens on a later edit adding work. `mission.pauseScheduler` pauses
automatic actions (in-flight runs still reconcile) and `mission.resumeScheduler`
reactivates. A second independent campaign is not supported while the active
workflow owns unfinished nodes; `mission.plan` extends the same campaign as a
new plan revision instead.

## Event-driven ticks, idempotency and crash recovery

Ticks are triggered by state commits (`app/merge-write.js` → Host runtime
`onStateCommitted`), worker settlement, plan revisions, human actions, and one
bounded unref'd fallback timer (`scheduler.fallbackIntervalMs`). The Host
runtime attaches the fallback timer on `attach` (reload) without waiting for a
state write, and rearms it after **every** firing — including unchanged ticks —
until `dispose` clears it. The runtime only runs a tick while the tower owner
agent is live in `ctx.get('agents')`; cold/absent sessions keep the durable
notice and are never auto-resumed. Ticks are coalesced (`state.running` /
`state.again`) and never poll.

A tick: locks state → obtains one explicit liveness observation and reconciles
durable rows against roster, state-attempt and Host liveness facts → evaluates
the pure engine → records projection, attempts, pending intents and attention
events in one write-ahead state transaction → releases the lock → executes
actions through internal services. Re-running a tick on the same revision is
idempotent: pending intents/running rows and persisted attempt ids prevent a
second spawn.

### Revalidation before every side effect

A tick's action list is only a proposal. Immediately before any runtime call,
`executeScheduledActions` invokes `claimScheduledAction`, which takes the state
lock and revalidates the action atomically against the persisted state:
- the pending intent still exists, matches kind/mission and is not already
  claimed;
- the expected `plan.revision`, `plan.digest` and the digest captured when the
  intent was admitted still match the current plan content (so a hot edit or a
  same-revision legacy drift supersedes it);
- plan review still passes for the current revision when enabled;
- no durable hold exists for the mission;
- workflow is active for automatic actions; for workers the mission is still
  `planned` with satisfied dependencies, no blockers/deferral/paused node/scope
  conflict and no other live/pending worker; for reviewers the mission is still
  completed, acceptance satisfied, review still required and missing, with no
  other reviewer running/pending/live; for merges the mission is still
  completed, review is clean/exempt, `scheduler.autoMerge` is still true and no
  duplicate merge is pending.

On success it writes `claimedAt` to the pending intent under the lock. If any
precondition fails, no runtime spawn/reviewer/merge call is made: the pending
intent is removed, the scheduler attempt is closed `cancelled` / `superseded`
with a reason, and an activity line is appended. A fresh tick under the new
revision/state admits new work normally. Even when plan review is off, a hot
edit between admission and execution cannot be overtaken by the older action.

The claim, the runtime side effect and any failure recording execute while
holding the process-local repository action gate (`app/plan-action-gate.js`).
In-process plan/scheduler mutations (`mission.plan`, `mission.update`/`updateMany`,
`mission.hotEdit`, human revise, scheduler pause/resume and explicit review
requests) acquire the same gate, so a concurrent edit either commits before the
claim (stale action cancelled with no side effect) or waits until the side
effect finishes. The action gate is **process-local**: an edit committed by another
process while a claimed side effect is already in flight does not cancel that
side effect. Only the pre-claim window is atomic across writers — the claim's
under-lock digest/revision/readiness/gate/hold revalidation supersedes any edit
that committed before the claim. An already-claimed in-flight effect finishes
and later edits apply after it. If the runtime reports the owner is cold
(`deferred: true`), the claim is released, `deferredAt` is recorded, no
failure/death is fabricated and no
crash grace is charged; later live ticks re-propose the same unclaimed intent
under its action id and it must pass claim revalidation again. A deferred
intent whose plan revision/digest changed is cancelled `superseded` without
side effects. A tick under a new revision/state admits new work normally.

### Durable attempt resolution and liveness reconciliation

The scheduler resolves the actual durable state attempt created for a scheduled
spawn using the stored `stateAttemptId`, then `requestId === actionId` (the
idempotency token the spawn pipeline records), then matching roster/agent
identity. It links `attemptId` on the run and attempt summary and honors the
state attempt's `endedAt`/`cause`:
- `interrupted`/`cancelled` → scheduler attempt `cancelled`, cause `interrupted`;
  worker mission paused (`pauseCause: user`) and `worker-interrupted` attention.
- ended `report` without mission completion → scheduler attempt `died`, cause
  `report-without-completion`; worker paused (`pauseCause: failure`) and
  `worker-settled-unfinished` attention.
- crash/failed/absent Host agent without a normal report → scheduler attempt
  `died`, cause `crash`; worker paused (`pauseCause: failure`) and `worker-died`
  attention; reviewer death writes `reviewer-died` hold.

The Host runtime supplies the explicit observation from the installed
`ctx.get('agents')` AgentRegistry (`list()` is authoritative for live agents;
`get(id)` is the per-id fallback if listing fails). Only an available
observation with an explicit `live` entry proves liveness. A dead/absent worker
— even while a stale `active`/`reserved` roster row remains — becomes a durable
death record, a paused node and attention, and is never kept running forever or
silently respawned. When the registry is missing, unreadable, list/get throws,
or no observation/probe exists, liveness is `unknown`: the tracked run moves to
`phase: "unverified"` and raises one `worker-liveness-unknown` /
`reviewer-liveness-unknown` attention. It is **never** treated as live proof:
it is not counted as a confirmed live run, cannot spawn/merge, and is not
fabricated into a death. Later verified `live` restores `running`; confirmed
`absent` settles death. Manual active missions are adopted only when the Host
observation proves the roster agent live; otherwise they surface through the
fail-closed `active-unowned`/liveness attention path.

Crash recovery: a pending spawn intent with no attempt/roster record for 60 s is
reconciled as a crash: a durable `died`/`crash` attempt summary is recorded, a
planned worker node becomes `paused` with `pauseCause: failure`, one
`scheduler.attention` notice is emitted, and no duplicate spawn or automatic
retry occurs; a reviewer in the same crash window gets a
`reviewer-crash-no-record` hold. A merge intent past the grace window records a
`merge-outcome-unknown` hold. A manual active mission with no verified live
roster worker is surfaced as `active-unowned` and never duplicated. While an
explicit async merge job for the state is `running`, the tick yields without
writing state; a failed/cancelled/unknown explicit merge job that already
settled at/after the mission's last update is not duplicated as a second
scheduler attention (its job notice is the surfaced outcome).

Human resume of a paused node (`mission.hotEdit { op: "resume" }`) returns it to
`planned`; the next tick creates a new action/attempt id (attempt count 2+).
Immediate spawn failure records a `failed` attempt, pauses the node (worker),
stores a reviewer hold (reviewer) or a merge hold (merge), and never loops. If
the Host runtime has no live owner agent when a spawn action is claimed, the
internal handler is not started and the action is deferred: the intent stays
pending for a later live tick and is not recorded as a failure.

All decision changes and attention conditions append bounded activity entries
(`type: "scheduler"`); plan edits append `type: "plan.edit"`; review rounds
append `type: "plan.review"`. Unchanged idle ticks write nothing.

## Plan auto-review (#267)

Default **off**: with `plan.autoReview.enabled: false`, plans/spawns behave
exactly as before (no pending review, no gate, no review events). The only
addition is an inert `plan.review.status: "off"` marker.

When on, each plan revision gets one reviewer round before its first spawn:
`mission.plan`/`hotEdit`/human revise arm `pending`; a tick/admission never
spawns or merges under a revision without a pass. `runPlanReviewRound` claims
`running` durably under lock with the snapshot and its **claimed digest**,
runs one reviewer outside the lock, then commits only if the same
revision/round/startedAt claim is current **and** the current plan digest still
equals the claimed digest. A result arriving after a plan edit/revision/round
change is discarded as stale. A same-revision legacy drift detected while the
reviewer was pending discards the verdict (it can never commit a pass), consumes
the bounded round and re-arms `pending` for round + 1 on the new digest; if
`maxRounds` was reached it parks `exhausted` (`errorReason:
"plan-content-drift"`) with a `needs-human` notice. `finishRound` enforces the
same digest guard defensively and never stamps the post-drift digest on a
verdict.

Reviewer independence and safety:
- One fresh child agent through `ctx.subagents.startActivation` with the
  verified read-only built-in preset `tower-reviewer` (never `tower`; see the
  configuration rules above for why arbitrary presets cannot be proven
  read-only under Host 0.4.0-rc.1), an explicit `plan.autoReview.reviewerModel`
  alias and `maxDepth: 1`. DSH 0.4.0-rc.1 removed
  `SubagentStartRequest.outputSchema` and `SubagentResult.structured`, so the
  request sends no `outputSchema`; the prompt asks for one raw JSON object
  (no prose or code fence) as the reviewer's final assistant text:
  `{verdict: "pass"|"needs-human", findings[], reviseSuggestions[], risks[], questions[]}`.
- The reviewer's `SubagentResult.output` is read as final assistant
  ContentBlocks: only `type:"text"` blocks with string text contribute (joined
  in order); reasoning/tool/image blocks are ignored, and a malformed block,
  non-string text, missing output or output with no text is
  `reviewer-invalid-verdict`. `stopReason` is checked before parsing: only
  `completed` may carry a verdict; `refusal` -> `reviewer-refused`, `error` ->
  `reviewer-error`, `max-tokens` -> `reviewer-truncated`, and aborted or any
  other/missing value -> `reviewer-incomplete`. A legacy `structured` field is
  ignored completely. Every non-pass outcome is recorded needs-human, never an
  automatic pass. `needs-human` is the reviewer's verdict for requesting a
  revision or recommending rejection; literal out-of-contract values such as
  `revise` or `reject` are invalid text and fail closed. Human pass/revise/
  reject remain the audited human decision channel below.
- The planner route is read from the live tower owner Agent. The configured
  alias's planned `{provider, model}` must differ. After activation the live
  child Agent's actual resolved route is read from `ctx.get('agents')`; it must
  equal the planned route and differ from the owner route, otherwise the
  activation is disposed and the round fails closed (`reviewer-route-unverified`
  / `reviewer-route-not-distinct`). The actual route is recorded, never just
  the alias. Missing config yields `reviewer-model-unconfigured`; unknown alias
  `reviewer-model-unknown`; non-read-only/extra-module preset
  `reviewer-preset-not-read-only`; missing preset `reviewer-preset-missing`;
  unverifiable/broken preset registry `reviewer-preset-not-verified`.
- The reviewer never receives the tower's private reasoning or transcripts.
  Snapshot = missions (id,title,kind,status,scope,deps,tasks,context,references,
  policy,artifacts,deferred), graph edges/priority, bounded risks and gate
  expectations. Prompt and snapshot are bounded (28,000 / 20,000 chars).
- Prompt injection shapes in plan text/opinion/prior findings are rendered as
  escaped JSON inside `<<<TOWER_*_DATA>>>` blocks with an explicit untrusted-data
  rule; internal marker occurrences are zero-width escaped. Reviewer output is
  parsed strictly as data.
- Self-review is impossible: the validator rejects an empty identity, the
  tower/planner agent id, the name `tower`, and the `tower` preset. The reviewer
  record stores actual child id, name, preset, actual model and `reviewerRoute`.

Verdict validation: `pass` requires no blocking finding (`blocking: true` or
severity `high`/`critical` invalidates a pass); `needs-human` requires at least
one non-empty revise suggestion. Anything malformed, any runner error, missing
runner, non-independent identity, invalid output or timeout fails closed to a
durable `needs-human` review row with a high-severity blocking finding, an error
`{code, message}` and actionable suggestions — never an automatic pass. Runner
timeout defaults to `plan.autoReview.timeoutMs` (120 s).

### Human decision loop — detached dialog and on-demand gate

`finishRound` records a `needs-human` review with a durable
`plan.review.humanRequest { id, questionId: "tower-plan-review", revision,
round, openedAt, status: "open", options: [pass, revise, reject] }` built by
the shared request helper, and emits one `plan.review.verdict` automatic
notice/wake. Every exhaustion path uses one shared exhaustion transition
writing `questionId` and a fresh open `humanRequest` with the same
`prq-<revision>-<round>` uniqueness (replacing any prior answered/parked/
auto-open metadata): natural `runPlanReviewRound` exhaustion (passed review
invalidated by same-revision digest drift at `maxRounds`, or pending round
above the limit), `requestPlanReview` exhaustion, discarded-drifted-verdict
exhaustion and a human revise refused at `maxRounds`. Thus every
needs-human/exhausted state carries an open durable request; after its commit
the Host runtime can open the detached dialog. After the durable commit, the
Host runtime itself opens the decision dialog when the owner is live:

- It checks the exact live owner root Agent in `ctx.get('agents')` and calls
  `ctx.get('userQuestions').ask({ agent: ownerAgent, signal, questions:
  [{ id: "tower-plan-review", header, question, detail, options:
  [PLAN_REVIEW_OPTIONS.pass, PLAN_REVIEW_OPTIONS.revise,
  PLAN_REVIEW_OPTIONS.reject] }] })`. Installed Host 0.3.0-rc.4's
  `UserQuestionService.ask` validates the exact live root Agent (and rejects
  delegated subagent callers) but does not itself require an active tool turn;
  its scoped waterfall is forwarded to the owner session's `userQuestions`
  request event. The one question is the same durable request id for that
  review revision/round.
- `humanRequest.autoOpen` records `{ state: "opening" → "opened" → "answered",
  at, updatedAt, ownerAgentId, decision?, answeredAt?, reason?, replacedStaleOwner? }`.
  The in-process dialog map plus durable state dedupe repeated ticks/drains so
  exactly one question is opened per request. A stale `opening`/`opened` state
  from a previous runtime (reload) is marked `replacedStaleOwner` and one new
  dialog replaces it. A late answer is applied only if the same plan revision,
  round and request id are still current; it is never written into a newer
  review. Invalid/no selection is recorded `answered` with `invalid: true` and
  leaves the plan needs-human (no auto-pass, no reopen loop).
- **Pass** answer resolves through `resolveHumanPlanDecision` with an audited
  `authorizationRef` derived from the answered interaction; the human override
  has `by: "human"`, `passedBy: "human"`, `humanOverride`, the review row gets
  `human: {decision, opinion, by, at, authorizationRef}`, and the dialog is
  recorded `answered`. **Reject** resolves the same way and leaves the plan
  unspawned. Both record a human answer event and emit `tower.plan.reviewed`
  with `decision: "human-pass"` / `"human-reject"`. A stale/conflicting answer
  fails closed and never affects a newer revision.
- **Revise** selection carries optional free-text opinion only; the detached
  dialog has no structured edit payload and never parses edits from prose. It
  records `humanRequest.lastAnswer { decision: "revise", opinion, at,
  nextAction }`, `humanOpinion`, and `autoOpen.state: "answered"` while the
  review stays `needs-human` at the same round; it never advances or reopens in
  a loop. The tower (or caller) must then use the human-gated
  `mission.revisePlan` path with explicit structured `edits` and the opinion.
  `resolveHumanPlanDecision({ decision: "revise", edits, opinion, ... })`
  applies those edits through the same atomic hot-edit transaction: new plan
  revision, round + 1, prior findings/suggestions and human opinion attached to
  the next reviewer prompt, review re-armed `pending`. A revise without `edits`
  is invalid; a revise at `maxRounds` is refused (`plan-review-blocked`) and
  parks `exhausted`, never looping. On exhaustion the human may still pass or
  reject explicitly.
- If `userQuestions` is missing or has no answerer, the runtime records
  `autoOpen.state: "unavailable"` (`user-questions-unavailable` /
  `NO_PROVIDER`) once, keeps the durable open request and does not repeatedly
  rewrite or claim a dialog was shown. If the owner is not live, nothing is
  opened or claimed. The on-demand `mission.revisePlan` method remains fully
  available; it is the only path that can turn a Revise selection/opinion into
  actual plan edits. This module cannot prove a connected GUI displayed or a
  human saw the detached question; a live UI smoke remains release
  verification.

`mission.revisePlan` (through `host/plan-review-human.js`) is the synchronous
human gate for proposed edits: it calls `ctx.userQuestions.ask` with the same
`tower-plan-review` question id, shows the plan summary, reviewer findings/
suggestions and proposed edits, and offers Pass, Revise (only when edits were
proposed and the round limit is not reached) and Reject. Cancellation, missing
selection/service and policy refusal record nothing and never auto-pass
(`approval-declined` / `approval-unavailable`). `authorizationRef` is derived
from the answered interaction, never from model consent. `maxRounds` bounds
total rounds in a human-guided loop; exhaustion parks the plan as needs-human.

Records are bounded to the latest 50 rows in `plan.reviews[]` with `{id,
revision, round, reviewer, reviewerAgentId?, preset?, model, modelAlias?,
reviewerRoute?, verdict, findings, suggestions, risks, questions, at, digest,
error?, human?}`. A human pass is attached to the current round row.
`tower.plan.reviewed` payload carries `{at, planRevision, revision, round,
reviewId, verdict}` plus optional `decision` for human decisions and optional
`reviewerRoute` for resolved reviewer rounds.

`mission.requestPlanReview` explicitly arms a pending/stale review (idempotent
while pending/running; no-op when already passed; refuses needs-human/exhausted/
rejected so it never overrides a human decision). When auto-review is enabled
the same revision-bound gate also refuses direct manual `agent.spawn`,
`agent.takeover` and `mission.merge` calls through `tower_script` with
`plan-review-blocked` before any job acceptance or side effect, so a script
cannot bypass the plan gate that the scheduler enforces.
`mission.planDag.planReview` and `mission.schedulerStatus.planReview` expose
durable state plus computed `enabled/status/round/stale/waitingForHuman`. When
enabled, `repo.doctor` adds a read-only `plan-review` row warning on an
enabled-but-unreviewed plan, a stale pass or a needs-human/exhausted/rejected
review (absent when off, so default doctor output is unchanged). The
model-facing observability surface is `mission.planDag`.

## Authoritative plan revisions and replay (#444)

The authoritative plan-cycle ledger is the optional additive
`state.plan.revisionLog[]` on schema v5 (no version bump, no migration).
`plan.review` and `plan.reviews[]` remain display/review state; no display cap
applies to `revisionLog[]`. Attempts, ownership, late results, activity rows and
events never become revision records.

### Record schema

Each immutable record in `plan.revisionLog[]` has exactly:

| Field | Meaning |
|---|---|
| `revision` | Positive monotonic plan revision, starting at 1 for a newly created plan. |
| `previousRevision` | `revision - 1`; `0` for the initial real-plan record. |
| `operations` | Complete normalized accepted operations. Creation is `[{ op: "plan", missions: [PlanRevisionNode...] }]`. Hot edits use the accepted `add` (with the full canonical `mission` node), `remove`, `rewire`, `retitle`, `retask` (final normalized `fields` plus accepted `tasks`/`context`/`scope`), `pause` (`cause`, `schedulingOnly`), `resume` (`schedulingOnly`, `holdReleased`), `defer`, `annotate` (bounded normalized `note`). |
| `actor`, `role` | Resolved facade actor and role; direct internal automation that commits through the same shared transaction records the `tower`/`tower` operator identity. Human revise records the authorizing tower operator; the human opinion is carried in the bounded `reason`. |
| `at` | Epoch milliseconds supplied by the committing transaction. |
| `reason` | Present only when a reason was supplied (`mission.hotEdit.note`, including the human-revise note). Unicode NFC/LF-normalized, bounded 4000 characters. |
| `digest` | 64-character lowercase SHA-256 hex of the canonical JSON of `snapshot`. |
| `snapshot` | Complete canonical plan content at that revision (below). |

Only these fields are accepted by `planRevisionLogError`; unknown fields are
rejected as corrupt state. The ledger chain must be contiguous, start at or
after revision 1 and end at `plan.revision`; each loaded record's snapshot
digest is recomputed and verified. Tampering with a historical snapshot or
digest makes the state fail closed.

### Canonical snapshot and digest

`domain/plan/revisions.js` exports the reusable pure utilities:
`canonicalPlanNode`, `canonicalPlanSnapshot`, `canonicalPlanJson`,
`canonicalPlanDigest`, `planSnapshotDigest`, `appendPlanRevision`,
`planRevisionLog`, `planRevisionPage`, `replayPlanRevision`,
`projectPlanRevisionMetadata` and `planRevisionLogError`. Later attempt/evidence
tickets reuse the canonicalization and digest functions for frozen input
identity.

A snapshot is `{ nodes: PlanRevisionNode[], edges: { from, to }[] }`. Nodes are
sorted by mission id (`M2` before `M10`) and edges by `from` then `to`. Each
node contains exactly the plan-bearing content and scheduler-plan metadata the
execution input uses: `id`, `title`, `kind`, `scope`, `tasks` (`{ text, status }`
normalized task records, which reconstruct the briefing task list), `context`,
`references`, `reviewPolicy`, `reviewExemptionReason`, `deps`, `deferred` and
`priority`; optional `artifacts` (artifact missions), `landing` (when explicitly
stored by planning), and survey `readCommit`/`readDirty` are present only when
the plan carries them. Runtime lifecycle/ownership/attempt fields (`status`,
`owner`, `blockers`, `notes`, `reviews`, `testRuns`, `worktree`, `acceptance`,
`scopeGeneration`, `pauseCause`, `updatedAt`, `createdAt`, timestamps and any
credential/secret, rendered prompt, transcript, raw output or hidden reasoning)
are never copied; `paused` and `addedBy` graph annotations are not plan-bearing
snapshot content. Deferred and priority are plan/scheduler input metadata.

Canonical JSON sorts object keys recursively, preserves explicit `null` while
omitting absent (`undefined`) object properties, keeps array order, normalizes
all strings to Unicode NFC and CRLF/lone CR to LF, normalizes `-0` to `0`, and
rejects non-finite numbers/cycles. `digest = SHA-256(canonicalPlanJson(snapshot))`
in lowercase hex, independent of key insertion order, timestamp, actor or
revision number. The existing 16-hex `plan.digest` FNV fingerprint is unchanged
and is not this digest.

Snapshot validation enforces only the structural types that canonicalization
and the existing state/plan-input contract guarantee; it adds no hidden length
caps on plan content (`id`, `context`, `reviewExemptionReason`, `title`, task
text or similar fields). Every accepted edit re-snapshots all missions,
including untouched legacy records, so a tighter snapshot-only cap would make
already-valid state fail closed as `state-corrupt`. Content bounds that the
real contract enforces (for example `context` truncation in plan/retask input
normalization, the shape/review-policy/task-status enums, `priority` 0–9 and
the plan node/edge limits) stay where they are. Bounds on revision metadata
(`actor`, `role`, `reason`) and annotation notes apply when the record is
appended and are mirrored by the record validator.

### Calls and responses

The authorized surface is the existing `mission.planDag` read; no new method,
model-facing tool or config key exists.

```ts
// List bounded metadata (all roles; tower sees actor/role/reason):
await tower.mission.planDag({ includeGraph: false, revisionOffset: 0, revisionLimit: 20 })
```

The response adds top-level `planRevisions` while retaining every existing
field:

```json
{
  "planRevisions": {
    "total": 3,
    "offset": 0,
    "limit": 20,
    "entries": [
      {
        "revision": 2,
        "previousRevision": 1,
        "at": 1760000000000,
        "digest": "<64-hex>",
        "actor": "tower",
        "role": "tower",
        "reason": "operator supplied note",
        "operations": [{ "op": "retitle", "missionId": "M2" }, { "op": "add", "missionId": "M5" }]
      }
    ],
    "truncated": false,
    "nextOffset": null,
    "complete": true,
    "currentRevision": 3,
    "firstRetainedRevision": 1,
    "lastRetainedRevision": 3,
    "unretainedEarlierRevisions": 0
  }
}
```

`total` is always the full retained count; `truncated`, `nextOffset` and
`offset` let a caller page through every authoritative entry. List entries carry
snapshot-free metadata and only bounded operation summaries
(`{ op, missionId?, missionCount? }`), never full mission bodies, annotations
or reasons for non-tower roles. Tower entries also include `actor`, `role` and
`reason` when stored.

```ts
// Retrieve and replay one retained revision:
await tower.mission.planDag({ revision: 2, includeGraph: false })
```

The response adds top-level `planReplay`:

```json
{
  "planReplay": {
    "available": true,
    "revision": 2,
    "previousRevision": 1,
    "digest": "<64-hex>",
    "at": 1760000000000,
    "snapshot": { "nodes": [], "edges": [] },
    "metadata": {
      "revision": 2, "previousRevision": 1, "at": 1760000000000,
      "digest": "<64-hex>", "actor": "tower", "role": "tower",
      "reason": "operator supplied note",
      "operations": [{ "op": "retitle", "missionId": "M2", "title": "New title" }]
    }
  }
}
```

For tower operators `planReplay.metadata` carries the complete normalized
accepted `operations`; `planReplay.snapshot` always reconstructs the complete
canonical plan content (tasks, context, scope, review policy/exemption,
artifacts, survey read facts and dependency graph). For a revision with no
retained record (including pre-ledger revisions on legacy state) the response is
`{ available: false, revision, reason: "not-retained" }`; nothing is fabricated.

Role boundary (#444, tightened by #454): workers, reviewers, survey and
survey-sandbox callers may read bounded revision metadata but receive no
`reason`, `actor`, `role`, annotation note, retitle body or other operator
narrative; their list entries carry only `op`, `missionId`/`missionCount`
summaries. Passing `revision` to `mission.planDag` as a non-operator now
returns `{ available: false, revision, reason: "operator-only" }` with no
`snapshot` or `metadata` block: superseded/withdrawn plan content is
operator-only, and a worker/reviewer's own frozen input remains available
only through its own `planAttempt` replay. See "Role-separated audit
visibility and doctor discrepancy reporting (#454)" below for the complete
role matrix and operator audit/doctor rows.

### Legacy and transaction boundaries

Opening rc.4/rc.5 state without `plan.revisionLog` never writes or fabricates
history and never rewrites old fields. A legacy plan already at revision 3
lists zero retained entries (`complete: false`,
`unretainedEarlierRevisions: 3`) and replays 1–3 as `not-retained`; its first
prospective accepted edit appends revision 4 with `previousRevision: 3`. A
legacy state with no `plan` slice reads revision 0/idle; the first real
`mission.plan` or edit begins revision 1 and the ledger.

The append is part of the same draft as the plan change and the same single
`state.json` transaction. A refusal (validation, stale `expectedRevision`,
completed/terminal/in-progress matrix, unauthorized caller) throws or is denied
before any write and appends nothing. A failed state commit leaves the previous
bytes only. An interruption after the durable commit leaves the new revision
with its complete record even if best-effort activity/events were not written.
Archive copying and closed-cycle continuation are ticket #453, and
fences/recovery are later tickets; #445 adds
scheduler-owned attempts, frozen input snapshots and bound evidence, #446
adds manual-owned registration and enforcement over the same durable ledger, and
#447 makes `agent.takeover` the explicit plan-node ownership-transfer/takeover
verb (live in-place transfer and atomic unstarted acquisition; see
"Scheduler-owned attempts, frozen input and bound evidence", "Manual
ownership registration and lifecycle enforcement" and "Live ownership transfer
and explicit takeover" below).

## Scheduler-owned attempts, frozen input and bound evidence (#445)

Every scheduler-launched worker or survey execution, and every
scheduler-launched reviewer of a node that already has a durable scheduler
worker attempt, is a durable scheduler-owned attempt recorded in the optional
additive plan ledger `state.plan.attemptLog[]` with monotonic
`state.plan.attemptSeq`. The claim transaction under the state lock revalidates
the pending intent against the live revision/digest and then commits the
attempt **before** any runtime/Host side effect. If that durable write (or
validation of its frozen input) fails, no spawn is attempted.
Re-claiming/replaying the same deferred launch action reuses the existing
`attemptId`; counters never decrement and ids are never reused. Operational
`state.attempts`/`state.turns`/roster/`scheduler.running` rows link to the
authoritative attempt id (`planAttemptId`) but are not authoritative.

A scheduler reviewer is only recorded as an attempt when there is a durable
scheduler worker attempt to examine. A node completed by a manually spawned
worker, or a pre-#445 legacy plan with an already-completed node awaiting its
first review, has no durable worker attempt: its reviewer launch stays on the
legacy/unbound review path, mints no reviewer attempt, consumes no attempt id or
counter, and does not initialize or migrate the plan ledgers. The existing
action id remains the launch's idempotency token; the reviewer's verdict and
test/check receipts are recorded as legacy unbound rows (no fabricated
`attemptId`/digest and no `evidenceLog` entries).

Each attempt record has exactly `attemptId` (`plan-attempt-<seq>-<missionId>-
<role>`), `seq`, `actionId`, `missionId`, `role` (`worker` or `reviewer`),
`missionKind` (`build`, `artifact` or `survey`), `owner`/`source` (`scheduler`),
`ownershipHistory[]` (initial scheduler `acquire` action with actor/role/time/
reference), `state` (`active` or `terminal`), `planRevision`, `inputDigest`,
`inputSnapshot`, `requestedAt`, `startedAt`, `terminalOutcome` (`unknown` while
active, then `completed`/`failed`/`interrupted`/`cancelled`), `terminalAt`
(`unknown` while active), optional bounded `terminalDetail`/`terminalCode`,
`runtimeRefs` (every missing identifier is the explicit string `"unknown"`:
`operationalAttemptId`, `rosterName`, `agentId`, `sessionId`, `turnId`,
`requestToken`) and `dispatchOutcome` (`unknown`/`accepted`/`failed`). Unknown
fields, a non-contiguous/decremented counter, a duplicate id, a mismatched
snapshot/digest or a malformed runtime/timestamp field fails closed as
`state-corrupt` on every load/write. First terminal settlement wins; subsequent
completion/failure observations never rewrite the terminal record. Completion,
interruption, death, spawn refusal and crash reconciliation all retain the
attempt id and frozen revision.

`inputSnapshot` is canonical plan-bearing execution input only: the #444
canonical plan node (`id`, `title`, `kind`, `scope`, normalized `tasks` as
text-only `{ text }` entries, `context`, `references`, `reviewPolicy`,
`reviewExemptionReason`, optional `artifacts`, optional `landing`, survey
`readCommit`/`readDirty`, `deps`, `deferred`, `priority`) plus frozen
`planRevision`, `role` and a `review` object `{ policy, exemptionReason }`
(reviewer attempts also freeze the concrete `review.subject = { attemptId,
planRevision, inputDigest }` of the latest durable worker attempt they examine;
a reviewer snapshot cannot be built without that worker attempt, so the
scheduler never mints a reviewer attempt with an unknown subject). Mutable task
progress (`tasks[].status`) is
execution state, not plan-bearing input: it is excluded from frozen attempt
snapshots, attempt coverage and plan-level input digests (tasks contribute
text/content only, matching `planDigest`). #444 revision snapshots retain the
planned task statuses they recorded. No runtime status/owner/notes/prompts/
output/transcripts/credentials/transcript content ever enters an attempt
snapshot. `inputDigest` is the 64-hex SHA-256 of its canonical JSON
(`canonicalPlanDigest` reused from #444). Later accepted hot edits never mutate
an existing attempt record/snapshot/digest/revision; a new attempt from a newer
revision gets a fresh id/sequence and its own frozen snapshot. Content changes
are checked with `attemptCurrent` (the frozen plan-input node content versus the
live canonical plan-input node content, both with task progress normalized
out), so an edit to an unrelated node and ordinary `task_start`/`task_done`/
`task_stop`/`task_drop` progress leave an older attempt's evidence applicable,
while changing that node's plan-bearing input makes old evidence non-applicable
to the expanded/changed input.

### Bound evidence ledger

`state.plan.evidenceLog[]` with monotonic `state.plan.evidenceSeq` is the
append-only authoritative evidence ledger for the plan cycle. Each record has
exactly `id` (`plan-evidence-<seq>`), `seq`, `kind`, `at`, `planRevision`,
`inputDigest`, plus kind-specific metadata; internal idempotency keys are
stripped from read projections. Records contain identifiers/digests/states/
bounded refs only — never raw prompts, findings text, output bodies or
transcripts. The five kinds are:

| Kind | Binding tuple / fields |
|---|---|
| `plan-review` | Bound to exact `planRevision` + canonical **plan-input snapshot** digest (`inputDigest`; task text/content only, mutable task progress statuses excluded); fields `verdict` (`pass`/`needs-human`/`reject`), `decidedBy` (`reviewer`/`human`), optional `reviewId`, `round`, bounded `authorizationRef`. Reviewer rounds and audited human pass/reject append their own immutable records; an old pass stays historical but authorizes only its exact revision and canonical input digest. |
| `review-verdict` | Bound to `(planRevision, inputDigest, attemptId, reviewedCommit)` of the worker attempt output actually examined; fields `missionId`, `reviewId`, `status`, `mergeVerdict`, optional `round` and `reviewerAttemptId`. The matching `state.reviews[]` row carries the same binding fields (`planRevision`, `inputDigest`, `attemptId`, optional `reviewerAttemptId`, `reviewerInputDigest`). A scheduler reviewer attempt derives this binding from its own frozen `review.subject` and fails closed when that subject is unknown or is not the current worker attempt/revision/digest; an old reviewer cannot bind a verdict to a successor attempt, and `evaluateReviewEvidence` re-verifies the producer subject. Reviewer attempts are only minted for nodes with a durable worker attempt; nodes without one keep the legacy unbound review rows. |
| `acceptance` | Artifact human acceptance bound to the same worker-attempt tuple and accepted `tip` (`reviewedCommit`), `decision: "accepted"`, `decidedBy: "human"`. `mission.acceptance` carries the matching `planRevision`/`inputDigest`/`attemptId` binding fields. |
| `evidence-run` | Test/verify/check/red-proof receipt metadata bound to the attempt tuple and `reviewedCommit`/tip actually examined; fields `runId`, `runKind`, `ok`, optional `name`, `producerAttemptId`. `mission.testRuns`/`checkRuns`/`redProofs` receipts carry the same binding fields; `reviewerAttemptId`-produced runs record the producer while binding the worker subject tuple. |
| `merge-authorization` | Written before the merge side effect (scheduler claim or manual merge intent), bound to the current worker-attempt tuple and reviewed/merged commit; fields `missionId`, `source` (`scheduler`/`manual`), optional `actionId`, `reviewId`. Idempotent per `(attemptId, reviewedCommit)`. |

The authoritative evidence ledger requires every node record's `attemptId`
(and optional producer/reviewer attempt id) to exist in retained
`plan.attemptLog[]`; malformed/unknown fields, gaps or references to missing
attempts fail closed as `state-corrupt`. Legacy states omit both ledgers and
keep historical behaviour: manual/unregistered plan nodes and non-plan missions
with no durable scheduler worker attempt are not forced to fabricate bindings.
Such a plan node's scheduler-spawned reviewer still launches and can submit its
clean verdict and record evidence through the legacy unbound path (it is never
minted as a subject-bound reviewer attempt frozen with an `unknown` subject),
and the legacy clean verdict still authorizes automatic merge admission. Once a
scheduler worker attempt exists for a node, review/acceptance/test-run
gates accept only evidence bound to that exact attempt tuple and to an
unchanged node input; old evidence remains readable history but cannot satisfy
the new attempt, new revision or expanded input. Reviewer admission likewise
ignores a bound verdict from an older attempt when deciding whether the current
attempt already earned a review. Reviewer-role evidence runs derive their
subject from the producing reviewer attempt's frozen `review.subject`; an
unknown or stale subject fails closed instead of attaching to a successor
attempt. Automatic landed-merge reconciliation and the explicit `record` path
also evaluate bound review evidence for the current worker attempt: an old
clean verdict never marks a landed successor merged, while explicit human
`record` reconciliation remains available when the applicable evidence permits
it (legacy/manual nodes without scheduler attempts keep their historical
behaviour). Plan-level auto-review uses `planReviewGate`/`planReviewProjection`
against the evidence ledger once the ledger actually carries a `plan-review`
record; a legacy passed marker stays valid across unrelated evidence writes
(which merely initialize `evidenceLog`) until authoritative plan-review
evidence exists. Artifact human acceptance, review mode/required-clean/
policy-exemption, PR-mode requirements and existing merge/review/evidence
semantics are preserved; unrelated unchanged nodes are not globally invalidated.

### Read projections and role boundaries

No new facade method, tool or config key is added. `mission.planDag` extends
its additive response with:

- `planAttempts`: `{ total, offset, limit, entries, truncated, nextOffset,
  attemptSeq, scope }` bounded metadata page (default 20, max 100). Entries are
  compact metadata only (`attemptId`, `missionId`, `role`, `missionKind`,
  `owner`, `state`, `planRevision`, `inputDigest`, `terminalOutcome`,
  `terminalAt`, optional `terminalDetail`), never snapshot bodies. Inputs:
  `attemptOffset`, `attemptLimit`.
- `planAttempt`: passing `attemptId` returns `{ available: true, ...frozen
  snapshot/digest/runtimeRefs/ownershipHistory }` for an operator or the
  caller's own attempt; another/unknown attempt reports `{ available: false,
  attemptId, reason: "not-retained-or-not-visible" }` without identity leak.
  Operator replay keeps the complete `ownershipHistory` audit; with explicit
  `actionOffset`/`actionLimit` it also returns the operator `audit` block
  (ordered merged actions, freshness, observation, required operator action)
  documented under #454 below. A non-operator own-attempt replay applies the
  ADR 0033 §7 boundary: manual/operator acquire entries replace `actor`/`role`
  with `redacted` and omit `ref` and `reason`; scheduler-owned entries keep
  only the system identity and time, never a call reference or operator
  narrative. `actionId` and `runtimeRefs.requestToken` are `"redacted"`;
  cancellation records keep only necessary `intent`/`requested`/`at`/
  `hostOutcome`/`hostRecordedAt`/`hostCode` state (never operator call/session
  or Host callback refs); recovery overlays keep bounded outcome/reason/time
  only. An operator `audit` block is never included in a non-operator view.
  #454 below completes the role-separated audit/doctor views.
- `planEvidence`: `{ total, offset, limit, entries, truncated, nextOffset,
  omitted, evidenceSeq, scope }`. Entry bodies are opt-in (`evidenceOffset`/
  `evidenceLimit`) so the combined default `planDag` response stays inside the
  Host output budget; `omitted: true`/`total` still expose that retained
  evidence exists.
- `gateBindings`: per-node bound gate state (`{ mode: "bound", attemptId,
  planRevision, inputDigest, attemptCurrent, review, acceptance, evidence,
  mergeAuthorization }` or `{ mode: "legacy" }`) showing which frozen attempt
  and bound evidence apply; non-operators receive only nodes of their own
  attempt.

The compact `mission.schedulerStatus` accepts no paging or replay inputs (its
facade input is `{}`). Its additive response carries only the default
`planAttempts` metadata page (default limit 20), the `planEvidence` summary with
entry bodies omitted (`entries: []`, `omitted: true`/`total` when retained
evidence exists) and `gateBindings`; it returns no `planAttempt` replay and
does not support `attemptOffset`/`attemptLimit`/`attemptId`/`evidenceOffset`/
`evidenceLimit`. Use `mission.planDag` for attempt replay and evidence/attempt
paging.

Tower operators see all retained attempts/evidence including producer refs and
bounded authorization refs. Workers/reviewers see only their own attempts
(matched by Host agent id or roster name), own `planAttempt` replay and own
attempt evidence rows. A reviewer record is bound to the worker subject in
`attemptId` but named the producing reviewer in `reviewerAttemptId`/
`producerAttemptId`; the producing reviewer therefore sees that record while
other worker evidence rows stay hidden, and reviewer/producer identities,
`source`/`actionId`/`authorizationRef` plus operator-only narratives
(including manual `ownershipHistory` actor/role/ref/reason) are stripped or
redacted from non-operator projections. #454 below completes the
role-separated audit/doctor views and tightens non-operator revision replay,
runtime/cancellation refs and derived scheduler hold narratives. The measured
surface baseline (config keys, sections, tools, components) is unchanged: only
additive optional inputs/fields on the existing `mission.planDag` read
contract changed; `types/index.d.ts` and generated reference docs are updated.

## Manual ownership registration and lifecycle enforcement (#446)

`domain/plan/ownership.js` is the single durable ownership registration
authority for plan-bearing nodes. Scheduler claims (`appendScheduledPlanAttempt`)
and manual execution (`appendManualPlanAttempt`) enter the same state-locked
transaction and append to the same `state.plan.attemptLog[]` with the monotonic
non-reused `attemptSeq`/`attemptId`. Non-plan missions return `null` and keep
their legacy manual behavior.

Manual spawn (`agent.spawn` fresh/recreated), warm resume
(`agent.spawn({context:"worker:<name>"})`) and eligible wake of a stopped/ended
worker (`agent.send({wake:true})`) commit a distinct **manual-owned** attempt
before Host activation/sendMessage. The attempt freezes the current
`planRevision`, canonical node input digest and immutable snapshot exactly like a
scheduler attempt, and records `owner: "manual"`, `source: "manual"` and the
initial `ownershipHistory` acquire action with the authorised Tower operator's
`actor`, `role`, `at`, call `ref` (operational attempt id or message id) and
optional bounded `reason`. `agent.spawn`, `agent.takeover` and `agent.send`
accept optional `reason` (max 400 chars) for this audit field. New public output
fields are additive: spawn reports/delivery receipts carry `planAttemptId`;
eligible wake receipts also carry `planOwner`, `planRevision` and `inputDigest`.
Plain steering of a running owned attempt is ownership-neutral: it delivers the
message, does not alter owner/attempt identity/revision/snapshot and creates no
attempt. The existing `attemptId` spawn token remains the caller's idempotency
token, distinct from the durable `planAttemptId`. Once a fresh/manual wake or
warm-resume activation is accepted, opening/linking its turn binds the
attempt's `runtimeRefs` (operational attempt, roster/agent, turn) and records
`dispatchOutcome: "accepted"`; a rejected dispatch is never rewritten as
accepted.

Eligibility is fail-closed on plan-bearing nodes:

- planned, paused and blocked nodes may start a manual attempt. Registration
  writes only the durable ownership record and never opens the gate early. An
  operator wake clears the node's scheduling gate state (`paused`/`pauseCause`
  or `blockers`) and sets the worker node active only in the post-delivery
  `reconcileWokenTurn` transaction for the confirmed wake. If Host delivery
  rejects (including `agent-not-resumable`), times out or is cancelled, the
  pre-registered wake attempt settles `terminal`/`failed` with
  `dispatchOutcome: "failed"` and a bounded `terminalCode`/`terminalDetail`, its
  roster link is removed, and the original gate/status is left untouched so
  the same stopped row can be retried once the Host recovers; no active orphan
  attempt or permanently blocked gate remains;
- completed nodes accept new manual work only when accepted plan revisions
  prove new work for this node. Freshness compares the authoritative current
  `plan.revisionLog` snapshot node's canonical plan-bearing input against the
  latest durable worker attempt's frozen node input (or against the first
  accepted snapshot when no worker attempt exists) and requires the plan
  revision to be newer than the attempt. Mutable live mission fields written by
  legacy/generic paths are never evidence: an unrelated revision, an
  annotation-only edit, another node's retitle or live drift in
  tasks/scope/deferred/landing cannot qualify. A genuine accepted `retask`
  through `mission.hotEdit` that changes this node's canonical input does.
  An unchanged/completed node is refused with guidance to append future tasks;
- `merged`/`abandoned` terminal nodes are refused without writes or Host side
  effects;
- a raw `active` node with no durable attempt/ownership provenance is refused as
  `legacy-active-unowned`; implicit adoption never fabricates legacy history
  (an authorised Tower operator resolves it explicitly with `agent.resolveLegacy`
  as documented under #452 below);
- a node with any active durable attempt is refused for another registration;
  the scheduler cannot claim/duplicate a live manual attempt and manual paths
  cannot duplicate an active scheduler attempt. Manual registration atomically
  removes unclaimed scheduler intents for that node only and marks their
  projection cancelled/superseded; a replay of the stale action cannot launch a
  Host worker. A claimed in-flight scheduler action blocks manual registration
  until it settles;
- only authorised Tower/human operator actors may acquire manual ownership;
  workers/reviewers cannot acquire or transfer it through wake/spawn. Existing
  role contracts and plan auto-review gates remain in force. A manual reviewer
  attempt on a plan node with a durable worker attempt freezes that worker as
  its `review.subject`; manual and scheduler reviewer launches on legacy
  workerless completed plan nodes keep the historical unbound review path and
  fabricate no subject or attempt;
- `spawn.maxLiveWorkers` is one shared ceiling. Live manual attempts, active
  scheduled/taken-over attempts, budget-counting live roster workers/reviewers
  and unclaimed scheduler launch reservations count through the same capacity
  helper (read-only survey work follows its existing budget exemption).
  Registrations that would exceed it fail with `worker-limit` before any manual
  attempt, roster reservation, worktree/Host launch or scheduler claim. A manual
  node is isolated while independent ready nodes are still admitted within the
  remaining slots; a live attempt never frees a slot merely by becoming manual.

Generic `mission.update` and `mission.updateMany` lifecycle patches (`status`,
`clearBlockers`/`clear_blockers`, `blocker`, and plan-bearing `scope`) on
plan-bearing nodes are refused with `invalid-transition` and
`details.reason: "plan-lifecycle-owned"` plus guidance toward
`mission.hotEdit`, scheduler gates and ownership-aware
`agent.spawn`/wake/warm-resume operations. Generic scope is refused because it
could reopen a completed node or rewrite planned input without an accepted
revision; use `mission.hotEdit` `retask` scope instead. Generic metadata, task
progress, acceptance and ordinary hot edits remain allowed; all-or-nothing
bulk updates leave no partial write. Non-plan legacy missions keep their
status-patch behavior. Terminating a roster row (`tower_interrupt`) settles
only the plan attempt explicitly bound to that row (`planAttemptId`, or an
active attempt whose `runtimeRefs` name the row's agent when unstamped) and
never falls back to mission/role, so interrupting an older quiet predecessor
cannot terminalise or free the capacity of a newer live attempt.

### Paused campaign and a manually woken worker (#423)

A global scheduler pause (`mission.pauseScheduler`, `scheduler.workflow.status:
"paused"`) is a scheduling gate only: it stops new DAG admission, reviewer and
merge starts, and never pauses, fences, interrupts or reclassifies an already
accepted manual wake. Once `agent.send({wake:true})` has registered the durable
manual-owned attempt and the post-delivery `reconcileWokenTurn` transaction has
made the worker node `active`/owned, repeated attention ticks while the Host
catalog proves that attempt live keep the manual owner, active node status and
open wake turn: no `in-progress-unowned`/`active-unowned` attention, no
auto-pause, no second worker, no interrupt and no scheduler action. Repeated
live ticks are no-ops. If the catalog cannot confirm either a live or an
authoritative idle identity (unknown/absent, or a stale row without an
authoritative idle observation) while the attempt is still active, the existing
#451 fail-closed rule applies: the durable manual owner stays `owner-preserved
unknown` with `manual-owner-preserved-liveness-unknown` attention and is never
duplicated.

The wake turn closes at the real turn ending. `tower_complete` closes it
`completed` and atomically settles the manual attempt as `completed`, returning
ownership to the scheduler; an explicit interrupt closes it `interrupted` and
fences the bound attempt. A manually woken worker creates no operational
`state.attempts` row, so an authoritative roster sweep that observes its bound
row `inactive` (catalog idle) records the ordinary report-without-completion
ending in the same sweep write: the active manual plan attempt settles
`terminal`/`failed` (or `completed` only when the mission already completed),
keeps `owner: "manual"` and surfaces the truthful `manual-attempt-held`
operator-choice attention instead of unknown liveness, while the open wake turn
closes `died` with a non-null `closedAt`. A weak stale/absent observation never
closes the turn or settles the attempt (owner-preserved unknown remains), and
repeated idle sweeps, closed turns or terminal attempts are no-ops. Repeated
`mission.update({status:"active"})` on the plan node stays refused with
`plan-lifecycle-owned` and appends no notes, activity or revision. This closure
is scoped to a durable manual-owned plan attempt; non-plan legacy wake turns
keep their historical behavior.

A manually woken reviewer on a completed node uses the same wake registration
and opens the same linked wake turn. Its accepted verdict is evidence, not the
ending (#461): the verdict write marks the still-open turn with
`acceptedReviewId` while terminal arbitration settles the manual reviewer
attempt `completed` and returns ownership to the scheduler. The wake turn is
still closed at the real ending: when an authoritative roster sweep observes
the bound reviewer row `inactive` (catalog idle), the helper recognises the
frozen terminal manual-source wake attempt (terminal receipt
`ownerAtTerminal: "manual"`), closes only its linked open wake turn
`completed` when `reviewerReportCompletedTurn` is true, and leaves the terminal
attempt itself unchanged. A repeated idle sweep is a no-op; the frozen attempt
is never reopened and no new outcome is invented for it.

The same truthful closure applies when the completed campaign's plan cycle has
already been archived. A completed build node stays open until it is merged, so
the completed-workflow archive is reached after the clean verdict clears the
review gate and the node is merged (explicitly or by autoMerge), and the next
scheduler tick completes the workflow, archives the complete authority and
strips it from hot state. Because a manual wake creates no operational
`state.attempts` row, the authoritative roster sweep consults the closed
cycle's verified archived authority read-only and classifies the observation
with the same idle-wake candidate rule the resolver uses. When the only
resolvable candidate is a frozen terminal manual reviewer attempt, the idle
helper reads that archived attempt, closes only its linked open wake turn
`completed`, and leaves the terminal attempt byte-identical. Terminal-only turn
closure is not a plan-authority mutation: the sweep persists no archived
authority hot, the compact closed pointer and `plan-cycle-<N>` archive bytes
stay untouched, no duplicate `plan-cycle-<N+1>` is created, and a follow-up
scheduler tick on the still-closed cycle is a strict no-op. A repeated idle
sweep writes nothing and is a no-op. Restoring and reopening the cycle happens
only when the observation resolves an active manual attempt that must be
settled (a real authority append): an idle plan-bound roster row (the normal
terminal state of every plan row) or an open linked wake turn belonging to a
still-running worker is not a resolvable candidate, so an unrelated roster
sweep write leaves the archived cycle compact.

`ownershipHistory` records the manual acquire action as
`{action:"acquire", owner:"manual", actor, role, at, ref, reason?}` validated
fail-closed on load/write; terminal settlement, runtime links, role-projected
`mission.planDag.planAttempts`/`planAttempt` replay and completion settlement
apply to manual attempts through the same ledger. Live in-place transfer of a
scheduler-owned running/claimed attempt and explicit takeover of an unstarted
planned node are added by #447 below; fences/confirmed stop/replacement,
quarantine and explicit return/release arrived with the later tickets below, and
`agent.resolveLegacy` resolves legacy active-unowned records under #452 below.

No facade method, tool, config key, section or component is added: the optional
`reason` inputs and additive receipt fields extend existing contracts, and the
measured surface baseline counts are unchanged. The generated facade/tools
references and `types/index.d.ts` carry the strengthened inputs, outputs and
`PlanAttemptOwner`/ownership-history types.

## Live ownership transfer and explicit takeover (#447)

`agent.takeover` in the existing `tower_script` `agent` namespace is the single
explicit ownership-transfer/takeover verb for plan nodes (no new tool, config
key or feature flag). Its public input extends the #446 `reason` (max 400
characters) with an optional bounded `callRef` (max 200 characters, also
accepted by `agent.spawn`), recorded as the audit action's call/session
reference. When `callRef` is omitted on a live plan transfer the calling
operator session reference is recorded (`actor.agentId`, or a bounded
`takeover-<missionId>` fallback for synthetic callers); an unstarted takeover
without `callRef` records the operational attempt reference as before.

**Live scheduled attempt — transfer in place.** When the target plan node has
an active `scheduler`-owned durable attempt, an authorised Tower/human operator
call transfers that same attempt id in place:

- the attempt stays `state: "active"`, keeps its `attemptId`, `seq`,
  `planRevision`, `inputDigest`, byte-identical `inputSnapshot`, `runtimeRefs`
  and `source: "scheduler"` (the original origin). `owner` changes to
  `"manual"`;
- the worker keeps running uninterrupted. No Host activation, reservation,
  provisioning, stop, fence, interrupt, cancellation, steering send, restart
  or replacement is issued, and no new attempt id/worker/reservation is
  created;
- an immutable `transfer` action is appended to `ownershipHistory`:
  `{ action: "transfer", owner: "manual", previousOwner: "scheduler", actor,
  role, at, ref, reason? }`. The initial `acquire` action and all earlier
  history entries remain byte-identical. Load/write validation enforces an
  append-only owner chain: the first action is `acquire` whose owner equals
  `source`; each later action is a `transfer` whose `previousOwner` equals the
  prior action's `owner`, whose `owner` differs, and which carries bounded
  `actor`/`role`/`ref`/time plus optional bounded `reason`; the record `owner`
  must equal the last action's owner. Operator replay through
  `mission.planDag({ attemptId })` exposes the full chain; worker/reviewer
  own-attempt replay keeps its ADR 0033 §7 redaction;
- the transfer transaction detaches only that node from scheduler advancement:
  its unclaimed and claimed `scheduler.pending` intents are removed,
  `scheduler.running` rows for the node are removed, corresponding
  `pending`/`started` `scheduler.attempts` projection rows are marked
  `cancelled` (`cause: "ownership-transferred"`), and its `queue`/`blocked`
  projections are removed. Other nodes' pending/running/holds/queue entries are
  untouched;
- the active manual-owned attempt still consumes the shared
  `spawn.maxLiveWorkers` ceiling (live roster row or unrostered active attempt
  via the same capacity helper); the transfer frees no slot and never
  double-counts. A fresh scheduler tick skips that node entirely (no spawn,
  review or merge while manual ownership lasts), independent ready nodes are
  admitted only within remaining capacity, and replaying stale scheduler state
  is rejected without a runtime call or new attempt;
- if the scheduler had already claimed the attempt in its write-ahead window
  but not yet recorded a roster row/Host child, the transfer is still allowed
  on the durable active attempt. A later/continuing internal scheduler dispatch
  is marked by the Host runtime on its private `exec` (never a public input)
  and launches that SAME attempt under its durable owner instead of being
  refused as a manual duplicate or minting a new id.

**Unstarted planned node — acquire a fresh manual attempt.** When a
planned/paused/blocked plan node has no active durable attempt, `agent.takeover`
registers one fresh **manual-owned** attempt through the same existing
registration authority: a new non-reused `attemptId`/`seq`, the current
`planRevision` with canonical frozen snapshot and SHA-256 `inputDigest`,
`owner: "manual"`, `source: "manual"` and one `acquire` action carrying
`actor`, `role`, `at`, `ref` and optional `reason`. In the same state-locked
write it atomically supersedes **every** unclaimed scheduler intent for that
node (`scheduler.pending` entries of any kind removed; matching
`scheduler.attempts` rows marked `cancelled` with `cause: "superseded"`;
placeholder `scheduler.running`/`queue`/`blocked` entries removed). Supersession
is durable in the state file, so it holds across Tower restart/reopen and a
replayed/stale action cannot launch a Host worker. Other nodes' intents remain
untouched and independent ready nodes continue under the scheduler within
remaining capacity. Concurrent takeovers of the same node have exactly one
winner; the loser gets a stable `invalid-transition` refusal with no extra
attempt, ownership action, roster reservation or Host activation.

**Refusals and boundaries.** Terminal `merged`/`abandoned` plan nodes refuse
takeover (`invalid-transition`, `details.reason: "plan-node-terminal"`);
completed nodes without an accepted fresh revision refuse with the existing
guidance to append future work; legacy `active-unowned` plan nodes refuse
explicitly (no fabricated provenance). A second/concurrent takeover of an
already manual-owned live attempt refuses stably with `invalid-transition`
(`details.reason: "plan-attempt-already-manual"`); plain `agent.send` steers
the running owner. A role mismatch refuses (`plan-attempt-role-mismatch`).
Workers/reviewers and unknown callers are refused `not-authorized` without any
state/ownership/Host change; the durable authority also rejects non-operator
actors. Existing plan-review, role, shared live-worker budget, review,
acceptance, scope-fence and merge gates remain in force — ownership transfer
never waives a gate. Completion of a transferred attempt settles that same
attempt atomically and returns the node to normal gated scheduler handling
(review/merge still wait for their evidence; `autoMerge` cannot bypass a missing
clean review). #448 added the fenced stop, first-wins terminal arbitration,
quarantine-only late results and ownership return; #449 adds confirmed-stop
evidence and safe replacement of a fenced attempt (see the #449 section below).

**Non-plan legacy behavior.** Missions without a plan-bearing node keep their
existing takeover semantics: a live worker is still refused `takeover-refused`;
taking over a stopped entry replaces the roster entry/owner generation with the
existing audit and creates no durable plan attempt.

**Public receipt.** Spawn/takeover reports and summaries carry additive
`planOwner`, `planRevision`, `inputDigest`, `planOwnershipAction`
(`"acquire"` or `"transfer"`), `ownershipAction` (the action recorded by this
call) and, for a transfer, `transferred: true` and `previousOwner`. A live
transfer also keeps `planAttemptId` equal to the original attempt id. No raw
prompt/output/transcript content is stored in the durable ledger or audit
action.

**Surface-budget decision (2026-12-29).** #447 adds no facade method, tool,
config key, section or component: it widens descriptions/summaries, adds the
optional `callRef` input on existing `agent.takeover`/`agent.spawn`, and adds
additive receipt fields on the existing spawn/takeover output. The measured
surface baseline counts therefore stay unchanged (no baseline edit); generated
facade/tools references and `types/index.d.ts` are regenerated/updated.

## Fenced stop, terminal arbitration and automatic return (#448)

#448 makes stopping an owned attempt and deciding its final outcome durable,
ordered operations over the same `plan.attemptLog[]` authority on schema v5.
No new tool, facade method, config key or persisted schema version is added.

### Fence before Host cancellation (`agent.interrupt` / `tower_interrupt`)

- `agent.interrupt` on a roster row explicitly bound to a plan attempt (the
  row's stamped `planAttemptId`, or an unstamped active attempt whose runtime
  agent matches the row) is the ownership-aware fenced stop. Non-plan and
  unbound rows keep the historical interrupt/catalog/roster behaviour, and
  `agent.send({preempt:true})` / `tower_send({interrupt:true})` remain turn
  preemption that keeps the row/attempt alive and able to complete.
- Under the state lock the active attempt transitions `active -> fenced` in one
  persisted transaction BEFORE `subagents.interrupt` is called. The draft holds:
  - `state: "fenced"` (permanent). `terminalOutcome` remains `"unknown"` and
    `terminalAt` remains `"unknown"`; a fenced attempt is never `terminal`.
  - `fence`: `{ action: "fence", actor, role, at, ref, reason?, previousState:
    "active", previousOwner, state: "fenced", owner, cancellation: { requested:
    true, at, ref } }`. `actor`/`role` must be an authorised Tower/human
    operator; workers/reviewers cannot fence (the facade/ACL refuses first and
    the domain authority refuses again). `previousOwner -> owner` is unchanged:
    fencing revokes mutation rights and does not transfer ownership. `reason` is
    optional, trimmed and bounded to 400 characters; `ref` is the bounded
    call/session/action reference (`interrupt:<actor>` in the tool path).
  - `cancellation`: `{ intent: "host-cancel", requested: true, at, ref,
    hostOutcome: "pending", hostRecordedAt?, hostRef?, hostCode? }`. Only after
    the fence write returns may the Host cancellation be requested.
- The Host call outcome is a later annotation on `cancellation.hostOutcome`
  (`pending` | `requested` | `error` | `timeout` | `unknown`) with at most one
  recorded outcome and a bounded `hostCode`. A returned call, thrown error,
  timeout, late callback or process reload/restart never changes `state`,
  `owner`, frozen input or the fence. No confirmed-stop fact is recorded in
  this ticket: `hostOutcome: "requested"` is not proof the execution stopped.
- `agent.interrupt` returns `{ ok, interrupted, ... , fenced: true, planFence:
  <receipt>, planAttemptReceipt: <receipt>, requested, pending?, details? }`.
  The fence receipt is `{ receiptId: "plan-fence-<seq>", kind:
  "plan-attempt-fence", attemptId, missionId, state: "fenced", previousState,
  previousOwner, owner, actor, role, at, ref, reason?, cancellation: {
  requested: true, at, ref } }`. A repeated stop of an already fenced attempt
  returns `{ ok: true, interrupted: false, duplicate: true, fenced: true,
  planAttemptReceipt: <same receipt>, ... }` with no second fence, audit row,
  state write or Host call. A stop request that times out after the fence
  reports `pending: true` with the same durable fence receipt.
- `mission.pauseScheduler` / node pause remain scheduling-only: they never
  fence, cancel or alter a running attempt, snapshot or owner.
- Until #449 confirmed-stop evidence exists, a fenced attempt occupies its node
  and shared live-worker slot. The scheduler skips it, records blocker reason
  `terminating`, and keeps a durable `plan-attempt-terminating` attention row
  naming the awaited fresh Host evidence and `agent.confirmStop({ attemptId })`;
  replacement/manual acquisition is refused. After confirmation the slot is
  freed, the attempt remains `fenced` (never `terminal`), the blocker becomes
  `awaiting-replacement` with `plan-attempt-stopped` attention, and only an
  explicit operator replacement may start a fresh attempt. The scheduler never
  retries or replaces the node automatically.

### First-wins terminal arbitration and receipts

- Only the current owning, unfenced, `active` attempt may commit a terminal
  outcome (`completed`, `failed`, `interrupted`, `cancelled`). The first
  accepted write atomically records, in one state transaction and with the
  node/evidence lifecycle it changes:
  - `state: "terminal"`, `terminalOutcome`, `terminalAt`, optional bounded
    `terminalDetail`/`terminalCode`;
  - `terminalReceipt`: `{ receiptId: "plan-terminal-<seq>", attemptId,
    missionId, outcome, at, actor, role, planRevision, inputDigest,
    ownerAtTerminal, evidenceRefs?: string[], requestDigest?,
    rawRequestDigest? }`.
    `actor`/`role` name the worker/reviewer/system identity that reported (or
    `scheduler` for system settlement); `evidenceRefs` are bounded metadata
    references such as `completion:<missionId>`, `commits:<n>`, `tip:<sha>`,
    `review:<reviewId>` or `operational:<attemptId>`; `requestDigest` is a
    SHA-256 idempotency-conflict key over the normalized bounded substantive
    input, never raw content. Reviewer verdict receipts also record
    `rawRequestDigest`, the SHA-256 key of the raw stable verdict submission
    (mission, status, merge, raw findings/checks/notes, decision, optional
    widen request; tip-free and without Tower-assigned finding ids). It lets an
    identical raw repeat of an accepted non-clean verdict return the recorded
    receipt/review before state-dependent finding-id assignment, closure
    validation or the round cap, and a repeat echoing the assigned finding id
    still matches through the normalized digest. A genuinely different
    submission, unknown/unassigned id or conflicting verdict is never treated
    as a duplicate. The existing mission completion report/review rows remain
    the payload carriers, bound to the same attempt/revision/digest.
- A first accepted completion keeps the historical response shape (its
  receipt lives durably on the attempt and in `mission.planDag` replay). An
  identical duplicate completion returns the recorded receipt as
  `planAttemptReceipt` (and `receipt`) with `duplicate: true`; duplicate
  reviewer verdicts similarly return `planAttemptReceipt`/`receipt`; accepted
  reviewer verdicts and refusal `details` include the receipt where applicable.
- An identical repeat from the same attempt (same outcome and matching request
  digest, no newer same-role replacement attempt) returns the recorded receipt
  with `duplicate: true`, the same `receiptId` and the existing review row for
  verdict repeats. Completion idempotency covers the entire accepted payload:
  admission hashes the same `report`, `result` (including survey results),
  `checks`, `files` and `resolves` as the commit path, in both synchronous and
  async admission. Reviewer verdict repeats match either the raw request digest
  recorded at acceptance or the normalized digest. A duplicate performs zero
  state writes: no revision bump, no new audit/activity row, no second
  evidence/verdict/review/report, no quarantine record, no job row and no
  second attempt/ownership action, no scheduler action, no sandbox cleanup.
- A conflicting second outcome/digest on a terminal attempt, a late report
  from a fenced attempt, or a submission from a replaced/non-owning attempt is
  refused for live state with a catalogued `invalid-transition` refusal whose
  `details.reason` is `plan-attempt-fenced`, `plan-attempt-terminal`,
  `plan-attempt-stale` or `plan-attempt-not-owner` (with `details.quarantined:
  true`, `attemptId` and the existing receipt/fence receipt where applicable).
  Only immutable quarantine history may be appended.
- `quarantine[]` on a fenced or terminal attempt is append-only:
  `{ seq, at, kind, reportedOutcome, disposition: "quarantined", actor?, role?,
  ref?, requestDigest?, detail? }`. Kinds are `late-completion`,
  `late-failure`, `late-interruption`, `late-cancellation`,
  `late-review-verdict`, `late-evidence`, `late-acceptance`, `late-merge`,
  `conflicting-terminal`, `stale-or-non-owning`. Records carry bounded
  identifiers/digests/operator metadata only — never raw reports, prompts,
  output, findings text or transcripts. Identical repeats are deduplicated.
  Quarantine writes bump the state revision for durable history but emit no
  activity/automatic event/evidence/review/ownership/scheduler action.
- Role-projected reads (`mission.planDag`) keep the compact metadata list
  additive (`fencedAt`, `stopState`, `confirmedStopped*`, `terminalReceiptId`,
  `quarantineCount`; no snapshot, operator reasons or quarantine payloads).
  Operator replay includes `fence`, `cancellation`, `confirmedStop`,
  `terminalReceipt`, `quarantine` and the full ownership history; a
  worker/reviewer replay of its own attempt redacts operator fence and
  confirmed-stop narratives (actor/role/ref/reason) and other-actor
  quarantine/terminal attribution.

### Mutation entry points that enforce the authority

- `mission.complete` / `tower_complete` (sync and async): completion is
  arbitrated under the lock before any node, task, report, evidence or roster
  mutation; duplicate accepted completion returns the receipt, fenced/conflicting
  /stale completion is quarantined only. A fence racing between admission and
  commit is observed at commit and refuses with no node mutation.
- `review.submit` / `tower_review`: reviewer attempts are resolved by runtime
  identity and frozen subject; fenced reviewer attempts (or fenced worker
  subjects) cannot record a verdict, review row or `review-verdict` evidence;
  duplicates return the existing review/receipt; conflicting verdicts are
  quarantined only. Older attempts bound to a stale worker subject keep their
  existing fail-closed refusal without overwriting history.
- `mission.update` task/lifecycle patches through a fenced or terminal attempt
  are refused (`plan-attempt-fenced` / `plan-attempt-terminal`); blocked
  evaluator callers may only reach the ordinary task mutation before fencing.
- Evidence entry points (`recordTestRun`/test receipts and `verify.record`
  checks) reject fenced or replaced attempts before appending authoritative
  evidence or payload carriers.
- Human acceptance binding and merge authorization reject a fenced worker
  attempt; the merge/landing gate emits blocker code `plan-attempt-fenced`
  (registered in the shared blocker registry). Late/fenced output can never
  create merge eligibility or advance the scheduler.

### Automatic return on accepted completion; failure holds

- When the accepted terminal outcome is `completed` and the attempt was
  `owner: "manual"` at that moment (manual spawn, eligible wake, warm resume or
  a live scheduler attempt transferred by `agent.takeover`), the same state
  transaction appends an ownership action `{ action: "release", owner:
  "scheduler", previousOwner: "manual", actor: "scheduler", role: "scheduler",
  at, ref: "terminal:<attemptId>", reason: "manual ownership returned to the
  scheduler after accepted completion" }` and sets `owner: "scheduler"`.
  `source` and earlier acquire/transfer actions remain immutable history, and
  `terminalReceipt.ownerAtTerminal` stays `"manual"`.
- The node is then handled by the ordinary scheduler policy with no lighter
  path: dependency/input freshness, plan auto-review, required clean review,
  artifact human acceptance and merge gates all still apply. If the campaign
  or node is paused at completion, the ownership return is still recorded in
  the same transaction but the next automatic step waits for resume.
- Scheduler-owned normal completion keeps its existing behaviour: the attempt
  stays `owner: "scheduler"` and no release action is appended.
- A manual attempt that ends `failed`, `interrupted` or `cancelled` keeps
  `owner: "manual"` and gets no release action. Existing mission failure/death
  policy is unchanged (for example an unexpected death still blocks with its
  `worker-died` remedy). The scheduler never automatically retries it: the node
  is visibly parked with blocker `manual-attempt-held` and a durable
  `manual-attempt-held` attention notice, and no worker/reviewer/merge action is
  admitted. Explicit `agent.returnForRetry`, `agent.releaseWithoutRetry` and
  `agent.releaseOwnership` choices are implemented by #450 below; pre-delivery
  failed wake/spawn reservations that never started execution remain retryable
  by the existing explicit operator paths.
- Confirmed-stop evidence and replacement are implemented by #449 below.
  Explicit failure-choice/release verbs are implemented by #450 below.

## Confirmed stop and safe attempt replacement (#449)

#449 makes the physical-stop gate distinct from the authority fence. It adds
one tower-only facade method, `agent.confirmStop({ attemptId })` (no new
registered tool, config key, feature flag or persisted schema version), and
additive read projections/records over the same `plan.attemptLog[]` authority.

### What counts as confirmed stop

- Only a **fresh authoritative Host subagent-catalog observation bound to the
  existing attempt identity** can be recorded. `agent.confirmStop` reads the
  bound parent session through the existing injected
  `subagents.listDescendants(parent)` seam and stamps observation time with
  Tower's injected `deps.clock`; no caller-supplied observation or timestamp is
  accepted and no raw prompt/output/transcript is read or stored.
- Admission under the state lock requires ALL of:
  - the target is the current `fenced` attempt, not already confirmed, and not
    `active` or `terminal`;
  - the attempt's `runtimeRefs.agentId` is known (not `"unknown"`) and exactly
    matches the bound roster row's `agentId`, `missionId` and `role`; a stamped
    row's `planAttemptId` must be this attempt, the roster name must match the
    attempt runtime identity when known, and the row carries a known parent
    session;
  - the observation source is `host.subagent-catalog.listDescendants`, with a
    bounded `ref` (`subagent-catalog:<parent>:<agent>`), matching `agentId`,
    `rosterName`, `parentSessionId` and bound attempt id;
  - `observedAt` is a finite clock instant at or after the durable `fence.at`
    (a pre-fence/stale observation never confirms) and is no more than 30,000 ms
    old at recording (`recordedAt - observedAt <= 30000`);
  - the catalog read completed `ok`, was not timed out and is authoritative
    (`parentAuthoritative: true`, which requires the parent catalog to have
    answered with at least one descendant);
  - the authoritative activity map explicitly contains the bound `agentId` with
    value `inactive` (the Host's explicit non-running reading). `running`,
    `unknown`, any other reading, or a missing row never confirms.
- Every other case is refused with `invalid-transition` and durable state
  unchanged: `execution-live` (catalog says running), `catalog-unavailable`
  (thrown/unreadable/timed-out catalog), `catalog-not-authoritative` (empty
  or non-authoritative catalog = absence of evidence), `catalog-absence-not-proof`
  (authoritative catalog lacks the bound row), `identity-unbound` (roster or
  runtime identity missing), `identity-mismatch` (wrong agent/roster/parent/
  attempt binding), `observation-stale` (pre-fence, future or older than
  30,000 ms), `activity-not-terminal`, `source-untrusted`, or
  `observation-missing`. A timeout, cancellation callback return or error,
  roster absence, process restart and the fence itself are never proof and
  never write confirmed-stop evidence.
- On success the same state-locked transaction appends immutable
  `confirmedStop` to the fenced attempt and bumps the state revision once:
  `{ action: "confirmed-stop", attemptId, missionId, source:
  "host.subagent-catalog.listDescendants", ref, observedAt, recordedAt,
  outcome: "stopped", evidence: "catalog-activity-inactive", identity: {
  agentId, rosterName, parentSessionId, sessionId, planAttemptId? }, actor,
  role }`. `sessionId` is the attempt runtime value or explicit `"unknown"`.
  No prompt, output, findings, report, reason or transcript is stored.
- Confirmation does **not** unfence, terminalize or complete the attempt:
  `state` stays `"fenced"`, `terminalOutcome` and `terminalAt` stay `"unknown"`,
  there is no `terminalReceipt`, existing `fence`, `cancellation` and ownership
  history are byte-identical. The derived roster row is marked `interrupted`
  after the authoritative append so it stops counting as a live slot. A repeat
  `agent.confirmStop` for an already confirmed attempt returns
  `duplicate: true` with the stored evidence/receipt and performs no Host read
  and no state write. Late cancellation callback annotations never change a
  confirmed fence record.

### Replacement eligibility and exclusive mutation rights

- While the owning fenced attempt has no valid `confirmedStop`, every fresh
  start path on that node is refused with the explicit awaited fact/action and
  no attempt, roster reservation or Host activation is created:
  `agent.spawn` and `agent.takeover` refuse `invalid-transition`
  (`details.reason: "plan-attempt-fenced"`, `stopStatus:
  "terminating-unconfirmed"`, `awaited`, `action: { method:
  "agent.confirmStop", args: { attemptId } }`); scheduler claim refuses
  (`attempt-fenced`); wake/warm-resume refuse before any message or
  reservation. A fresh spawn refusal happens before derived roster
  reconciliation writes.
- A confirmed fenced attempt makes a node eligible for an operator-authorised
  replacement through the existing `agent.spawn` or `agent.takeover` paths
  (never automatically). Under the state lock the replacement receives a new
  non-reused `attemptId`, the current `plan.revision`, a freshly computed
  canonical input snapshot/digest, a fresh `manual` ownership acquire action
  with operator actor/role/ref/reason, and a new runtime identity from its own
  Host launch. It starts once; two concurrent replacement attempts have at most
  one winner and one Host activation.
- The old fenced attempt is immutable history, including its snapshot, digest,
  fence and confirmation; it never returns to `active` or regains mutation
  rights. Its slot is freed only once confirmed stop exists.
- Warm resume or wake that would reuse the confirmed-dead attempt's runtime
  agent/session identity is refused `plan-attempt-identity-reuse`: sharing the
  old agent id would make late old-attempt output indistinguishable from the
  replacement. Use a fresh `agent.spawn` or `agent.takeover` instead.
- Scheduler ticks keep an unconfirmed fenced node blocked with reason
  `terminating` and durable `plan-attempt-terminating` attention (awaited fact
  + action), and a confirmed one blocked with `awaiting-replacement` and
  `plan-attempt-stopped` attention (confirmed stop is not completion, no
  automatic retry). Roster/activity/doctor-derived data never upgrades an
  unknown record to stopped.
- A fenced **current** attempt is evaluated before the scheduler skips a
  `runningByMission` entry (#449/R487 F368-2). A scheduler-owned attempt can be
  fenced by a stop timeout/error while its roster row is still active and the
  Host registry still reports the run live, so reconciliation keeps the
  `scheduler.running` row. That surviving run must never hide the node's stop
  state: the tick still records blocker `terminating` (unconfirmed) or
  `awaiting-replacement` (confirmed) and the durable `plan-attempt-terminating`
  or `plan-attempt-stopped` attention row with the available action. The
  still-live run may stay truthfully tracked in the running projection while
  the node is blocked, but no deferred action is re-proposed, no scheduler
  action is admitted and no duplicate worker/reviewer launch or automatic
  replacement occurs. While `plan-attempt-terminating` is active the
  `plan-attempt-stopped` row is not; confirmation switches the projection
  without granting any automatic action.

### Late old-attempt writes after confirmation

- The old fenced attempt remains bound to its old roster row/runtime identity.
  After confirmation and/or replacement, task/lifecycle patches
  (`mission.update`), evidence/test receipts, human acceptance, reviewer
  verdicts and merge/landing paths from that old identity are refused; a late
  completion/failure/verdict is appended only as bounded `quarantine[]` history
  on the old fenced attempt (never raw report/output). No node status, task,
  evidence, review, acceptance, merge gate, replacement attempt, scheduler
  projection or real Git worktree result/HEAD/index is changed by that late
  output; the replacement keeps exclusive mutation rights and can finish
  normally. Host-side containment of an actually live OS process remains the
  Host's responsibility; Tower refuses to confirm unless the Host catalog
  explicitly reports the child inactive.

### Automatic-event wake containment for fenced identities

- Confirmed stop is not permanent Host termination: the Host catalog reading
  `inactive` is only idle/resumable state, and a pending old job or
  `human.answer` could otherwise `followup`/`steer` the same old agent identity
  back to life after confirmation or replacement (#449/R487 F368-1). Automatic
  event wakes are therefore a second unconditional authority gate, independent
  of the catalog evidence.
- The one automatic wake/flush seam (`host/auto-event-wake.js`
  `flushAutomaticEventWakes`, reached by job settlement, pending-event drains
  and direct `human.answer`/other catalog events) consults fresh durable state
  (`tower.load({ persist: false })`) before any Host lookup or
  `followup`/`steer`. The pure authority helper
  `planWakeAuthorityRefusal(state, recipientAgentId)` in
  `domain/plan/confirmed-stop.js` refuses when the recipient is bound to **any**
  `fenced` attempt in `plan.attemptLog[]` — current or historical, unconfirmed
  or confirmed-stopped, including a confirmed old attempt superseded by a new
  replacement. Binding is durable: `runtimeRefs.agentId`,
  `runtimeRefs.sessionId`, or a roster row whose `planAttemptId` is stamped
  with that fenced attempt id. Roster state/status, catalog activity and
  process-local caches are never consulted.
- A refused wake returns `{ eventId, attempted: false, delivery: 'skipped',
  reason: 'plan-attempt-fenced', attemptId, missionId, role, stopStatus:
  'terminating-unconfirmed' | 'confirmed-stopped', confirmedStop }`; the Host
  agents registry is not even looked up and no `followup`/`steer` is invoked.
  It writes **no** `event.wake` marker and no job `notifiedAt`: consistent with
  the existing never-attempted skip contract (absent owner/missing service),
  there was no attempt to record or retry, and a fence is permanent. The
  committed automatic event and durable inbox notice remain. If durable
  authority cannot be read, the wake fails closed the same way with reason
  `plan-authority-unavailable` (no Host call, no marker write). Both authority
  skips are latched per Tower instance like every other skip.
- Every automatic event type and every job settlement status (including a late
  old verify job whose receipt the fenced attempt cannot land, so it settles
  `failed`) goes through this gate. A fresh unfenced live owner — for example
  the replacement attempt — is still woken by the ordinary idle→`followup` /
  busy→`steer` rule. No new config key, facade method or model-facing tool is
  added.

### Durable validation, reopen, role-projected reads and action guidance

- `validateState` validates `confirmedStop` on every load/write: only `fenced`
  attempts may carry it; `attemptId`/`missionId`/`identity.agentId`/known
  roster/session refs must match the attempt, `observedAt >= fence.at`,
  `recordedAt >= observedAt`, source/evidence/outcome and operator role are from
  the allowed vocabulary. Active and terminal attempts may never carry it, so
  reopen/restart preserves confirmed versus unconfirmed evidence unchanged and
  cannot upgrade unknown to stopped.
- `mission.planDag` / `mission.schedulerStatus` add `stopGates` keyed by
  mission id for the node's latest attempt when it is `fenced`: `{ attemptId,
  missionId, role, owner, state: "fenced", status: "unconfirmed" |
  "confirmed-stopped", condition: "terminating/draining" | "stopped",
  confirmed, awaited, action, replacement, fence, confirmedStop? }`. Unconfirmed
  gates expose `awaited` and `action: agent.confirmStop`; confirmed gates
  expose `awaited: null`, `action: agent.spawn` with `{ missionId, role }`
  (takeover alternative) and
  `replacement: { allowed: true, requires: "new-attempt", guidance }`. The gate
  disappears once a newer active/terminal replacement exists. Non-operators see
  only gates for their own attempts with operator actor/role attribution
  redacted.
- `planAttempts.entries[]` adds `stopState: "terminating-unconfirmed" |
  "confirmed-stopped"` on fenced attempts plus additive `confirmedStopped*`
  summary fields; `planAttempt` replay includes `stopState` and `confirmedStop`.
  Metadata keeps `terminalOutcome: "unknown"` for fenced attempts, so stopped,
  failed/quarantined and completed outcomes remain distinct.
- **Surface-budget decision (2026-12-29).** #449 adds no registered model-facing
  tool, config key, section or component and does not change the measured
  surface baseline. It adds one tower-only facade method over the existing
  `agent.*` namespace (`agent.confirmStop`), additive read-projection fields
  (`stopGates`, `stopState`, `confirmedStopped*`, replay `confirmedStop`),
  updated type declarations, and regenerated facade/blocker references.
  #450 explicit failure choices, #451 recovery and #452 legacy
  provenance/resolution are documented in their own sections below.

## Explicit failure choices and release controls (#450)

#450 makes failure/interruption of manual plan ownership an explicit operator
decision. It adds three tower-only, synchronous facade methods on the existing
`agent.*` namespace — no new registered model tool, config key, flag or
persisted schema version; plan-node semantics only. Each accepts strict
camelCase `{ attemptId, reason, callRef? }` (`attemptId` required max 260,
`reason` required non-empty max 400, `callRef` optional max 200).

| Method | Durable action | Exact semantic |
|---|---|---|
| `agent.returnForRetry({ attemptId, reason, callRef? })` | `return-for-retry` | Explicitly returns a held manual claim to **normal scheduler eligibility**. It appends the operator's audited decision, releases manual ownership (`owner: "manual"` -> `"scheduler"`) and returns an active/planned failed node to `planned` (or clears only a failure's `worker-died` blockers). It never launches, spawns, takes over, completes, reviews, merges or clears a pause/gate from the call. A paused mission, paused node or paused campaign records the durable return but schedules nothing until an explicit resume; dependencies, plan auto-review, blockers and shared `spawn.maxLiveWorkers` capacity still decide whether/when a later ordinary scheduler tick admits fresh work. |
| `agent.releaseWithoutRetry({ attemptId, reason, callRef? })` | `release-without-retry` | Explicit **no-retry failure disposition**: appends the audit, releases manual ownership to the scheduler, and parks an active or planned node as `paused` with `pauseCause: "user"` for later hot-edit planning or abandon; an already paused/blocked node keeps that state. It never triggers a retry, scheduler claim, launch, completion, review, merge or gate change. A durable scheduler barrier keeps this claim non-retryable across ticks, campaign/node resume and reopen. |
| `agent.releaseOwnership({ attemptId, reason, callRef? })` | `release-ownership` | Generic **claim-label-only** release under the same safe non-live eligibility. It appends the audit and releases just the manual ownership claim; mission lifecycle status, pause cause, blockers, tasks, scope, worktree, plan revision/content/digest and gates remain byte-identical. It does not park or unpause a node and never schedules, retries, completes, reviews or merges. Like `releaseWithoutRetry`, a durable scheduler barrier prevents automatic retry/replacement of that attempt even if node/campaign gates are later resumed. Distinct from `releaseWithoutRetry`: that is the explicit failure-and-park decision that changes an unpaused node to paused, while `releaseOwnership` is a lifecycle-neutral claim release that leaves an already-parked/blocked node's gates exactly as they were. |

### Held manual claims

A **held** manual claim is the latest attempt for its plan node with
`owner: "manual"` and one of:

- `state: "terminal"` with `terminalOutcome` `failed`, `interrupted` or
  `cancelled` after execution started (an accepted dispatch or real turn
  binding); pre-delivery failed wake/spawn reservations that never started are
  not holds and stay retryable through existing operator paths; or
- `state: "fenced"` with fresh `confirmedStop` evidence. An unconfirmed fence is
  not choosable: all three methods refuse `invalid-transition`
  (`details.reason: "plan-attempt-fenced"`, `stopStatus:
  "terminating-unconfirmed"`, `awaited`, `action: { method:
  "agent.confirmStop", args: { attemptId } }`, `replacement: { allowed: false,
  blockedBy: "confirmed-stop-required" }`) with visibility/guidance and no
  state, history, activity or Host change. The old execution can never be
  bypassed or replaced by a choice before a fresh authoritative Host observation
  confirms it stopped.

Scheduler behavior is fail-closed: a terminal held manual attempt is blocked
`manual-attempt-held` with durable `manual-attempt-held` attention and no worker,
reviewer or merge action is admitted; a confirmed-stopped manual attempt remains
blocked `awaiting-replacement` until an explicit choice (or an explicit fresh
`agent.spawn`/`agent.takeover` replacement) is recorded. Scheduler ticks never
auto-start failed, interrupted, cancelled, confirmed-stopped or released manual
work. After `returnForRetry`, only normal scheduler policy decides admission.
After `releaseWithoutRetry` the scheduler blocks `released-without-retry`; after
`releaseOwnership` it blocks `ownership-released`. Both release choices surface
durable `manual-claim-released` attention and continue to block even if the
node is hot-edit resumed to `planned` or the campaign is resumed.

### One audited state-lock transaction

Each successful first choice is one `state.json` transaction under the state
lock (one revision bump and one advisory `plan.ownership` activity row):
appends one action to the attempt's append-only `ownershipHistory[]` and sets
`attempt.owner: "scheduler"`; no new attempt is minted and no Host side effect
is performed by the method. The action record is:

```
{ action: "return-for-retry" | "release-without-retry" | "release-ownership",
  owner: "scheduler", previousOwner: "manual",
  actor, role, at, ref, reason,
  previousState, state,
  previousMissionStatus, missionStatus }
```

- `actor`/`role` are the resolved authorised tower operator (`role` must be a
  tower role in the pure authority too); `at` comes from Tower's injected
  `deps.clock` (or wall clock); `ref` is the bounded supplied `callRef`, or a
  deterministic `operator:<agentId>` / `plan-choice:<action>:<attemptId>`
  fallback, so every successful choice carries a call/session reference; and
  `reason` is the trimmed required non-empty bounded operator rationale.
- `previousState`/`state` are the unchanged attempt authority state (`fenced`
  or `terminal`); `previousOwner` -> `owner` records the ownership release;
  `previousMissionStatus` -> `missionStatus` records node lifecycle before/after
  (`returnForRetry`: active -> planned, blocked only-worker-died -> planned,
  paused -> paused; `releaseWithoutRetry`: active/planned -> paused, paused/
  blocked unchanged; `releaseOwnership`: unchanged).
- Terminal failure history stays immutable: outcome, `terminalAt`,
  `terminalReceipt` (including `ownerAtTerminal: "manual"`) and frozen
  `planRevision`/`inputDigest`/`inputSnapshot` are not rewritten. A fenced
  attempt stays `fenced` forever (`terminalOutcome: "unknown"`, no receipt) and
  its `fence` and `confirmedStop` stay immutable; only its ownership history is
  appended and `owner` becomes `scheduler`. Validation enforces at most one
  choice, only after a held terminal failure or a confirmed fence, with a
  non-empty reason, tower role and matching state/owner transitions.
- `mission.planDag.planAttempts.entries[]` adds additive `ownershipChoice` and
  `ownershipChoiceAt`; `mission.planDag({ attemptId })` operator replay exposes
  the full audit action. An own-attempt worker/reviewer replay keeps only the
  action/owner/time and redacts operator actor/role/ref/reason; `stopGates`
  drops a fenced node once an explicit choice resolved it.

### Receipt, idempotency and refusals

Success returns `{ ok: true, fields: PlanAttemptOwnershipChoiceReceipt }` with
`receiptId: "plan-choice-<action>-<seq>"`, `kind: "plan-ownership-choice"`,
`action`, `attemptId`, `missionId`, `attemptRole`, `state`, `previousOwner`,
`owner`, `previousState`, `previousMissionStatus`, `missionStatus`, `actor`,
`actorRole`, `at`, `ref`, `reason`, `schedulerEligible` (true only for
`return-for-retry`), `duplicate`, `changed` and a short `summary`.

- **Same-action repeats are idempotent**: an identical choice for the same
  attempt returns the existing receipt with `duplicate: true`, `changed: false`
  and makes no write, history append, activity row, state revision bump or
  launch — even after a later scheduler attempt exists or after reopen. The
  first accepted actor/time/ref/reason are retained.
- **Conflicting choices are stable refusals**: a different choice on the same
  attempt is refused `invalid-transition`
  (`details.reason: "plan-ownership-choice-conflict"`, `existingAction`,
  `requestedAction`) without writes. A crash/lost response after the durable
  commit is safe: the retry observes the recorded choice and replays only the
  receipt, never a launch.
- **Refused without state/history/activity mutation**: workers, reviewers,
  survey roles and anonymous/unauthorised callers (ACL `not-authorized` and
  pure-authority defense in depth); missing/empty/whitespace-only/overlong
  reasons (`invalid-argument` / `operator-reason-required`); unknown attempt id
  (`plan-attempt-missing`); stale/superseded attempt id not latest for the node
  (`plan-attempt-stale`); non-manual/scheduler-owned attempt
  (`plan-attempt-not-manual`); active/live attempt (`plan-attempt-active`);
  unconfirmed fenced attempt (`plan-attempt-fenced` with guidance); unheld or
  completed/pre-delivery claim (`plan-attempt-not-held`); terminal
  merged/abandoned node (`plan-node-terminal`); completed node
  (`plan-node-completed`); or non-plan legacy state
  (`plan-node-not-plan`). Generic `mission.update`/`updateMany` lifecycle,
  blocker and scope patches on plan-bearing nodes remain refused
  (`plan-lifecycle-owned`); they cannot create, clear or retry a choice.
- **Non-plan compatibility**: missions without plan-node ownership keep their
  existing `mission.update`, completion, interrupt and reopen behavior; the
  new controls are plan-only refusals and never fabricate an attempt or history.
- **Surface-budget decision (2026-12-29).** #450 adds no registered model-facing
  tool, config key, section or component and does not change the measured
  surface baseline. It adds three tower-only facade methods over the existing
  `agent.*` namespace (`agent.returnForRetry`, `agent.releaseWithoutRetry`,
  `agent.releaseOwnership`), additive attempt metadata fields
  (`ownershipChoice`, `ownershipChoiceAt`), typed action/receipt declarations,
  regenerated facade reference and in-scope operator docs. Recovery (#451) and
  legacy provenance/resolution (#452) are documented in their own sections
  below.

## Restart recovery and unknown liveness (#451)

#451 makes restart/crash recovery derive **only** from durable authoritative
records — the plan attempt ledger's ownership, fence, confirmed-stop, terminal
and explicit release-choice history — plus one fresh, bounded Host
observation. Roster rows, activity rows, derived `scheduler.running`/`attempts`
placeholders and process memory are never authority; absence/restart is never
proof of death, stop or ownership. No new registered model tool, config key,
flag, schema version or component is added.

### Fresh observation boundary

- Scheduler ticks take one fresh recovery observation through the Host runtime
  adapter (`observePlanRecovery`) built on the existing bounded
  `observeCatalog`/`observeActivity` seam (`subagents.listDescendants`), using
  Tower's injected clock/`now`. The targets are the active durable attempts'
  recorded `runtimeRefs.agentId`/roster identity and the parent session of the
  roster row pointing at that exact attempt (falling back to the durable tower
  agent id when that derived row is missing). A roster row naming a different
  agent never rebinds an attempt.
- The observation is classified per attempt as `live` only when the bound
  parent catalog was readable, authoritative (non-empty descendant list) and
  explicitly reports that exact bound child `running`. Catalog `inactive`,
  `unknown` or other activity, a missing bound row, an empty or
  non-authoritative catalog, a timeout, unavailable service, thrown/unreadable
  catalog, missing runtime identity and process restart are all explicit
  `unknown` reasons (`catalog-activity-inactive`, `catalog-agent-absent`,
  `catalog-non-authoritative`, `catalog-unavailable`, `catalog-timeout`,
  `runtime-identity-unknown`, ...). There is no `dead`/`gone`/`stopped`
  outcome in the recovery vocabulary. A runtime exposing only the registry
  observer falls back to `host.agent-registry`, where only an explicit `live`
  entry is `live` and `absent`/unknown/unavailable is `unknown`.
- Only bounded metadata crosses the Host boundary: outcome, bounded reason
  token, source, observation clock instants and the attempt ids. No prompt,
  model message, tool output, transcript, report or secret is read or stored in
  the recovery overlay. Observation against a fenced identity never wakes it
  (the #449 `planWakeAuthorityRefusal` gate is unchanged and remains
  unconditional for every fenced attempt).
- On an active attempt, the transition is stored in-place as additive
  `attempt.recovery = { outcome: "live" | "unknown", reason, source:
  "host.subagent-catalog.listDescendants" | "host.agent-registry", observedAt,
  recordedAt }`. It is written only when the observed outcome, bounded reason
  or source changes (`unknown` -> `live`, `live` -> `unknown`, or a fresher
  unknown reason/source replacing a stale unknown-streak reason); repeated
  identical outcome/reason/source observations are no-ops with no state
  revision bump, audit row, attention duplicate or launch.
  Fenced and terminal records are never touched (terminal history is
  immutable; fenced confirmation remains the explicit #449 path). Pure reads
  and reopening (`Tower.open`/`load`, `mission.planDag`,
  `mission.schedulerStatus`) never call the Host and never write.

### Recovery decision table and legal next action

The wall-clock-independent derivation `derivePlanRecovery(state, options)` is
used by the public read views and by the tick/reconcile entry
(`reconcilePlanAttemptRecoveryInState`), so a fresh Tower instance after a
restart renders the exact durable state without needing a write. Entries are
keyed by plan node id in `mission.planDag.recovery` and
`mission.schedulerStatus.recovery` (non-operators see only entries whose
attempt is their own visible attempt; pending-only entries are operator-only).

| Durable/observed state | `recovery[m].status` (label) | Derived result and legal next action |
|---|---|---|
| Latest attempt `terminal` | `terminal` (`terminal history`) | First-wins terminal outcome/receipt stays immutable; later liveness or duplicate reports are ignored and never reopen/re-apply the attempt. `autoRetry:false`, no automatic action. An explicit #450 choice is shown as `ownershipChoice`: `release-without-retry`/`release-ownership` keep `blocked:true`, `attention:true`, `schedulerEligible:false` and bar retry across ticks/reopen; `return-for-retry` shows `schedulerEligible:true` and only ordinary scheduler policy may later mint a fresh attempt. A terminal `cancelled` record resolved by the operator-only proven-never-launched recovery (#451 F370-1) instead shows `resolution:"cancel-unlaunched"`, `schedulerEligible:true`, `blocked:false`, `attention:false` and the same normal-policy next action; it carries no #450 `ownershipChoice` and is never a retry of the same attempt id. |
| Latest attempt `fenced` + valid `confirmedStop` | `fenced-confirmed` (`fenced/confirmed`) | Remains permanently fenced/non-owning (`ownership:false`, `confirmed:true`, `stopStatus:"confirmed-stopped"`, `condition:"stopped"`). Never terminal/completed. **With no recorded #450 choice:** `blocked:true`, `attention:true`; a fresh replacement is only an explicit operator `agent.spawn`/`agent.takeover` with a new attempt id/current snapshot/new runtime identity, and a fresh inactive catalog never auto-confirms. **With a recorded #450 choice** (valid on a confirmed fenced manual attempt; the attempt stays fenced/non-owning and immutable): the recovery entry projects `ownershipChoice` and `schedulerEligible` exactly like the scheduler gate and terminal history. `return-for-retry` sets `schedulerEligible:true`, `blocked:false`, `attention:false` and nextAction `normal scheduler policy decides a fresh attempt under existing gates; no bypass launch` (only ordinary scheduler policy may later mint a fresh attempt id; the fenced id is never reused or auto-retried). `release-without-retry`/`release-ownership` set `blocked:true`, `attention:true`, `schedulerEligible:false` and nextAction `no retry: explicit release is final for this attempt; later planning/abandon only`, preserving the durable `released-without-retry`/`ownership-released` barrier across ticks and reopen. |
| Latest attempt `fenced` + no confirmed stop | `fenced-terminating` (`fenced/terminating/draining`) | Remains terminating with `blocked:true`, `attention:true`, `confirmed:false`, `stopStatus:"terminating-unconfirmed"`. Next action is `agent.confirmStop({ attemptId })` only after a fresh authoritative bound catalog read explicitly reports the child inactive; timeout/callback/error/absence/restart/fence alone never confirm. Replacement stays refused. |
| Active scheduler-owned attempt + fresh bound catalog `running` | `live-confirmed` (`live confirmed same attempt`) | Same attempt id/owner/source/frozen snapshot, no transfer, no duplicate spawn; one scheduler running projection linked to that attempt with phase `running`. `liveConfirmed:true`, `unknown:false`, `autoRetry:false`; no action required. |
| Active scheduler-owned attempt + gone/unknown/unreadable/empty/non-authoritative observation | `blocked-attention` (`blocked/attention`) | Durable owner/id preserved (`owner:"scheduler"`, `unknown:true`, `ownerPreserved:true`, `blocked:true`, `attention:true`, `liveConfirmed:false`), observation outcome/reason/time recorded, node blocked with reason `liveness-unknown`, attention kind `worker-liveness-unknown`/`reviewer-liveness-unknown` and tracked run phase `unverified`. Never auto-retried, replaced, respawned or duplicated on repeated ticks. When the attempt has a known runtime identity **and** a roster row bound to it, the legal next action is an explicit operator decision: `agent.takeover` (transfers the same scheduler attempt in place to manual) or `agent.interrupt` then `agent.confirmStop`, followed by a fresh `agent.spawn`/`agent.takeover` replacement or, once manual-owned and held, a valid #450 release choice. A proven never-launched scheduler claim emits only the `agent.cancelUnlaunchedAttempt` operator action (below); an identity-less attempt that may have requested a Host activation emits no generic takeover/interrupt+confirmStop advice, only the identity-less limitation. |
| Active manual-owned attempt + fresh bound catalog `running` | `live-confirmed` (`live confirmed same attempt`) | Durable manual owner and same attempt id continue; never scheduler-claimed/adopted/duplicated. `owner:"manual"`, `liveConfirmed:true`, `unknown:false`; normal completion releases ownership as #448. |
| Active manual-owned attempt + gone/unknown/unreadable/empty/non-authoritative observation | `owner-preserved-unknown` (`owner preserved / liveness unknown`) | Durable manual owner/id remains on the record (`owner:"manual"`, `unknown:true`, `ownerPreserved:true`, `attention:true`, `blocked:false`, `liveConfirmed:false`) with owner-preserved attention kind `manual-owner-preserved-liveness-unknown`; no duplicate spawn, no scheduler claim, never rendered dead/gone/not-running. Only fresh authoritative proof or an explicit authorised operator action resolves. When the attempt has a known runtime identity and a roster row bound to it, the legal next actions are `agent.interrupt` on that bound roster identity, then `agent.confirmStop` from fresh authoritative Host evidence, after which existing #450 `agent.returnForRetry`/`agent.releaseWithoutRetry`/`agent.releaseOwnership` or a fresh authorised replacement are the only return/release paths; active attempts still refuse direct release with `plan-attempt-active` (no parallel retry path). Identity-less limitation: with no recorded runtime/roster identity, `agent.interrupt` fencing and `agent.confirmStop` evidence cannot bind, so the entry states that limitation (no generic verbs are advertised) and the durable owner/attempt stay preserved with attention, never duplicated or auto-retried. The persisted scheduler attention (`needsHuman`/attention kind `manual-owner-preserved-liveness-unknown`) follows the same bindability rule from the state-aware evaluator: a bound runtime/roster identity keeps the legal `agent.interrupt` on the bound roster row then `agent.confirmStop` guidance (never `agent.takeover` for an already manual attempt); an identity-less manual attempt states that its durable manual owner and attempt id are preserved, that no bindable runtime/roster identity is recorded so it cannot be fenced or confirmed from Host evidence, and names no unusable verb. |
| Recorded active attempt with no runtime identity yet (scheduler) | `pending-start` for a deferred cold-owner launch, otherwise `blocked-attention` with reason `runtime-identity-unknown` | Claim/start wrote the attempt before any Host identity existed: never fabricated dead, never duplicated, never auto-retried. A deferred cold-owner pending marker keeps its same action id/attempt id until a live launch records the runtime identity. A **proven never-launched** scheduler claim (#451 F370-1) stays `blocked-attention` but exposes `neverLaunchedProof` (`no-operational-attempt` or `operational-attempt-without-reservation`) and `operatorAction: { method:"agent.cancelUnlaunchedAttempt", args:{ attemptId } }`; only that tower-only verb may resolve it (see below). When a roster reservation, a recorded durable activation-request intent (`activationRequestedAt`) or a recorded runtime binding means a Host activation may have been requested, the claim is **not** provable never-launched: no cancellation verb or generic takeover/interrupt+confirmStop advice is advertised and the attempt stays blocked/attention with durable owner/id preserved and the identity-less limitation in `nextAction`. |
| Recorded active manual attempt with no runtime identity yet | `owner-preserved-unknown` with reason `runtime-identity-unknown` | Same manual owner/id retained; explicit observation unknown; no duplicate launch. `nextAction` is the identity-less limitation (no bound runtime/roster identity; cannot be fenced or confirmed from Host evidence; owner preserved, never duplicate/auto-retry/release while active); no generic resolving verb is advertised. |
| Pending scheduler spawn intent with no durable attempt | `pending-no-attempt` (`pending no attempt`) | Not ownership (`ownership:false`, `attemptId:null`, `owner:null`, `pendingIntent` metadata). Reconcile discards an expired never-started unclaimed intent or an orphaned claimed marker with bounded activity only — it never fabricates a durable attempt, death row, hold or node pause and never leaves it blocking forever; a pure read shows it under its own status meanwhile. A cold-owner deferred marker stays pending under its existing action id. Resume/normal scheduling later makes a fresh decision under normal gates. |

### Operator recovery of a proven never-launched scheduler claim (F370-1)

A crash after the durable claim/attempt write and before any Host launch leaves
an active scheduler-owned attempt with no runtime identity. Generic verbs cannot
bind it: `agent.takeover` would only make it a manual-owned active orphan,
`agent.interrupt` fences only through a bound roster row, `agent.confirmStop`
needs a fenced bindable identity, #450 choices refuse active/live attempts and
the scheduler never auto-retries it. The ONE explicit resolution is the
tower-only `tower_script` admin method
`agent.cancelUnlaunchedAttempt({ attemptId, reason, callRef? })` (not a
registered model tool; no config key/flag). It never calls the Host and never
launches, transfers ownership or mints a replacement attempt.

Exact proof required (verified under the state lock; the same pure predicate
`planAttemptNeverLaunchedEvidence` drives `neverLaunchedProof`/`operatorAction`):

- The target must be the current `active`, `scheduler`-owned plan attempt with
  no recorded runtime `agentId` and no `live` observation overlay.
- `no-operational-attempt`: durable state has no operational attempt row in
  `state.attempts` linked by `planAttemptId`, `requestId` (= `actionId`) or
  `runtimeRefs.operationalAttemptId`, no roster row stamped with the attempt,
  `dispatchOutcome:"unknown"` and all runtime binding refs remain `unknown`.
  The spawn flow durably writes the operational attempt BEFORE `reserveRoster`
  and BEFORE any Host `startActivation`, so no Host launch could have been
  requested for this claim.
- `operational-attempt-without-reservation`: the linked operational attempt is
  still `started` with no recorded ending (`endedAt` is `null`, as the real
  `beginAttemptInState` always writes while open), no child `agentId`, no
  failure `cause`/`code` marker, **no durable activation-request intent**
  (`activationRequestedAt` is absent or `null`), and no roster row in any state
  exists for the attempt id or its dispatch roster name. The real `beginAttempt`
  link path records the operational attempt id and dispatch roster name in
  `runtimeRefs` and sets `dispatchOutcome:"accepted"`; that linked shape is
  expected here and does not prove activation.
- Activation-request intent (F370-5): before invoking Host `startActivation` on
  either the routing-fallback branch or the direct branch, the spawn flow
  durably writes `activationRequestedAt` (a finite non-negative timestamp) on
  the open operational attempt row in its own validated state transaction
  (`app/activation-request.js`). The row is never pruned while `started`, and
  the marker survives roster rollback, so only the **absence** of this marker
  (together with no reservation/ending/child/runtime identity) can establish
  that activation was never requested. `reserveRoster` alone proves nothing:
  refusal rollback can delete the reserved row while the Host call was already
  in flight. When refusal rollback releases this spawn's reservation it settles the linked open operational row as ended/`cancelled` (and terminalizes its linked plan attempt through the first-wins arbiter) in the SAME durable state write ONLY while no activation-request intent was recorded. If `activationRequestedAt` is already present, rollback releases only the reservation and preserves the newly created worktree, detached survey sandbox and detached review checkout (each reported as `kept at <path>: Host activation was requested and the child may exist`): a refused activation promise without a childId does not prove that no Host child occupies them. The marked row stays `started` and its linked plan attempt stays `active`. The refusal records only an unknown-outcome note (never a death or cancellation), and its message and `nextAction` point to the preserved attempt through `tower_inspect({ view: "status", missionId })`, never to the released roster row. Both the observation reaper and the stalled-reservation reaper skip identity-less marked rows: grace reaping may release the stale reservation and record the unknown-outcome note, but it never ends the attempt, fabricates a timeout death, blocks the mission or frees plan ownership for retry. Recovery stays blocked/attention with no automatic or advertised retry. Neither path fabricates a Host stop.
- Anything else fails closed (`plan-attempt-not-proven-unlaunched`): a recorded
  runtime identity, a real ending (finite numeric `endedAt`, or any non-null
  ending value), an ended/failed or child-bound operational attempt, any
  recorded activation-request intent value including malformed values
  (`activation-request-recorded`), a roster reservation row (a Host activation
  may have been requested), or an ambiguous operational attempt. An
  identity-less claim with recorded activation intent remains blocked/attention
  with durable owner/id preserved; no unsafe cancel, takeover, interrupt or
  confirmStop verb is advertised, and fresh Host observation or the #449/#450
  identity-bound operator paths apply. Manual-owned (`plan-attempt-not-scheduler-owned`), fenced, terminal,
  stale/non-current, missing and ineligible-node attempts are refused with no
  state/revision/activity mutation; non-tower callers are refused by the ACL
  and domain with `not-authorized`. `attemptId` is required; `reason` is a
  required non-empty operator reason (max 400); optional `callRef` (max 200)
  defaults to the operator session or a deterministic per-attempt reference.

Effect (one state-lock transaction): the attempt becomes immutable terminal
`cancelled` with a first-wins terminal receipt (`terminalCode:"never-launched"`,
actor/role = the tower operator, bounded `evidenceRefs:["operator:<ref>"]`),
`dispatchOutcome` is never rewritten into fabricated success/failure, and one
`ownershipHistory` action is appended as the last entry:
`{ action:"cancel-unlaunched", owner:"scheduler", previousOwner:"scheduler",
actor, role, at, ref, reason, proof, operationalSettlement? }`. The normalized
operational settlement facts are persisted on that ownership action itself
when a linked row was settled, not derived from the bounded operational ledger.
The stale claimed pending marker for
that action is removed and derived `scheduler.running`/tracked rows for the
attempt are ended as `cancelled` with bounded detail; state revision increments
and one actor-neutral activity row is recorded. For the real `beginAttempt`
before `reserveRoster` window, the SAME state transaction also settles the one
linked still-started operational row (`state.attempts`) truthfully as
`state:"ended"`, `cause:"cancelled"`, `code:"never-launched"`, `at`/`endedAt`
equal to the decision time (never before `startedAt`), `agentId:null`,
`resumable:false` and a bounded remedy; its consumed-token index row becomes
`ended`. No Host call/stop, launch, death notification (`agent-died` message or
automatic death event), roster transition, approval of a replacement,
ownership transfer or frozen-snapshot change occurs. The returned receipt
reports `operationalSettlement: { attemptId, state:"ended",
cause:"cancelled", code:"never-launched", endedAt }` (or `null` for the
claim-only `no-operational-attempt` window). Because the row is already ended,
a later authoritative reaper/resolver skips it: the never-launched claim can
never be reclassified as a crash death. It is not a #450 manual release and
does not apply to held manual claims.

Idempotence and follow-up: an identical repeat returns the existing receipt with
`duplicate:true`, `changed:false`, the same `receiptId`, the same
`operationalSettlement` and zero state/activity writes. Because the settlement
is persisted on the ownership action, the replay stays identical even after the
ended operational row is pruned from `state.attempts` (more than 500 ended
rows); a claim-only cancellation has no `operationalSettlement` on its action
and both its first receipt and replay return `null`. After the
cancellation the public recovery entry is `terminal` with
`resolution:"cancel-unlaunched"`, `schedulerEligible:true`, `blocked:false`,
`attention:false` and no `operatorAction`; ordinary scheduler policy may on a
later tick decide a fresh attempt (new action/attempt id and current snapshot)
under the existing dependency/gate/pause/capacity policy, or the operator may
pause/hot-edit first. The verb itself never mints that replacement.

Limitation: an identity-less scheduler claim with a durable activation-request
intent, a roster reservation or other evidence that a Host activation may have
been requested is not "proven never launched" and is refused; it remains
blocked/attention with its durable owner and attempt id preserved, never
duplicated, never auto-retried and never fabricated dead. This conservative
blocked window after recorded activation intent is intentional: no public verb
can safely fence or cancel an identity-less worker that may exist. An identity-less
manual attempt remains owner-preserved unknown: it cannot bind interrupt or
confirmStop from Host evidence, and takeover of an already manual-owned attempt
is refused (`plan-attempt-already-manual`), so no unusable verb is advertised.

### Crash boundaries, compatibility and surface budget

- Every persistence boundary — claim, attempt start/runtime binding, live
  ownership transfer, fence, terminal commit, confirmed-stop confirmation and
  explicit release choice — is one atomic durable transaction: after a crash
  the outcome is either durably complete once (one receipt/history action) or
  absent. Repeated reopen/tick never adds a second launch, owner transfer or
  audit row. A transfer leaves the same active attempt owned by `manual`; fresh
  observation never transfers it back or creates a second owner. Pending
  merge/legacy non-plan recovery keeps its existing behavior.
- `mission.planDag.recovery` / `mission.schedulerStatus.recovery` expose
  compact bounded entries `{ status, label, attemptId, role, owner,
  liveConfirmed, unknown, autoRetry:false, ownership?, ownerPreserved?,
  blocked?, attention?, terminalOutcome?, terminalReceiptId?, confirmed?,
  stopStatus?, condition?, ownershipChoice?, schedulerEligible?,
  resolution?, operatorAction?, neverLaunchedProof?,
  observation:{ outcome, reason, observedAt? }, pendingIntent?, nextAction }`.
  `observation.source`/`recordedAt` (and the full `outcome`/`reason`/`source`/
  `observedAt`/`recordedAt` overlay) remain on the durable attempt and operator
  replay (`planAttempt.recovery`). `planAttempts.entries[]`
  add additive bounded `recoveryOutcome`/`recoveryReason`/`recoveryObservedAt`;
  `planAttempt` replay includes the `recovery` overlay when present.
  Non-operators receive only their own visible attempt entries and no operator
  narrative; no raw Host content is projected.
- **Surface-budget decision (2026-12-30).** #451 adds no registered
  model-facing tool, config key, flag, section or component and does not change
  the measured surface baseline. It adds the in-place bounded `attempt.recovery`
  overlay, the additive `recovery` read projection on existing
  `mission.planDag`/`mission.schedulerStatus`, additive attempt metadata/replay
  fields, one tower-only `tower_script` facade admin method
  `agent.cancelUnlaunchedAttempt` (recovery of a proven never-launched
  scheduler claim; not a registered model tool), the durable audited
  `cancel-unlaunched` ownership action with atomic settlement of the linked
  never-launched operational row and additive persisted
  `operationalSettlement` action/receipt projection, the additive durable
  `activationRequestedAt` intent marker on operational attempt rows, and updated
  type declarations/regenerated facade reference/EN+ZH operator docs. #452
  legacy provenance labelling and explicit legacy resolution are documented in
  the next section.

## Legacy provenance labelling and explicit legacy resolution (#452)

rc.4-era plan, review and execution records stay readable exactly as persisted.
They are reported as explicit `legacy / unknown-provenance` without rewriting
their fields or inventing facts. An authorised Tower operator can resolve an
unclear legacy active-unowned plan node explicitly through the tower-only
`agent.resolveLegacy` verb; resolution records one operator attestation and
applies only the existing paused or abandoned lifecycle.

### Read-time provenance projection

`mission.planDag` and `mission.schedulerStatus` both carry an additive,
wall-clock-independent `legacyProvenance` projection:

```
legacyProvenance: {
  nodes: { [missionId]: PlanLegacyProvenanceEntry },
  reviews: { plan: PlanLegacyReviewLabel[], mission: PlanLegacyReviewLabel[] }
}
```

It is a **pure read**: `Tower.open`/`load`, `mission.planDag`,
`mission.schedulerStatus`, upgrade and restart never write state and never
rewrite persisted rc.4 mission, review, plan or scheduler fields/history. No
synthetic attempt, owner, plan revision, snapshot, timestamp, confirmed stop or
authorisation is created. `legacyProvenance.nodes` lists only nodes whose
provenance is actually legacy/unclear (or that carry a durable resolution
attestation); a node with a durable attempt in `plan.attemptLog` is
authoritative and is not labelled legacy. A node introduced by an accepted
authoritative `revisionLog` operation (`plan` or `add`) is likewise not legacy,
even before its first attempt. A legacy node merely touched by a later edit
stays legacy: its execution history is unchanged.

| `classification` | When | Meaning and next action |
|---|---|---|
| `legacy-active-unowned` | Raw `active` status, no durable attempt for the node, no recorded resolution. | `unresolved:true`, `resolved:false`, `historicalOnly:false`, `operatorAction:{ method:"agent.resolveLegacy", args:{ missionId } }`, `nextAction:"blocked: legacy active-unowned; explicit agent.resolveLegacy required"`. Implicit adoption (spawn/wake/takeover), retry and content edits are refused; only the explicit operator verb may resolve it. |
| `legacy-unstarted` | Old rc.4 planned/paused/blocked node with no durable attempt yet. | `unresolved:false`, `resolved:false`, `historicalOnly:false`; ordinary existing editability/scheduler/manual policy may later create a fresh authoritative attempt. No owner or timestamp is fabricated. |
| `legacy-completed` | Old completed node with no durable attempt. | `historicalOnly:true`; completion and old reviews/evidence remain readable historical facts only and never authorise a new attempt or new work. Existing review/acceptance/merge gates and fresh accepted revision checks stay in force. |
| `legacy-terminal` | Old merged/abandoned node. | `historicalOnly:true`; immutable historical record, no new attempt or work may be admitted. |
| `legacy-resolved` | A durable `plan.legacyResolutions[]` attestation exists for the node. | `resolved:true`, `unresolved:false`, `operatorAction` absent, `resolution` projects the attestation (`outcome:"stopped"` leaves the node `paused` for future planning and `historicalOnly:false`, `nextAction:"paused for future planning; existing resume/edit policy only"`; `outcome:"abandoned"` is terminal history and `historicalOnly:true`, `nextAction:"terminal history; no attempt/owner/stop invented"`). If a later authoritative attempt exists for the node, the entry is retained only as legacy attestation history (`nextAction:"authoritative attempt exists; legacy attestation retained as history"`). |

Every node entry is deliberately compact (map key = mission id; the current
status stays available on the existing `planDag` graph node and on resolved
`resolution.missionStatus`, while `schedulerStatus` keeps its existing
scheduling lists) and carries
`provenance:"legacy"`, `label:"legacy / unknown-provenance"`, `classification`,
`unresolved`, `resolved`, `historicalOnly`, optional `resolution` (only when
resolved), optional `operatorAction` (only unresolved legacy active-unowned)
and a short bounded `nextAction` (`legacy-unstarted`:
`ordinary policy may create a fresh authoritative attempt`; `legacy-completed`:
`historical only; never authorises new attempts or work`; `legacy-terminal`:
`immutable terminal history`). Owner/attempt/confirmed-stop fields are
deliberately absent rather than invented; no redundant alias fields are
emitted, keeping the additive projection within the bounded `tower_script`
output budget on existing reads.

`legacyProvenance.reviews` labels only old review rows that carry no
authoritative evidence-ledger binding. Plan review rows are matched to
`plan.evidenceLog` `plan-review` records by reviewId/revision/round; mission
review rows are matched to `review-verdict` records by the exact
`(reviewId, missionId, attemptId, planRevision, inputDigest)` tuple. Unmatched
old rows are listed with `provenance:"legacy"`, `historicalOnly:true`,
`authorisesNewAttempt:false` and `authorisesNewWork:false`; new bound review
rows are not listed. Old completed/merged/abandoned node reviews stay listed
under `reviews.mission` with their `missionId`. Old reviews/evidence remain
readable as the historical facts they recorded; they cannot be cited as
evidence for a revision/attempt/digest they never recorded and never authorise
a new attempt or new work.

Ordinary reads, reopen/upgrade and scheduler ticks never auto-pause, freeze,
abandon, retry or delete legacy state, and never auto-create attempts,
resolutions, confirmed stops or evidence. A legacy active-unowned node keeps
blocking as before; the scheduler admits no startup/retry action for it.

### Refusing content edits on unresolved legacy active-unowned nodes

`mission.hotEdit` content operations (`rewire`, `retitle`, `retask`, `defer`,
`remove`) targeting an unresolved legacy active-unowned plan node are refused
before any mutation/revision/activity with `plan-edit-refused`,
`details.reason:"in-progress-immutable"`, `details.legacyActiveUnowned:true`,
`details.missionId` and a message naming `agent.resolveLegacy`. The refusal
keeps the established in-progress reason: an unresolved raw-active node is not
editable. `annotate`, `pause` and `resume` keep their existing scheduling/
metadata rules. `agent.spawn`, `agent.takeover` and wake continue to refuse with
`invalid-transition`/`details.reason:"legacy-active-unowned"`; implicit
adoption never fabricates ownership.

### Operator verb `agent.resolveLegacy`

`agent.resolveLegacy` is a synchronous `tower_script` `admin` method in the
existing `agent` namespace, **tower-only** in the single ACL matrix (workers,
reviewers, surveys and sandbox surveys get `not-authorized` before any handler
runs). No new registered model tool, config key, feature flag, human approval
gate, schema version or migration is added.

Strict input: `{ missionId: string, outcome: "stopped" | "abandoned", reason:
non-empty bounded string (max 400 chars), callRef?: bounded string (max 200
chars) }`; unknown/extra keys and wrong types are refused by the strict schema.
Validation happens before any mutation. Missing/unknown mission
(`mission-not-found`), non-plan mission or missing plan
(`invalid-transition`/`plan-node-not-plan`), a mission that is not an
unresolved legacy active-unowned record (`invalid-transition`/
`legacy-resolution-not-applicable`: paused/planned/completed/terminal nodes,
or a raw-active node with durable attempt provenance), invalid outcome, blank or
overlong reason (`invalid-argument`/`operator-reason-required`/
`operator-reason-too-long`), a non-operator actor (`not-authorized`) and an
invalid call ref/time all refuse with **no state, revision, plan or activity
change**. `callRef` defaults to the bounded operator session reference.

**One durable attestation, no invented facts.** In one state-lock transaction
the accepted call appends exactly one record to the additive optional
`state.plan.legacyResolutions[]` ledger on schema v5 (absent on legacy states;
no migration or schema bump):

`{ action:"resolve-legacy", receiptId:"legacy-resolution-<missionId>",
missionId, outcome, actor, role, at, ref, reason, previousMissionStatus:"active",
missionStatus:"paused" | "abandoned" }`

`actor`/`role`/`at`/`ref`/trimmed `reason` come from the authorised operator
and the injected clock; the ledger is validated fail-closed on load/write
(closed field set, one record per mission, tower role, bounded values, outcome/
status consistency) and is never trimmed. Resolution never creates an entry in
`state.attempts` or `plan.attemptLog`, never sets `confirmedStop`, never writes
`confirmed-stopped`, never mints an owner, plan revision, snapshot, evidence or
authorisation, and never calls the Host or requests a launch. It is therefore
not counted as the confirmed stop of any real attempt and does not appear in
attempt-derived `recovery`/`stopGates`. A bounded `plan.ownership` activity row
(actor/reason/callRef-neutral, because activity is readable by every role) is
appended; the full operator attestation lives in the durable ledger and the
operator read projection.

**Outcome `stopped`.** Applies the existing `active -> paused` lifecycle with
`pauseCause:"user"` (existing pauseCause vocabulary and shape transition
guards; an in-progress task returns to open) and updates `mission.updatedAt` to
the decision time. The node is paused for future planning; the resolution
grants no retry and starts no work. A scheduler tick treats it as an ordinary
paused node and admits no scheduled advancement merely because it was resolved.
After `stopped`, existing hot-edit rules for a paused node apply: operations
legal on paused nodes (for example retitle/retask/rewire/defer/annotate/resume)
become legal, while operations still refused for paused/invalid nodes remain
refused. Ending the pause later is the existing explicit hot-edit/resume and
scheduler/manual policy, which then mints a fresh authoritative attempt under
its normal gates; the old attestation stays immutable.

**Outcome `abandoned`.** Applies the existing abandon lifecycle to the node:
status becomes `abandoned` (terminal), the required non-empty reason is
appended as the abandon note, an in-progress task returns to open, and the
existing `tower.mission.abandoned` event is emitted only after the durable
write. Existing abandon guards, review/merge gates and terminal immutability
are not bypassed: after `abandoned`, `mission.hotEdit` (including annotate) is
refused as `terminal-immutable`, and spawn/takeover are refused. The same
attestation is recorded; no synthetic attempt/owner/confirmed stop is created.

**Receipt, idempotent repeats and conflicts.** The accepted call returns a
bounded `PlanLegacyResolutionReceipt`: `receiptId`, `kind:
"plan-legacy-resolution"`, `action:"resolve-legacy"`, `missionId`, `outcome`,
`actor`, `role`, `at`, `ref`, `reason`, `previousMissionStatus`, `missionStatus`,
`resolved:true`, `attemptCreated:false`, `confirmedStop:false`,
`schedulerEligible:false`, `duplicate`, `changed` and a bounded `summary`. A
repeat with the same mission and outcome (with any valid reason/callRef) after
a successful resolution returns the existing durable first-wins attestation
with `duplicate:true`, `changed:false`, the original actor/time/ref/reason and
no second audit or activity row, no revision bump and no state churn; a
different repeat reason/callRef never rewrites the first record. Calling with
the conflicting other outcome after resolution is refused with
`invalid-transition` and `details.reason:"legacy-resolution-conflict"`, touching
nothing. Invalid repeats (for example a blank reason) are validated and refused
before idempotency lookup. The attestation and resulting status survive
restart/reopen and are projected identically by a fresh Tower instance.

**Role projection and restart.** `legacyProvenance.nodes[id].resolution` shows
the full attestation to operators. Non-operator reads keep the explicit
legacy/resolved label, outcome, time and statuses but redact operator identity
and narrative (`actor`/`role`/`ref`/`reason` absent, `redacted:true`).
`types/index.d.ts` declares `PlanLegacyOutcome`, `PlanLegacyClassification`,
`PlanLegacyResolutionRecord`, `PlanLegacyResolutionView`,
`PlanLegacyProvenanceEntry`, `PlanLegacyReviewLabel`,
`PlanLegacyProvenanceView` and `PlanLegacyResolutionReceipt`;
`PlanStateRecord.legacyResolutions` carries the optional ledger.

**Surface-budget decision (2026-12-30).** #452 adds no registered model-facing
tool, config key, feature flag, section or component and does not change the
measured `scripts/surface-baseline.json` values. It adds one tower-only
`tower_script` facade admin method over the existing `agent.*` namespace
(`agent.resolveLegacy`), the additive optional `plan.legacyResolutions[]`
ledger, the additive `legacyProvenance` read projection on existing
`mission.planDag`/`mission.schedulerStatus`, updated type declarations,
regenerated facade/events references and EN+ZH operator docs.

## Complete cycle retention and archive continuity (#453)

**Authoritative retention for the whole cycle.** Accepted revision snapshots
(`plan.revisionLog[]`), every attempt (`plan.attemptLog[]` + `plan.attemptSeq`)
including active, fenced, terminal failed/interrupted/cancelled/completed and
late/quarantined attempts, every `ownershipHistory` acquire/transfer/release or
explicit operator choice, fence and cancellation-intent record, confirmed-stop
evidence, first terminal receipt and its accepted evidence refs, every evidence
ledger record (`plan.evidenceLog[]` + `plan.evidenceSeq`) and every immutable
quarantine record are retained for the entire open plan cycle and its archive.
No count, age, display-page or scheduler-history limit evicts or trims them.
#453 removed the former 100-entry quarantine cap and the 16-ref terminal-receipt
cap: distinct late/conflicting quarantine records and accepted evidence refs are
append-only. Refusals and stale CAS append nothing; identical repeats stay
idempotent and create no duplicate. Ledgers contain identifiers, digests,
states, timestamps, bounded reasons/metadata and opaque refs only; never raw
passwords/tokens, prompts, transcript/output bodies or chain-of-thought.

**Derived projections are not authority.** `state.attempts`, `state.turns`,
`state.roster`, `scheduler.attempts/decisions/needsHuman/holds/attentionKeys`,
`state.reviews`, `plan.reviews`, activity logs and the paged read views
(`planRevisions`, `planAttempts`, `planEvidence`, graph/status pages) remain
operational or convenience projections. Rolling caps may trim only those
projection arrays (for example scheduler attempts keeps its newest 200 derived
rows); they never write a trim back into the authoritative ledgers. Public
paging is bounded (default 20, max 100 metadata rows; graph default 50, max
200) and reports complete `total`, `truncated`, `nextOffset` and monotonic
`attemptSeq`/`evidenceSeq`. `authorityCompleteness` is the pure domain verifier
`planAuthorityCompleteness(plan)` (`domain/plan/cycle.js`): it reads only the
immutable ledgers and pointers, ignores derived projections/paging entirely,
and reports `complete` plus per-ledger retained/expected counts and quarantine
totals. `mission.planDag.planRevisions.complete` and the `planAttempts` /
`planEvidence` totals/sequence pointers are the public completeness signals.
Legacy absence is reported explicitly (`legacy.revisions|attempts|evidence`) and
is never treated as complete or fabricated as empty history.

**Cycle close and archive.** The existing campaign lifecycle closes the cycle
when the scheduler workflow reaches `completed` (all nodes merged/abandoned/
completed-survey). In that same state-lock transaction the tick:

1. if reconciliation is about to record authority with tick-local timestamps
   (for example an attempt settlement at `now`, or an in-place recovery
   observation `observedAt`/`recordedAt`), first commits that reconciled draft
   to `state.json` while authority is still hot and the cycle is still open
   (workflow `completed`, complete ledgers retained, no archive yet). This
   makes the closing payload deterministic with respect to the state a retry
   will load instead of hashing volatile draft timestamps;
2. builds one immutable archive document from that complete committed authority
   snapshot: `{ archiveVersion:1, kind:"plan-cycle", archiveId:
   "plan-cycle-<seq>", cycleSeq, planRevision, closedAt, authority:{
   planRevision, revisionLog?, attemptLog?, attemptSeq?, evidenceLog?,
   evidenceSeq?, legacyResolutions? }, authorityDigest }` where
   `authorityDigest` is the canonical SHA-256 digest of the entire authority
   payload, and commits it atomically to
   `<state-dir>/archive/plan-cycles/<archiveId>.json` (temp file + fsync +
   rename). First commit wins: the archive adapter returns an identical
   existing document without rewriting it and refuses a genuinely different
   payload for the same cycle id rather than overwriting history;
3. only after that archive commit, removes the authoritative payload fields
   from the hot `state.plan` and commits the compact pointer
   `plan.cycle = { seq, status:"closed", openedAt, closedAt, archiveId,
   archiveDigest }`. The terminal-mission archive (`archive/index.json`,
   `archive/<year>.json`) is untouched and fully compatible.

If the archive row is disabled or its write fails, the complete authority stays
hot (nothing is trimmed or marked closed) and a later tick retries archival. A
crash before the archive rename leaves the complete reconciled hot snapshot in
`state.json` (a fresh reopen reads that complete history; the next tick derives
the archive from the committed state). A crash after the archive commit but
before the compact state write leaves committed hot authority whose revision
and digest equal the archive document exactly: on retry the tick adopts that
validated archive byte-for-byte and compacts without re-running observation
reconciliation, so a later tick time can never create a conflicting payload.
A crash after the compact state commit leaves the closed pointer plus the
complete archive. Re-running the closing tick on a closed cycle is a strict
no-op with no revision bump, duplicate row or archive rewrite.

An already committed archive is never overwritten or silently extended. If a
legitimate late record lands on the still-hot authority after an archive-only
crash (for example a late conflicting completion appends quarantine while the
cycle was not yet marked closed), the retry keeps the old archive immutable
and archives the complete current authority as the next cycle id
(`plan-cycle-<N+1>`, pointer `seq` advanced, `reopenedFrom` naming the prior
immutable archive). No record is lost, duplicated or renumbered.

**Readback, reopen and legal extension.** `plan.cycle.status:"closed"` means
the archive is the sole authority copy. Public `mission.planDag` /
`mission.schedulerStatus` reads (including replay by `revision` or `attemptId`,
`stopGates`, recovery and provenance derivations) transparently load and verify
the archived document in memory, returning identical revisions, attempts,
ownership history, fences, confirmed-stop evidence, quarantine records,
terminal receipts and evidence links with no disk write. Missing, truncated or
digest-mismatched archive authority fails closed (`state-corrupt`), never
returning an empty/partial cycle.

Every other authority-bearing read hydrates the same validated archive in
memory (no write): merge/preflight gates and merge preparation (fenced attempts,
bound review/acceptance/evidence, plan-review gate), completion and review
admission, manual-spawn/takeover/wake/recovery preflights, confirm-stop target
observation and read-side scheduler planning.

The next legal plan revision (an accepted `mission.hotEdit` or `mission.plan`
that extends the closed campaign) reloads and verifies the complete archived
authority into the locked draft **before** appending anything. It then advances
`plan.cycle` to `{ seq: previous+1, status:"open", openedAt, reopenedFrom:
previousArchiveId }`; the prior archive stays immutable. Revision numbering
continues at prior max+1 with `previousRevision` linked to prior max; attempt
ids/sequences and evidence ids/sequences continue after prior maxima (never
reused or reset); prior records remain byte-for-byte equal with no duplicates,
loss, renumbering or gaps. Refused/stale edits, or a crash before the atomic
extension write, leave the closed state and archive byte-identical. Replaying
an already-accepted extension is refused by CAS with no write.

**Late records and mutations after close.** Under the state lock, every
authority-mutating path reloads (and validates) the closed cycle's archived
authority and opens the next cycle sequence before appending anything:
completion/review arbitration including quarantine-only refusals, stop fencing,
cancellation-outcome annotations, confirmed-stop evidence, operator ownership
choices, legacy resolutions, unlaunched-attempt cancellation, plan-review
evidence and human pass/revise/reject, hot edits and new plans, manual
acquisition/takeover/failure settlement and wake/resume/rollback settlements,
operational attempt link/settle/reconcile and entity-death writes, merge
authorization evidence, evidence-run/test/red-proof/out-of-band-check receipts,
and acceptance evidence. Only an actual durable plan link reopens a closed
cycle: membership in the retained plan graph, an archived attempt for the
mission, or a non-empty `planAttemptId` stamped by plan ownership. A generic
operational `requestId`/request token or the manual-spawn `planActor` flag is
not a plan link. Unrelated non-plan completion, review, merge, spawn
begin/outcome, death, release/reap, roster-sweep and reconciliation writes
therefore keep the closed pointer compact with no hot authority and never
create a duplicate `plan-cycle-<N+1>`. The closed epoch's archive stays
immutable; the new record is persisted in the reopened cycle with all prior
records restored once (no duplicates, loss, reset or renumbering), and a later
closing tick archives the reopened cycle as the next immutable archive.

Operations that append nothing (an identical accepted duplicate returns its
recorded receipt, an identical operator choice returns its duplicate receipt, a
stale/refused request) write no state: the compact closed pointer and archive
bytes stay untouched and the cycle remains closed. A late conflicting
completion/review on an archived terminal/fenced attempt is refused and its
quarantine record is retained on the archived attempt in the reopened cycle.
An operator choice for an archived attempt is resolved against that attempt:
same-action repeats return their receipt; a new choice that the domain refuses
(for example a terminal archived mission) fails with its real domain reason
(`plan-node-terminal`, `plan-attempt-not-held`, …), never a misleading
"not retained"/missing-attempt refusal. A scheduler tick on a closed cycle is a
strict no-op that never reads or writes the stripped hot plan; unrelated
non-plan legacy work leaves the closed cycle compact and untouched.

**Schema, legacy and surface decision (2026-12-30).** `SCHEMA_VERSION` stays
`5` and `PLAN_SCHEMA_VERSION` stays `1`: `plan.cycle` is one optional additive
record on the existing plan slice, validated fail-closed on every load/write
(unknown fields, bad status/sequence/id/digest/times, closed cycle with any
authoritative field still hot, or open cycle carrying archive fields are
rejected). No migration is needed. Legacy state without `revisionLog`,
`attemptLog` or `evidenceLog` closes to an archive skeleton carrying only
`planRevision` and explicit absence; reads show legacy totals 0 with
`complete:false`/`unretainedEarlierRevisions`; a later extension starts its
retained revision log at its own next revision and never fabricates earlier
revisions, attempts, stops or owners. `types/index.d.ts` declares
`PlanCycleRecord`, `PlanCycleAuthority`, `PlanCycleArchiveDocument` and
`PlanAuthorityCompleteness`; `PlanStateRecord.cycle` carries the optional
pointer. #453 adds no model-facing tool, config key, feature flag, approval or
gate change. `mission.planDag.plan.cycle` appears only once a cycle pointer
exists (closed or reopened), so legacy/first-open output stays within the same
Host budget. The measured `scripts/surface-baseline.json` values are unchanged
(no description/tool schema bytes changed).

## Role-separated audit visibility and doctor discrepancy reporting (#454)

**Role visibility matrix.** Ownership/audit reads reuse the existing
`mission.planDag` read surface: no new facade method, model-facing tool, config
key, feature flag, approval or UI layout exists. The role boundary is:

| Surface / field | Authorised Tower operator (`tower` role) | Worker / reviewer / survey / survey-sandbox |
|---|---|---|
| `mission.planDag({ auditOffset, auditLimit })` → `ownershipAudit` | Opt-in field; supplying either audit input returns `{ scope: "operator", available: true, total, totalNodes, totalAttempts, totalActions, offset, limit, entries, truncated, nextOffset, omitted, authorityComplete, legacy }` as a bounded page with complete totals. `authorityComplete:false`/`legacy:true` marks a legacy plan with no authoritative attempt ledger (node entries stay explicitly legacy/unknown-provenance; nothing fabricated). Without those inputs the field is absent so default `planDag` output keeps its existing Host budget | `{ scope: "own-attempts", available: false, reason: "operator-only" }` only when an audit input is supplied — no operator entries, action stream, actors or reasons; default response has no audit field |
| `mission.planDag({ attemptId, actionOffset, actionLimit })` → `planAttempt` | Own/all retained attempt replay plus opt-in `audit` block (`currentOwner`, `previousOwner`, `actions` page, `confirmedStopFreshness`, `observation`, `requiredOperatorAction`) | Own attempt only; another attempt is `{ available: false, reason: "not-retained-or-not-visible" }`; no `audit` block, `actionId: "redacted"`, `runtimeRefs.requestToken: "redacted"`, no operator refs/reasons/actor identities |
| `mission.planDag({ attemptId })` → `planAttempt.ownershipHistory` / `fence` / `confirmedStop` / `quarantine` / `cancellation` | Complete authoritative records with actor, role, time, ref, bounded reason, evidence and identity | Own attempt only; manual/operator entries replace actor/role with `redacted` and omit ref/reason; scheduler entries keep only system identity/time; fence actor/role redacted and reason/ref omitted; cancellation keeps only necessary state without call/session or Host callback refs; quarantine keeps `seq/at/kind/reportedOutcome/disposition` only; terminal receipt actor/role redacted unless scheduler; recovery keeps outcome/reason/time/source only |
| `mission.planDag({ revision })` → `planReplay` | Complete retained canonical snapshot plus full operator metadata (actor/role/reason/operations) | `{ available: false, revision, reason: "operator-only" }` — superseded/withdrawn plan content is never disclosed; own frozen input stays on own `planAttempt` replay |
| `mission.planDag()` → `planRevisions`, `planAttempts`, `planEvidence`, `gateBindings`, `stopGates`, `recovery`, `legacyProvenance`, `graph` | Complete operator projections (remaining bounded by existing pages) | Revision metadata summaries without actor/role/reason; own attempt metadata/evidence/bindings only; own stop gate/recovery/legacy node only; `reviews: []`; plan auto-review projected to status/round/digest/timing flags without `humanOpinion`/`previousFindings`/`previousSuggestions`/reviewer route; workflow `pauseReason` removed; hold/pending `reason`/`detail` removed; graph is current plan summary only, never withdrawn snapshots |
| `mission.schedulerStatus()` | Operator-owned compact status unchanged (no new operator audit body; use `mission.planDag` for the ownership chain) | Own attempt metadata/redacted scheduler rows only; no operator audit |
| Activity / roster / scheduler derived rows | Best-effort display only, never authority | Plan ownership actions emit actor/reason-neutral activity (`acquired`, `transferred in place`, `fenced before Host cancellation`, `confirmed stopped`, explicit choices/releases); plan-bound interrupt request/outcome rows and roster `outcome` do not copy the operator reason. Generic non-plan interrupts keep their existing behaviour |
| `tower.repo.doctor()` → `plan-ownership` row (operator/doctor view) | Read-only advisory row (below); no raw narratives/secrets | Not a role-scoped data leak: doctor is tower-only; the same redaction boundary applies to its text and it never returns operator reasons/raw content |

**Operator ownership audit (`mission.planDag`).** `ownershipAudit` is opt-in
via `auditOffset`/`auditLimit` (the field is absent from the default response
so existing `planDag` output stays inside its Host budget) and is derived only
from durable authority (`plan.attemptLog[]`, immutable fence/confirmed-stop/
quarantine/terminal records) plus read-time freshness; it never reads roster or
activity as proof and never guesses a missing owner, actor, timestamp or
reason. Entries are in node order: one `kind: "attempt"` entry per durable
attempt containing `attemptId`, `seq`, `missionId`, `role`, `owner`/`currentOwner`,
`previousOwner`, `source`, `state`, frozen `planRevision`/`inputDigest`,
`runtimeRefs`, optional bounded `terminalDetail`/`terminalCode`, complete
`fence`/`cancellation`/`confirmedStop`/`quarantine`/`terminalReceipt`, an
`observation` summary, `stopState` (`terminating-unconfirmed`/
`confirmed-stopped` when fenced) and a paged `actions` stream. A plan node with
no durable attempt gets an explicit `kind: "node"`, `attemptId: null`,
`state: "no-durable-attempt"`, `owner/currentOwner: null`, null frozen
revision/digest and legacy/unknown-provenance or unstarted classification; no
synthetic attempt is fabricated.

`actions` merges `ownershipHistory[]` entries in recorded order with the
immutable `fence`, `confirmed-stop` and accepted `terminal` records, ordered by
time (ownership acquire/transfer/cancel-unlaunched → fence → confirmed-stop →
terminal → release/return/release-without-retry/release-ownership). Every entry
carries `action`, `actor`, `role`, `at`, `ref`, `owner` where known, bounded
sanitized `reason` when provided, plus previous→new owner/state or outcome/
receipt/evidence facts. A missing field remains explicit `"unknown"`. The
attempt-level operator `actions` page defaults to 50 entries (max 200) with
`total`/`offset`/`limit`/`truncated`/`nextOffset`; the combined
`ownershipAudit` entry keeps a bounded preview (`actionPreviewLimit: 20`) and
points at the complete page through `attemptId` + `actionOffset`/`actionLimit`.
Totals always report complete retained authority even when a page is truncated
or an entry preview omits further actions, so pagination never hides that more
authoritative records exist. `mission.schedulerStatus` stays compact and does
not add an operator audit body; `mission.planDag` is the audit read surface.

`confirmedStop` carries the immutable `source`, `outcome`, `evidence`,
`observedAt`, `recordedAt`, identity and actor/role plus read-time `freshness`
(`fresh` when `now - observedAt <= 30000ms`, `stale` when older, `unknown` when
missing/future/non-finite). Staleness never undoes confirmed-stop authority or
unfences the attempt; it only reports observation age truthfully. Active-attempt
`observation` carries the last stored Host observation outcome/reason/source/
times and freshness, or explicit `{ recorded:false, outcome:"unknown",
reason:"no-observation-recorded", freshness:"unknown" }`.

`requiredOperatorAction` is derived for the node's current (latest) attempt
only and is `{ required, kind, nextAction, action?/actions?, awaited?, ... }`:
- `none` when no durable attempt/terminal history/live-confirmed fresh attempt
  exists or when an explicit release/return choice already resolved a hold;
- `confirm-stop` with `agent.confirmStop({ attemptId })` and awaited evidence
  for an unconfirmed fenced attempt;
- `replacement` with `agent.spawn`/`agent.takeover` for a confirmed-stopped
  fenced attempt without an operator choice;
- `manual-ownership-choice` with `agent.returnForRetry`,
  `agent.releaseWithoutRetry` and `agent.releaseOwnership` for a held failed/
  interrupted/cancelled manual attempt;
- `operator-decision`/`cancel-unlaunched` for active attempts whose liveness is
  unknown/unconfirmed/stale or a proven never-launched scheduler claim;
- `legacy-resolution` with `agent.resolveLegacy` for an unresolved legacy
  active-unowned node.
Historical attempt entries omit `requiredOperatorAction` (so an old attempt
never presents a stale current action) and carry the node's current action
under `node.requiredOperatorAction`.

**Privacy and redaction boundary.** Durable ledgers store identifiers/digests/
states/timestamps/actor-role/bounded operator reasons/outcome summaries and
opaque refs only. `domain/plan/audit-text.js` sanitizes credential-shaped
substrings (Bearer/Basic, GitHub/PAT tokens, `sk-`/`pk-`/`rk-` keys, labeled
secret/password/token/authorization values, URL userinfo, private-key blocks)
and control bytes before reasons/terminal details/quarantine details/revision
reasons/legacy-resolution reasons enter a ledger; read projections re-sanitize
as defence in depth. The existing raw payload/session/artifact/completion-report
stores are unchanged and remain under their own access controls: raw rendered
prompts, model messages, tool payload/output bodies, transcripts and hidden
reasoning are never copied into `plan.attemptLog`, `plan.evidenceLog`,
`plan.revisionLog`, `plan.legacyResolutions`, activity lines, built
`planDag`/`schedulerStatus` views or `repo.doctor` rows. `domain/plan/audit.js`,
`domain/plan/audit-text.js` and `domain/plan/discrepancies.js` are pure read/
derivation helpers: they never mutate state and never repair a projection.

**Doctor discrepancy reporting (`plan-ownership`).** `tower.repo.doctor` adds
the warn-only advisory row `plan-ownership` only when a plan/attempt ledger
exists (non-plan repositories keep exactly the previous doctor rows/output).
`domain/plan/discrepancies.js` compares derived projections to durable
authority and reports actionable facts with current field values:
- derived `roster[]`: live/active/reserved rows claiming live against a durable
  `terminal`/`fenced` attempt (including confirmed-stop state), rows claiming
  ended against a durable `active` attempt, rows stamped for an unknown attempt,
  mission/role binding mismatches, and live plan-node rows with no durable
  attempt/owner (legacy/unknown provenance, never a fabricated owner);
- derived operational `attempts[]`: open rows against terminal/fenced durable
  attempts, ended rows against active attempts, unknown linked attempt ids;
- derived `scheduler.running[]` and `scheduler.attempts[]`: live/pending/started
  rows against terminal/fenced attempts, ended/settled rows against active
  attempts, unknown linked attempt ids;
- derived `missions[].status`: terminal (`completed`/`merged`/`abandoned`)
  against a durable active or fenced attempt;
- liveness/freshness: active attempts with no fresh Host observation (explicit
  `active-liveness-unconfirmed`), unknown outcomes (`active-liveness-unknown`),
  live observations older than the 30s freshness window
  (`active-live-observation-stale`, report `freshness`/age), and unconfirmed
  fenced attempts (`fenced-stop-unconfirmed`). These are reported as
  unknown/unconfirmed or terminating, never collapsed to healthy or dead.

The row is `pass` when durable ownership agrees and no observation is stale/
unknown; `warn` with bounded sanitized `detail` (up to 12 facts plus an
explicit `+N more`) and a read-only `action` naming `mission.planDag` when any
fact exists. It never `fail`s, never changes `ok`/health, never blocks
ownership truth, never auto-repairs derived rows, never edits ownership/
attempt/mission/scheduler/roster state and never appends activity: doctor
leaves `state.json` and the activity log byte-identical. A legacy plan with no
authoritative attempt ledger is reported `warn` as `legacy / unknown-provenance`
(not verified healthy or dead) with guidance to inspect `mission.planDag` and
use explicit `agent.resolveLegacy`; nothing is fabricated. A closed cycle's
archived authority is hydrated in memory read-only for the comparison; an
unreadable archive is warned truthfully and never repaired.

**Schema, surface and generated contract decision (2026-12-30).**
`SCHEMA_VERSION` stays `5` and `PLAN_SCHEMA_VERSION` stays `1`: no persisted
field, migration or schema change is added (all audit fields are read-time
projections; doctor reads state only). No new model-facing tool, config key,
feature flag, approval gate or UI layout/locale change exists. The only public
surface additions are four optional inputs on the existing `mission.planDag`
read (`auditOffset`, `auditLimit`, `actionOffset`, `actionLimit`) and additive
read-only output fields (`ownershipAudit`, opt-in `planAttempt.audit`, read-time
`confirmedStop.freshness`, `observation`, `requiredOperatorAction`); the
measured surface-budget baseline (tools, tool schemas, config keys, sections,
components) is unchanged. `types/index.d.ts` adds the audit/discrepancy
contracts (`PlanAuditFreshness`, `PlanAuditActionRecord`, `PlanAuditActionPage`,
`PlanAuditObservation`, `PlanRequiredOperatorAction`, `PlanOperatorAttemptAudit`,
`PlanOwnershipAudit` and entry types, `PlanOwnershipDiscrepancyReport`) and
extends `PlanAttemptReplay` with optional `audit`. Generated facade/tools
references are regenerated with the repository scripts; `scripts/
pack-manifest.txt` lists the new domain/host modules. Role/refusal behaviour
for every tower-only mutation is unchanged: unauthorized calls still fail
closed with no state or audit write.

## Adversarial integration closure and release gates (#455)

#455 adds no new method, input, output, error code, schema version, config key,
component or UI layout. It closes the #444–#454 contract with:

- the public/Host-boundary adversarial matrix in
  `tests/ownership-adversarial.test.mjs` — concurrent edit vs claim in both
  serialised orders, unstarted takeover vs pending intents, fence vs late
  worker terminal/evidence/review/merge, confirmed-stop + replacement vs late
  old-worker output over real Git, simultaneous duplicate/conflicting terminal
  reports, crash/reopen at each durable write boundary, unknown liveness and
  unreadable catalogs for manual and scheduler attempts, mixed legacy/new
  cycles, archive close/legal extension and worker/reviewer redaction
  sentinels;
- bounded durable time-domain properties in
  `tests/property/ownership-durability.prop.mjs` (monotonic revisions and
  consume-only-on-accepted, immutable snapshots/evidence, one owning attempt
  per live node, first-wins single terminal receipt/no duplicate effect, no
  forged confirmed stop from missing/stale/mismatched evidence, no ownership
  change from derived recovery observations, and lossless
  close/archive/reopen/extension without renumber or reuse); and
- nine actual red-first mutation proofs for the snapshot-before-launch write,
  unfenced/current-owner terminal guard, app and domain first-wins arbitration,
  confirmed-stop predicate, archive reload-before-append, operator-audit and
  attempt-visibility role filters, and active-owner duplicate acquisition.

The complete ADR 0031–0033 decision and ticket #444–#455 enforcement/test map,
mutation commands and observed red/green evidence, privacy/surface/generated
decisions and final gate results are in the
[hot-edit ownership closure handoff](../architecture/hot-edit-ownership-closure.md).
Operator actions for `terminating-unconfirmed`, `confirmed-stopped`, held
manual failures, unknown/unreadable liveness, legacy resolution and archived
cycles are consolidated in the [operations runbook](../operations/runbook.md#plan-ownership-audit-and-doctor-discrepancies).

## Limits, migration and known boundaries

- The Host live reviewer activation path (`host/scheduler-runtime.js`) uses
  `ctx.subagents.startActivation` without `outputSchema` (text verdict in the
  prompt; final assistant ContentBlocks read after `stopReason`), checks the
  installed Host preset registry/composition inventory and the actual child
  route, and requires a live tower owner in `ctx.get('agents')`. Automated tests cover the
  runner contract, policy refusals, route recording, timers, liveness
  observation and the detached dialog with fakes/injected runners. A live-model
  reviewer smoke and a real connected-UI dialog smoke remain release-environment
  checks, not claimed as run here.
- Forge/PR landing (#266, ADR 0020) is implemented by M327: `landing.status` is a
  pure read and `landing.open`/`landing.sync`/`landing.land` are tower-only
  synchronous `tower_script` methods; the legacy `mission.land`/`mission.forgeStatus`
  names remain reserved/unknown. PR-mode `mission.merge` and the scheduler's
  internal merge call route through the same gated forge use case and stale-gate
  CAS refusal, never through `tower_script` and never bypassing Tower gates.
  Automatic teardown is not performed (explicit `repo.teardown` after merges);
  `scheduler.autoMerge` defaults false and is opt-in only.
- Reviewer activation requires the built-in `tower-reviewer` profile row (with
  its `dsh-tower/reviewer` policy and read-only file tools) and an explicit
  `plan.autoReview.reviewerModel` alias whose provider/model differs from the
  live planner route. A repository-only config cannot supply the profile model
  pool; migrations must add the alias and choice at profile level.
- `mission.update` remains for ordinary lifecycle/task/scope edits. It is not a
  plan hot edit and does not bump `plan.revision`; when auto-review is enabled,
  changes to plan-bearing fields are detected by digest and force a fresh
  bounded review round (fail-closed). Reviewer holds remain until an explicit
  resume/edit and are not cleared by the passage of time.
- Scheduled reviewer spawn reuses the internal `tower_spawn` handler and the
  configured reviewer placement. Missing live owner defers the intent; other
  activation/route/preset refusals are recorded as reviewer holds/attention,
  never bypassed.

## Upgrade notes

No migration command or schema-version change is required. Existing states load
and read as plan revision 0/idle; the first plan or edit initializes the slices.
Remove stale model scripts that called removed wait/poll tools: read with
`mission.planDag`/`mission.schedulerStatus`, edit with `mission.hotEdit`, and
resolve plan review with `mission.revisePlan`. The scheduler is enabled by
default; set `scheduler.enabled: false` to retain purely manual advancement, and
leave `scheduler.autoMerge: false` unless automatic gate-approved merges are
wanted. `plan.autoReview.enabled` remains off by default. To enable it, the
profile must (1) register the built-in read-only `tower-reviewer` preset and
(2) define a `spawn.models` alias for the reviewer whose provider/model differs
from the live planner route, then set `plan.autoReview.reviewerModel` to that
alias; empty/`inherit` no longer falls back to `spawn.defaults.reviewer`.
