# ADR 0031: Hot-edit revisions create future work and attempts consume frozen snapshots

- Date: 2026-12-28
- Status: Accepted
- Deciders: Tower owner (accepted 2026-12-28); drafted from wayfinder #434/#440
- Refs: #434, #440, #436, #438; baseline evidence #435; external boundaries #383, #427

> Accepted by the Tower owner on 2026-12-28. Nothing in this record is implemented
> in Tower 3.0.0-rc.4 (base `e542378`). "The plan" or "the system" below describes
> the accepted target contract, not shipped behavior.

## Context

Tower 3.0.0-rc.4 already hot-edits a plan atomically: a successful
`mission.hotEdit` validates the operations, bumps `plan.revision` once under
`expectedRevision` compare-and-swap, and writes one state transaction; refused
edits write nothing (#435 §3.1). But the current plan is a pointer, a derived
graph and a current review marker, not an immutable history. Editing a mission
mutates the mission record in place, attempts carry no frozen plan revision or
input digest, and the only review arrays are bounded, latest-wins displays
(#435 §6, §7.1, §7.3). The plan auto-review pass is tied to the current revision
and a later edit makes it stale (#435 A1.11); old verdicts are not retained as
evidence for the exact work they examined.

That model answers "what is the plan now?" but not "what work was authorised
when this attempt started, and what did its evidence actually cover?". The
#423 report shows the seam in practice: after a paused campaign, operators
woke workers for rework and the resulting mission churn conflicted with both
completion and editability (#435 §2, B1, B4).

The owner adopted the time-domain model from Emergi's PHILOSOPHY.txt (#436):
modifying the past negates completed work, modifying the present interrupts
live context, and modifying the future is supply. #436 settles plan revisions,
node mutability, pause/resume and evidence binding. #438 settles how pending
actions, in-flight attempts, quarantine and idempotent terminal writes behave
when edits and gates race. This record records those decisions as one accepted
contract; #437/#439 ownership and durable history build on it in ADRs 0032 and
0033 and in the [implementation handoff](../architecture/hot-edit-ownership-handoff.md).

## Decision

### 1. Time-domain principle

Human input is future supply. Hot editing applies only to not-yet-started future
work. Current attempts keep running under the input frozen at their start; past
attempts, reviews and records are immutable history and are never retroactively
invalidated. Cross-module references and dependencies must be explicit: a past
module may not depend on a future module, so dependency direction also sets the
direction in which a future change may propagate (#436).

A revision never invalidates history. It creates a new plan version under which
future attempts run. The unit of evidence is the immutable attempt snapshot, not
the mutable plan node.

### 2. Editable matrix and compare-and-swap

A hot edit is one transaction guarded by `expectedRevision` against the current
plan revision. Under existing tower/admin authorisation, the matrix is (#436
decision 1, #438):

| Mission state | Permitted edits | Everything else |
|---|---|---|
| `planned`, `paused`, `blocked` | Structural and content edits as today: `add`, `remove`, `rewire`, `retitle`, `retask`, `pause`, `resume`, `defer`, `annotate` | Refused; no change and no revision |
| `active` | Only `annotate` and the scheduling-gate `pause` / `resume` operations | Content or structural edits refused `in-progress-immutable`; to change a running node, explicitly stop/interrupt it or wait until it is no longer active |
| `completed` | `annotate` and append-only task additions; `resume` only to release an existing hold | No retask, scope/context rewrite, dependency change, deletion or implicit restart |
| `merged`, `abandoned` | None | Terminal and immutable |

A refused edit, including a stale `expectedRevision` (`plan-revision-conflict`)
or any refusal `plan-edit-refused`, changes nothing, creates no revision and
leaves no revision-log entry. A plan edit never rewrites a running attempt's
prompt, task, briefing or review object. The next attempt may use the new
definition only after the old attempt has stopped or ceased to be active.

On `completed`, already-recorded task items are preserved: append adds a record,
it does not rewrite past tasks. Whether completed plans are frozen for a new
plan cycle remains #383's external decision and is not reopened here.

### 3. Pause and resume are only a scheduling gate

Node or campaign `pause` prevents automatic scheduling advance for that node. It
does not stop, interrupt, fence or reclaim a live worker or reviewer. An
in-flight attempt keeps running under its frozen input and may report normally
(#436 decision 2, #438 decision 1).

If an attempt has already started, a pause lets it reach a terminal outcome and
persists that outcome and its evidence on the attempt and node's durable record.
The scheduler starts no next automatic step for that node while paused. On
resume it re-evaluates the current plan revision and durable node/attempt state
and continues from the recorded state (for example it may start the required
review); it never re-runs a worker that already completed merely because that
completion occurred while paused. Actual termination is a separate, explicit
stop/interrupt action (ADR 0032).

Pending automatic actions that have not started do not survive a pause or an
edit. A pending action is bound to `planRevision` plus input digest and is
revalidated under the state lock at claim time (#438 decision 2). A successful
hotEdit supersedes unclaimed intents from the old revision; they can never be
claimed. A pause prevents previously scheduled but unstarted automatic actions
from firing. Resume creates a fresh scheduling decision from current durable
state; it does not replay the old action. The ordered edit/claim race is:

- If a claim commits first under the state lock, the node becomes active and a
  later content edit is refused `in-progress-immutable`; the attempt continues
  under its snapshot.
- If the edit commits first, the old claim fails revision/digest validation with
  an audit record and no runtime side effect; no old-revision worker starts.

There is no ordering in which an old-revision automatic action starts after the
revision or gate that replaced it.

### 4. Every attempt snapshots its plan input at start

Every execution attempt freezes at start its `planRevision` and a digest of the
plan-bearing input for that node (#436 decision 3, #438 decision 7, #439
decision 2). Its briefing, task list, context and review object are those of
that snapshot. The snapshot also retains enough immutable input to replay or
compare what the attempt was given; a digest alone is not sufficient evidence.
The exact digest algorithm, field spelling and whether the snapshot is stored
inline or under an opaque immutable reference are implementation choices for the
handoff, but the following are binding:

- The snapshot is taken at attempt start, before runtime side effects, and is
  never mutated by a later plan edit, pause, resume, takeover or annotation.
- Later revisions cannot alter the briefing, tasks, context or review object of
  an existing attempt.
- A new or re-executed attempt keeps the plan node identity but gets a new,
  non-reused durable `attemptId` and its own frozen `planRevision`, input digest,
  owner and start time. Earlier attempts and their reviews remain immutable
  history keyed by their own attempt id.
- Reusing a plan node never reuses the old attempt, its snapshot or its evidence.

### 5. Evidence is bound to what was actually executed

A completed review remains a true historical verdict for the tuple
`(planRevision, node input digest, attempt, reviewed commit)` it examined. It is
never retroactively marked invalid, and there is no global re-review of
unrelated nodes (#436 decision 4).

A future attempt under a new revision has a new input identity and must earn its
own evidence at every applicable gate; it cannot inherit an older attempt's
clean review. A plan-level auto-review pass is likewise evidence for its own
revision and digest: it remains historical, while the new revision has no pass
yet and must obtain its own pass before its future nodes spawn if plan
auto-review applies. The earlier provisional answer that a new revision
"invalidates old mission reviews" is withdrawn; the requirement is new evidence
for the new input, not erasure of the old verdict (#436 decision 7).

Annotating or appending tasks to a completed node adds to its historical record.
If appended work expands the acceptance scope, that work is future work: it
needs its own attempt and evidence, and the earlier clean review covers only the
earlier snapshot.

### 6. Impact follows the revision boundary and declared dependencies

A revision affects only nodes that have not started when it is committed and are
reachable from the changed nodes along declared dependency edges — their future
dependents (#436 decision 5). Already-running attempts keep their snapshots.
Completed nodes are not retasked by a future change. Removing a future module
removes or invalidates references and dependencies from farther-future modules;
it never edits past records. Editing one node leaves unrelated nodes and all
past attempts and reviews byte-for-byte untouched.

### 7. Revisions are immutable, complete history

Each successful hotEdit appends exactly one immutable revision record to an
append-only log within the plan cycle (#436 decision 6). A record contains the
new revision number, previous revision, the complete operations, actor and role,
time, reason where provided, and the digest of the resulting plan. All revisions
of a plan cycle are retained and archived with the plan; there is no rolling or
silent trimming. The current plan pointer stays authoritative for future
attempts, while old revisions can be replayed and audited to reconstruct exactly
which input governed any attempt.

Later changes are new revisions. Existing revision records are never rewritten.
Refused or failed edits are not logged as revisions and do not consume a
revision number. To make replay exact, the immutable history must include
sufficient plan content (for example a revision-1 baseline plus canonical
operations or per-revision snapshots); an op log whose base content can be
overwritten would not satisfy this requirement. Bounded current-plan review
arrays remain display data, not the authoritative revision or evidence history.

### 8. Completed append and hold release do not start work

On a completed node, the recorded tasks, attempt and review remain frozen.
Append-only tasks and `annotate` are additions to history. `resume` that
releases a hold only lets the scheduler continue the existing pending
review/merge waiting path from the completed state; it never silently starts a
worker for appended tasks, and an earlier clean review never approves expanded
work (#438 decision 8). Any actual re-execution for appended future work needs
an explicitly authorised new attempt and revision with its own evidence.
Whether and when auto-rework may create one is #427's policy, not decided here.

### 9. Fenced and late results do not become evidence

The #438 execution controls complement the snapshot boundary. Only the current
owning, unfenced attempt may submit a terminal outcome; its first accepted
terminal write wins and schedules at most one follow-up action. Duplicates are
no-ops returning the existing receipt; a conflicting second outcome is rejected.
An explicit `interrupt`/`stop`/`replace` fences the attempt in durable state
before any Host cancellation request. Once fenced, an attempt can never commit a
completion, review or merge. A late result from it is appended only as a
quarantined/ignored record on that attempt's immutable history, never as node
state or evidence. Fencing does not prove the OS process stopped: a replacement
attempt may start only after a fresh observation confirms the old execution
stopped or can no longer write its workspace. A live-attempt ownership transfer
under ADR 0032 is not a fence or replacement. Details and recovery are in ADRs
0032/0033.

## Consequences

- Operators can change future supply without disturbing live work or rewriting
  history. Active content edits are refused rather than applied to a running
  attempt; changing it requires first ending or waiting out the attempt.
- Every attempt has a stable input identity that evidence can be tied to. A new
  attempt or revision must earn its own worker/review or plan-review evidence;
  old reviews stay truthful for their own tuple.
- Revision history is append-only and complete for the plan cycle, so replay and
  archive can reconstruct the exact input behind any attempt. Storage grows with
  the cycle and cannot be trimmed like a display log.
- Pause is cheap and non-destructive for live attempts, but operators must use
  the explicit execution controls to end running work. Resume never replays a
  superseded action.
- Pending intents, claims and hot edits are decided in one serialised order.
  Process-local gating alone is not sufficient for that claim; the durable
  revision/digest revalidation under the state lock is the binding mechanism.
- Completed-history edits cannot smuggle new scope under an old clean verdict.
  Auto-rework for appended work remains an open external policy (#427).
- Baseline 3.0.0-rc.4 only partially overlaps this contract (atomic edits,
  status-bound matrix, pending revision binding, stale plan-review marker). It
  lacks the frozen per-attempt snapshot, revision log, new-evidence binding and
  replayable archive described above; see #435 §6 and the handoff.

## Rejected alternatives

- **Mutable node as the unit of evidence** — reading the current plan at
  execution or review time would let a later edit silently change what a
  running or past attempt is judged against, and modifying the present would
  disrupt live context. Rejected in favour of frozen attempt snapshots.
- **Retroactively invalidating old reviews on an edit** — withdrawn by #436
  decision 7. It erases a still-true historical verdict. The chosen rule is that
  the new input needs its own evidence; history stays immutable.
- **Allowing content edits on an active node and letting it pick them up** —
  would rewrite the running attempt's task or context mid-flight. Active content
  edits are refused `in-progress-immutable` until the attempt stops or ends.
- **Treating pause as stop/interrupt/fence** — would interrupt live context
  merely to gate future scheduling. Pause only gates scheduling; termination is
  explicit.
- **Replaying old pending intents on resume** — an action scheduled under a
  superseded revision or before a pause cannot be claimed. Resume re-evaluates
  current state and makes a fresh decision.
- **Global re-review or invalidating unrelated nodes after one edit** — impact
  follows declared dependencies and the not-started boundary; unrelated nodes
  and past evidence stay untouched.
- **New attempt reusing the old attempt id, snapshot or clean verdict** —
  re-execution keeps only the plan node identity; every attempt is new and must
  earn evidence for its own input.
- **Appending tasks or releasing a hold as an implicit worker start** —
  completed history is read-only; appended scope needs an explicit new attempt
  or revision and its own evidence.
- **Bounded/rolling revision log or logging refused edits** — history must be
  complete for the cycle and archived; refused/stale transactions change
  nothing and consume no revision.
