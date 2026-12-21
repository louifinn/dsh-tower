# Autonomous mission-DAG scheduler and plan auto-review

Status: implemented in 2.16.0 for 3.0.0 (#263, #267, ADR 0018, ADR 0021, ADR 0025,
ADR 0026, ADR 0027). All model-facing operations are `tower_script` resource.verb
methods; there is no dedicated scheduler, plan or review tool and no `tower_wait`
or polling primitive. The engine calls internal Tower services directly and never
goes through `tower_script`.

## Surface

| `tower_script` method | Access / roles | Purpose |
|---|---|---|
| `mission.planDag({ offset?, limit?, includeGraph? })` | read; all roles | Pure bounded read of plan revision, graph `{nodes, edges}`, ready/blocked/running/queue, attempt counts, needs-human queue, holds and plan-review state. Default page 50, max 200 nodes; truncated/total reported. |
| `mission.schedulerStatus({})` | read; all roles | Compact scheduler status without a graph page. |
| `mission.hotEdit({ expectedRevision, operations, note? })` | admin; tower only | One atomic plan-revision transaction with `expectedRevision` CAS. |
| `mission.pauseScheduler({ reason? })` | admin; tower only | Pause automatic advancement; in-flight workers are not killed. |
| `mission.resumeScheduler({ note? })` | admin; tower only | Resume automatic advancement; paused nodes still need a hot-edit resume. |
| `mission.requestPlanReview({ expectedRevision? })` | action; tower only | Arm/request plan auto-review for the current revision when enabled; never overrides a human decision. |
| `mission.revisePlan({ expectedRevision?, edits?, opinion? })` | action; tower only, **human gate** | Collects the human pass / revise / reject decision through Host `userQuestions`; see below. |

Existing gates and manual actions (`agent.spawn`, `mission.merge`, `mission.complete`,
`review.submit`, `mission.accept`, `repo.teardown`) keep their contracts. With the
scheduler enabled they share the same `state.json`, plan revision and gates:
direct calls are explicit manual/override actions. They cannot duplicate a
scheduler spawn because every spawn records the same roster/attempt facts and the
scheduler reconciles them; they cannot bypass a gate.

`tower.plan.revised` and `tower.plan.reviewed` are process-local domain events
(28 events total, docs/reference/events.md). Durable automatic events add
`plan.review.verdict` and `scheduler.attention` (12 typed names from 8 sources).
Plan revisions themselves emit only the domain event: a synchronous tower action
does not send itself a wake notice.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `scheduler.enabled` | `true` | Autonomous advancement through internal services. `false` disables automatic ticks only; the plan state and all direct facade actions remain. |
| `scheduler.autoMerge` | `false` | Opt-in: when every existing merge gate already passes, the scheduler invokes the internal merge use case. Default `false` surfaces a gate-clear completed mission as `merge-awaiting-human`. Never bypasses review, acceptance, blockers, base checks or tests. |
| `scheduler.fallbackIntervalMs` | `30000` | Host-internal bounded fallback timer (1000–3600000 ms). It is not a model-facing wait surface. |
| `plan.autoReview.enabled` | `false` | Enables adversarial plan review. Off means no plan-review behaviour change of any kind. |
| `plan.autoReview.reviewerPreset` | `tower-reviewer` | Fresh read-only child preset for the independent reviewer; never the tower/planner preset. |
| `plan.autoReview.reviewerModel` | `""` | Optional profile `spawn.models` alias (or `inherit`) for the reviewer; resolution failures fail closed to needs-human. |
| `plan.autoReview.maxRounds` | `3` | Total review rounds in one human-guided review loop (1–10). |
| `plan.autoReview.timeoutMs` | `120000` | Timeout for one reviewer round; timeout fails closed to needs-human. |
| `plan.autoReview.onReviewerError` | `needs-human` | The only policy: errors/timeouts/malformed output fail closed. |

Surface baseline: 74 config keys (+4), 22 sections (+2), 3 tools and 12 visible
components unchanged. `scripts/component-surface.json`, `scripts/surface-baseline.json`,
generated references and `scripts/pack-manifest.txt` are updated together.

## Durable state (additive on schema v5)

`state.json` remains the single source of truth. Two optional additive root keys
are validated by `domain/state/schema.js` and `domain/plan/state.js`:

- `plan`: `{ revision, graph: { nodes, edges }, editSeq, reviewSeq, reviews[],
  review, digest, updatedAt }`. Nodes carry `{ id, title, kind, status, deps,
  priority, deferred, paused, addedBy }`; edges are `{ from, to }` for each
  dependency. Bounds: 200 nodes, 1000 edges, 50 retained review records.
