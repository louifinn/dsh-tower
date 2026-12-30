# Hot-edit ownership implementation handoff (#434 / #440)

> **Implementation status (2026-12-30, #455 / M374):** The target contracts in
> ADR 0031–0033 are now implemented by tickets #444–#455 on the
> `feat/443-hot-edit-ownership` integration branch. This file is retained as
> the accepted rc.4 design handoff and historical baseline record; its
> "not implemented", proposed-target, future-mission and open-question wording
> below describes the design-time baseline and is not the shipped runtime
> contract. See the [closure handoff and evidence map](hot-edit-ownership-closure.md)
> for the ADR/ticket-to-enforcement/test mapping, adversarial matrix, property
> invariants, mutation proofs and final gate record. Accepted ADR history is
> unchanged.

- Status: Accepted design handoff accompanying the accepted
  [ADR 0031](../adr/0031-hot-edit-revisions-and-attempt-snapshots.md),
  [ADR 0032](../adr/0032-execution-ownership-and-handoff.md) and
  [ADR 0033](../adr/0033-durable-attempt-history-and-recovery.md). Those ADRs
  were accepted by the Tower owner on 2026-12-28; this note is not an ADR and
  changes no product code.
- Baseline: Tower 3.0.0-rc.4 at `e5423780591d850dba07f775de0e2660cbd196a6`.
  **None of the target contracts in ADR 0031–0033 is implemented at this
  baseline.** Statements about "the target" below are design requirements for
  future missions, not descriptions of current code.
- Authority: owner resolutions on #436, #437, #438 and #439 are binding. The
  #435 research baseline is evidence about rc.4 only (its §3 established
  contracts, §4 gaps, §5 bucket C questions, §7 field/visibility inventory and
  §8 do-not-rediscover list); it decides no new rule. #423 is a reproducible-bug
  input. This note does not reopen settled tickets and does not create policy
  where the resolutions are silent.

## 1. Scope, non-goals and prerequisite reading

### Scope

Future implementation missions will make plan revisions, attempt snapshots,
execution ownership, fencing, terminal writes, durable history, recovery,
legacy classification and role-separated audit visibility satisfy ADR 0031–0033
for plan-bearing missions, while preserving non-plan legacy manual semantics
and every existing review, evidence, acceptance and merge gate.

### Non-goals

Unowned: these boundaries are a design agreement for future mission briefs, not
runtime behaviour enforced by a gate. They are out of scope for the
implementation work proposed here:

