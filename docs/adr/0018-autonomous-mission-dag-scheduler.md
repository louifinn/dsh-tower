# ADR 0018: An autonomous mission-DAG scheduler with live hot editing

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-11-30); proposed by the Tower lead
- Ref: #263, #358

## Context

Planning in Tower is one-shot and the graph is append-only: `tower_plan`
creates missions with dependencies, but the tower must drive every spawn,
review and merge itself. `tower_mission` can change lifecycle, tasks, scope,
`deferred` and `widen`, but cannot edit `deps`, `title` or `kind`, and authored
edges cannot be rewired, removed or inserted. Readiness exists only as a gate
(`tower_inspect` preflight, `tower_merge`'s `deps-unmerged` blocker), not as
something that advances work.

DSH's `workflow` tool is denied by design because it is a second orchestrator
outside Tower's mission protocol. There is no graph revision concept: no plan
diff, no generation, and no event that says "the plan changed, recompute
readiness". A tower with N missions spends model turns on every step, and
inserting an urgent mission or rewiring a dependency means abandoning and
re-planning instead of an atomic edit.

## Decision

Accepted by the Tower owner on 2026-12-16 after reading the complete draft; this record is the decision.

The owner's 2026-11-30 grilling decisions, recorded in #263, with the design
proposal in the same issue, settle the scheduler contract as follows.

1. **Durable scheduler state, written ahead of acting.** `state.json` stays the
   single source of truth. The plan graph and scheduler state are persisted
   before acting: revision, graph `{nodes, edges}`, `ready[]`, `blocked[]`,
   `running[]`, `queue[]`, per-node attempts and the scheduler's last decision.
   The scheduler is a durable state machine, not an in-memory loop.
2. **Plan revisions and hot editing.** Every edit is one transaction that bumps
   the plan revision: `add`, `remove`, `rewire`, `retitle`, `retask`, `pause`,
   `resume`, `defer`. The transaction validates atomically for acyclicity,
   scope overlap, dependency existence and the editability matrix below;
   refuses without changing the revision, naming the conflicting neighbours or
   dependants; emits `tower.plan.revised`; and recomputes readiness at once.
   Edits are CAS-guarded on the current revision so two concurrent edits cannot
   interleave.
3. **Editability matrix.** An `in_progress` mission — one owned by a live
   worker — is immutable graph-wise and may only be interrupted, paused or
   annotated. `planned`, `paused` and `blocked` missions are fully editable.
   `completed` missions keep their history: append notes/tasks only, no
   rewiring and no kind change. `merged` and `abandoned` are terminal and
   immutable. Removing a node with dependants is refused with the dependants
   named. Every mission except an in-progress one may be edited live, effective
   immediately.
4. **Ready set and admission.** A node is ready when every dependency is
   satisfied, it is not deferred/paused/blocked, a worker budget slot is
   available (`spawn.maxLiveWorkers`) and no scope conflict is active. The
   scheduler spawns ready missions in topological order, at most the configured
   concurrency, and never spawns a second worker for a mission (one live worker
   per mission already holds). Concurrency reuses `spawn.maxLiveWorkers`; there
   is no separate scheduler concurrency knob.
5. **Event-driven tick, not polling.** Tick on mission state change, worker
   settlement, plan revision, human action and a bounded fallback timer. Use
   the existing event port and the durable job/wake layer (#259–#262). Every
   tick is idempotent: re-running it on the same revision must not spawn twice.
6. **Owner decisions on autonomy.** The scheduler is **default enabled**: a
   completed plan starts advancing automatically and needs no explicit start
   call. It advances ready missions end to end through spawn → review → merge →
   teardown. Existing gates, review mode, acceptance and blockers still apply; a
   blocked mission pauses its workflow and surfaces the blocker (never silently
   stalls). `review.mode`, `acceptance` and `gates.*` remain explicit human
   gates; an optional `scheduler.autoMerge` may be added later only by reusing
   the existing gate, never by bypassing a blocker.
7. **One active workflow per session.** There is one active scheduler workflow
   per session; starting a new campaign requires finishing or pausing the
   current one. #263 originally equated this with one per repository because
   #274 would allow one main session per repository; #274 is a shelved 3.0
   change and is not assumed by this record — the per-session invariant stands
   on its own until #274 lands.
8. **Dependencies.** The scheduler consumes the durable job/wake layer
   (#259/#260/#262), completion wake (#262) to drive progress, and
   `in_progress` task/mission state (#268). With plan auto-review (#267) on,
   each plan revision is reviewed and must pass before the first spawn of that
   revision.
9. **Crash recovery.** On load, reconcile `running[]` against the roster and
   catalog: a dead worker becomes a death record (see the attempt ledger) and
   the node returns to `paused`/`ready` according to policy; it is never
   silently re-spawned without a new attempt record. A crash between spawn and
   record reconciles to a death/paused state with no duplicate worker.
10. **Observability.** `tower_inspect` gains `view:"plan"` (graph, revision,
    ready/blocked/skipped reasons, queue depth, per-node attempts); `tower_wait`
    can await "ready"/"drained"; the board renders the DAG order; all scheduler
    decisions append to the activity log.
11. **Backpressure and fairness.** A queue-depth cap, priority for human-added
    nodes and starvation protection (a ready node cannot be postponed forever
    by newly added work) are enforced under a documented policy.

### 2026-12-20 boundary amendment (#263 × #358)

The owner's boundary contract cross-posted to #263 and #358 on 2026-12-19
supersedes the model-facing surfaces sketched in items 5, 6 and 10 above:

- **One model-facing entry.** `tower_script` is the sole model-facing entry
  for DAG plan and scheduler operations. The plan graph, revision,
  ready/blocked/running/queue/attempts, needs-human and scheduler status
  reads, and hot-edit/scheduler-control mutations (`add`, `remove`, `rewire`,
  `retitle`, `retask`, `pause`, `resume`, `defer`, etc.), are `resource.verb`
  methods exposed only through `tower_script`; the final method names and
  schemas are settled jointly with #358. No dedicated model-facing plan or
  scheduler tool is added. `tower_mode` and `tower_reload` remain the only
  direct Tower tools. The `tower_inspect` view and `tower_wait` conditions
  named in items 5, 6 and 10 do not survive as model-facing surface.
- **One internal execution seam.** The scheduler engine calls internal Tower
  domain operations, the durable job layer and event/wake services directly
  and never invokes `tower_script`. `tower_script` reaches the same command
  layer and cannot bypass scheduler ownership checks, CAS/revision
  validation, ACL or gates. There is one orchestration owner and no
  recursive model-script orchestration.
- **Events wake; scripts do not poll.** Scheduler progress, blocked or
  needs-human conditions and completion wake the model through the durable
  job/wake/notice path (#357). The model uses `tower_script` to read
  authoritative state and, when needed, hot-edit; `tower_script` does not
  wait, sleep or poll.
- **One execution authority.** With the scheduler default-enabled, automatic
  advancement (`spawn` → `review` → `merge` → `teardown`) belongs to the
  scheduler. Any direct action exposed through `tower_script` (for example
  `agent.spawn`, `mission.merge`) is reconciled as an explicit manual or
  override path under the same revision/CAS and ACL rules, so a script
  cannot race the scheduler, duplicate work or bypass a gate. Final rules
  are settled in the shared #263/#358 design before implementation.
- **Shared state and gates.** Both sides use the same `state.json` plan
  graph/revision and scheduler state as the single source of truth; #263's
  review/acceptance/merge/human gates and #358's `resource.verb` ACL, stable
  error contract and async rules apply unchanged. Plan edits and scheduler
  controls follow #263's tower-only ACL and atomic base-revision validation.
- **Coupled landing and acceptance.** #358 cannot be accepted without #263's
  plan/scheduler reads, edits and events, and #263 cannot be completed
  without its model-facing methods under the #358 facade. Development may be
  staged, but ADR updates, review and final acceptance are joint; neither
  lands or closes as an unrelated standalone feature. Tests must cover
  CAS/editability, single execution authority, no-polling wakeups, role ACL,
  gates and internal-vs-model separation.

## Consequences

- The plan becomes a versioned graph with a revision, diffable edits and
  durable scheduler decisions in `state.json`; schema/semantics and types grow
  the graph, queue and attempt records, with migration rules and bounded sizes.
- Planning and editing calls must run through the revision-checked transaction,
  not by editing task lists in place; existing plan validation and dependency
  checks are folded into it.
- With default-enabled scheduling, a tower can no longer rely on "nothing
  spawns until I call tower_spawn"; gates and blockers must be accurate or work
  starts incorrectly. Turning the behaviour off is a deliberate config/owner
  choice recorded in the implementation.
- New config keys and a new `tower_inspect` view/tool input surface (and
  possibly `tower_wait` conditions) carry the usual surface-baseline, generated
  docs, CHANGELOG and component-surface obligations.
- Tests must cover DAG invariants, idempotent ticks, concurrent edit CAS,
  starvation and budget admission as property tests in addition to the
  acceptance scenarios in #263; a 3-node DAG advances without model turns, M2
  is never edited or respawned while in progress, and a cyclic or
  scope-conflicting edit is refused atomically.

## Rejected alternatives

- **Use DSH `workflow` for scheduling.** Denied by design: it is a second
  orchestrator outside the mission protocol and cannot record work in Tower
  state.
- **Keep manual spawning.** Status quo: does not scale and cannot express live
  replanning; turns and token cost grow with mission count.
- **An external CI script or similar tool calling Tower tools.** No state
  ownership, no audit, no merge gate — a second scheduler with no
  reconciliation.
- **An in-memory scheduler loop.** Loses write-ahead durability and crash
  recovery; the state machine must survive restarts.
- **Append-only plans with abandon-and-replan as the only editing path.**
  Cannot insert or rewire edges atomically and forces re-creation of work that
  is still valid.
- **Let the scheduler bypass gates or auto-merge by default.** Rejected: human
  gates stay explicit and dependencies/review/acceptance remain hard
  preconditions; any later auto-merge must reuse the existing gate.

## Implementation evidence (2026-12-21): M326 (#263, #267 × #358)

Decisions above are unchanged; this note records how they were realized.

- **Shared contract and one authority.** `domain/plan/state.js` owns the additive
  optional v5 root slices `state.plan` (`revision`, `graph {nodes,edges}`,
  `reviews[]`, `review`, `digest`, bounded 200 nodes / 1000 edges / 50 reviews) and
  `state.scheduler` (`workflow`, `ready`, `blocked`, `running`, `queue`,
  `attempts`, `pending`, `holds`, `needsHuman`, `attentionKeys`, `lastDecision`,
  `decisions`; bounded 64 queue / 200 attempt summaries / 50 needs-human / 20
  decisions / 200 holds (one most-recent per node) / 100 attention keys / 200
  running rows / 264 pending intents; shapes and bounds are validated on load
  and write). Legacy states omit both and
  read as revision 0 / idle; a tick never evaluates a legacy state with no plan
  record. `domain/plan/edit.js` is the single atomic hot-edit transaction with
  `expectedRevision` CAS and the editability matrix (in-progress immutable
  graph-wise; completed append-only notes/tasks — plus explicit `resume` only
  when a durable scheduler hold exists, releasing that hold without changing
  completed status/history; merged/abandoned terminal). A removed mission's id
  leaves the live dependency allowance in the same transaction, so later
  operations cannot depend on it; archived terminal ids remain allowed.
  Operations are `add`, `remove`, `rewire`, `retitle`, `retask`, `pause`,
  `resume`, `defer`, plus `annotate` and integer `priority` (hot additions default
  1) for the matrix's annotation/permission and backpressure requirements.
  Pausing an in-progress mission only sets its scheduling-pause flag and never
  kills the worker. `app/plan-control.js` owns the lock/commit/activity and emits
  `tower.plan.revised`; `app/scheduler.js`, `domain/plan/scheduler.js` and
  `domain/plan/reconcile.js` are the engine. It calls internal services through
  `host/scheduler-runtime.js` and never invokes `tower_script`.
- **Model-facing surface.** Exactly `mission.planDag`, `mission.hotEdit`,
  `mission.schedulerStatus`, `mission.pauseScheduler`, `mission.resumeScheduler`,
  `mission.requestPlanReview` and human-gated `mission.revisePlan` were added to
  the one `domain/facade/acl.js` matrix; reads are available to all roles, all
  mutations and controls are tower-only. There is no dedicated scheduler tool, no
  `tower_inspect view:"plan"` and no `tower_wait` condition; `mission.planDag` is
  the bounded read (paged graph, bounded lists). `facade/boundary.js` records the
  implemented slot names; forge #266 stays reserved.
- **Ticks, admission and gates.** Ticks are triggered by `writeStateWithClosures`
  (`app/merge-write.js` → Host `onStateCommitted`, coalesced detached timer),
  worker settlement, plan edits, human actions and the unref'd Host fallback timer
  (`scheduler.fallbackIntervalMs`); automatic ticks run only while the tower owner
  is live in `ctx.get('agents')` and cold sessions are notice-only. Admission uses
  `spawn.maxLiveWorkers`, deterministic topological rank, priority, waiting age,
  starvation protection after 3 ticks and a 64-entry queue cap that surfaces
  `queue-full`. Review/acceptance/merge gates remain mandatory; `review.mode`
  required spawns at most one reviewer per completed mission, findings never
  auto-loop, artifacts await `mission.accept`. `scheduler.autoMerge` defaults
  **false** (gate-clear missions surface `merge-awaiting-human`); enabling it calls
  the same internal merge use case only when the existing gate passes and records
  refusals as holds. Teardown is not automatic. No gate bypass exists. The same
  revision-bound plan-review gate runs in the facade dispatcher before direct
  `agent.spawn`/`agent.takeover`/`mission.merge` acceptance whenever plan
  auto-review is enabled, so scripts cannot bypass it; lifecycle status changes
  after a pass do not invalidate the pass (the digest covers plan-bearing
  content, not operational status).
- **Crash recovery, liveness and durable holds (R424).** The Host runtime passes
  one explicit liveness observation from `ctx.get('agents')` (`list()`
  authoritative, `get(id)` fallback; missing/unreadable/unknown fails closed) to
  reconciliation. A pending intent with no record after 60 s or an actual
  durable state attempt settlement (`endedAt`/`cause`, resolved by stored
  `stateAttemptId`, `requestId === actionId`, or matched roster/agent identity)
  produces a death/interrupted/unfinished classification: a durable scheduler
  attempt record, paused worker node (`failure`; deliberate interruption
  `user`), and one attention. A stale `active`/`reserved` roster row is not
  liveness proof: confirmed `absent` settles death; `unknown` shows the run as
  `unverified` (attention once), never as live and never fabricated into death;
  verified `live` restores running. Reviewer spawn failure, death or crash/no
  record writes a durable hold blocking both reviewer respawn and merge until
  an explicit resume/edit of that mission, so later ticks never re-admit it
  with a fresh action id. The fallback timer arms on attach, rearms after every
  firing (including unchanged ticks), stays unref'd and clears on dispose.
  Before any spawn/merge side effect, every admitted action is re-claimed and
  revalidated under the state lock against current plan revision and digest,
  pending status, graph readiness, plan-review gate and new holds; a stale
  action is cancelled `superseded` with no runtime call. The process-local
  repository action gate (`app/plan-action-gate.js`) spans claim + runtime side
  effect + outcome recording and is acquired by in-process plan/scheduler
  mutations, so an edit commits either before the claim or after the side
  effect; the gate is process-local, so a write committed by another process
  while a claimed side effect is already in flight does not cancel it. Only
  the pre-claim window is atomic across writers: the claim's under-lock
  revalidation supersedes every edit committed before the claim, while an
  already-claimed in-flight effect finishes and later edits apply after it.
  Cold-owner
  deferral releases the claim and records `deferredAt` without failure/death,
  and the same unclaimed intent is re-proposed and revalidated on a later live
  tick. (`R424` evidence: `tests/plan-r424-scheduler.test.mjs`,
  `tests/plan-r424-runtime.test.mjs`).
  Human `hotEdit resume` creates a new attempt/action id after release. All
  decision changes append bounded activity.
- **Events.** `tower.plan.revised` and `tower.plan.reviewed` are process-local
  domain events (28 total); automatic notices add only `plan.review.verdict` and
  `scheduler.attention` (12 typed names, 8 sources). Plan revisions emit no
  self-notice, avoiding wake loops. Config adds `scheduler.{enabled=true,
  autoMerge=false,fallbackIntervalMs=30000}` and `plan.autoReview` (4 surface
  keys, 2 sections); four stable error codes were added. Surface baseline,
  component classification, generated references, EN/ZH docs and pack manifest
  were updated. Evidence: `tests/plan-scheduler.test.mjs`,
  `tests/plan-review.test.mjs`, `tests/plan-facade.test.mjs`,
  `tests/property/plan-scheduler.prop.mjs`.
- **Boundaries and accepted scope caveat.** Live reviewer activation is wired through
  `ctx.subagents.startActivation` with an output schema in
  `host/scheduler-runtime.js`; automated tests exercise the reviewer contract
  through injected runners and fake Host registries (a live-model smoke remains
  release verification). The scheduler extends the active campaign when
  `mission.plan` is called while unfinished nodes remain rather than starting a
  parallel campaign. Explicit accepted boundary: automatic teardown is not
  implemented (`repo.teardown` stays an explicit operator step), so decision
  item 6's end-to-end phrase "merge → teardown" is satisfied only through merge
  automation with explicit teardown; `scheduler.autoMerge` defaults false as the
  safe opt-in gate-reuse policy noted in item 6. Forge/PR landing (#266) was not
  part of M326; M327 implemented it (ADR 0020 implementation notes), and the
  scheduler's internal `tower.merge` call routes PR-mode missions through the
  same gated forge use case, never through `tower_script` and never bypassing
  blockers. No automatic retry of reviewer failures exists after R424.

### R425 hardening evidence

`addSchedulerHold` reuses an existing same-kind hold only while it is active
(`hold.at >= mission.updatedAt`) and otherwise replaces it with a fresh
timestamp; all callers (`reviewerHold`, merge-intent hold and
`recordSchedulerActionFailure`) pass the mission's current `updatedAt`. A stale
row left by a legacy `mission.update` therefore cannot make a second same-kind
failure immediately inactive and loop. Running reviewer reconciliation now
derives the tracked attempt state/cause with the worker/pending mapping
(interrupted/cancelled → `cancelled`/`interrupted`; report without verdict →
`died`/`report-without-completion`; else `died`/`crash`) while keeping the
durable `reviewer-died` hold. The process-local action gate caveat and manual
adoption attention cleanup are documented in `docs/reference/scheduler.md` and
covered by `tests/plan-r424-scheduler.test.mjs`.