- `scheduler`: `{ workflow: { status: idle|active|paused|completed, startedAt,
  pausedAt, pauseReason, campaignRevision }, ready[], blocked[],
  running[], queue[], attempts[], pending[], holds[], needsHuman[],
  attentionKeys[], lastDecision, decisions[], tickSeq, updatedAt }`. Bounds:
  64 queue entries, 200 attempt summaries, 50 needs-human rows, 20 decisions,
  32 merge holds, 100 attention keys.

Legacy states without either key remain valid and read as plan revision 0 with an
idle scheduler; no schema-version bump or migration is needed. A tick never
evaluates a legacy state that has no plan record, so upgrading never
auto-spawns pre-existing manual missions. The first `mission.plan` (or first
hot edit) initializes the plan at revision 1+ and activates the workflow.

`plan.digest` is a deterministic digest of plan-bearing mission fields (title,
kind, scope, task texts, deps, context, references, policy, artifacts,
deferred) — never operational lifecycle status, so spawning/working/merging does
not invalidate a pass. A pass is bound to `{revision, digest}`. Hot edits bump the revision;
a legacy `mission.update` that changes plan-bearing content without bumping the
revision makes the pass stale by digest instead.

## Plan revisions and hot editing

`mission.plan` creates revision 1. Every `mission.hotEdit` and every human
`revise` is one transaction that increments `plan.revision` exactly once and
persists through one state write/revision bump. `expectedRevision` is a
compare-and-set: a mismatch throws/returns `plan-revision-conflict` with
`{expectedRevision, currentRevision}` and writes nothing. Two concurrent edits
serialize on the state lock; the loser observes the conflict.

Operations (1–32 per transaction, applied in order, all-or-nothing):
`add` (fields of a plan entry + optional integer `priority` 0–9, default 1 for
hot-edit additions), `remove`, `rewire` (`deps`), `retitle`, `retask`
(`tasks?`, `context?`, `scope?`), `pause` (`cause?`), `resume`, `defer`
(`deferred: boolean`), `annotate` (`note`). `note?` on the transaction records
the decision-log note in activity.

Refusals are stable `plan-edit-refused` errors whose message and `details`
name the reason and conflicting neighbours/dependants/cycle (`scope-conflict`,
`cycle`, `has-dependants`, `missing-dependency`, `in-progress-immutable`,
`completed-history`, `terminal-immutable`, `node-limit`, `edge-limit`, …).
The caller's state and the revision are unchanged on refusal.

Validated atomically: dependency existence (existing or archived ids), no
self-dependency and acyclicity over the resulting graph, scope ordering
(overlapping open owning-path missions must be ordered by a dependency path,
otherwise refused naming both neighbours), bounds, and the editability matrix:

| Mission state | Allowed |
|---|---|
| `planned`, `paused`, `blocked` | Fully editable: add/remove (if no dependants), rewire, retitle, retask (tasks/context/scope), pause, resume, defer, annotate. Removing names any dependants. |
| `active` (in progress) | Graph-wise immutable. Allowed: annotate; pause/resume as a **scheduling pause** of the node flag only — a live worker is never killed or orphaned and mission status/pauseCause do not change; interrupt remains the explicit separate control. |
| `completed` | History preserved: annotate and append-only tasks (existing task texts must be an unchanged prefix); no rewiring, retitle, scope/context change, pause, resume, defer or removal. |
| `merged`, `abandoned` | Terminal, immutable (even annotate refused). |

Pausing a `planned` node sets status `paused` (`pauseCause` default `user`);
`resume` returns paused nodes to `planned`. A `blocked` node can be resumed only
when its blockers are worker-death (`worker-died`) blockers: blockers clear,
status returns to `planned` for a fresh recorded attempt. Other blockers must be
resolved by their owning flow first. Removing a node refuses and names
dependants.

Plan review invalidation: any hot edit invalidates a previous pass; with
`plan.autoReview.enabled` the new revision starts `pending` at round 1 (or the
next round for a human-driven revise). Without auto-review the review marker is
inert `off`.

## Admission and advancement policy

A node is **ready** when: status `planned`; every dependency is satisfied
(merged, abandoned, or a completed branchless survey); not deferred, paused or
blocked; no scope conflict with an in-flight owning-path mission; plan
auto-review passed for the revision when enabled; workflow active. A pending
spawn intent blocks a duplicate spawn of the same mission.

