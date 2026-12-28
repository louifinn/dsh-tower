# ADR 0033: Durable attempt history, fail-closed recovery and role-separated audit visibility

- Date: 2026-12-28
- Status: Accepted
- Deciders: Tower owner (accepted 2026-12-28); drafted from wayfinder #434/#440
- Refs: #434, #440, #439, #436, #438; baseline evidence #435

> Accepted by the Tower owner on 2026-12-28. Nothing in this record is implemented
> in Tower 3.0.0-rc.4 (base `e542378`). Field names, schema version and storage layout are
> implementation choices recorded in the
> [implementation handoff](../architecture/hot-edit-ownership-handoff.md); the
> evidence model and visibility rules here are the accepted binding contract.

## Context

Tower 3.0.0-rc.4 keeps one `state.json` and an activity log, but the records
that look like execution history are separate, bounded operational ledgers
(#435 §6, §7, §8):

- `state.plan` holds only the current revision pointer, derived graph, current
  review marker and bounded `plan.reviews[]`; it has no revision log, frozen
  per-attempt input, actor/reason history or archived plan-cycle copy.
- `state.attempts` (child processes, cap 500, ended rows pruned), `state.turns`
  (cap 500, closed rows evicted), `scheduler.attempts` (cap 200, action
  summaries, no merge entries) and `scheduler.pending/running` are four
  different stores. None records a durable owner/source, handoff history,
  digest, fence, cancellation confirmation or confirmed-stop evidence.
- `scheduler.running` manual rows are derived adoption observations;
  `mission.owner`/`ownerGeneration` is authorisation provenance; roster rows
  and agent presence are time-limited observations. None is a per-attempt
  ownership ledger.
- `activity.jsonl`, inspect summaries and doctor rows are derived or
  best-effort display. Doctor currently has no ownership-chain or discrepancy
  view; workers/reviewers read bounded plan and status projections with no
  role separation for ownership narratives.

#436 and #438 require immutable revision and attempt history and quarantine of
late fenced results. #437 requires ownership to survive unknown liveness. #439
fixes the durable evidence model, recovery decisions, legacy treatment, audit
visibility and redaction. This record is that accepted contract.

## Decision

### 1. One authoritative store; atomic transitions

Durable Tower state — and its archive copy when a plan cycle closes — is the
sole authority for plan revisions, attempts, ownership, fencing and accepted
outcomes (#439 decisions 1, 3). Plan revisions, node state, the per-node
attempt ledger and ownership/fence transitions live in that durable state.
Each ownership change, attempt transition, fence or terminal result is committed
atomically under the existing state lock, in the same durable transaction as
the node status it changes.

`activity.jsonl`, roster and agent-presence fields, inspect views, doctor rows,
percentages and counters are derived or best-effort display. If a derived signal
disagrees with authoritative state, the durable ledger wins. Doctor flags the
discrepancy; nothing rewrites ownership or fencing from activity, roster or
presence, and mismatch diagnostics never auto-repair state.

Host side effects cannot share the state transaction. Action requests are made
durable before the Host call; a call outcome that is not known is recorded as
explicit `unknown` / reconciliation-needed, never rewritten to success or
failure, until fresh evidence or an authorised operator decision resolves it
(#439 decision 4).

### 2. Minimum immutable attempt record and complete plan history

Every attempt receives a durable, non-reused `attemptId` linked to its mission
and plan node. The authoritative attempt record persists at least (#439
decision 2, #436 decisions 3–6, #438 decisions 3–8):

- the frozen `planRevision` and plan-bearing input digest consumed at start,
  plus an immutable reference to (or inline copy of) the frozen input snapshot
  needed for replay and comparison;
- role (worker, reviewer, etc.), owner/source (`scheduler` or the manual
  operator identity) and the complete ownership history;
- start time, terminal outcome and terminal time when known, and the Host or
  runtime references needed to reconcile the execution (for example
  agent/session/job/run/call identifiers);
- every acquire, transfer/takeover, fence, confirmed-stop observation, release,
  return-for-retry, release-without-retry and terminal transition as an ordered
  action record carrying actor and role, time, associated call/session/action
  reference, bounded operator reason when provided, previous→new owner or
  state, and confirmation evidence when required;
- the fence and cancellation-request evidence, accepted terminal receipt /
  outcome, and evidence links binding reviews and merge results to the tuple
  `(planRevision, inputDigest, attemptId, reviewed commit)`.

Missing information is stored as explicit `unknown`; it is never inferred from
transcripts, roster readability or guesses. The current node owner and current
attempt pointer may be projected from these records, but the atomic durable
snapshot must be internally consistent. An attempt record is immutable after
its accepted terminal write, except for appending a quarantined late-result
record (ADR 0032 §8).

Plan history is equally authoritative: every accepted hotEdit appends exactly
one immutable revision record (new revision, previous revision, operations,
actor/role, time, reason where provided, resulting plan digest) with enough
retained content to replay the plan and reconstruct each node's input; refused
edits append nothing (#436 decision 6). Plan-level and per-attempt evidence
records (including plan auto-review verdicts by revision and digest) are kept
immutably for the cycle; bounded current arrays such as `plan.reviews` are
display projections, not the authoritative history. All revisions and every
attempt — including failed, interrupted, fenced and late-result attempts — are
retained and archived with the plan cycle; there is no rolling trim of
authoritative records (#439 decision 6). Display views may paginate.

### 3. Recovery uses durable ownership plus fresh observation

After Tower/DSH restart or an unreadable Host catalog, an unfinished attempt's
durable owner remains what the ledger says (#439 decision 3). A fresh Host
observation may confirm that the same execution is still alive; it never
transfers ownership or creates a new attempt. If liveness cannot be proved, the
node is visibly `owner preserved / liveness unknown` and requires explicit
operator handling. It is not duplicated and not silently retried. Only an
authorised explicit action can confirm continuation where supported, request
takeover, return the node for retry or release it without retry; each appends
its audit record and the observation outcome / last-confirmed time.

A scheduler-owned unfinished attempt follows the same fail-closed rule: a
confirmed-alive observation reconciles the same attempt under the scheduler; a
gone or unknown observation records the observation and raises blocked/attention
for an explicit operator decision instead of spawning again. A derivation from
activity or roster can never justify a transfer, a duplicate spawn or a death.

### 4. Recovery decision table

| Durable / observed state after restart | Result and allowed next step |
|---|---|
| Attempt has terminal outcome | Authoritative terminal history; ignore later liveness or duplicate reports; no new action. |
| Attempt persisted as fenced | Remains fenced forever. A late result is quarantined only. Replacement stays blocked until a fresh observation confirms the old execution stopped or can no longer write. |
| Scheduler-owned active attempt; Host confirms the same execution alive | Reconcile the same attempt under the scheduler; no duplicate spawn; ownership unchanged. |
| Scheduler-owned active attempt; gone or liveness unknown | Record the confirmed observation outcome (or `unknown`); do not auto-retry; raise attention for an explicit operator decision under #437. |
| Manual-owned active attempt; Host confirms the same execution alive | Owner remains manual; the same attempt continues; it is never silently claimed by the scheduler. Completion releases ownership under #437. |
| Manual-owned active attempt; gone or liveness unknown | Owner remains on the durable record as unknown/pending confirmation; no duplicate spawn. Explicit operator return-for-retry, release-without-retry or a new authorised takeover is required. |
| Pending scheduler action with no durable attempt yet | Not an ownership fact. Revalidate planRevision, digest and pause/ownership state before claim; if superseded or stale, discard it and let the scheduler make a fresh decision. Do not treat the missing worker as a death. |
| Legacy unfinished record with no attempt identity | Keep visible as legacy/unknown-provenance; no fabricated owner; no automatic duplicate; require explicit operator confirmation before any transition. |

Crash recovery may be only partially observed (#439 decision 4): an action
request can be durable while the Host call outcome is unknown. The outcome is
recorded as `unknown` / reconciliation-needed, not rewritten to success or
failure. If the Host later proves the process alive, reconcile that same
attempt; otherwise the operator decides. A timeout alone is never proof of stop
or death.

### 5. Legacy records are labelled, never backfilled with invented facts

The new contract applies prospectively to attempts created after it is enabled
(#439 decision 5). Existing rc.4 missions, reviews, pauses, manual actions and
active executions without a ledger remain readable and are labelled `legacy` /
`unknown-provenance`. No synthetic scheduler or manual owner, timestamps,
takeover, attempt or evidence is fabricated for them. Missing metadata reads as
the explicit legacy state; old reviews remain valid history for what they
reviewed (ADR 0031 §5), while they cannot be cited as evidence with a revision
or input digest they never recorded.

Existing fields are not rewritten. New authoritative metadata is additive and
readers default absent records to the explicit legacy state. An unfinished
legacy execution at upgrade is conservatively kept visible and requires explicit
operator confirmation before any transition; it is never auto-duplicated. The
exact migration mechanism, confirmation vocabulary and whether any legacy
state is auto-paused or only surfaced are unresolved handoff choices, not new
policy created here.

### 6. Retention and sensitive-content prohibition

Every revision and every attempt of a plan cycle — including failed,
interrupted, fenced, quarantined and late-result attempts — is retained and
archived with the plan (#439 decision 6). Display views may paginate, but
retention is complete and authoritative records are never trimmed on a rolling
basis.

The attempt and audit ledger stores identifiers, digests, states, timestamps,
actor/role, action references, operator-provided bounded reasons and observation
outcomes only. It must never store credentials, tokens, secrets, raw prompts,
tool output bodies, model messages, full transcripts or chain-of-thought.
Details remain in the existing payload/session/artifact stores under their
existing access controls; the ledger references them by opaque identifier only.
This avoids making the audit store a second leak surface.

### 7. Audit visibility is role-separated

Authorised operator and Tower views, and doctor, can inspect the complete
ownership chain (#439 decision 7):

- which plan revision is current, which immutable attempts belong to a node,
  and the exact revision/input digest each attempt consumed, including frozen
  input/digest for replay;
- who owns the active attempt now, whether it was scheduler- or manually-owned,
  and every transfer, fence, release and terminal transition with actor and
  role, time, reference, bounded reason and confirmation/observation evidence;
- whether a Host observation is fresh, stale, `unknown` or confirmed, the
  last-confirmed time, which items need an operator decision and which explicit
  actions are legal;
- whether a fenced attempt later reported and what quarantined record was
  stored, with clear indication that it did not change node state or evidence;
- whether durable state and derived activity/roster disagree.

Workers and reviewers see only the identity, frozen input/digest and necessary
state of their own attempt. They do not see other actors' identities, reasons
or ownership narratives. Every view returns bounded summaries and opaque
references, never secrets or raw content. Derived activity and doctor output
obey the same redaction and never become a second copy of prohibited content.

### 8. Authority versus derived display

| Class | Contents |
|---|---|
| Authoritative truth | Current plan pointer plus immutable revision log and sufficient replay content; durable attempt ledger with identity, snapshot/digest, owner/source and ownership transitions; fence and confirmed-stop records; terminal outcomes and accepted evidence/node-state transitions; archive copy written when the plan cycle closes |
| Derived / best-effort | `activity.jsonl` rows, roster and agent-presence fields, inspect summaries, doctor percentages, retry counters and human-readable timelines |
| Not collected in the ledger | Secrets and credentials, raw prompts or output bodies, model messages, full transcripts or reasoning, unrelated user data, and any inferred actor or source when no actor was recorded |

Derived rows may lag, be missing after an I/O failure or conflict with durable
state. They may be rebuilt or flagged. They are never used to justify ownership,
fencing, a death determination, a retry or a duplicate spawn, and a doctor
discrepancy is reported for investigation rather than silently repaired from the
derived side.

### 9. Operator surface obligations and unresolved choices

The operator-facing surface must answer all questions in §7 and show quarantined
records and discrepancies distinctly from authoritative node state. Exact
schema field spelling, schema version, storage layout, view shape and UI layout
are not decided here; #439 explicitly leaves them to the #440 handoff and later
implementation approvals. #427 auto-rework policy, #429/#430 dynamic input
steering and #383 completed-plan freeze remain external inputs, not settled by
this record.

## Consequences

- Ownership and accepted outcomes survive restart, unreadable Host catalogs and
  missing activity. Operators see `owner preserved / liveness unknown` instead
  of an automatic retry or a silently lost attempt.
- The system becomes more conservative: gone or unknown liveness blocks with
  attention, replacement waits for confirmed stop, and only explicit operator
  choices release or retry manual work.
- Audit is rich for operators and doctors, and deliberately narrow for the
  workers and reviewers who only need their own attempt identity and frozen
  input. A worker can prove which input it consumed without seeing who else
  acted or why.
- Authoritative history grows for the whole plan cycle and archive; it cannot be
  trimmed like `activity.jsonl` or bounded display arrays. Display pages must
  paginate rather than truncate authority.
- Ledgers contain only metadata, digests and opaque references, so a leak of the
  audit view is not automatically a leak of prompts, transcripts or secrets.
  Negative leak tests are part of the contract.
- Existing rc.4 records stay readable but remain legacy/unknown-provenance; they
  gain no invented history and require explicit operator confirmation before an
  unfinished legacy execution transitions.
- Baseline 3.0.0-rc.4 contains none of the target revision log, per-attempt
  owner/action ledger, fence/confirmed-stop/quarantine storage, explicit
  unknown/legacy classification or role-separated ownership views (#435 §6, §7).
  This record does not claim otherwise and authorises no product change on the
  wayfinder map.

## Rejected alternatives

- **Reconstruct ownership from roster, mission status or activity when the
  durable fact is missing** — derived signals are time-limited observations or
  best-effort rows; guessing an owner fabricates provenance and invites
  duplicates. Missing facts are explicit `unknown`, and legacy stays legacy.
- **Auto-retry or duplicate a scheduler-owned or manual-owned attempt whose
  liveness is unknown** — could run two executors on one node. Durable owner
  stands, the node is visibly blocked/attention, and an operator decides.
- **Treat a cancellation timeout, restart or Host callback as confirmed stop** —
  none proves the OS process can no longer write the worktree. Fenced attempts
  stay fenced and replacement waits for fresh confirming observation.
- **Backfill rc.4 records with synthetic attempts, owners or timestamps** —
  would rewrite existing fields with invented history. The contract is
  prospective; old records carry `legacy` / `unknown-provenance`.
- **Keep only bounded rolling attempt/revision logs or trim closed cycles' rows** —
  destroys audit and replay evidence. Authoritative records are complete for
  the cycle and archived; only display views paginate.
- **Store raw prompts, outputs, transcripts, reasoning or secrets in the audit
  ledger** — turns the audit store into a second leak surface and duplicates
  data already governed by payload/session/artifact access. Only bounded
  metadata and opaque identifiers belong in the ledger.
- **One undifferentiated ownership view for every role** — would expose other
  actors' identities, reasons and ownership narratives to workers/reviewers.
  Visibility is role-separated; workers see only their own attempt.
- **Auto-repair durable ownership from derived doctor/activity output** — would
  make projections authoritative and could erase the real ledger. Doctor flags
  discrepancies; the durable record wins until an authorised action changes it.
- **Record an unknown Host outcome as success or failure** — a crash after a
  durable request may leave the call partially observed. It stays explicit
  `unknown` / reconciliation-needed until evidence proves liveness or an
  operator decides.
