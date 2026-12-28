# ADR 0032: Durable attempt ownership, explicit manual takeover and return to the scheduler

- Date: 2026-12-28
- Status: Accepted
- Deciders: Tower owner (accepted 2026-12-28); drafted from wayfinder #434/#440
- Refs: #434, #440, #437, #438; baseline evidence #435; #436 edit boundary

> Accepted by the Tower owner on 2026-12-28. Nothing in this record is implemented
> in Tower 3.0.0-rc.4 (base `e542378`). The states, verbs and records below describe
> the accepted target contract; exact field names, command names and schema version
> are implementation choices recorded in the
> [implementation handoff](../architecture/hot-edit-ownership-handoff.md).

## Context

At 3.0.0-rc.4, plan-node execution has several authorities and none of them is
a durable per-attempt owner (#435 §3.3, §6, §7.2–7.3):

- `mission.status`, `mission.owner` and `ownerGeneration` drive editability,
  completion and review authorisation; the scheduler's `running` and `attempts`
  rows drive automatic advancement.
- `state.attempts` records child-process attempts, but carries no owner/source,
  handoff history, fence or confirmed-stop evidence. `state.turns` and roster
  rows track delivery and presence, not ownership.
- The scheduler only "adopts" a manual-looking live run into a transient
  `scheduler.running` entry with `source:"manual"`; it creates no durable
  manual-owned attempt. Plain `agent.send({wake:true})` opens a turn and marks
  the roster row active but records no state attempt at all (#435 B2).
- `agent.takeover` is roster replacement of a worker proven not running. On a
  live worker it refuses `takeover-refused`; it cannot transfer a running
  scheduled attempt (#435 A3.2).
- Manual spawn/takeover/wake paths do not share the scheduler's process-local
  plan action gate or inspect its pending/running placeholders (#435 B6).
- On reconciliation, an adopted manual run is processed as an ordinary tracked
  run; with the scheduler paused, a woken rework worker can still be paused as
  `worker-settled-unfinished` or `worker-died`, after which completion refuses
  the paused mission and operators reactivate it again (#423, #435 B1/B4).

#437 therefore settles node-level ownership and handoff. #438 supplies the
ordered transition rules for edits, pauses, fences and late results. This
record is the accepted ownership contract; durable storage, recovery and
visibility are in ADR 0033.

## Decision

### 1. Scheduler owns plan nodes by default; attempts carry durable ownership

The scheduler owns every plan node by default. Each execution attempt records
its source and owner. An explicit manual takeover transfers only the affected
node (or nodes); the scheduler continues independent nodes but does not spawn,
review or merge the transferred node until ownership returns (#437 decision 1).

Every attempt has a durable, non-reused identity carrying owner/source, handoff
history and outcome. The scheduler trusts that durable record; Host liveness is
only confirmation. Roster or mission `active` status, activity rows, inspect
summaries or Host presence alone are never proof of ownership or liveness (#437
decision 2, #439 decision 1).

### 2. Only authorised operators acquire, transfer or release

Authorised tower or human operators may acquire, transfer or release ownership,
subject to existing role authorisation (#437 decision 7). Workers and reviewers
can never acquire, transfer or release ownership (#437 decision 6). Each change
records actor and role, the associated call/session/action reference, time, a
bounded operator reason where provided, previous→new owner or state, and
confirmation evidence where required. No personal or secret data is required
beyond operator references.

### 3. One recorded entry path for manual execution

Every Tower call that creates or re-awakens an execution attempt — spawn, wake
of a stopped/ended attempt, warm resume, or takeover — goes through
ownership-aware registration. For a plan node that registration produces a
manual-owned attempt with a new durable attempt id and frozen snapshot (ADR
0031). Plain messaging to an already-running owned attempt does not change its
owner. For plan-bearing missions an unregistered attempt is not created.
Missions without a plan keep legacy manual semantics (#437 decision 6).

Existing manual controls must map onto this single registration path rather
than keep a side door. The mapping and API naming (including how a live
ownership transfer is exposed, how plain wake classifies each node state, and
which legacy paths become refusals with guidance) are unresolved choices listed
in the handoff; they must not be settled by inference from rc.4 docs or FAQ.

### 4. Explicit takeover while the scheduler runs

Manual spawn or takeover of a planned node uses an ownership-aware command and
registers a manual attempt. The node leaves the scheduler queue/holds for that
node only; independent nodes continue. Pending unclaimed scheduler intents for
the taken-over node are superseded atomically by the ownership transaction.
Direct roster or status mutation is not a takeover (#437 decision 3).

If the node already has a live scheduled attempt, takeover transfers that same
attempt (#437 decision 4, #438 record 7):

- The running worker keeps running. There is no stop, fence, cancellation,
  restart or new attempt id.
- Ownership changes from scheduler to the authorised manual operator. The
  transfer action records prior owner, new owner, actor and role, call/session
  reference, time and reason where provided.
- The scheduler immediately stops automatic advancement for that node,
  including its automatic spawn, review and merge steps. Independent nodes are
  unaffected.
- A fresh execution is not part of takeover. It requires a separate explicit
  replace/interrupt that fences the old attempt and starts a new attempt only
  after confirmed termination (§6). Late results from a fenced old attempt
  cannot complete or mutate the node.

### 5. Any non-terminal node; gates never waived

Planned, paused, blocked, active and completed-with-hold nodes may be taken
over for the appropriate role. `merged` and `abandoned` nodes can never be
taken over (#437 decision 5).

Ownership never waives a gate. Review mode, evidence requirements, plan
auto-review, human acceptance/approval and merge gates remain in force: the
operator must satisfy them through the same protocol. A manual-owned node does
not gain a lighter completion or merge path.

### 6. Fence first, cancel second, replace only after confirmed stop

Stopping an in-flight attempt (`interrupt`, `stop` or `replace`) is explicit
and distinct from node/campaign pause (#438 decisions 1, 3, 4):

1. Under the state lock, transition the durable attempt record to `fenced` with
   the authorised actor/action reference, time, reason where provided and
   previous→new ownership/state, and persist the cancellation request intent.
   The fence commit happens before any Host cancellation request.
2. Only after that commit is Host cancellation requested. Once fenced, the
   attempt can never leave `fenced` or commit a completion, review, merge or
   any other node-mutating result, regardless of what the Host cancellation
   callback returns.
3. Fencing is authority revocation, not proof of physical stop. A cancellation
   request, callback return, timeout or scheduler restart alone does not prove
   the old OS process stopped writing the worktree. Until a fresh observation
   confirms the old execution has stopped or can no longer write its workspace,
   the node remains in an observable terminating/draining condition and refuses
   a replacement start; a cancellation timeout or unconfirmed stop keeps it
   there and raises attention.
4. Once confirmed stopped, a fresh attempt may start under a new non-reused
   attempt id and a snapshot of the current plan revision, owned by the actor
   authorised to start it. The old fenced attempt remains immutable history.

A cancellation timeout or unconfirmed stop keeps the node terminating; it never
assumes the process stopped. Moving ownership of the same live attempt by §4
takeover is not a replacement and does not require stopping it.

### 7. Pause is not a stop; pending intents do not survive invalidation

Node or campaign pause gates scheduling only. It never emits cancellation and
never alters a running attempt's snapshot or ownership; an in-flight attempt
continues unchanged and its eventual valid result is persisted. The scheduler
starts no next automatic step for a paused node until resume, then continues
from durable state without re-running the finished attempt (#438 decisions 1,
2, 5). Pending unstarted automatic actions bound to a superseded revision or a
paused gate can never be claimed; resume creates a fresh decision, never a
replay. The full claim/edit/pause ordering is in ADR 0031 §3.

### 8. First terminal write wins; duplicates are no-ops; late results quarantine

Only the attempt recorded as the live owner of the node and not fenced may
submit a terminal outcome (#438 decisions 5, 6):

- The idempotency key is the durable attempt identity. The terminal transition
  is guarded in the state lock. The first accepted terminal write records the
  outcome and schedules at most one follow-up action, in the same durable
  transaction as the node/evidence state it changes.
- A repeat of the same completion, a duplicate reviewer verdict, or any second
  terminal outcome for the same attempt is an idempotent no-op returning the
  existing receipt. It creates no second attempt, activity row or scheduler
  action.
- A conflicting second terminal outcome is rejected rather than overwriting
  the first.
- A completion, failure or review result that arrives after its attempt was
  fenced is appended only to that attempt's immutable history as a
  quarantined/ignored late result. It does not mark the node completed, start a
  review, merge, overwrite a newer attempt, alter ownership or trigger
  scheduler advancement. It stays auditable that the work reported something
  and that the system refused to apply it.

At most one active owning attempt exists per node; at most one terminal
transition is accepted per attempt. Re-execution keeps the node id but always
creates a new attempt id and fresh snapshot; old attempt and review ids are
never reused or rewritten (#438 decision 7).

### 9. Completion returns ownership automatically; failure requires an explicit choice

A manual-owned attempt uses the same completion protocol as a scheduler-owned
attempt (#437 decision 8). When its completion is durably accepted, the same
atomic state transition releases the manual ownership marker so the scheduler
resumes the node's normal review/merge/next path under existing gates. If the
campaign or node is paused at that moment, the ownership return is recorded but
automatic advancement still waits for resume. Completion of a transferred live
attempt follows this same return-to-scheduler path.

Failure, interruption or abandonment never silently requeues a manual-owned
attempt. The operator explicitly chooses one of (#437 decision 8):

- **Return for retry.** Keep the failed attempt in history, release ownership,
  and make the node eligible for the scheduler's normal dependency and gate
  policy to start a fresh attempt. This is an explicit choice, not automatic
  retry.
- **Release without retry.** Release ownership only and leave the node
  paused/blocked for later hotEdit or abandon.

A plain release never implies retry. For a scheduler-owned attempt, confirmed
failure or death keeps the existing fail-closed policy (hold or paused
attention, no silent retry); any automatic rework remains #427's external
policy and is not decided here.

### 10. Unknown liveness retains the durable owner

If a durable ownership record exists but Host liveness is unknown or absent,
the owner record stands. Attention is raised and the scheduler never starts a
duplicate. Only an authorised operator can decide to confirm continuation where
supported, request takeover, return the node for retry, or release it without
retry; each decision appends its audit record (#437 decision 9, #438, #439).
This applies equally to scheduler-owned and manual-owned unfinished attempts:
a scheduler-owned attempt that is gone or unknown is blocked with attention,
never respawned automatically. Persistence across restart follows the durable
record, not roster guesses. The complete recovery table is in ADR 0033.

### 11. No second bypass; manual ownership is isolated to its node

Manual ownership is not a second orchestrator. While a node is manually owned,
operators may use manual controls for pause, scheduler-legal edits and read-only
inspection; those controls do not bypass the editability matrix, gates or claim
rules (#437 decision 1, #438 "keep no second bypass"). The manual attempt is
isolated to its node: the scheduler continues other independent nodes, does not
spawn, review or merge the manual-owned node, and after recorded completion and
ownership return reconciles that durable outcome and continues the downstream
path normally.

All paths that can start, stop or transfer plan-node execution — scheduler
claim, manual spawn/takeover/wake/warm recovery, explicit interrupt and scheduler
pause — must serialise through the same durable ownership authority. The current
process-local action gate and roster prechecks alone are not that authority
(#435 B6); manual controls must not remain outside it.

### 12. Unresolved by this record

#437/#438/#439 do not settle: whether manual-owned/taken-over attempts consume
scheduler worker budget or queue capacity (for example whether takeover frees a
slot for independent nodes); command names and whether `agent.takeover` is
widened or a separate explicit ownership command is added; how direct status
updates on plan nodes and legacy active-unowned records map; or the exact
migration mechanism. These are listed as decision-needed or implementation
choices in the handoff; this record does not invent policy for them.

## Consequences

- An attempt's owner and handoff history are authoritative facts, independent of
  roster churn, activity loss or Host catalog gaps. Unknown liveness preserves
  ownership instead of triggering duplicate work.
- Operators can take over a live scheduled worker without killing it or losing
  its context. The scheduler continues independent nodes and stops touching the
  transferred node until the attempt completes or an explicit choice returns it.
- Stopping is deliberate and ordered: no cancellation is requested before the
  fence is durable, and no replacement starts on a timeout or callback alone.
  Old processes may linger in terminating/draining state with attention until
  a fresh observation proves they stopped.
- Late or duplicate reports cannot double-run workers, reviewers, merges or
  activity; fenced results remain visible as quarantined history.
- Failure no longer silently requeues manual work; an explicit return-for-retry
  is required. Plain release leaves the node halted.
- Existing manual controls change semantics for plan-bearing missions: plain
  wake and warm resume must register a manual-owned attempt instead of opening
  an untracked turn or unowned child attempt. Non-plan missions keep legacy
  manual behavior. Public command naming and some legacy/status mappings remain
  open decisions (see handoff).
- Baseline 3.0.0-rc.4 `agent.takeover` refuses a live worker and replaces a
  stopped roster row; that is not the target live transfer. `scheduler.running`
  manual adoption is not durable ownership. None of the target states, actions
  or guards in this record exists at the base.

## Rejected alternatives

- **Treat roster, mission `active` status or Host presence as ownership** —
  those are observations or projections that can lag, disappear or be edited;
  #437/#439 make the durable attempt the authority and Host liveness only
  confirmation.
- **Make takeover stop and respawn the worker** — would interrupt live context
  and create a new attempt where the operator only wanted control of the same
  running attempt. Live transfer keeps the same attempt; replacement is a
  separate fenced operation.
- **Let takeover or plain messaging silently start extra attempts** — takeover
  of a live attempt is not a replacement; a plain message to a running owned
  attempt leaves ownership unchanged. Any new/re-awakened execution goes
  through one registered manual-owned entry path.
- **Widen direct roster/status mutation into a takeover** — bypasses atomic
  pending-intent supersession, audit and authorisation. Direct mutation is not a
  takeover.
- **Cancel first and mark the attempt fenced when the callback returns** —
  leaves a window where a live attempt can commit after the operator asked to
  stop it. Fence is persisted first.
- **Replace on a cancellation timeout or restart** — timeout is not proof the
  old OS process stopped writing. Replacement waits for confirmed stop;
  otherwise the node stays terminating with attention.
- **Auto-retry failed or interrupted manual work, or let plain release retry** —
  removes operator choice and can duplicate work. Failure requires explicit
  return-for-retry or release-without-retry.
- **Assume unknown liveness means death and spawn again** — risks duplicate
  workers on one node. The durable owner stands, attention is raised, and only
  an authorised operator resolves it.
- **Let ownership waive review/evidence/human gates or create a second manual
  orchestrator** — ownership only says who advances the node's execution;
  every existing gate and protocol still applies.
- **Require workers or allow self-transfer** — workers and reviewers cannot
  acquire or transfer ownership; only authorised tower/human operators can.
- **Fabricate missing owners for legacy or active-unowned records** — legacy
  records stay labelled legacy/unknown-provenance; no synthetic owner or
  attempt is invented (ADR 0033).