Budget: `spawn.maxLiveWorkers` (default 4, max 64) shared with spawns; the
scheduler counts live scheduled agents (workers and reviewers, running or
spawning) and live roster workers/reviewers. There is no separate concurrency
knob.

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
artifact acceptance remains a human gate) gets at most one automatic
`spawn-reviewer`; the reviewer is a role `reviewer` child on the mission branch.
Only a clean merge-recommended review advances to the merge gate; findings or
hold verdicts surface `review-findings` and never auto-loop. With review
`optional`/`off` or an allowed exemption the review is not required and the merge
gate is evaluated directly.

An artifact mission waits for explicit human `mission.accept`
(`awaiting-acceptance`). Completed missions are evaluated by the existing merge
gate. When the gate is clear:
- `scheduler.autoMerge: false` (default): blocked `merge-awaiting-human`, one
  `merge-awaiting-human` needs-human row and one `scheduler.attention` notice.
- `scheduler.autoMerge: true`: a `merge` action invokes the internal merge use
  case; a gate refusal records a durable `holds` entry and attention notice,
  never a bypass or retry loop. A refusal can be retried explicitly (manual
  merge, or an annotation/edit that updates the mission, or by clearing state
  through normal flows).

The scheduler does not automatically run `repo.teardown`; terminal worktrees are
removed by the explicit teardown path.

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
runtime only runs a tick while the tower owner agent is live in
`ctx.get('agents')`; cold/absent sessions keep the durable notice and are never
auto-resumed. Ticks are coalesced (`state.running` / `state.again`) and never
poll. Tests drive `tickScheduler(tower, { now })` deterministically.

A tick: locks state → reconciles durable rows against roster/attempt facts →
evaluates the pure engine → records projection, attempts, pending intents and
attention events in one write-ahead state transaction → releases the lock →
executes actions through internal services. Re-running a tick on the same
revision is idempotent: pending intents/running rows and persisted attempt ids
prevent a second spawn.

Crash recovery: a pending spawn intent with no attempt/roster record for 60 s is
reconciled as a crash: a durable `died`/`crash` attempt summary is recorded, a
planned node becomes `paused` with `pauseCause: failure`, one
`scheduler.attention` notice is emitted, and no duplicate spawn or automatic
retry occurs. A tracked worker that dies/interrupts/settles without completing
is reconciled from roster + attempt facts: the attempt closes with the recorded
cause, the mission moves `active → paused` (`pauseCause: failure`), and one
worker-died/interrupted/unfinished attention condition is raised. A reviewer
that dies before a verdict surfaces `reviewer-died` without auto-respawn. A
merge intent past the grace window records a `merge-outcome-unknown` hold. A
manual active mission with no live roster row is surfaced as `active-unowned`
and never duplicated.

Human resume of a paused node (`mission.hotEdit { op: "resume" }`) returns it to
`planned`; the next tick creates a new action/attempt id (attempt count 2+). An
immediate spawn failure records a `failed` attempt, pauses the node (worker) or
surfaces reviewer failure, and never loops. If the Host runtime has no live
owner agent when a spawn action runs, the action is deferred: the intent stays
pending for a later live turn and is not recorded as a failure.

All decision changes and attention conditions append bounded activity entries
(`type: "scheduler"`); plan edits append `type: "plan.edit"`; review rounds
append `type: "plan.review"`. Unchanged idle ticks write nothing.

## Plan auto-review (#267)

Default **off**: with `plan.autoReview.enabled: false`, plans/spawns behave
exactly as before (no pending review, no gate, no review events). The only
addition is an inert `plan.review.status: "off"` marker.

When on, each plan revision gets one reviewer round before its first spawn:
`mission.plan`/`hotEdit`/human revise arm `pending`; a tick/admission never
spawns or merges under a revision without a pass. `runPlanReviewRound` (called
by the Host runtime, or directly in tests) claims `running` durably under lock,
runs one reviewer outside the lock, then commits only if the same
revision/round/claim is still current; a result arriving after a plan edit is
discarded as stale and cannot pass the new revision.

Reviewer independence and safety:
- One fresh child agent through `ctx.subagents.startActivation` with preset
  `plan.autoReview.reviewerPreset` (default `tower-reviewer`, never `tower`),
  optional model alias from `plan.autoReview.reviewerModel`/reviewer default,
  read-only reviewer preset tools, `maxDepth: 1`, structured output schema
  `{verdict: "pass"|"needs-human", findings[], reviseSuggestions[], risks[], questions[]}`.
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
  record stores actual child id, name, preset and model.

Verdict validation: `pass` requires no blocking finding (`blocking: true` or
severity `high`/`critical` invalidates a pass); `needs-human` requires at least
one non-empty revise suggestion. Anything malformed, any runner error, missing
runner, non-independent identity, invalid output or timeout fails closed to a
durable `needs-human` review row with a high-severity blocking finding, an error
`{code, message}` and actionable suggestions — never an automatic pass. Runner
timeout defaults to `plan.autoReview.timeoutMs` (120 s).

