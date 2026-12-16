# ADR 0018: An autonomous mission-DAG scheduler with live hot editing

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-11-30); proposed by the Tower lead
- Ref: #263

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
