# ADR 0037: Safe parallelism and landing protocol

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #431

> Accepted by the Tower owner on 2027-01-02. The concurrency, scope and merge
> primitives referenced here exist in 3.0.0-rc.6; the protocol below is the
> binding policy for using them. Nothing new is implemented by this record.

## Context

Tower 3.0.0-rc.6 already runs per-repo `spawn.maxLiveWorkers` (default 4),
conservative scope-overlap checks, one merge intent with a git mutex, and a
per-mission merge gate. It has no per-type/directory/risk lanes. The rc.4 wave
chained 10 missions into one dependency chain and paid in wall-clock time; the
#470 fix serialized Tower's own automatic writers.

## Decision

- **Parallel**: independent DAG nodes whose dependencies are satisfied and whose
  declared write scopes do not overlap (each in its own worktree); workers and
  reviewers of different missions; survey/read-only missions; work in different
  repositories; a read-only plan review alongside workers.
- **Serial per repository**: landing/merge (one merge intent and git mutex),
  rebase and landed reconciliation, shared git mutations, state commits,
  teardown/cleanup removal, and automatic writers (scheduler drain, watchdog,
  cleanup). One attempt per mission at a time; rework is serial.
- **Per-mission gate, no batch merge**: land one mission at a time with a clean
  + `merge` verdict on its exact tip and all gates green. After a landing,
  recheck the base freshness of other completed nodes; stale-base or conflicts
  follow #427 (hold → rebase → new review; a HEAD change invalidates the old
  clean verdict). PR mode lands one PR per mission; never review several
  missions' diffs as one.
- **Scope**: only the declared write scope is used for overlap. Read-only shared
  docs/types do not serialize; scopes should be narrow (file/directory), not
  repo-wide `**`. A shared write target (generated files, CHANGELOG, lockfile,
  shared types) belongs to one dedicated node/integration mission or a real
  dependency, not to unrelated nodes. Dependencies are for real order/data
  dependencies; independent nodes are not chained for safety. Conservative
  matcher approximations remain; false conflicts are resolved by narrowing
  scope, not by disabling overlap checks.
- **Failure isolation**: a node's failure/pause/hold/reviewer death affects that
  node and its downstream only; independent nodes continue. Only an explicit
  owner pause stops automatic advancement. Cancelling/fencing an attempt does
  not affect independent attempts; cleanup/teardown only touches safely
  terminal records with evidence and never a live/unknown worktree. A post-merge
  base-branch verification failure pauses further landing and creates a repair
  mission; no automatic rollback.
- **Policy and evidence**: no static per-type/directory/risk lanes; the default
  is independent DAG parallelism under `maxLiveWorkers` + write-scope
  serialization + real dependencies + one landing lane. Parallel benefit is
  judged from #428 metrics (background active coverage, average concurrency,
  wall-clock, rework rounds, cost) and landing-contention diagnostics
  (stale-base/conflict/wait); no static wall-clock percentage threshold. If
  rework, conflicts or merge waits rise, the owner decides to narrow scopes, add
  real dependencies or lower concurrency; there is no automatic throttling.
- Rework is serial per mission and counts against that mission's attempt limit;
  an escalation in one mission does not block others.

## Consequences

- Parallelism depends on the quality of the DAG and scopes; no per-file lock.
- Cross-repo automatic-writer single-flighting remains a runtime limitation,
  not a correctness requirement.
- Stale-base after another landing is a normal event with a defined recovery
  path, not a bypass.

## Rejected alternatives

- **Batch merge or one review over several missions** — breaks per-mission
  evidence and tip binding.
- **Per-file locks or exemptions for docs/types** — not needed; declared scope
  is the fence.
- **Chaining independent nodes "for safety"** — the rc.4 wave shows the cost;
  real dependencies only.
- **Automatic rollback of a landed merge** — repair mission instead.
- **Static wall-clock/concurrency thresholds** — metrics inform a human
  decision.