Human loop: a `needs-human` (or `exhausted`) review opens one durable human
decision request (`plan.review.humanRequest {id, questionId:
"tower-plan-review", revision, round, openedAt, status, options}`) and emits one
`plan.review.verdict` durable notice/wake. The interactive decision is the
human-gated `mission.revisePlan` method (the Host `userQuestions` dialog; a
detached background prompt is deliberately not opened because Host questions
need a live turn/answerer). The tower may pass proposed `edits` and an optional
`opinion`; the human sees the plan summary, reviewer findings/suggestions,
proposed edits and chooses one of:
- **Pass the plan** — records a human override with an audited `authorizationRef`
  derived from the answered question interaction, `by: "human"`, `passedBy:
  "human"`, `humanOverride` and `humanRequest.status: "answered"`; unblocks.
- **Apply edits and re-review** (offered only when edits were proposed and the
  round limit is not reached) — the human's selection/opinion, not the model's,
  authorizes one atomic hot-edit transaction: new plan revision, round +1,
  previous findings/suggestions and human opinion attached to the next reviewer
  prompt; review re-runs.
- **Reject the plan** — records the human reject decision; the plan stays
  unspawned and surfaces `plan-review-rejected`.

Cancellation, missing selection/service and policy refusal record nothing and
never auto-pass (`approval-declined` / `approval-unavailable`). `revise` without
`edits` is invalid; a revise at `maxRounds` is refused with `plan-review-blocked`
and parks the review as `exhausted` (needs-human), never looping. `maxRounds`
bounds total rounds in a human-guided loop; exhaustion parks the plan as
needs-human; the human may still explicitly pass or reject. Records are bounded
to the latest 50 rows in `plan.reviews[]` with `{id, revision, round, reviewer,
reviewerAgentId?, preset?, model, verdict, findings, suggestions, risks,
questions, at, digest, error?, human?}`. A human pass is attached to the current
round row (`human: {decision, opinion, by, at, authorizationRef?}`).

`mission.requestPlanReview` explicitly arms a pending/stale review (idempotent
while pending/running; no-op when already passed; refuses needs-human/exhausted/
rejected so it never overrides a human decision). When auto-review is enabled the
same revision-bound gate also refuses direct manual `agent.spawn`,
`agent.takeover` and `mission.merge` calls through `tower_script` with
`plan-review-blocked` before any job acceptance or side effect, so a script
cannot bypass the plan gate that the scheduler enforces. `mission.planDag.planReview`
and `mission.schedulerStatus.planReview` expose durable state plus computed
`enabled/status/round/stale/waitingForHuman`. When enabled, `repo.doctor` adds a
read-only `plan-review` row warning on an enabled-but-unreviewed plan, a stale
pass or a needs-human/exhausted/rejected review (absent when off, so default
doctor output is unchanged). The model-facing observability surface is
`mission.planDag`.

## Limits, migration and known boundaries

- The Host live reviewer activation path (`host/scheduler-runtime.js`) uses
  `ctx.subagents.startActivation` with `outputSchema` and requires a live tower
  owner in `ctx.get('agents')`; automated tests cover the runner contract with
  injected runners and the internal services. A live-model reviewer smoke
  remains a release-environment check, not claimed as run here.
- Forge/PR landing (#266) is not implemented. `mission.land`/`mission.forgeStatus`
  remain reserved/unknown.
- Scheduled reviewer spawn reuses the internal `tower_spawn` handler and the
  configured reviewer placement; it requires the normal reviewer prerequisites
  (preset/route) and records refusals as reviewer attention, never bypassing them.
- `mission.update` remains for ordinary lifecycle/task/scope edits. It is not a
  plan hot edit and does not bump `plan.revision`; when auto-review is enabled,
  changes to plan-bearing fields are detected by digest and force a fresh
  bounded review round (fail-closed).
- Auto teardown is not performed; use `repo.teardown` explicitly after merges.

## Upgrade notes

No migration command or schema-version change is required. Existing states load
and read as plan revision 0/idle; the first plan or edit initializes the slices.
Remove any stale model scripts that called removed wait/poll tools: read with
`mission.planDag`/`mission.schedulerStatus`, edit with `mission.hotEdit`, and
resolve plan review with `mission.revisePlan`. The scheduler is enabled by
default; set `scheduler.enabled: false` to retain purely manual advancement, and
leave `scheduler.autoMerge: false` unless automatic gate-approved merges are
wanted. Enable `plan.autoReview.enabled: true` deliberately; it is off by
default.