- Product code, schema, generated docs/types or test changes in this
  documentation package (#440). The only artefacts are the three ADR drafts,
  this handoff, the ADR index rows and the regenerated pack manifest.
- Reopening #436–#439. #435's bucket C items are listed below as unresolved
  assumptions, not silently answered rules.
- Auto-rework policy for appended tasks or failed attempts (#427), dynamic
  input steering (#429/#430) and whether completed plans freeze for a new cycle
  (#383). They remain external inputs that future work must respect.
- A new UI layout, new orchestration model, automatic teardown or a second
  manual scheduler. Manual ownership is isolated to its node and never waives
  gates.
- Migration that invents facts for rc.4 records. Legacy records stay labelled
  `legacy` / `unknown-provenance`; the exact migration mechanism is an open
  implementation choice.

### Prerequisite reading and authority order

1. Owner resolutions on #436 (time-domain model, edits, frozen snapshots and
   evidence), #437 (ownership, takeover, return to scheduler), #438 (pause,
   pending actions, fences, replacement, quarantine and terminal idempotency)
   and #439 (durable authority, minimum attempt record, recovery table, legacy,
   retention and visibility).
2. The accepted [ADR 0031](../adr/0031-hot-edit-revisions-and-attempt-snapshots.md),
   [ADR 0032](../adr/0032-execution-ownership-and-handoff.md) and
   [ADR 0033](../adr/0033-durable-attempt-history-and-recovery.md), then this
   handoff.
3. Context and established rc.4 contracts: [ADR 0018](../adr/0018-autonomous-mission-dag-scheduler.md),
   [ADR 0021](../adr/0021-plan-auto-review.md), [ADR 0025](../adr/0025-automatic-events-replace-wait-surfaces.md),
   the [scheduler reference](../reference/scheduler.md) and the
   [doctor reference](../reference/doctor.md).
4. The #435 research note attached to #435 (not part of this branch):
   established-contract evidence, gaps B1–B8, bucket C and §7/§8. Do not
   rediscover the codebase; ground new work against the existing paths there.

Where this handoff proposes field names, enum spellings, command names, storage
layout, schema version, test file names or staging order, it is making a
proposal that future owner/architecture acceptance must confirm; it is not
asserting a ticket decision. Items marked **decision-needed** require an owner
answer; items marked **implementation choice** may be settled by implementers
only if the stated invariants are met.

## 2. Requirement traceability

Every major target requirement is tied to its binding owner ticket. #435 is
baseline evidence only and is deliberately not a binding source in this table.

| Area | Major requirement | Binding source | Recorded in |
|---|---|---|---|
| Time domain | Editing is future supply; past history read-only; explicit dependency direction limits propagation | #436 governing model | ADR 0031 §1, §6 |
| Revisions | `expectedRevision` CAS and state-based editable matrix; refusals create no revision or log entry | #436 decision 1 | ADR 0031 §2 |
| Pause/pending | Pause is only a scheduling gate; pending unstarted actions die on pause/edit; claim revalidates revision and digest under the state lock; resume makes a fresh decision | #436 decision 2; #438 decisions 1–2 | ADR 0031 §3; this note §4.4 |
| Snapshots | Every attempt freezes planRevision, node input digest and sufficient frozen input at start; re-execution is a new attempt id and snapshot on the same node | #436 decision 3; #438 decision 7; #439 decision 2 | ADR 0031 §4, §8; ADR 0032 §8 |
| Evidence | Review/evidence bound to the executed tuple; old verdicts remain historical; new attempt/revision must earn its own evidence, including plan auto-review | #436 decisions 4, 7 | ADR 0031 §5 |
| Impact set | Revision affects only not-yet-started nodes reachable through declared dependency edges; unrelated nodes untouched | #436 decision 5 | ADR 0031 §6 |
| Revision history | Each accepted hotEdit appends one complete immutable revision record; replay reconstructs input; all cycle revisions retained and archived; no rolling trim | #436 decision 6; #439 decision 6 | ADR 0031 §7; ADR 0033 §2, §6 |
| Completed nodes | Append/annotate are history additions; hold-release resume continues only existing waiting path and starts no worker; new scope needs new attempt/revision/evidence | #436 decision 1; #438 decision 8 | ADR 0031 §8 |
| Ownership default | Scheduler owns plan nodes by default; attempts record source/owner/handoff; durable attempt authoritative over roster/status/Host; node-level manual isolation | #437 decisions 1–2; #439 decisions 1, 3 | ADR 0032 §1, §11; ADR 0033 §1 |
| Authorisation | Only authorised tower/human operators acquire, transfer or release; workers/reviewers never; audit actor/role/time/call ref/reason/previous→new | #437 decisions 6–7 | ADR 0032 §2 |
| Entry path | Every call that creates or re-awakens an attempt registers a manual-owned attempt for a plan node; plain message to running owner changes nothing; non-plan keeps legacy semantics | #437 decision 6 | ADR 0032 §3; this note §5.1 |
| Takeover | Explicit manual takeover while scheduler runs registers manual attempt, supersedes pending intents for that node only; live scheduled attempt transfers same running attempt without stop/fence; scheduler stops advancing that node | #437 decisions 3–4; #438 record 7 | ADR 0032 §4 |
| Takeover scope/gates | planned/paused/blocked/active/completed-with-hold may be taken over for the appropriate role; merged/abandoned never; gates never waived or bypassed | #437 decision 5 | ADR 0032 §5, §11 |
| Fence/cancel | Explicit interrupt/stop/replace persists fenced state and audit action first, then requests Host cancellation; fenced never commits node/evidence/merge | #438 decision 3 | ADR 0032 §6; this note §4.4 |
| Replacement | Replacement starts only after fresh confirmation old execution stopped or can no longer write; timeout/callback/restart alone keeps terminating/draining with attention | #438 decision 4 | ADR 0032 §6 |
| Late results | Results arriving after fence are quarantined on that attempt only; no node, ownership, evidence, merge or scheduler effect | #438 decision 5 | ADR 0032 §8; ADR 0033 §2 |
| Terminal write | Only current owning unfenced attempt may submit; first state-locked terminal write wins with at most one follow-up; duplicates no-op/receipt; conflicting second outcome rejected | #438 decision 6 | ADR 0032 §8 |
| Completion/failure | Manual completion atomically returns ownership to scheduler; failure/interruption/abandonment requires explicit return-for-retry or release-without-retry; plain release never retries | #437 decision 8 | ADR 0032 §9 |
| Unknown liveness | Durable owner stands on unknown/absent Host liveness; attention raised; no duplicate; only operator resolves; scheduler-owned unknown/gone blocks rather than retries | #437 decision 9; #439 decision 3 | ADR 0032 §10; ADR 0033 §3–4 |
| Durable authority | One durable Tower state + archive copy is sole authority; ownership/fence/terminal transitions atomic with node status under state lock; activity/roster/inspect/doctor derived and never proof; discrepancies flagged, not auto-repaired | #439 decisions 1, 8 | ADR 0033 §1, §8 |
| Attempt record | Minimum immutable attempt fields, ordered ownership/fence/confirmed-stop/release/terminal action records, missing facts explicit `unknown`, terminal immutable except quarantine append | #439 decision 2 | ADR 0033 §2; this note §4.1 |
| Recovery | Recovery decision table for terminal, fenced, scheduler/manual alive or unknown, pending intent and legacy; partial Host observation recorded unknown/reconciliation-needed | #439 decisions 3–4 | ADR 0033 §3–4 |
| Legacy | Prospective only; rc.4 records readable labelled legacy/unknown-provenance; no synthetic attempts/timestamps/owners/evidence; unfinished legacy needs explicit operator confirmation before transition | #439 decision 5 | ADR 0033 §5; this note §6 |
| Retention/redaction | Every revision and attempt retained for cycle and archived; no rolling trim of authority; ledger excludes credentials/secrets/raw prompts/tool output/transcripts/CoT; opaque refs only | #439 decision 6 | ADR 0033 §6 |
| Visibility | Operator/Tower/doctor see full redacted ownership chain and required audit answers; workers/reviewers see only own attempt identity/frozen input/digest/necessary state; derived output equally redacted | #439 decision 7 | ADR 0033 §7, §9; this note §5.2 |
| No second bypass | Manual controls limited to pause, scheduler-legal edits and read-only; manual attempt isolated to its node; scheduler reconciles and continues downstream after completion; all execution paths use one authority | #437 decisions 1, 3; #438 handoff ("keep no second bypass") | ADR 0032 §11; this note §5.1 |

## 3. Baseline at 3.0.0-rc.4 — not implemented

The target is additive work. At base `e542378` (#435 §6–§8):

- `state.plan` is a current pointer, derived graph, current auto-review marker
  and bounded latest `plan.reviews[]`; there is no immutable revision log,
  replayable plan-cycle archive, per-attempt frozen snapshot/digest or evidence
  history bound to `(revision, digest, attempt, reviewed commit)`. HotEdit
  mutates mission records in place and a later edit makes the current plan-review
  marker stale.
- Editability is computed from raw mission `status`; the target distinguishes a
  live attempt's immutability from stale active/unowned or legacy status. Paused
  campaign + manual wake currently can be auto-paused `worker-settled-unfinished`
  or `worker-died` (#423 shape; #435 B1/B2).
- Pending intents already carry `planRevision` + digest and claim revalidation
  under the state lock is real and tested (#435 A2.6). But the plan action gate
  is process-local and manual spawn/takeover/wake paths do not acquire it or
  inspect `scheduler.pending` / `scheduler.running` (#435 B6).
- `state.attempts` (child process attempts, cap 500, ended rows pruned),
  `scheduler.attempts` (action summaries, cap 200, no merge rows),
  `scheduler.pending/running` and `state.turns` are four distinct stores; none
  has durable owner/source, handoff history, fence, confirmed-stop or digest
  (#435 §7.2–7.3, §8).
- `scheduler.running.source:"manual"` exists only on transient adopted rows.
  `mission.owner` / `ownerGeneration` is authorisation provenance, not execution
  ownership. `agent.takeover` refuses a live worker and replaces a stopped or
  quiet roster entry; it is not a live ownership transfer. `agent.send({wake:true})`
  opens a turn and marks the roster active but writes no attempt; warm
  `agent.spawn({context:"worker:<name>"})` writes a state attempt/turn/generation
  but no plan binding or durable owner (#435 A3.2–A3.6).
- Explicit `agent.interrupt` currently requests cancellation and then closes
  roster/attempt/turn; there is no durable `fenced` state before cancellation,
  no confirmed-stop gate before replacement, no quarantine record and no
  per-attempt terminal-idempotency guard in mission completion/review/merge.
- `activity.jsonl`, inspect views and doctor rows are derived display; there are
  no role-separated ownership chain views, no explicit unknown/legacy
  provenance labels and no plan-execution-ownership doctor discrepancy rows.
  `docs/reference/doctor.md`'s `ownership` row is workspace/session lock
  ownership and is unrelated; `tests/owner-takeover.test.mjs` is likewise not
  plan-node execution ownership coverage (#435 §8).

Existing coverage for what rc.4 does promise is catalogued in #435 §3. Every
ADR 0031–0033 invariant needs new tests; passing the old suite is necessary
but not evidence for the new contract.

## 4. Proposed target contracts, state machine and write order

### 4.1 Proposed data contracts

All names below are conceptual proposals. Exact spelling, enum names, digest
algorithm, snapshot encoding, storage location and schema version remain
implementation choices subject to the constraints in ADR 0031–0033 and owner
approval where they change public contracts. Existing baseline fields should be
reused where possible; do not mistake bounded existing arrays for the new
authority.

#### Plan revision and evidence history

| Proposed concept | Required content and semantics |
|---|---|
| Current plan pointer (`plan.revision`, `plan.graph`, `plan.digest`) | Existing current-state view for future work and admission. `plan.revision` advances monotonically by one per accepted transaction. `plan.digest` at baseline is a plan-level FNV-style fingerprint over selected static fields; it is not sufficient by itself as a per-node attempt input digest. |
| Revision log (proposal: append-only `plan.revisionLog[]` or immutable cycle history referenced by the plan) | One immutable entry per accepted edit: new `revision`, `previousRevision`, complete normalised `operations[]` (with all data needed to replay the edit), actor and role, `at`, `reason` where provided, resulting plan `digest`, and a reference to sufficient immutable plan content (for example a retained revision-1 baseline plus operations, or per-revision canonical snapshots) to reconstruct every node's input. Refusals and stale CAS append nothing. Entries are never rewritten or removed from authority. |
| Revision snapshots / replay content | Immutable content sufficient to reconstruct the graph and each node's plan-bearing input at every revision; the current mutable `mission` fields alone are not that content. Retrieval/archival may be content-addressed or stored under an opaque immutable reference, provided replay and comparison do not depend on later-mutated state. |
| Plan-level review evidence | Immutable verdict records keyed by the revision and digest they examined, with round/reviewer/model/verdict/findings/at etc. and human override refs as applicable. Old verdicts remain historical; the current marker may still project whether the current revision is unpassed/pending. Bounded display `plan.reviews[]` (baseline latest 50) cannot be the only copy. |
| Per-node input digest | Deterministic digest over exactly the plan-bearing input that governs the node's execution briefing/tasks/context/review object, computed from frozen content at attempt start. The digest and snapshot are stored on the attempt. Evidence records name the same revision, digest, attempt and reviewed commit. |

#### Authoritative attempt, ownership and audit record

| Proposed field / record | Required semantics |
|---|---|
| `attemptId` | Non-reused durable identity linked to mission and plan node. Distinct from the baseline caller-supplied spawn idempotency token (`requestId` / `attemptTokens`) even when a scheduled spawn currently reuses its action id as a request token. The durable attempt id is the terminal idempotency key. |
| `missionId`, node id, `role` | The plan node keeps its id across re-execution; each attempt belongs to that node and records its role (worker, reviewer, other appropriate role). |
| `planRevision`, `inputDigest`, `inputSnapshot` (inline or opaque immutable ref) | Frozen at attempt start before runtime side effects: revision number, digest of plan-bearing input, and sufficient frozen briefing/task list/context/scope/references/review object to replay or compare. Later plan edits, pause, takeover, annotation or resume never mutate these. |
| `owner`, `source`, `ownershipHistory[]` | `scheduler` or a manual operator identity with source, plus every acquire/transfer/takeover/release/return transition as ordered action records. Node owner/current-attempt pointer may be projected, but must be consistent in the atomic durable snapshot. |
| `startedAt`, `terminalOutcome`, `terminalAt`, `receipt` | Start time; when accepted, outcome (for example completed/failed/interrupted or the established role-specific vocabulary), terminal time, and an idempotency receipt for the accepted write. Missing known facts are explicit `unknown`; absent is not a value to infer. |
| `runtimeRefs` | Host/runtime references needed to reconcile the execution: agent id, roster name, session id, job id, run id, turn id, call/action reference, as applicable. Missing identifiers are explicit `unknown`; raw content is never stored. |
| Ordered `actions[]` / `ownershipHistory` | Every acquire, transfer/takeover, fence, confirmed-stop observation, release, return-for-retry, release-without-retry and terminal transition: kind, actor ref and role, time, associated call/session/action reference, bounded operator reason where provided, previous→new owner or state, and confirmation evidence where required. Append-only; bounded reason stored as metadata. |
| `fence`, `cancellation`, `confirmedStop` | Durable fence record persisted before Host cancellation (actor/role/ref/time/reason/previous state or owner, cancellation request intent). Host response and request outcome recorded with explicit `unknown`/reconciliation-needed when not known. Fresh confirmed-stop evidence appended when observation proves the old execution stopped or can no longer write; never inferred from timeout/callback/restart. A fenced attempt stays fenced forever. |
| `quarantine[]` | Append-only late-result records for a fenced attempt: arrival time, kind of late report and bounded result reference/summary metadata, marked quarantined/ignored. This is the only append allowed to a terminal/fenced attempt after its terminal write; it never mutates node, evidence, ownership or scheduler state. |
| Evidence rows (per-attempt review/merge verdict) | Immutable records bound to `(planRevision, inputDigest, attemptId, reviewedCommit)` plus verdict/findings/actor refs as appropriate. A new attempt cannot cite an old attempt's clean verdict; a new revision's plan review is its own evidence. |

`unknown` must be a stored explicit value/classification, not a missing field
that a reader fills by guesswork. `legacy` / `unknown-provenance` is likewise an
explicit reader state for absent pre-upgrade metadata, not a synthetic owner.
Exact bounded reason length, display page limit and storage layout are
implementation choices; reasons must be bounded and operator-provided.

### 4.2 Conceptual state machine and ownership transitions

`pending intent` is a scheduling reservation, not an attempt or ownership fact.
An attempt exists once a claim/registration commits its durable identity,
snapshot and owner. The conceptual attempt authority states are `active`,
`fenced` and `terminal`; `unknown liveness` is an observation/attention overlay,
not a state that changes the owner. `confirmedStopped` is evidence attached to
a fenced attempt; it does not unfence it. A node with a fenced attempt whose
physical stop is unconfirmed is visibly `terminating/draining` with attention.

| From | Trigger and authority check | Required atomic durable effect | Forbidden / notes |
|---|---|---|---|
| No durable attempt; pending scheduler intent | Scheduler claim under state lock: intent exists, unclaimed, recorded planRevision/digest still match live plan, plan review passed if required, workflow/node gate open, scheduler still owns node, no active attempt/hold/duplicate | Create non-reused active attempt owned `scheduler` with frozen revision/digest/snapshot; record acquire/dispatch request ref; mark node claimed/running projection in one state transaction before Host call | No runtime call before commit; stale/mismatch claim records cancellation/supersession audit with no side effect and no attempt ownership |
| Pending intent or no attempt (planned) | Accepted hotEdit or pause commits first | Append revision (for edit) or record pause gate; make old unstarted automatic intents permanently unclaimable; scheduler later evaluates fresh | No old-revision claim succeeds; no cancellation of a live attempt by pause |
| No durable attempt, node planned and scheduler active | Authorised manual spawn/takeover registration | Create active manual-owned attempt with new id, current revision frozen snapshot, operator owner; atomically supersede pending unclaimed scheduler intents for this node; record acquire; node leaves scheduler queue/holds for that node | Other nodes unaffected; gates unchanged; Host call after commit |
| Active, scheduler-owned | Authorised live takeover/transfer | Change owner to manual operator; append transfer action with actor/role/time/call ref/reason, previous→new; stop scheduler advancement for node; same attempt stays active and running | No stop, cancel, fence or new attempt id; no interruption of worker; plain messaging cannot do this |
| Active (scheduler- or manual-owned) | Node/campaign pause | Update scheduling gate only; persist pause state; make node/campaign unstarted pending actions unclaimable | No change to attempt state, snapshot or owner; no Host cancel |
| Active, current owning attempt, unfenced | First accepted terminal report from the attempt (completion, failure, review verdict or equivalent protocol outcome) | Under state lock verify identity/ownership/not-fenced/not-terminal; record outcome, terminal time, receipt and evidence atomically with node/evidence state; schedule at most one follow-up action; if manual-owned completed, atomically release manual marker to scheduler | Only first write wins; paused node records outcome/evidence but schedules no next automatic step until resume |
| Active, current owning attempt | Explicit interrupt/stop/replace by authorised actor | Persist `fenced` plus action record and cancellation request intent in state transaction; only then request Host cancellation | Attempt leaves fence never; cancellation response is not proof of stop; replacement stays blocked until confirmedStopped evidence |
| Fenced | Fresh observation confirms old execution stopped/cannot write | Append confirmed-stop evidence and observation outcome/time to that attempt; update node draining condition | Does not change attempt out of fenced; until then node terminating with attention |
| Fenced and confirmedStopped | Authorised replacement/new execution decision | Create new non-reused attempt id with snapshot of current planRevision and owner for authorised actor; old attempt remains immutable history | No reuse of old id/snapshot/evidence; start only after confirmed stop |
| Active/terminal/fenced | Duplicate completion/verdict/second terminal outcome | Duplicate same result: return existing receipt with no state write, activity or scheduler action. Conflicting result: reject without overwrite. Result arriving after fence: append quarantine record only | No second attempt, no double review/merge/activity, no node mutation from quarantine |
| Manual-owned attempt terminal failed/interrupted/abandoned | Explicit authorised operator choice | `return-for-retry`: append action, keep failed history, release ownership and make node eligible for normal scheduler policy (fresh attempt only after any confirmed-stop requirement). `release-without-retry`: append release only and leave node paused/blocked | Never auto-requeue; plain release never implies retry; neither choice starts an old plan/attempt id |
| Active/any unfinished | Restart/Host catalog unreadable, liveness unknown/gone | Reload durable state unchanged; record fresh observation outcome and attention; keep durable owner | No owner transfer from observation; no duplicate spawn; no auto death/retry; operator explicit decision required |

### 4.3 Invariants

Future tests and code reviews must be able to cite these invariants:

1. Durable Tower state (and its archive copy at plan cycle close) is the sole
   authority for revisions, attempts, ownership, fences, confirmed-stop and
   accepted outcomes; derived rows never decide ownership or liveness.
2. A pending intent is not an attempt or ownership fact. A scheduler claim is
   accepted only if its recorded `planRevision` and digest still match, the gate
   is open, and ownership/duplicate checks pass; mismatches are rejected and
   audited with no runtime side effect.
3. An accepted hotEdit or pause leaves zero claimable automatic actions from the
   superseded revision/node gate; resume only creates fresh decisions.
4. If a claim wins the state lock before a content edit, the node has a live
   attempt and the edit is refused `in-progress-immutable`; if the edit wins
   first, no old-plan worker starts.
5. At most one active owning attempt exists per node; `attemptId`s are never
   reused across attempts or re-executions.
6. Every attempt freezes its planRevision, node input digest and sufficient
   frozen input at start; no later edit, pause, resume, takeover, annotation or
   replacement mutates an existing snapshot.
7. Every accepted hotEdit creates exactly one complete immutable revision record
   and one monotonic revision increment; refused/stale edits create none; old
   records are never rewritten or trimmed.
8. Evidence is bound to `(planRevision, inputDigest, attemptId, reviewedCommit)`;
   an old verdict remains true history and is never retroactively invalidated;
   a new attempt/revision has no inherited clean evidence and earns its own
   applicable reviews/passes. Unrelated nodes are not globally re-reviewed.
9. At most one terminal transition is accepted per attempt. Only the current
   owning unfenced attempt may submit it; first state-locked write wins and
   schedules at most one follow-up. Duplicate same outcome returns the existing
   receipt with no new action/activity; conflicting second outcome is rejected.
10. Once fenced or terminal, an attempt never leaves that authority state and a
    fenced or non-owning attempt can never update node status, evidence
    acceptance, merge state, ownership or scheduler advancement. Late results
    from fenced attempts are quarantine-only.
11. Fence is persisted before Host cancellation is requested; replacement start
    is refused until a fresh observation records confirmed stop/cannot-write.
    Cancellation callback return, timeout, scheduler restart or missing roster
    is never proof of stop.
12. Live takeover transfers the same running attempt without stop, fence or
    cancellation and updates owner/audit only; explicit interrupt/stop/replace
    is a separate fenced action.
13. Only authorised tower/human operators acquire/transfer/release. Workers and
    reviewers never do. Each change records actor/role, time, call/session/action
    reference, bounded reason when provided and previous→new owner/state.
14. Manual completion atomically releases manual ownership so the scheduler
    resumes normal gates/advancement. Failure/interruption/abandonment requires
    explicit return-for-retry or release-without-retry; plain release never
    retries and nothing auto-requeues.
15. Unknown or absent Host liveness preserves the durable owner, raises
    attention and never duplicates the attempt. Scheduler-owned gone/unknown
    raises blocked/attention rather than auto-retrying; only operator action
    resolves.
16. Pause changes scheduling eligibility only; it never cancels/fences/altered a
    running attempt or its snapshot. Completed append/hold-release never by
    itself creates a worker attempt or extends an old review's coverage.
17. Ownership never waives review/evidence/acceptance/approval/merge gates.
    Manual ownership is isolated to its node; no second orchestrator or manual
    bypass exists. All execution start/re-awaken/stop/transfer paths go through
    the same durable ownership authority and serialisation.
18. Every revision and every attempt of a plan cycle, including failed,
    interrupted, fenced and late-result attempts, is retained and archived; no
    rolling trim of authoritative records. Activity rotation and display
    pagination never remove authority.
19. The ledger and audit views contain only identifiers, digests, states,
    timestamps, actor/role, bounded reasons, action references and observation
    evidence; never credentials, tokens, secrets, raw prompts, tool output
    bodies, model messages, transcripts or reasoning. Payload details stay
    under existing opaque-reference access controls.
20. Operator/Tower/doctor views show the complete ownership chain; workers and
    reviewers see only their own attempt identity/frozen input/digest and
    necessary state. Derived activity/inspect/doctor output is equally redacted.
    State mismatches are flagged for diagnosis and never auto-repaired from
    derived data.

### 4.4 Transactional write order

All transitions below take the existing state lock and commit as one durable
state transaction (state revision bump as today). Runtime calls occur only
after the durable intent/authority record is committed. The process-local plan
action gate may remain as an in-process optimiser, but it is not the authority
across processes or manual paths; the durable claim/revalidation under the
state lock is.

#### HotEdit transaction

1. Acquire lock and (in-process) the shared action gate. Compare
   `expectedRevision` with `plan.revision` before mutating anything. A mismatch
   is `plan-revision-conflict` and writes nothing.
2. Validate operations atomically against current durable state: editability
   matrix for the node/effective state, known ids, dependency/cycle/scope
   overlap, bounds, terminal immutability and completed-history rules. Any
   refusal returns the stable existing refusal code with no state write, no
   revision increment and no revision-log entry.
3. In one draft: increment `plan.revision` exactly once; append one complete
   immutable revision record with actor/role/time/reason/operations/resulting
   digest and replay content; apply future-node changes to the current plan
   pointer/graph/mission inputs; preserve all past mission records, attempts and
   evidence; mark unclaimed automatic intents bound to the old revision/digest
   permanently unclaimable; preserve existing target-hold release semantics;
   mark plan auto-review for the new revision unpassed/pending as applicable
   (old verdicts remain historical evidence). Do not mutate any attempt
   snapshot.
4. Commit once. Only after commit emit best-effort events/activity. No Host
   execution call happens inside this transaction.

#### Pause and resume transactions

- Pause acquires the lock, records the node/campaign gate as paused, and makes
  previously scheduled unstarted automatic actions for that node/campaign
  unclaimable in the same durable transaction (claim also re-validates, so a
  race cannot bypass it). It does not touch any live attempt, its snapshot,
  owner or runtime refs and emits no Host cancellation. Activity/events follow
  commit.
- Resume acquires the lock, opens only the selected gate(s), and creates no
  replay of old pending actions. A fresh scheduler evaluation under current plan
  revision and durable node/attempt state decides the next step; if a worker
  already completed while paused, the recorded outcome is used and only the
  required next step (for example review) is considered. The scheduler starts
  nothing automatically while paused.

#### Scheduler claim and dispatch (write-ahead)

1. Under the lock, revalidate the pending intent: exists, unclaimed, recorded
   `planRevision` and digest equal the live plan's, plan review gate passes for
   that revision when enabled, workflow/node gate open, scheduler owns the node,
   no active/owning attempt, hold or manual owner blocks it, role readiness and
   duplicate checks pass.
2. On rejection (stale revision/digest, pause, hold, manual ownership, gate,
   review invalidation, duplicate or race), record the cancellation/
   supersession audit and clear claimability. Make no runtime call.
3. On acceptance, create the durable attempt in the same state transaction as
   the claim: new non-reused `attemptId`, role, owner/source scheduler, frozen
   `planRevision` + input digest + sufficient frozen snapshot, start time,
   acquire action and dispatch request reference. Commit before any Host call.
4. Only after commit call the Host/runtime for that exact attempt. Record the
   returned runtime refs and acceptance, or an explicit failure, in a following
   state transaction. If the call outcome is not known (timeout, crash, lost
   response), record explicit `unknown`/reconciliation-needed. Fresh Host
   observation may confirm the same execution alive and reconcile it to the
   same attempt; gone/unknown results in attention/blocked, never auto-retry or
   a second spawn. A confirmed immediate dispatch failure records the terminal
   failed outcome under the owning-unfenced rules and existing fail-closed holds
   with no automatic retry.

#### Manual registration, live transfer and lifecycle

- **New manual attempt on a planned node:** under the lock verify actor/role
  authorisation, node is non-terminal and eligible for the role, and no live
  owning attempt blocks (live-attempt transfer is the case below). One state
  transaction atomically supersedes unclaimed scheduler intents for that node,
  creates the non-reused manual-owned attempt with a snapshot of the current
  plan revision and records the acquire action, removing the node from the
  scheduler's automatic spawn/review/merge path for that node only. Commit
  before the Host call; same runtime-outcome/reconciliation rules as scheduler
  dispatch. Other nodes continue.
- **Live scheduled attempt transfer:** under the lock verify authorised
  operator, node/attempt is active, current and scheduler-owned. One transaction
  updates owner to that manual operator, appends the transfer action with
  actor/role/time/reason/call-session ref and previous→new owner, and stops
  scheduler automatic advancement for the node (including any pending automatic
  review/merge/next steps for it). The attempt id, snapshot, runtime refs and
  running worker are unchanged; no fence/cancel/new attempt. If a subsequent
  completion arrives, it follows the same terminal-write transaction and
  returns ownership to the scheduler.
- **Live manual-owned attempt:** plain messages do not transfer ownership. A
  takeover of an already-manual attempt by another authorised operator is only
  an explicit ownership transfer action if permitted by role policy (same
  attempt, no stop). Workers/reviewers requests to acquire/transfer/release are
  refused before any write.
- **Warm resume / wake of stopped/ended attempt:** if the call qualifies as
  creating/re-awakening execution on a plan node, use the new-manual-attempt
  path above: new attempt id, fresh snapshot, manual owner, acquire action;
  never resurrect or reuse the old attempt. If the call cannot qualify under
  the unresolved mapping (§6 Q5) it is refused with guidance or left as a plain
  non-execution message; it never creates an unregistered plan-node attempt.
  Non-plan missions keep legacy manual semantics.

#### Fence, confirmed stop, replacement and late results

1. Under the lock verify actor/role and that the target attempt is the live
   current owning attempt (or already fenced for an idempotent repeat stop).
   Persist `fenced`, previous state/owner, and an ordered fence action with
   actor, role, time, call/session/action reference, reason where provided, and
   the cancellation request intent. Commit. Only after the fence is durable may
   the Host cancellation be requested; record its callback/acceptance or
   explicit unknown in a later durable record. Fenced is permanent.
2. Until a fresh observation confirms the old execution stopped or can no
   longer write its workspace, the node remains in `terminating/draining` with
   attention and any replacement start is refused. A cancellation timeout,
   missing agent row, callback return or scheduler restart is recorded as an
   observation outcome, not as proof of stop.
3. Confirmation appends a `confirmedStop` evidence record to the fenced attempt
   (observer source/ref, observation time, evidence summary/reference). It does
   not unfence the old attempt. Only then may an authorised replacement start a
   new attempt id under the current plan revision's snapshot; old attempt,
   snapshot and evidence remain immutable.
4. Late completion/failure/review/merge results arriving after fence: under the
   lock check the attempt; append a bounded quarantine record only and return a
   non-applying receipt/result. Do not update node status, evidence acceptance,
   merge, ownership or scheduler state. Duplicate/late reports against a
   non-fenced terminal attempt follow the terminal idempotency rules below.

#### Terminal write, duplicates, failure choices and release

1. A worker/reviewer completion or verdict carries or is bound to its attempt
   identity. Under the lock resolve the durable attempt and verify it is the
   current owning, active, unfenced attempt for the node and that the reporter/
   role/protocol is authorised for that outcome. If fenced, go to quarantine
   above. If already terminal: same outcome/duplicate returns the existing
   receipt with no write, activity or scheduler action; a conflicting outcome
   is rejected without overwrite.
2. First accepted terminal write records outcome, time and receipt, updates
   attempt evidence, node status/evidence acceptance atomically in the same
   transaction, and schedules at most one follow-up action. For a manual-owned
   attempt whose completion is accepted, the same transaction releases the
   manual ownership marker to the scheduler; if the node/campaign is paused the
   return is durable but the next automatic step waits for resume. The caller
   receiving a lost response may retry idempotently and get the same receipt.
3. A failed, interrupted or abandoned manual-owned attempt is not silently
   requeued. After the failure/interruption is recorded (explicit stop also
   needed the fence path), an authorised operator-submitted explicit choice is
   its own state-locked, audited transaction: **return-for-retry** appends the
   action, keeps the failed/fenced attempt in history, releases ownership and
   makes the node eligible for the scheduler's normal dependency/gate policy
   (any fresh attempt still waits for confirmed stop where required and gets a
   new id/snapshot); **release-without-retry** appends release only and leaves
   the node paused/blocked for later hotEdit or abandon. A plain release records
   only release and never retries.

### 4.5 Crash windows and idempotency

The durable transaction is the boundary. A commit either did not happen (old
state is authoritative, no partial write) or did happen (new state is
authoritative even if the caller never saw the response or derived output was
not written). Host side effects are outside the state transaction and are
reconciled by durable request/attempt identity plus fresh observation, never
by assuming success or failure.

| Crash point | Durable state after restart | Recovery obligation and forbidden action |
|---|---|---|
| Before hotEdit commit | Old plan/revision, no new log entry; any earlier pending intent, if still matching and gate open, remains what it was | No partial revision; refused/stale edit leaves no trace. Do not log a revision for an uncommitted attempt. |
| After hotEdit commit before events/activity | New revision record and plan pointer durable; old pending intents unclaimable; old attempts snapshots unchanged | Derived rows rebuilt/flagged; old claim rejects stale with audit and no runtime call; no old-plan worker may start under superseded revision. |
| Before scheduler claim commit | Pending intent only; no durable attempt/ownership | Revalidate current revision/digest/gate/ownership; stale/superseded discard with audit and let scheduler decide fresh; never treat missing worker as death (#439 table). |
| After claim/attempt commit before or around Host call; response lost | Durable active attempt with scheduler owner, snapshot, request/runtime refs possibly explicit unknown; dispatch outcome reconciliation-needed | Fresh observation may confirm the same execution alive and reconcile it; gone/unknown raises block/attention and preserves owner; never spawn a duplicate or rewrite unknown to success/failure. |
| After manual registration commit before delivery/response lost | Durable manual-owned attempt and owner; runtime refs/outcome possibly unknown | Owner persists across restart; fresh observation only confirms liveness of same execution; no duplicate; operator resolves unknown. If registration transaction never committed, no attempt exists and no ownership was acquired. |
| After fence commit before Host cancel request/callback | Attempt permanently fenced; cancellation request intent/outcome explicit pending/unknown | Never unfence or accept node-mutating result; retry/record cancellation as needed; replacement stays blocked until fresh confirmed-stop observation. |
| After confirmed-stop evidence commit before replacement | Old attempt fenced with durable confirmedStop; node no longer requires that specific stop gate | New attempt may start only by authorised replacement with new id/current snapshot. Crash before confirmation commit leaves replacement blocked. |
| During terminal write before commit | No accepted terminal result/receipt in durable state; node/evidence unchanged | A later valid retry from the still-owning unfenced attempt may be the first accepted write; if meanwhile fenced, late result is quarantined; no optimistic node update from the caller side. |
| After terminal commit before response/events | Terminal outcome, evidence, receipt and node state durable; manual ownership released if applicable | Duplicate retry returns existing receipt with no second attempt/activity/action; conflicting second outcome rejected; derived activity may lag and is rebuilt/flagged. |
| During return-for-retry/release-without-retry before commit | Ownership still manual; no choice recorded | Nothing automatically retries or releases; retry the explicit operator action later. After commit, durable action stands; plain release never implies retry. |

Idempotency keys are durable attempt identity for terminal and quarantine
decisions; pending action id for the write-ahead dispatch intent; caller token
for the existing spawn-request idempotency. They are related but not
interchangeable. Do not rely on a timestamp, roster row, activity row or
in-process memory as the idempotency guard.

## 5. Interface and contract impact map

The facade is `tower_script` (baseline generated reference:
[`tower-script.generated.md`](../reference/tower-script.generated.md)). Input
names, response fields and new methods below are proposed impacts, not settled
API decisions. Any new advertised tool or facade method changes the frozen
surface baseline and needs owner approval; even additive inputs/outputs require
regenerated facade/tools/types reference and updated ACL tests.

### 5.1 Manual execution controls and unified registration

Existing manual methods remain the operator entry points where possible, but
must route through the single ownership registration authority for plan nodes.
The table states the target mapping and the open choices.

| Surface / path | rc.4 baseline | Target ownership-aware behaviour | Open choice or approval |
|---|---|---|---|
| `agent.spawn` (new worker/reviewer/survey on plan node) | Tower-only; starts planned mission, roster/child attempt/turn, increments `mission.ownerGeneration`; no durable plan owner; proc local prechecks outside plan gate | Authorised new manual attempt on a planned node goes through unified registration: atomic supersede of that node's pending scheduler intents, non-reused manual-owned attempt with frozen snapshot, node leaves scheduler path for it only. Non-plan missions keep legacy manual behaviour. | Widen existing method internals vs add explicit command; inputs/outputs for attempt/owner receipt; role-specific eligibility. Implementation choice within ADR 0032 §3, public shape needs owner/architecture approval. |
| `agent.takeover` | Tower-only roster replacement; refuses a live running worker `takeover-refused`; replaces stopped/quiet predecessor | On planned node registers manual attempt as above. On live scheduled attempt, explicit live transfer changes owner of the same attempt without stop/fence/restart and stops scheduler advancement for that node. | **decision-needed**: widen `agent.takeover` (breaking current documented refusal expectation and tests) or add a distinct ownership-transfer verb; naming/rollout choices. Do not silently reinterpret live takeover. |
| `agent.spawn` with `context:"worker:<name>"` (warm resume) | Explicit tower-triggered new state attempt/turn/generation/owner, gated on proven-stopped target; not plan-bound | On a plan node that qualifies as re-awakening execution: register a new manual-owned attempt with new attempt id/fresh snapshot and audit acquire; old attempt untouched. Existing caller `attemptId` token remains request idempotency, not the durable attempt identity. | Exact qualification states and token/identity output mapping; tests must pin each (see §6 Q5). Implementation mapping subject to owner confirmation. |
| `agent.send({wake:true})` | Tower/worker/reviewer; delivers to stopped recipient, flips roster to active, opens wake turn; no state attempt; idle sweep leaves turn open (#423) | Plain message to an already-running owned attempt leaves owner unchanged. If the call creates/re-awakens execution on a plan node (for example stopped/ended worker), it must register a new manual-owned attempt through the unified path; for plan-bearing missions an unregistered attempt is not created. Prefer linking the turn to the attempt and closing it on recorded terminal state so #423's turn-outcome expectation is met. | **decision-needed** classification for wake against completed-with/without-hold, paused, blocked, legacy active-unowned nodes: whether refused with guidance or qualified new attempt; both manual wake and warm resume should register for plan nodes (owner confirmation requested). |
| `agent.send` plain message / `preempt` | Plain message steers; tower-only preempt stops current turn request, not lifecycle | Message to current running owned attempt does not change owner. Must not be used as an unregistered fence/replacement; if a turn stop produces an outcome, classify it through the same attempt protocol. | Whether preempt alone can produce a terminal/failure outcome requiring explicit operator choice; pin by test. Implementation mapping, owner confirmation if lifecycle semantics change. |
| `agent.interrupt` | Tower-only explicit lifecycle stop: writes interrupt request evidence first, request/cancel turn, later closes roster/state attempt; no durable fence before cancel | Explicit execution stop: under state lock persist fenced state/action + cancellation request intent first, then request Host cancellation. Fenced attempt can never commit; late results quarantine. Operator then handles ownership (manual completion-style return rules do not apply; explicit return-for-retry/release-without-retry required). | Command naming/response schema; how quiet/absent targets are handled without inventing a stopped process; whether existing method keeps its name. Public shape owner approval. |
| `agent.interrupt` / explicit `replace` operation | No fenced replacement gate or confirmed-stop record | Replacement is a separate authorised action only after fresh confirmed stop/cannot-write evidence; node remains terminating/draining with attention until then. New attempt new id/snapshot. | New explicit replace verb/op name and confirmation mechanics; implementation design needing owner/architecture approval. |
| Operator return-for-retry / release-without-retry | No dedicated facade path; baseline only pauses/holds or manual status edits | Dedicated authorised operator choices appended as audit actions; return-for-retry makes node eligible under normal scheduler policy (no immediate bypass, no old id reuse); plain release or release-without-retry never retries. | **decision-needed / owner approval** for new public operator commands or UI actions and their names/schema; no new surface is mandated by #437–#439. |
| `mission.update`, `mission.updateMany` | Can change mission lifecycle; on plan nodes `completed → active` / `paused → active` and same-status resumes are allowed/refused inconsistently; no ownership check | Direct roster/status mutation is never a takeover and creates no manual-owned attempt or registration. On plan-bearing nodes it must not start/advance execution, clear ownership or bypass queue/holds/gates; an active state without durable ownership is surfaced as attention, not adopted as proof. | **decision-needed**: refuse status changes on plan nodes with guidance, restrict to paused-only/no-op, or surface attention until ownership-aware command registers. Legacy active-unowned confirmation vocabulary (§6 Q6). |
| `mission.pauseScheduler`, `mission.resumeScheduler` | Tower-only; pause gates automatic advancement, in-flight reconciles; resume reactivates, paused nodes remain paused | Retain scheduling-gate semantics: pause invalidates unstarted pending actions, never cancels/fences/changes live attempt owner/snapshot; resume fresh evaluation, no replay. | No new input decided; existing names/roles retained. |
| `mission.plan`, `mission.revisePlan` | Plan creation revision 1; human revise applies edits through hotEdit transaction and re-arms plan review | Every accepted create/revise path produces the same complete immutable revision history starting from revision 1; human revise under new revision must get its own auto-review evidence; no old pass inherited. | Input/output may expose revision log summary; preserve existing human approval gate and role. |
| `mission.hotEdit` | Tower-only admin; expectedRevision CAS, state matrix, stable refusal reasons | ADR 0031 transaction: exactly one immutable revision entry per accepted edit, none on refusal/stale, active content `in-progress-immutable`, pending invalidation, no attempt snapshot mutation. | Existing inputs/refusal codes retained. Additive output fields (new revision/digest/log id) are implementation choice, regenerate docs/types. |
| `mission.complete` | Worker/owning worker (tower break-glass); auth via mission.owner + roster + paused status; default async job | Same completion protocol, but bound to durable attempt identity: only current owning unfenced attempt terminal write accepted; first wins with existing receipt; duplicate returns receipt; conflict rejected; manual completion atomically releases ownership; late fenced result quarantined. | **decision-needed / API design**: how reporter supplies or is bound to durable attempt id (worker call context vs explicit input); additive output fields receipt. Must preserve async job semantics/default and human gates. Owner/arch approval for surface change. |
| `review.submit` (verdicts) | Reviewer/tower verdict path; dedupe/evidence protocol exists | Same evidence/review gates; verdict tied to attempt/revision/input digest/reviewed commit; duplicate verdict is idempotent receipt; fenced attempt verdict is quarantine-only and cannot start review/merge. | Additive input/output fields; exact attempt binding mechanism design choice needing owner approval. |
| `mission.merge`, `mission.accept` | Tower-only merge within gates; human acceptance gate; async merge job | Gates never waived under manual or scheduler ownership. Only current valid owning state/evidence is eligible; fenced/late result never drives merge; paused or manual-owned node does not get special bypass; after manual completion scheduler resumes normal path under existing gates. | Retain inputs/outputs and approvals; any operator override remains existing gate protocol. |

Conceptual operator operations needed by ADR 0032/0033 are: live ownership
transfer; explicit fenced interrupt/stop/replace; fresh confirmed-stop evidence
(record or request re-observation); explicit return-for-retry; explicit
release-without-retry; plain release (no retry). The first two may be extensions
of existing controls; the failure choices and confirmed-stop evidence have no
rc.4 facade equivalent. Their names, placement (`agent.*`, `mission.*`, or an
operator UI action), whether one command or several, and ACL/approval wiring are
**design choices needing owner approval**, not ticket-fixed names.

### 5.2 Plan, scheduler and audit read surfaces

| Surface | rc.4 output | Target impact |
|---|---|---|
| `mission.planDag` | Bounded/paged DAG plus pending first 20/holds first 20, aggregate attempt counts, plan review marker, last reviews; all roles can read | Operator/Tower view needs current revision, per-node owner/current attempt, attempt revision/digest, ownership chain, fences/confirmed-stop/quarantine, action-needed and mismatch markers. Worker/reviewer role must see only own attempt identity/frozen input/digest and necessary state, not other actors' identities/reasons/narratives. Keep bounded summaries/opaque refs; paginate display beyond any fixed page. Existing aggregate counts may remain but are not authority. |
| `mission.schedulerStatus` | Compact status, full pending/holds from state, aggregate attempts; all roles | Same role separation/redaction for any ownership fields exposed; derived status never replaces durable authority. |
| `mission.get` / `mission.list` / status views | Mission detail includes owner name, turns, child attempt projection; no plan revision/digest/ownership chain per attempt | If enriched for operator audit, role-redact actors/reasons/ownership narratives for workers/reviewers. Exact enriched shape/UI layout not decided (#439). |
| `repo.doctor` | Derived diagnostics including workspace/session `ownership` and dead/stopped child rows; no plan execution ownership row | Add operator/Tower doctor checks for durable-vs-derived discrepancy, unknown/legacy attention, unconfirmed fences/terminating draining, terminal mismatches. Flag, never auto-repair or use derived data to alter ownership. Doctor is derived display and must obey same redaction. |
| Activity/events | Best-effort `activity.jsonl`, process-local events, scheduler attention; bounded rotation | May be augmented as derived clues but never authority; no required new event names decided here. Any new event/notice surface requires generated docs/types/CHANGELOG and owner approval. |

Read-surface shape and UI layout are open implementation/design choices.
Because `mission.planDag` and `mission.schedulerStatus` are currently readable
by workers and reviewers, adding raw operator audit data to them without role
projection would violate #439 decision 7. Reusing existing read methods with
role-projected sections is the minimal surface approach; a separate
operator-only audit read verb is an alternative needing owner approval.

### 5.3 State schema, versions and storage impact

- Baseline `SCHEMA_VERSION` is literal `5` in `domain/mission.js` and validated
  in `domain/state/schema.js`. State object schemas intentionally allow
  additional properties; prior plan and forge slices were added as optional
  additive fields on v5 without a bump. `PLAN_SCHEMA_VERSION = 1` in
  `domain/plan/state.js` is exported but not consumed as a persisted discriminator
  at the base; do not rely on it as an existing migration mechanism.
- **Proposal (requires owner/architecture acceptance of the versioning choice):**
  add the revision log/history and durable attempt/ownership ledger as optional
  additive fields on schema v5, with readers defaulting absent records to
  explicit `legacy` / `unknown-provenance`; do not bump `SCHEMA_VERSION`
  silently. If a bump or new persisted version is chosen, it needs an explicit
  read/migration/compatibility plan and owner approval. `PLAN_SCHEMA_VERSION`
  should not be treated as a working compatibility mechanism without that work.
- The new authoritative ledger is not one of the bounded existing arrays.
  Baseline caps (`state.attempts` ended rows at 500, `scheduler.attempts` last
  200, `scheduler.decisions` 20, `needsHuman` 50, `holds` 200, `plan.reviews`
  latest 50, `pending` 264, `turns` 500 evicting closed rows) are display or
  operational behaviour today; none may prune, hide or roll up authoritative
  revision, attempt, action, fence or evidence records for the plan cycle.
  Proposal: a durable cycle-scoped ledger owned by Tower state and copied by
  `adapters/archive.js` when the plan cycle closes; existing
  `state.attempts`/`turns`/`scheduler.attempts` remain operational projections
  or are explicitly reconciled to the ledger without trimming it.
- Deep validation belongs with the owning domain (`domain/plan/state.js` today
  validates plan state; extend schema/semantics there or in a dedicated module)
  rather than only in permissive outer objects. Archive copy, cycle-close
  trigger and storage layout are implementation choices within ADR 0033;
  changing campaign lifecycle or archive timing beyond existing mechanisms
  needs owner approval.
- A state read or write must remain one atomic `state.json` transaction under
  the existing lock (`adapters/lock.js`, `adapters/persistence.js`); durable
  records do not live only in process memory, activity rows or separate
  best-effort files.

### 5.4 Roles, permissions, approvals, generated types and config

- Authorised tower or human operators acquire/transfer/release ownership under
  existing role authorisation. Workers and reviewers can never do so and see
  only their own attempt metadata/state. Existing tower-only manual controls
  remain tower-only; human operator paths must use documented, authorised
  tower controls and existing human gates. Ownership never waives review,
  evidence, acceptance, approval or merge gates.
- Approvals: no ticket creates a new human approval gate or waives an existing
  one. If a new human operator action (for example a confirmed-stop or
  release-without-retry control) introduces a confirmation/approval step or
  changes an existing gate's role matrix, it requires owner approval and
  facade/ACL tests. Missing approval channel must remain fail-closed.
- Generated/contract artefacts for any facade, error, event, config or type
  change: `scripts/generate-facade-reference.mjs`,
  `scripts/generate-tools-reference.mjs`, `scripts/generate-types.mjs` and the
  related generated reference pages under `docs/reference/` and `types/`;
  surface baseline `scripts/surface-baseline.json`; `scripts/pack-manifest.txt`
  via `node scripts/check-pack.mjs --write`; `docs/reference/doctor.md` when
  doctor rows change; `docs/reference/events.md` only if event surfaces change.
  Do not hand-edit generated files; run the generators and their checks in the
  implementation mission. Public additions also need CHANGELOG/COMPATIBILITY
  treatment then, outside this docs-only mission.
- Config/tools: #436–#439 do not mandate a new config key or public tool.
  Existing `spawn.maxLiveWorkers`, `scheduler.enabled`, `scheduler.autoMerge`,
  `plan.autoReview.*` and review/acceptance gates remain. Whether manual-owned
  or taken-over attempts consume scheduler worker budget/queue capacity is
  unresolved (Q4). Any new ownership command, tool, config key or UI-only
  action is a design choice needing owner approval; adding a tool or key also
  requires surface baseline, generated docs/types, locale/component checks and
  tests as applicable.

## 6. Unresolved assumptions and owner questions

These are open. They are not rules inferred from rc.4 docs, FAQ or code.
Status legend: **decision-needed** means the owner must choose a policy or
public-API answer before implementation that depends on it; **implementation
choice** means implementers may settle the mechanism inside the accepted
invariants, but still need owner/architecture approval for any new public
surface, schema version, config key, tool or approval gate. Rows that separate
a settled mechanism from an unresolved policy sub-question say so explicitly.
#435 bucket C is preserved here, plus new questions found while drafting.

| ID | Open question / assumption | Status | Why it is open / what a proposal may cover |
|---|---|---|---|
| Q1 | Target API for ownership transfer: widen existing `agent.takeover` (whose rc.4 contract is roster replacement and refuses a live worker) or add a distinct explicit command/verb? How do existing manual entry points and any legacy wrappers map? | **decision-needed** (owner/architecture approval of public API and rollout) | #437 requires live transfer of the same attempt but fixes no method name. Minimal implementation would route all existing manual paths through one registration service; whether live transfer is a widened input or new method is a policy/API choice because it breaks documented refusal expectations and tests. |
| Q2 | How should direct `mission.update`/`mission.updateMany` status mutations behave on plan nodes (for example `completed → active` or `paused → active`)? Refuse with guidance, no-op/paused-only, or surface attention until an ownership-aware command registers an attempt? | **decision-needed** | #437 says direct roster/status mutation is not takeover and no unregistered attempt is created for plan-bearing missions; baseline legally reopens missions. The target matrix/attention wording does not choose refusal vs surfaced attention. |
| Q3 | Legacy rc.4 migration mechanism: read-time projection versus additive stored classification; exact `legacy` / `unknown-provenance` field/reader shape; operator confirmation vocabulary; is any legacy state auto-paused/frozen or only surfaced? | Unresolved; **implementation choice** for representation inside #439 invariants; **decision-needed** if any auto-pause/freeze or new confirmation policy is proposed | #439 settles prospective labelling, no fabricated facts, old reviews historical, unfinished legacy requires explicit operator confirmation before transition, fields not rewritten. Exact mechanism is not specified; do not create new policy. |
| Q4 | Do manual-owned or taken-over attempts consume `spawn.maxLiveWorkers` / scheduler worker budget and queue capacity? Does takeover free a slot for independent scheduler nodes? | **decision-needed** | #437 says scheduler continues independent nodes while a node is manual-owned, but #437–#439 do not settle budget/queue accounting. Needs tests such as max live worker budget 1 with a manual-owned live attempt plus ready independent node. |
| Q5 | What exactly counts as "create/re-awaken an execution attempt" versus plain message across existing paths? Should both `agent.send({wake:true})` on a stopped/ended plan-node worker and warm `agent.spawn({context:"worker:<name>"})` register manual-owned attempts? How does plain wake classify stopped/ended worker, completed with/without hold, paused/blocked, legacy active-unowned, non-plan legacy? Is an unqualified wake refused or legacy? | **decision-needed** owner confirmation; mapping tests mandatory | #437 decision 6 says every spawn/wake-of-stopped-ended/takeover creating or re-awakening execution registers a manual-owned attempt, while plain message to an already-running owned attempt leaves owner; bucket C #5 records the baseline ambiguity between wake and warm resume. |
| Q6 | How does a legacy `active-unowned` node (raw active status, no durable attempt, possibly stale roster rows) become editable/stopped/returned to future work without fabricating provenance? What explicit operator confirmation/action vocabulary clears it? | **decision-needed** | #438/#439 require active content edits refused until stopped/ended and explicit operator confirmation before legacy transition, but baseline offers only status updates/interrupt/abandon. No new synthetic attempt/owner may be created. |
| Q7 | External policies: does a completed plan freeze for a new cycle (#383)? When may auto-rework create new attempts/revisions for appended tasks or failures (#427)? How do dynamic inputs/steering (#429/#430) interact with frozen snapshots? | **decision-needed upstream**, external inputs | Not answered by #434/#440; target must reference them and not implement contrary policy. Appended scope still needs its own attempt/evidence; snapshot boundary remains. |
| Q8 | Active-node editability uses mission state, while #437/#439 make status alone insufficient proof of ownership. What is the effective matrix state for an `active` node with no live attempt (stale status, unknown/legacy provenance)? | **decision-needed** (overlaps Q2/Q6) | #435 B4 documents raw-status over-refusal. Target must not treat raw `active` as ownership proof, but no ticket states the replacement classification for stale active-unowned. Do not invent an implicit unlock. |
| Q9 | Exact mapping for confirmed stop: which fresh Host observations count as "stopped/can no longer write workspace" for a cancellation timeout, absent catalog or quiet roster? How is evidence recorded and who may record/verify it? | Mostly **implementation choice** within #438/#439; owner sign-off if new operator attestation action/approval is introduced | #438 requires confirmed stop, not timeout/callback/restart; #439 requires observation evidence/last-confirmed time. Concrete observation source/ref format is handoff/implementation. Never treat unknown as stopped. |
| Q10 | Exact command/response schema and placement for explicit stop/interrupt, replace, return-for-retry, release-without-retry, plain release, and operator audit read; UI layout; new config/feature flags if any | **implementation choice** for internal design; **owner approval needed** for any new public tool/method/config/surface or gate/role change | #439 leaves UI layout/storage/field spelling to handoff and later approvals; #437/#438 fix behaviour, not names. No new public surface is mandated here. |
| Q11 | Plan-cycle close boundary and archive trigger for complete revision/attempt history when a campaign pauses/resumes/completes or reopens; how to represent archived cycles in reads | Mostly **implementation choice** using existing archive mechanism; **owner approval** if lifecycle/timing changes | #436/#439 require archive at cycle close and no trimming; baseline workflow can reopen on later plan extension. Implementers must define a cycle boundary that retains all authority and copies it on close; cannot silently drop data while workflow active. |
| Q12 | Exact digest algorithm/canonicalisation for per-node input, snapshot encoding/inline vs opaque reference, bounded reason/page sizes, schema field names, and whether the new ledger lives under `state.plan`, a new top-level state slice or both | **implementation choice** subject to owner-accepted schema versioning | ADR 0031–0033 require deterministic frozen input identity, replay/comparison, complete retention, no secrets and bounded summaries; they do not fix spelling or layout. Must be pinned by tests and docs before any implementation merge. |

## 7. File-by-file likely implementation map

Paths and current roles are grounded in #435 §7–§8 and the baseline source tree
at `e542378`. This is a map of likely touch points for future code missions, not
a claim that changes exist today. Some files will need only tests or generated
output; final ownership is for those missions to decide.

### 7.1 Domain and plan core

| File | Current role (rc.4 baseline evidence) | Likely target change |
|---|---|---|
| `domain/plan/edit.js` | Atomic hotEdit ops, CAS, state-based `editClassOf` (raw status), validation/refusals, hold release, plan-review invalidation (#435 A1.1–A1.11, B4) | Append immutable revision record/replay content; ensure refused/stale write nothing; supersede old pending intents; keep active content refusal; support effective-state/legacy matrix mapping once Q2/Q8/Q6 answered; preserve stable refusal reasons and one revision bump. |
| `domain/plan/state.js` | `PLAN_SCHEMA_VERSION`, `emptyPlanState`, `ensurePlanState`, graph/digest, plan slice validation, bounded `planReadView` (#435 §7.1) | Add schema/validators for revision log, frozen snapshot/digest/evidence history/attempt ledger or new slice; replay helpers; role-projected views/pagination; ensure bounded display arrays no longer sole authority. |
| `domain/plan/review.js` | Plan auto-review state machine, revision/digest gate, review records (#435 A1.11, A2.11) | Keep old verdicts immutable historical per revision/digest; new revision starts unpassed/pending; evidence records retained outside bounded display; gate new-revision spawn only. |
| `domain/plan/scheduler.js` | Admission readiness/budget/order; pending intent creation; manual adoption as transient `source:"manual"`; attention keys; action blockers (#435 A2.2–A2.6, B1, B3) | Stop adopting/owning manual runs; consult durable attempt owner/active attempt; claim writes authoritative attempt/snapshot with owner; manual ownership blocks spawn/review/merge for that node while others continue; pending intents bound and invalidation; attention stable/no duplicates; budget/queue behavior per Q4. |
| `domain/plan/reconcile.js` | Reconcile pending/running/roster/state attempts/Host liveness; holds; crash grace; prune scheduler attempts (#435 A2.6–A2.10, §7.2) | Reconcile against durable attempt ledger; record fresh observation outcomes/last-confirmed; live confirms same attempt, unknown/gone raises attention without duplicate/auto-retry; fenced only quarantine/confirmed stop; never prune authority; preserve holds/gates; quarantine append path. |
| `domain/state/schema.js`, `domain/state/semantics.js` | State v5 schema; optional/additive slices; validators; legacy tolerance (#435 §7.1, §7.3) | Add optional additive ledger/revision fields and deep validation hooks under chosen versioning; explicit unknown/legacy reader defaults; no rewrite of existing fields; types/validation tests. |
| `domain/missions/completion.js`, `domain/missions/lifecycle.js`, `domain/shapes/build.js` | Completion auth via `mission.owner`, roster state, mission status; lifecycle transitions including reopens; build statuses (#435 §2, §7.3) | Bind completion/terminal writes to current owning unfenced attempt; atomic manual ownership return; explicit failure/release semantics; status mutations do not imply ownership; gates unchanged; lifecycle mapping per Q2/Q6. |
| `domain/collab/spawn.js`, `domain/collab/spawn-context.js`, `domain/collab/roster.js` | Spawn record, `mission.owner`/generation, warm resume attempt/turn, roster sweeps (#435 A3.1, A3.5, §7.3) | Route manual spawn/warm resume through ownership registration; new manual attempt id/snapshot; plain messaging/roster observations never ownership; turn/attempt linkage and idle closure for #423; keep non-plan legacy semantics. |
| `domain/integration/liveness.js` | Host liveness observation and current dead/stopped attempt doctor rows (#435 §7.4) | Fresh observation evidence formatted for ownership/confirmed-stop; unknown explicit; derived checks flag mismatch only. |
| New domain module(s) (proposal) | No single ownership ledger exists today | Central pure ownership/fence/terminal/quarantine/queries/replay module(s) consumed by scheduler and manual paths; avoid scattering rules across scheduler/reconcile/tools; exact file names implementation choice. |

### 7.2 Application layer and tools

| File | Current role (rc.4 baseline evidence) | Likely target change |
|---|---|---|
| `app/scheduler.js` | Tick: lock → observe liveness → reconcile → pure evaluate → persist projection/attempts/pending/attention → release lock → execute actions; `claimScheduledAction`; `recordSchedulerActionFailure` (#435 A2.5–A2.7) | Write authoritative attempt/snapshot at claim with owner; use durable reconciliation; record Host call outcome unknown where not known; guard fence/terminal; never prune/overwrite authority; events/activity derived after commit. |
| `app/plan-control.js` | `registerCreatedPlan`, `armPlanReview`, `hotEditPlan`, `pauseScheduler`, `resumeScheduler`, `readPlanDag`, `readSchedulerStatus` (#435 A1.1, A1.11, A1.12) | HotEdit appends revision log/replay content; pause invalidates pending without cancelling live; resume fresh; create initial revision history; read views role-projected ownership/audit; plan-level evidence history. |
| `app/plan-review.js`, `app/plan.js` | Plan review rounds/human revise; plan creation/registration (#435 A1.11, A2.11) | Human revise shares revision log/new evidence rule; old passes retained historical, new revision unpassed; no inherited pass; approval gate unchanged. |
| `app/plan-action-gate.js` | Process-local repository action gate; manual paths outside it (#435 A2.7, B6) | May stay as in-process optimisation but all plan execution/ownership mutations must also use durable authority/claim serialisation; close B6 race coverage for manual paths. |
| `app/attempts.js`, `app/attempt-tokens.js`, `app/turns.js` | Child attempt records/cap 500, caller tokens, turn open/close (#435 §7.3, B2) | Link turns/attempts and close on terminal/idle; do not let child-attempt pruning destroy authoritative history; keep request token idempotency distinct from durable attemptId; plain wake/turn closure for #423; missing facts explicit unknown. |
| `app/spawn.js`, `app/spawn-context.js`, `app/spawn-flow.js`, `app/spawn-prechecks.js`, `app/checkCompletion.js` | Manual spawn/takeover preflight, record spawn, wake reconcile; warm resume; completion check (#435 A3.1–A3.5, B1, B2) | Unified registration for plan nodes; live transfer same attempt per chosen API; warm resume new manual attempt/snapshot; plain wake classification per Q5; completion bound attempt id and idempotent terminal; roster/status no longer authority; non-plan legacy preserved. |
| `app/mission.js`, `app/tower.js` | Mission updates, plan/mission facade wrappers, action gate use, completion path (#435 §2, §7) | Enforce Q2/Q8 status mutation policy without ownership fabrication; role projection/redaction on reads; no second bypass. |
| `tools/spawn.js`, `tools/send.js`, `tools/interrupt.js` | Manual spawn/takeover/wake/interrupt entry points (#435 A3.1–A3.4, B6) | Route through registration/ownership service; fence-first ordering for interrupt; replace/transfer/failure-choice wiring per approved API names; ACL/authorisation preserved. |
| `tools/views/status.js`, `tools/views/doctor.js` | Mission/agent status views, derived doctor rows (#435 §7.4) | Role-separated own-attempt vs operator audit presentation; new discrepancy/fence/legacy checks flag only, never repair; redact reasons/identities; derived output bounded. |

### 7.3 Host, adapters, generated contract/docs

| File | Current role (rc.4 baseline evidence) | Likely target change |
|---|---|---|
| `host/facade-runtime.js`, `host/scheduler-runtime.js` | Facade dispatch/ACL and scheduler runtime dispatch; passes `attemptId`/action token to spawn; runtime reconciliation (#435 A2.4, A2.11) | Enforce new/changed facade inputs and role redaction; carry durable attempt identity/snapshot and Host/runtime refs; expose cancellation confirmation evidence; keep async job/default and gate semantics. |
| `host/doctor.js`, `host/doctor-plan-review.js` | Derived doctor wiring; plan-review row (#435 §7.4) | Add ownership discrepancy/fence/legacy/unknown attention checks as derived redacted views; never auto-repair. |
| `host/tool-profiles.js` and facade registries | Tool/facade exposure and ACL/allow-lists; legacy names mapping (#435 §7, §8) | Authorise new/changed operator controls; deny workers/reviewers transfer/release; keep deprecated/legacy naming handling; avoid accidental retired-name surface. |
| `adapters/archive.js`, `adapters/persistence.js`, `adapters/lock.js` | Existing archive, atomic state persistence and state lock (#435 §6, #7; #439 reuse) | Copy complete cycle revision/attempt/evidence/action history on cycle close; atomic lock transactions; ensure archive holds authority copy; no sensitive content in ledger; degraded archive/derived I/O flagged. |
| `domain/config/schema.js` and config reference if needed | Config schema for existing spawn/scheduler/review settings | Only if Q4 or rollout adds/changes config; requires owner approval, generated config reference and tests. Otherwise unchanged. |
| `types/` (`types/index.d.ts` etc.), `docs/reference/tower-script.generated.md`, `docs/reference/tools.md`, `docs/reference/doctor.md`, `docs/reference/events.md`, `scripts/surface-baseline.json`, `scripts/pack-manifest.txt` | Generated/hand-written public contract and surface baseline | Regenerate via existing generators for approved API/type/doc changes; update surface baseline only per approved design; regenerate pack manifest; never hand-edit generated outputs. Current docs-only package updates only ADR index and pack manifest. |

## 8. Proposed implementation missions and rollout

Each stage is intended to be a small, independently reviewable mission with its
own tests. Stage boundaries may split further; dependencies are real: do not
ship manual-path changes before the durable ledger and atomic claim exist.
Owner decisions Q1–Q8 that affect a stage must be resolved before that stage's
public or policy-dependent work starts. Every stage includes its own red-first
adversarial tests and preserves non-plan legacy manual behaviour.

### Stage A — Foundations: schema, revision log, snapshots and evidence binding

- Scope: additive schema/validators for immutable revision log/replay content
  and frozen per-attempt snapshot/digest; hotEdit appends exactly one record on
  success and none on refusal/CAS; current plan pointer remains for future work;
  completed append/hold-release matrix retained; plan-level/per-attempt evidence
  records bound to revision/digest/attempt/commit; new revision starts unpassed
  while old verdicts stay historical. Pure domain first, no manual-control
  behaviour change yet.
- Likely files: `domain/plan/edit.js`, `domain/plan/state.js`,
  `domain/plan/review.js`, `domain/state/schema.js`, `domain/state/semantics.js`,
  `app/plan-control.js`, `app/plan-review.js`, `app/plan.js`, plus pure tests.
- Exit evidence: revision log/replay, refusal-no-entry, snapshot immutability,
  M5-edit-leaves-M6-untouched, new attempt/revision cannot inherit clean pass,
  completed append/hold release no worker; schema/legacy readers still load rc.4
  states; no regressions in existing plan/review suites.

### Stage B — Durable ownership ledger and unified registration

- Scope: authoritative attempt/owner/source/action history and node pointer;
  scheduler default ownership at claim; pending intent supersede atomically for
  manual spawn/takeover of planned nodes; live scheduled attempt transfer same
  attempt without stop/fence with actor/role/time/ref/reason/previous→new;
  workers/reviewers denied; manual completion atomic return; explicit
  return-for-retry/release-without-retry; unknown liveness owner preservation
  and attention; unified registration service/gate used by scheduler and all
  manual paths. Manual public API mapping per approved Q1/Q5; non-plan legacy
  semantics unchanged.
- Likely files: new ownership domain module; `domain/plan/{state,scheduler,reconcile}.js`,
  `domain/collab/{spawn,spawn-context,roster}.js`, `domain/missions/{completion,lifecycle}.js`,
  `app/{scheduler,attempts,spawn,spawn-context,spawn-flow,spawn-prechecks,checkCompletion,tower,mission}.js`,
  `tools/{spawn,send,interrupt}.js`, `host/{facade-runtime,scheduler-runtime}.js`.
- Exit evidence: scheduler-default ownership; manual registration/supersede;
  no duplicate with scheduler intent/claim races (including baseline B6);
  live transfer same attempt; only-node isolation; gates unchanged; completion
  auto-return; failure choices and plain release no retry; unknown liveness
  preserved across restart; workers cannot transfer; #423 paused-scheduler
  wake/rework regression.

### Stage C — Fencing, replacement, terminal idempotency and lifecycle hardening

- Scope: durable fenced state before Host cancellation; cancellation request
  outcome/unknown evidence; confirmed-stop observation gate before replacement;
  terminating/draining attention; quarantine append-only for late results;
  per-attempt terminal first-writer/idempotent receipt/conflict rejection and
  at most one follow-up; pause invalidation/no-replay and live-attempt
  continuation; re-execution new id/snapshot; completed append/hold release
  never start work; remove any remaining manual bypass in these controls.
- Likely files: new ownership/fence domain code; `domain/plan/{scheduler,reconcile,state}.js`,
  `domain/missions/completion.js`, `app/{scheduler,attempts,checkCompletion,plan-control,plan-action-gate}.js`,
  `tools/interrupt.js`, `host/{scheduler-runtime,facade-runtime}.js`,
  `app/spawn*.js` as needed for replace/transfer hooks.
- Exit evidence: fence-before-cancel ordering (including crash between),
  replacement refused through timeout/unconfirmed/restart and allowed only after
  confirmed stop; late completion/failure/review quarantined with zero node/
  evidence/owner/scheduler effect; duplicate terminal returns same receipt no
  double activity/action; conflict rejected; pause never cancels live attempt;
  resume doesn't rerun completed worker; active content edit refused after claim
  wins; old pending cannot claim after edit wins; completed append/hold release
  no worker.

### Stage D — Recovery, legacy classification, role-separated visibility and tool mapping completion

- Scope: recovery read model and startup reconciliation from durable owner plus
  fresh observation per ADR 0033 table; explicit unknown/reconciliation-needed
  for partial Host outcomes; legacy/unknown-provenance classification for rc.4
  records without fabrication, explicit operator confirmation path for
  unfinished legacy (per Q3/Q6); operator/Tower/doctor full redacted audit
  chain, worker/reviewer own-attempt-only projection, mismatch diagnostics no
  auto-repair; final manual facade mapping/ACL/rollout per Q1/Q2/Q5, generated
  docs/types/surface updates, CHANGELOG/COMPATIBILITY for public changes.
- Likely files: `domain/plan/{state,reconcile,scheduler}.js`, ownership module,
  `domain/integration/liveness.js`, `app/{plan-control,mission,spawn,spawn-context}.js`,
  `tools/views/{doctor,status}.js`, `host/{doctor,doctor-plan-review,tool-profiles,facade-runtime}.js`,
  `host/*` ACL/read paths, `docs/reference/*` generated, `types/*`,
  `scripts/surface-baseline.json`, locale if applicable.
- Exit evidence: every ADR 0033 recovery table row; restart after every crash
  window; legacy rc.4 states remain readable labelled, no synthetic facts, no
  auto-duplicate; old reviews remain historical only; operator view answers all
  #439 audit questions, worker/reviewer views redact other actors/reasons/
  narratives; doctor flags mismatches without repair; negative secret/raw-content
  leak tests; full access/ACL tests for every manual entry path and role.

### Stage E — Adversarial hardening, rollout and gate closure

- Scope: complete cross-stage adversarial state-machine/interleaving suite
  (red-first), property/model checks for invariants, generated docs/types and
  surface baseline checks, compatibility/rollout review, performance/bounds
  checks for paginated views and unbounded authority retention. Rollout is
  incremental by stage with non-plan legacy semantics preserved; any feature
  flag/config is not mandated and needs owner approval. No push/merge occurs in
  this docs mission.
- Exit evidence: full test matrix below passes at one tip; `git diff --check`;
  docs/philosophy/pack/generated/type/surface gates for changed code; no
  regressions in existing suites. A red-first test must fail against the
  pre-change baseline or an intentionally broken implementation before it
  passes.

## 9. Staged test matrix and validation gates

### 9.1 Test layers and proposed homes

Existing rc.4 suites provide baseline coverage (#435 §3); do not mistake them
for new-contract evidence. Proposed new/extended homes (names are
implementation choices; some rules belong in pure domain tests, some in real
state-lock/concurrency tests, some in facade/ACL/doctor tests):

- Proposed `tests/plan-revisions.test.mjs` — pure/application tests for
  revision log, replay, CAS/refusal, matrix, snapshots, evidence binding,
  completed append/hold release.
- Proposed `tests/plan-ownership.test.mjs` — ownership registration, live
  transfer, manual completion return, failure choices, unknown liveness, gates,
  budget per Q4.
- Proposed `tests/plan-fence-recovery.test.mjs` — fence/cancel/confirmed-stop,
  replacement gate, quarantine, terminal idempotency, restart/crash windows,
  retention/archive.
- Proposed `tests/plan-ownership-visibility.test.mjs` — role-separated views,
  audit questions, doctor discrepancy, legacy/unknown labels, redaction/leak
  checks, generated facade/types consistency.
- Extend existing `tests/plan-scheduler.test.mjs`,
  `tests/plan-r424-scheduler.test.mjs`, `tests/plan-review.test.mjs`,
  `tests/plan-facade.test.mjs`, `tests/interrupt.test.mjs`,
  `tests/concurrency.test.mjs`, `tests/spawn-context.test.mjs`,
  `tests/turns.test.mjs`, `tests/plan-r424-runtime.test.mjs` and property tests
  under `tests/property/` where the regression belongs. Add race tests using
  the real lock/store, not only pure functions, for claim/edit/pause/transfer/
  fence/terminal ordering. Add property/model tests for invariants 1–20.

### 9.2 Matrix

`RF` marks a red-first adversarial seed: write the test against the missing
target guard first and prove it fails on the rc.4 baseline (or an injected
broken implementation) before it passes.

| ID | Acceptance rule / source | Scenario and adversarial seed | Expected durable result | Test layer / home |
|---|---|---|---|---|
| REV-1 | #436 dec 6 — one complete immutable revision entry per accepted edit | Accepted edit including multi-op payload/reason; then many later edits; replay every revision and each node input; assert old entries unchanged | `plan.revision` +1 exactly once; one log entry with revision, previous, complete ops, actor/role, time, reason, resulting digest; replay reconstructs exact briefing/tasks/context/review input | Pure domain + application; plan-revisions |
| REV-2 | #436 dec 1, 6 — refusal/CAS no change, no log, no revision | Stale `expectedRevision`; invalid op/cycle/scope; active content edit; completed rewrite; terminal edit; each interleaved with valid pending action | Refusal code stable; state snapshot byte-identical; no revision increment/log entry; no runtime call; pending action unaffected unless valid edit superseded it | Pure + state transaction; plan-revisions |
| REV-3 | #436 dec 1; #438 dec 1–2 — active immutability vs scheduling gate | Active node with in-flight worker: retitle/retask/rewire/remove/defer refused `in-progress-immutable`; annotate/pause accepted; pause during worker run | Content/structural refused and running snapshot/prompt unchanged; pause sets scheduling flag only, emits no cancel, worker continues and reports | Pure + integration with real attempt; plan-revisions/fence-recovery |
| REV-4 | #436 dec 2; #438 dec 1, 5 — pause gates scheduling, not live attempt | Worker running when node and campaign paused; worker completes while paused; tick; resume; tick | Live attempt runs unchanged, completion/evidence stored; no next automatic step while paused; after resume required review starts from durable state; worker not re-run | State machine + scheduler runtime; fence-recovery |
| REV-5 | #438 dec 2, race rows 1–4 — pending invalidation/claim race | (a) hotEdit or pause commits before old intent claim; (b) claim commits before content edit; (c) same-revision digest drift; (d) resume after both | (a) old intent permanently unclaimable, claim rejects stale with audit, no runtime call, no old-plan worker; (b) edit refused; (c) rejected; (d) fresh decision only, never replay old intent | Real lock race + pure; plan-revisions/fence-recovery |
| REV-6 | #436 dec 3; #438 dec 7 — frozen attempt snapshot/immutability | Start attempt, save its revision/digest/input; hotEdit retitle/retask/remove/reorder future nodes; inspect attempt; new attempt on same node | Old attempt revision/digest/briefing/tasks/context/review byte-identical, never mutated; new attempt has non-reused id, own current revision/snapshot and owner | Pure domain + persistence; plan-revisions |
| REV-7 | #436 dec 4 — evidence tuple/new evidence/no global invalidation | Clean review for attempt A at revision r/digest d/commit c; edit node; old review read; new attempt/revision tries to cite old clean; plan auto-review pass on old revision then edit | Old review remains true historical for its tuple; new attempt/revision cannot inherit it and must earn own review/auto-review pass; new revision starts unpassed; unrelated nodes' reviews/attempts untouched | Pure evidence + plan review; plan-revisions |
| REV-8 | #436 dec 5 — impact set M5/M6 and dependencies | M5 running/completed while editing a different node M4; M6 unrelated; future dependent M7 of changed M5; remove future node with farther-future dependent | M6 attempt/evidence/status untouched; only not-started reachable future dependents affected; running attempts keep snapshots; completed not retasked; removal only touches future references/never past | Pure graph + application; plan-revisions |
| REV-9 | #436 dec 1; #438 dec 8 — completed append/hold release no work | Completed node with recorded tasks/review; annotate + append task; hold-release resume; attempt to start worker/expand clean coverage; explicit new attempt/revision for appended scope | History read-only; append adds record only; resume releases hold/continues only pending review/merge path; zero worker attempt; old review covers old snapshot only; new scope explicit gets new attempt/snapshot/evidence | Pure + scheduler integration; plan-revisions |
| REV-10 | #436 dec 1 — terminal immutable | `merged`/`abandoned` annotate/retitle/remove/rewire/retask/resume | All refused stable terminal reasons; no revision/log/attempt change | Pure + facade; plan-revisions |
| OWN-1 | #437 dec 1–2; #439 dec 1 — scheduler owns by default; durable record authoritative | Scheduler creates attempt; mutate roster active/absent or activity/status to contradict ledger; read ownership | Attempt records scheduler source/owner; durable owner/outcome wins over roster/status/Host presence; derived disagreement flagged, not adopted | Pure + state-lock; plan-ownership |
| OWN-2 | #437 dec 3 — explicit registration of planned node; only node affected | Scheduler has pending unclaimed intent for node X, independent Y ready; authorised manual spawn/takeover X | One transaction registers manual-owned attempt for X with snapshot, supersedes X pending intents; Y continues; scheduler does not spawn/review/merge X; no duplicate | Real lock race + scheduler; plan-ownership |
| OWN-3 | #437 dec 4; #438 record 7 — live transfer same attempt | Scheduler worker live/running; authorised operator takes over same node; worker keeps producing/reporting; independent node runs | Same attempt id/running process continues; owner scheduler→manual with audit actor/role/time/ref/reason/previous→new; no stop/fence/cancel/new attempt; scheduler stops X advancement, Y continues; X completion returns ownership | Integration/lock + pure; plan-ownership |
| OWN-4 | #437 dec 5; #438 — scope and gates unchanged | Takeover attempts on planned/paused/blocked/active/completed-with-hold per role; merged/abandoned; run review/acceptance/merge gates after manual work | Eligible nonterminal roles allowed; terminal refused; no gate waived or bypassed by manual ownership; manual must satisfy same protocol/review/evidence/human gates | Facade/application; plan-ownership/visibility |
| OWN-5 | #437 dec 6 — one recorded entry path; workers never transfer | For plan node: spawn, wake stopped/ended, warm resume, takeover each attempted; plain message to running owned; worker/reviewer attempts acquire/transfer; non-plan mission legacy spawn/wake | Every execution-creating/re-awakening call registers manual-owned attempt or refuses without unregistered attempt; plain message leaves owner; worker/reviewer denied with no write; non-plan keeps legacy manual semantics | Facade/ACL + application; plan-ownership/visibility |
| OWN-6 | #437 dec 8 — completion auto-return | Manual-owned worker completes while scheduler active; duplicate completion; manual completion while campaign paused | Durable completion atomically releases manual marker; scheduler resumes normal review/merge/next gates exactly once; paused node records return but waits to resume; duplicate receipt no extra step | Integration/lock; plan-ownership |
| OWN-7 | #437 dec 8 — explicit failure choices; plain release no retry | Manual attempt fails/interrupted/abandoned; operator does nothing; then return-for-retry; separately release-without-retry; plain release | No silent requeue without choice; return-for-retry keeps failed history, releases ownership, node eligible under normal policy to start fresh attempt (confirmed-stop if needed, new id/snapshot); release-without-retry releases only and leaves paused/blocked; plain release never retries | Integration + state machine; plan-ownership |
| OWN-8 | #437 dec 9; #439 dec 3–4 — unknown liveness preserves owner | Restart/unreadable Host for scheduler-owned and manual-owned unfinished attempt with live/absent/gone/unknown observations; tick repeatedly | Durable owner unchanged; alive reconciles same attempt (manual never silently scheduler-claimed); unknown/gone records observation, attention, zero duplicate/auto-retry; operator explicit release/retry/takeover only | Host observation injection + restart; plan-ownership/fence-recovery |
| OWN-9 | #437 dec 7 — only authorised actors; audit fields | Unauthorised worker/reviewer/towerless actor attempts take/transfer/release; authorised tower/human actions with/without reason; inspect action log | Unauthorised refused before write; each authorised change appends actor/role, call/session ref, time, bounded reason, previous→new owner/state; no personal/secret fields; worker/reviewer view redacted | Facade ACL + pure; plan-ownership/visibility |
| OWN-10 | #437 dec 1; #438 — no second bypass/manual isolation | Manual-owned X live; operator attempts pause/read-only/scheduler-legal edit while scheduler runs Y; attempt active content edit/bypass gate | Pause/read-only/legal edits follow matrix; manual attempt isolated to X; scheduler continues Y but won't touch X; gates/claim rules not bypassed; completion reconciles and advances downstream | Integration + facade; plan-ownership/fence-recovery |
| OWN-11 | #435 §5 Q4 / #437 open assumption — budget/queue accounting | max live worker budget 1; manual-owned live X plus ready independent Y; takeover/transfer; release | Behaviour matches owner answer to Q4; no over-budget spawn or starvation; test pins whether manual consumes slot/frees capacity. Until answered, mark expected result TBD owner decision, not assumed | Scheduler integration; plan-ownership (blocked on Q4) |
| FEN-1 | #438 dec 3 — fence before cancel | Explicit stop/interrupt/replace of live attempt; intercept Host cancel callback delayed/never called/returns success or failure; inject crash after fence commit before cancel | Durable fenced state + action/ref/time/reason/prev→new committed before first Host cancel; fenced attempt cannot commit completion/review/merge/node mutation regardless callback; crash leaves fenced forever | Ordering spy + real lock/crash fixture; fence-recovery |
| FEN-2 | #438 dec 4 — confirmed stop required before replacement | Fence live attempt; cancellation returns/timeout; callback alone; scheduler restart; unconfirmed observation; no replacement until fresh observation proves stopped/cannot write; then replace | Node stays terminating/draining with attention; replacement start refused for callback/timeout/unconfirmed/restart; after confirmedStop evidence, new attempt new non-reused id with snapshot of current planRevision allowed; old fenced immutable | Integration/Host observation + pure; fence-recovery |
| FEN-3 | #438 dec 5 — late results quarantine only | Fence attempt A; start newer attempt B (after confirmation); A later reports completion/failure/review/merge; also late A result for paused/active node; inspect audit | Late results appended only to A history as quarantined/ignored with bounded metadata; B/node status/evidence/ownership/scheduler untouched; no review/merge/advance; operator view shows reported-but-refused clearly | Integration + state inspection; fence-recovery/visibility |
| FEN-4 | #438 dec 6 — first terminal write idempotency | Current owning unfenced attempt reports completion; concurrently/repeated duplicate same completion/verdict/second terminal; conflicting second outcome; non-owning older attempt reports | Only current owning unfenced attempt accepted; state-locked first write wins with at most one follow-up/activity; duplicate returns existing receipt no new attempt/activity/action; conflicting rejected without overwrite; non-owning rejected/quarantined per state | Real lock race + deterministic receipts; fence-recovery |
| FEN-5 | #438 dec 7 — re-execution new attempt/snapshot | Re-execute same node after failure/return-for-retry or replacement; inspect ids/snapshots/evidence | Node id retained; new non-reused attempt id and frozen current snapshot; old attempt/reviews untouched; new clean evidence required; no old ids reused | Pure + application; plan-revisions/fence-recovery |
| FEN-6 | #438 decision 1/invariants; #423 — pause vs stop; paused-scheduler wake/rework | Campaign paused with scheduler; manual worker woken for rework longer than one tick (no status flap); idle closure; then completion; resume. Also pause a live scheduler attempt | Manual wake registers manual-owned attempt if qualified; worker continues, no auto-pause `worker-settled-unfinished`/`worker-died`, no status churn/duplicate attention; wake turn closes with non-null outcome; one completion recorded; zero scheduler auto-actions while paused; resume continues from durable state without rerunning worker | Integration runtime + turns; plan-ownership/fence-recovery; this is the #423 regression |
| DUR-1 | #439 dec 1, 8 — one authority atomic with node state; derived never proof | Persist ownership/fence/terminal with node status; simulate activity/roster/doctor lag or conflict; crash before derived write | Durable state + archive copy is sole truth; state-lock transaction updated node/attempt/action atomically; mismatching derived flagged by doctor, never rewrites owner or triggers death/retry; no partial state | State-lock + doctor; fence-recovery/visibility |
| DUR-2 | #439 dec 2 — minimum attempt record/action chain/missing unknown | Start attempt with known and missing refs; perform acquire→transfer→fence→confirmed stop→release/terminal; inspect record; append late quarantine | All required fields present; ordered action records carry actor/role/time/ref/reason/prev→new/confirmation; missing facts explicit `unknown`; immutable after terminal except quarantine append; no invented provenance | Pure schema/state + application; fence-recovery |
| DUR-3 | #439 dec 4 — partial observation/crash windows | For each §4.5 window inject crash before/after commit or lost Host response; restart and reconcile; retry idempotently after lost response | Uncommitted = old state only; committed = new state survives even without response/derived; unknown call outcome stored/computed as reconciliation-needed, not success/failure; fresh alive observation reconciles same attempt; retry duplicates receipt/no double effect | Crash fixture + store restart; fence-recovery |
| DUR-4 | #439 dec 3–4 — recovery decision table | Table-driven test of all rows: terminal, fenced, scheduler alive/gone/unknown, manual alive/gone/unknown, pending intent no attempt, legacy unfinished | Each row matches ADR 0033 §4 exactly: terminal ignores liveness/no action; fenced forever/quarantine/replacement gate; alive same attempt; manual alive stays manual; gone/unknown repo records attention no retry/duplicate; pending revalidates/discards fresh never death; legacy visible/label/confirmation no auto duplicate | Recovery harness with injected Host catalog/observation; fence-recovery/visibility |
| DUR-5 | #439 dec 5 — legacy labelled, no fabricated facts | Load realistic rc.4 states: open wake turn without attempt, adopted `source:"manual"` run null ids, scheduler summary without digest/owner, active roster row without run, active-unowned needs-human, old reviews; upgrade/read/tick | All readable as legacy/unknown-provenance; no synthetic attempt/timestamp/owner/evidence; old reviews historical only; unfinished legacy stays visible, no auto duplicate; explicit operator confirmation required before transition; existing fields byte-identical | Fixture compatibility + doctor; plan-ownership-visibility |
| DUR-6 | #436 dec 6; #439 dec 6 — complete retention/archive | Many edits/attempts including failed/interrupted/fenced/quarantined; paginate displays; close cycle/archive; read archive; run pruning paths | Every revision and attempt/action/fence/quarantine retained in durable state and archive; authoritative counts complete; no rolling trim even after display/prune limits; paginated read returns all authority; archive replay/review works | Pure/application + archive fixture; fence-recovery |
| DUR-7 | #439 dec 6 — no secrets/raw content in ledger | Inject canary credentials/tokens/secrets/raw prompts/tool output/model messages/transcript/CoT in runtime payloads/reasons; serialize authoritative ledger, archive copy, activity/doctor/inspect outputs; inspect stored record | Ledger contains identifiers/digests/states/times/actor/roles/bounded reasons/refs only; payload canaries never appear (only opaque refs under existing access); bounded reasons reject/truncate raw secrets by policy (reasons are operator-provided metadata, not content dumps); no second copy in derived outputs | Negative serialization scan + redaction unit tests; plan-ownership-visibility |
| DUR-8 | #439 dec 7, 9 — role-separated visibility and audit answers | Same rich ownership chain/fence/quarantine/unknown/mismatch read as operator, Tower, doctor; as worker/reviewer owning own attempt and as unrelated worker/reviewer; check every audit question | Operator/Tower/doctor get full chain: current revision, per-node attempts/digests, owner/source, every transition actor/role/ref/time/reason/evidence, freshness/last-confirmed, action-needed, quarantine facts, mismatches; workers/reviewers get only own attempt identity/frozen input/digest/necessary state, no others' actors/reasons/narratives; all bounded summaries/opaque refs; derived equally redacted; display pagination never drops authority | Facade role matrix + serialization tests; plan-ownership-visibility |
| DUR-9 | #439 decisions 1, 7; #435 B3/B4 gaps | Derived activity/doctor disagrees with ledger; mismatch diagnostics; legacy active-unowned editing/stopping attempt | Doctor flags discrepancy and attention; no auto-repair/ownership rewrite; no duplicate attention per timestamp churn; explicit confirmation path per Q6 without fabricated provenance | Doctor/activity fixture; plan-ownership-visibility |

### 9.3 Validation gates for future code

Future implementation missions must run the repository gates relevant to their
changes, not only their new tests. At the baseline `package.json` exposes the
aggregate `npm run check` and individual scripts including `npm test`,
`npm run test:property`, `npm run docs:check`, `npm run docs:check:philosophy`,
`npm run docs:check:generated:facade`, `npm run docs:check:generated:tools`,
`npm run docs:check:generated:types`, `npm run docs:check:generated:events`,
`npm run docs:check:generated:config`, `npm run docs:check:components`,
`npm run docs:check:generated:locale`, `npm run docs:check:generated:shapes`,
`npm run surface:check`, `npm run architecture:check`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run types:check`, `npm run domain:check`,
`npm run pack:check`, and the blocker/deny/shape/workflow/support audits. Inspect
`package.json` and the generated/manifest scripts for exact current commands;
do not hand-edit generated references or the pack manifest. Run `git diff
--check` before commit. Any new facade method/input/output, tool, config key,
event, doctor row or locale text requires its generator and the matching docs,
surface and type gates; any new public tool or surface count needs owner
approval first.

### 9.4 Status of this package at 3.0.0-rc.4

This #440 deliverable is docs-only on its mission branch: the proposed ADRs
0031–0033, this handoff, ADR index rows and the regenerated pack manifest. It
changes no product code, tests, generators, changelog or runtime state. The
real checks for this package are the docs, philosophy and pack gates run in the
mission worktree plus `git diff --check`; implementation of the target contracts
above is entirely future work and remains **not implemented at 3.0.0-rc.4**.
