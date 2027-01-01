# Hot-edit ownership adversarial closure and implementation handoff (#455)

- Status: **implemented and gated on 2026-12-30** for tickets #444–#455 on
  `feat/443-hot-edit-ownership` (mission M374). This note is an implementation
  handoff and evidence record, not an ADR; it changes no accepted decision and
  does not release, tag or publish.
- Authority: accepted [ADR 0031](../adr/0031-hot-edit-revisions-and-attempt-snapshots.md),
  [ADR 0032](../adr/0032-execution-ownership-and-handoff.md),
  [ADR 0033](../adr/0033-durable-attempt-history-and-recovery.md), the #443
  spec decisions Q1–Q12 and the [design handoff](hot-edit-ownership-handoff.md).
  The design handoff keeps its rc.4 baseline text as history; its target
  contracts are implemented by #444–#455.
- Model: one additive, optional `plan.attemptLog[]`/`revisionLog[]`/
  `evidenceLog[]`/`legacyResolutions[]`/`cycle` authority on existing schema
  **v5**. No persisted schema-version bump, no destructive migration, no new
  model-facing tool, config key, approval gate or UI layout.

## 1. Closure evidence added by #455

| Artefact | Purpose |
|---|---|
| [tests/ownership-adversarial.test.mjs](../../tests/ownership-adversarial.test.mjs) | 13 public-boundary/Host-boundary adversarial scenarios over real temporary Git repositories, injectable Host/catalog/clock and durable reopen. |
| [tests/property/ownership-durability.prop.mjs](../../tests/property/ownership-durability.prop.mjs) | 7 bounded PR-tier fast-check properties over the pure durable time-domain authority. |
| This file | ADR/ticket enforcement map, adversarial matrix, property inventory, mutation-proof table and final gate record. |

The new suites reuse the existing real-repository harness in
[tests/helpers/ownership-transfer-harness.mjs](../../tests/helpers/ownership-transfer-harness.mjs)
and [tests/helpers/manual-ownership-harness.mjs](../../tests/helpers/manual-ownership-harness.mjs);
they do not pre-stage a successful terminal outcome or bypass the state lock.
The runbook gained concrete unavailable/unknown/recovered operator actions and
the scheduler reference links this closure note; property case counts in
[tests/README.md](../../tests/README.md) were reconciled to the measured suite.

## 2. Adversarial integration matrix (#455)

Every row below is a real test in `tests/ownership-adversarial.test.mjs` unless
another file is named. All assert authoritative durable state, actor/attempt
audit, absence of a second writer/duplicate Host launch or duplicate audit, and
preservation of earlier history/gates.

| Scenario | Automated coverage | Key authoritative observations |
|---|---|---|
| Concurrent edit vs claim/start — edit wins | `edit before claim supersedes the unstarted old-revision intent...` | Revision 2 committed; stale pending cancelled `superseded`/`plan-revision-changed`, zero attempts/Host launches for old intent; fresh tick mints one attempt frozen at revision 2. |
| Concurrent edit vs claim/start — claim wins | `claim before edit serialises to one scheduler-owned old-snapshot attempt...` | One scheduler-owned revision-1 attempt/launch; live content edit refused `in-progress-immutable` with byte-identical attempt state and no revision; allowed annotation advances future revision only, snapshot/owner unchanged; no duplicate tick launch. |
| Takeover vs unclaimed pending intent | `takeover of an unstarted node atomically supersedes its unclaimed pending intents...` | One manual-owned attempt with operator acquire audit; every M1 pending intent (worker + stale reviewer) removed/cancelled, stale replay launches nothing; independent M2 launches normally and both slots stay accounted. |
| Stop/fence vs late worker terminal/evidence/merge | `fenced worker mutation rights are revoked before Host cancellation...` | Fence persisted on disk before the Host interrupt; late completion refused/quarantined only; late evidence rejected; merge refused; tick blocks `terminating`; tasks/mission/reviews/evidence/activation count unchanged. |
| Stop/fence vs late reviewer verdict/review/merge | `fenced reviewer cannot submit a late verdict...` | Operator fence only (self-fence denied); late clean verdict refused/quarantined on reviewer attempt; reviews/evidence/worker history/activity unchanged; merge refused and tick advances nothing. |
| Confirmed-stop + replacement vs late old-worker output | `confirmed stop and fresh replacement against a real Git worktree...` | Premature replacement refused with zero writes/launches; fresh bound inactive catalog confirms; duplicate confirm no-op; old record immutable across edit/replacement; replacement writes/commits real Git; old worker late task/completion cannot change replacement Git, state, evidence or gates; reopen preserves both records. |
| Simultaneous duplicate/conflicting terminal reports | `simultaneous terminal reports serialise to one accepted receipt...` | Two concurrent real completions yield exactly one accepted report; one terminal receipt; rejected conflict quarantined only. Same-report retry returns identical receipt with byte-identical state/activity/evidence; repeated conflict dedupes quarantine with no write/audit; reopen retains one result. |
| Crash/reopen at every write boundary | `crash/reopen after every durable write boundary...` | Fresh `Tower.open` + load after hotEdit, scheduler claim, live transfer, fence, confirmed stop, replacement registration and terminal completion equals persisted authority and writes nothing; only committed effects/launches exist, duplicates/replays are no-ops, old records byte-identical. |
| Unknown liveness/unreadable catalog — manual | `unreadable catalog and unknown liveness never forge confirmed stop...` | Unreadable catalog recovery records explicit `unknown`, keeps manual owner/attempt/capacity, raises attention, zero duplicate launches; unreadable confirmStop refuses `catalog-unavailable` with byte-identical state; replacement refused; reopen preserves unknown/unconfirmed; live catalog still refuses `execution-live`. |
| Unknown liveness/gone — scheduler | `scheduler-owned unknown/gone liveness blocks with attention...` | Inactive/gone catalog observation stays active scheduler-owned `unknown`, reason `catalog-activity-inactive`, blocked `liveness-unknown`, worker attention, no retry/duplicate; repeat tick no-op; reopen preserves same attempt/owner/blocked state. |
| Mixed legacy and new cycles | `mixed legacy rc.4 records and new authoritative cycles stay labelled...` | rc.4 state readable labelled `legacy / unknown-provenance`, bytes unchanged by reads; legacy content edit/implicit spawn refused; new M3 revision/attempt operates normally while M1/M2 stay labelled; explicit `resolveLegacy` records audited attestation, moves M1 to paused, creates no synthetic attempt/confirmed-stop/revision; reopen preserves mixed history. |
| Archive close and legal extension | `campaign close archives the complete hot authority...` | Real close tick moves revision/attempt/evidence/ownership/fence/confirmed-stop/quarantine payload unchanged into `archive/plan-cycles/plan-cycle-1.json`; hot plan compact; public read hydrates it; legal hotEdit reloads archive first, reopens cycle seq 2, appends rev N+1 and keeps every old record; stale replay CAS-refused; fresh claim continues attempt seq N+1 with new unique id; archive bytes immutable. |
| Worker/reviewer role-redaction sentinels | `role-redaction sentinels: operator audit sees the chain...` | Operator audit exposes all three attempts and bounded sanitized acquire/reviewer/other reasons; worker and reviewer views expose only own attempt/digest/frozen snapshot, never other reasons/refs/operator audit/withdrawn content; credentials/Bearer/raw prompt/tool output/transcript/reasoning/report sentinels absent from plan ledgers, role views, activity and doctor; existing raw mission completion store remains the sole positive-control copy. |

### Existing suites kept as the per-ticket regressions

The matrix complements, rather than replaces, the focused ticket suites:
`tests/plan-revisions.test.mjs`, `tests/plan-attempt-snapshots.test.mjs`,
`tests/manual-ownership-registration.test.mjs`,
`tests/manual-ownership-rework.test.mjs`,
`tests/manual-ownership-scheduler.test.mjs`, `tests/ownership-transfer.test.mjs`,
`tests/ownership-lock-scope.test.mjs`, `tests/ownership-fence-terminal.test.mjs`,
`tests/ownership-confirmed-stop.test.mjs`,
`tests/ownership-manual-choices.test.mjs`,
`tests/plan-restart-recovery.test.mjs`, `tests/plan-recovery-domain.test.mjs`,
`tests/plan-legacy-domain.test.mjs`, `tests/plan-legacy-resolution.test.mjs`,
`tests/ownership-archive.test.mjs`, `tests/ownership-audit-visibility.test.mjs`,
`tests/doctor-ownership.test.mjs`, `tests/plan-ownership-doctor.test.mjs`,
`tests/plan-wake-authority.test.mjs`, `tests/plan-scheduler.test.mjs`,
`tests/plan-review.test.mjs`, `tests/plan-r424-runtime.test.mjs` and the full
offline/property suites.

## 3. Property-based durable time-domain invariants (#455)

`tests/property/ownership-durability.prop.mjs` adds 7 cases. Each claim is
registered through the shared `runProperty` harness in
`tests/property/helpers/harness.mjs`, with explicit bounded sequence
generators. The cases follow the PR tier (three seeds at 100 runs each) and
the long tier (one random seed at 2,000 runs), and inherit the harness's
seed/path replay, failure artifacts and tier logs. A local PR-tier run of
this file takes about 1.5 seconds.

| Property case | Invariant proven |
|---|---|
| `revisions are monotonic and consume-only-on-accepted...` | Every generated retitle/annotate advances revision +1 and appends one digest-bound record; stale CAS and invalid edits leave state bytes identical and consume no number; all earlier revision records stay byte-identical. |
| `historical attempt snapshots, terminal records and evidence stay byte-identical...` | Frozen snapshot/digest and terminal receipt/release remain immutable across generated later edits; new attempt gets a new id/seq/current-revision digest and cannot overwrite old evidence; historical revision/attempt/evidence records stay byte-identical. |
| `at most one owning attempt per live node...` | Generated scheduler/manual/transfer/failure-return cycles keep unique monotonic attempt ids/seq and exactly one active owning attempt while live; competing acquire is refused without mutation; live transfer preserves id/snapshot and appends actor/role/ref/reason previous→new audit; accepted completion/failure-return atomically releases manual ownership; all snapshots immutable. |
| `first terminal write wins once...` | Arbitrary terminal outcome/digest submissions: first write alone terminalizes with one receipt; compatible duplicates are pure no-ops; conflicts never change outcome/time/receipt/snapshot/ownership and only append/dedupe quarantined history; fence after terminal is refused byte-identically. |
| `missing, stale, unreadable or mismatched evidence never forges confirmed stop...` | Generated sequences of 14 invalid/missing observation classes never record `confirmedStop` or alter fence/owner/snapshot/ownership; complete fresh bound authoritative inactive observation is the only accepting control, appends once, never unfences/terminalizes; active/missing targets cannot be pre-confirmed. |
| `derived or unreadable recovery observations never grant, transfer, release or confirm...` | Missing/unavailable/unreadable/absent/live/unknown/forged-field recovery observations may record only bounded observation metadata; manual owner, active state, snapshot/ownership stay unchanged, never stop/fence/receipt; only explicit live observation is live, all else unknown. |
| `close/archive/reopen/legal extension preserves every record...` | Generated 1–4 closed/reopened epochs: archive digest/payload equals complete authority; closed hot plan strips authority and validates; restore is deterministic/lossless; reopen opens next cycle without changing records; legal extension appends revision/attempt/evidence after archived maxima with no loss, renumber, duplicate or reuse; earlier arrays stay byte-identical. |

Existing plan property files remain green and complementary:
`plan-revisions.prop.mjs` (5 cases: canonical JSON/hash determinism,
normalization, absent-vs-null, snapshot sensitivity, append/refusal history),
`plan-attempts.prop.mjs` (5: snapshot determinism/role/priority sensitivity,
transfer identity/audit chain, unbound reviewer no-op, survey freeze, monotonic
ids/counters) and `plan-scheduler.prop.mjs` (5: atomic acyclic hot-edit,
topological ranks, idempotent budget ticks, starvation fairness, scope overlap).
Measured property inventory: **16 files / 150 cases** (up from 15/143 before
#455). Of those 150 cases, 119 register through `runProperty` and the 13
older `plan-*` cases call `fc.assert` directly with fixed run counts totalling
1,390 per run; the remaining 18 are deterministic static/frozen assertions.
Accordingly a green PR-tier run generates 119 × 3 seeds × 100 runs + 1,390 =
**37,090 inputs**, and a green long-tier run 119 × 2,000 + 1,390 = **239,390
inputs**. R504 review caught the original direct `fc.assert` calls here and
an unmeasured blanket formula; both are corrected at this tip.

Since #464, `tests/property-harness.test.mjs` (source analyzer
`tests/property/helpers/harness-guard.mjs`) enforces this inventory on every
offline run: all `tests/property/**/*.prop.mjs` files are scanned, every
harness registration must come from the shared `runProperty` harness with the
tier plan above (PR 3 seeds × 100 runs, long 1 seed × 2,000 runs) and no
unallowlisted `numRuns` override, direct `fc.assert`/`fc.check` calls are
rejected outside the narrow versioned allowlist for the three legacy `plan-*`
files (each entry pins its expected `numRuns` list and fixed-input total), and
the literal figures in this section and [tests/README.md](../../tests/README.md)
are compared with the counts recomputed from source. Adding a direct call,
changing a legacy `numRuns`, adding a harness override or editing a documented
total without the matching source change therefore fails the guard; no harness
`numRuns` override is currently allowlisted.

## 4. ADR 0031–0033 decision enforcement map

`Symbol` names are actual exports/helpers, not proposed names. Primary tests
include the focused suites and the new #455 matrix/properties above.

### ADR 0031 — revisions, snapshots, evidence and time domain

| Decision | Actual enforcement point(s) | Primary regression evidence |
|---|---|---|
| §1 Time-domain future supply; past immutable | `domain/plan/edit.js` `applyHotEdit`/`editClassOf`; `domain/plan/revisions.js` `appendPlanRevision`; `domain/plan/attempts.js` `canonicalPlanAttemptSnapshot` | `plan-revisions.test.mjs`, `plan-attempt-snapshots.test.mjs`, matrix rows 1–2, properties `revisions...`, `historical attempt...` |
| §2 Editable matrix and `expectedRevision` CAS | `domain/plan/edit.js` `applyHotEdit`/`requireEditable`; `app/plan-control.js` `hotEditPlan`; `domain/plan/legacy.js` `legacyActiveUnownedEditRefusal` | `plan-revisions.test.mjs`, `plan-legacy-resolution.test.mjs`, matrix rows 2/11, property `revisions...` |
| §3 Pause/resume are scheduling gates; pending claims revalidate | `app/plan-control.js` `pauseScheduler`/`resumeScheduler`; `app/scheduler.js` `claimScheduledAction`/`executeScheduledActions`; `domain/plan/scheduler.js` `scheduledActionBlocker`/`evaluateScheduler`; `domain/plan/ownership.js` `schedulerClaimOwnershipBlocker` | `plan-scheduler.test.mjs`, `ownership-fence-terminal.test.mjs` paused completion, matrix rows 1–3, properties `revisions...`, `at most one owning...` |
| §4 Every attempt freezes revision/digest/input at start | `domain/plan/attempts.js` `canonicalPlanAttemptSnapshot`/`planAttemptSnapshotDigest`/`linkPlanAttemptRuntimeInState`; `domain/plan/ownership.js` `appendScheduledPlanAttempt`/`appendManualPlanAttempt`; `app/scheduler.js` `claimScheduledAction` write-ahead | `plan-attempt-snapshots.test.mjs`, `manual-ownership-registration.test.mjs`, matrix rows 1–3/6/8, properties `historical attempt...`, `at most one owning...` |
| §5 Evidence bound to `(revision,digest,attempt,commit)`; new input earns new evidence | `domain/plan/evidence.js` `appendPlanEvidence`/`appendPlanReviewEvidence`/`reviewSubmissionBinding`/`evaluateReviewEvidence`/`evaluateAcceptanceEvidence`; `domain/plan/attempts.js` `canonicalPlanAttemptSnapshot` reviewer subject | `plan-attempt-snapshots.test.mjs`, `plan-review.test.mjs`, `review-*.test.mjs`, property `historical attempt...` |
| §6 Impact limited to not-yet-started dependency-reachable nodes | `domain/plan/edit.js` `applyHotEdit` operation validation/affected-set handling; `domain/plan/revisions.js` canonical snapshots | `plan-revisions.test.mjs` impact-set/replay assertions, `plan-scheduler.prop.mjs` atomic acyclic hot-edit, `ownership-transfer.test.mjs` independent node isolation |
| §7 Immutable complete revision history; no rolling trim | `domain/plan/revisions.js` `appendPlanRevision`/`planRevisionLogError`/`replayPlanRevision`; `domain/plan/cycle.js` complete payload; `domain/state/schema.js`/`domain/plan/state.js` validation | `plan-revisions.test.mjs`, `plan-attempts.prop.mjs` no-trim proofs, `ownership-archive.test.mjs`, matrix row 12, properties `revisions...`, `close/archive...` |
| §8 Completed append/hold-release starts no worker; old approval never covers new scope | `domain/plan/edit.js` completed matrix; `domain/plan/ownership.js` `completedNodeHasFreshWork`/`checkManualPlanAttemptEligibility`; `app/plan-ownership.js` wake/replacement preflights | `plan-revisions.test.mjs`, `plan-attempt-snapshots.test.mjs`, `plan-wake-authority.test.mjs`, `manual-ownership-registration.test.mjs`, `ownership-transfer.test.mjs` gate refusals |
| §9 Fenced/late results never evidence; only owning unfenced writes; confirmed replacement | `domain/plan/terminals.js` `fencePlanAttemptInState`/`arbitratePlanAttemptTerminalInState`/`appendPlanAttemptQuarantineInState`; `domain/plan/confirmed-stop.js` `evaluateConfirmedStopEvidence`/`planAttemptHasConfirmedStop`/`fencedAttemptReplacementRefusal`; `app/plan-terminals.js` `evaluateWorkerCompletionInState`/`evaluateReviewSubmissionInState` | `ownership-fence-terminal.test.mjs`, `ownership-confirmed-stop.test.mjs`, matrix rows 4–6/8–9, properties `first terminal...`, `missing...evidence` |

### ADR 0032 — durable ownership, takeover, stop/replace, return and authority

| Decision | Actual enforcement point(s) | Primary regression evidence |
|---|---|---|
| §1 Scheduler owns by default; attempts carry durable owner/source; derived never proof | `domain/plan/ownership.js` `appendScheduledPlanAttempt`/`activePlanAttemptForNode`; `domain/plan/attempts.js` `planAttemptLogError`/`planAttemptForAction`; `domain/plan/state.js` durable plan validation | `plan-attempt-snapshots.test.mjs`, `ownership-transfer.test.mjs`, matrix rows 1–3/9, properties `at most one owning...`, `derived...recovery` |
| §2 Only authorised operators acquire/transfer/release; complete audit; no self-ownership | `domain/plan/ownership.js` `requireOperator`/`checkManualPlanAttemptEligibility`/`transferLivePlanAttemptInState`; `domain/plan/terminals.js` `requireOperator`/`fencePlanAttemptInState`; `domain/plan/choices.js` `requireOperator`/`applyManualOwnershipChoice`; `domain/plan/confirmed-stop.js` actor gate; `domain/facade/acl.js` tower-only ACL | `ownership-transfer.test.mjs`, `ownership-manual-choices.test.mjs`, `ownership-confirmed-stop.test.mjs`, matrix row 13 + reviewer self-fence refusal, properties `at most one owning...`, `missing...evidence` |
| §3 Unified registration for manual execution; plain message does not change owner; non-plan legacy unchanged | `app/plan-ownership.js` `registerManualPlanAttempt`/`registerManualWakeAttempt`/`attachManualPlanOwnershipToOperational`; `domain/plan/ownership.js` `appendManualPlanAttempt`/`checkManualPlanAttemptEligibility`; spawn/wake call sites in `app/spawn-context.js`, `app/plan.js` etc. | `manual-ownership-registration.test.mjs`, `manual-ownership-rework.test.mjs`, `ownership-transfer.test.mjs`, matrix rows 3/8/13, property `at most one owning...` |
| §4 Explicit takeover: unstarted registration supersedes pending intents; live transfer same attempt, scheduler stops node only | `app/plan-ownership.js` `takeoverPlanOwnership`; `domain/plan/ownership.js` `transferLivePlanAttemptInState`/`detachSchedulerNode`/`appendManualPlanAttempt`; `app/scheduler.js` claim blocker | `ownership-transfer.test.mjs` (live, write-ahead, unstarted, concurrency), matrix rows 3/8/13, properties `at most one owning...` |
| §5 Any non-terminal eligible node only; gates never waived | `domain/plan/ownership.js` `terminalMission`/`checkManualPlanAttemptEligibility`/`planReviewGate` checks; `domain/plan/edit.js`; `domain/plan/review.js` gate; `app/plan-terminals.js` outcome guards | `ownership-transfer.test.mjs` terminal/gate cases, `manual-ownership-registration.test.mjs`, `ownership-fence-terminal.test.mjs` review/merge gates, matrix row 13 |
| §6 Fence persisted before cancel; replacement only after fresh confirmed stop; old immutable | `domain/plan/terminals.js` `fencePlanAttemptInState`; `app/plan-terminals.js` `fencePlanAttemptForStop`; `domain/plan/confirmed-stop.js` `evaluateConfirmedStopEvidence`/`recordPlanAttemptConfirmedStopInState`/`fencedAttemptReplacementRefusal`; `app/plan-ownership.js` `preflightPlanReplacementGate` | `ownership-fence-terminal.test.mjs` durable-before-Host proof, `ownership-confirmed-stop.test.mjs`, matrix rows 4–6/8–9, properties `missing...evidence`, `first terminal...` |
| §7 Pause is not stop; pending intents die on edit/pause, never replayed | `app/plan-control.js` pause/resume/hotEdit; `domain/plan/scheduler.js` `scheduledActionBlocker`; `domain/plan/choices.js` `schedulerPlanAttemptGate`; `app/scheduler.js` claim stale cancellation | `plan-scheduler.test.mjs`, `ownership-fence-terminal.test.mjs` paused completion, matrix rows 1–3/8, properties `revisions...`, `at most one owning...` |
| §8 First terminal write wins; duplicates no-op/receipt; conflicts reject; late quarantines only; at most one active owner | `domain/plan/terminals.js` `arbitratePlanAttemptTerminalInState`/`appendPlanAttemptQuarantineInState`; `app/plan-terminals.js` `evaluateWorkerCompletionInState`/`evaluateReviewSubmissionInState`/`recordPlanAttemptQuarantine`; `domain/plan/ownership.js` active guard | `ownership-fence-terminal.test.mjs`, matrix rows 4–6/8, properties `first terminal...`, `at most one owning...` |
| §9 Accepted completion auto-returns to scheduler; failure requires explicit retry/no-retry release; plain release never retries | `domain/plan/terminals.js` atomic release action; `domain/plan/choices.js` `applyManualOwnershipChoice`/`schedulerPlanAttemptGate`/`schedulerBlockingReleaseChoice`; `app/plan-choices.js` `applyManualOwnershipChoice`; `domain/plan/ownership.js` `unresolvedManualPlanHold` | `ownership-fence-terminal.test.mjs` completion return, `ownership-manual-choices.test.mjs`, `plan-restart-recovery.test.mjs`, properties `at most one owning...` |
| §10 Unknown/absent liveness retains durable owner, attention, no duplicate/retry | `domain/plan/recovery.js` `evaluatePlanAttemptRecoveryObservation`/`applyPlanAttemptRecoveryObservationInState`/`reconcilePlanAttemptRecoveryInState`/`derivePlanRecovery`; `domain/plan/choices.js` `schedulerPlanAttemptGate`; `host/plan-recovery.js`; `host/scheduler-runtime.js` `observeAgentLiveness`/`observePlanRecovery` | `plan-restart-recovery.test.mjs`, `plan-recovery-domain.test.mjs`, matrix rows 9–10, property `derived...recovery` |
| §11 No second bypass; manual ownership isolated to node; one shared authority/budget | `domain/plan/ownership.js` `liveWorkerCapacityUsage`/`configuredLiveWorkerLimit`/`schedulerClaimOwnershipBlocker`; `app/plan-ownership.js` registration/takeover; `app/scheduler.js` claims through same gate; review/merge checks unchanged | `ownership-transfer.test.mjs` isolation/capacity, `manual-ownership-registration.test.mjs`, `ownership-manual-choices.test.mjs`, matrix rows 3/9, properties `at most one owning...` |
| §12 Items left unresolved by ADR | Settled by #443 spec decisions Q1–Q12 below; ADR history not rewritten | `facade-contract.test.mjs`, `types-surface.test.mjs`, ticket suites above |

Spec #443 resolutions of ADR 0032 §12: **Q1** `agent.takeover` is the explicit
live/unstarted takeover plus explicit failure/legacy verbs (`agent.returnForRetry`,
`agent.releaseWithoutRetry`, `agent.releaseOwnership`, `agent.resolveLegacy`) —
implemented #447/#449/#450/#452; **Q2** direct plan lifecycle patches refused
with guidance — #446 `assertFacadePlanLifecyclePatch`; **Q3** read-time legacy
label + explicit `resolveLegacy`, no auto-freeze — #452; **Q4** manual/taken
over live attempts consume shared `spawn.maxLiveWorkers` and transfer frees no
slot — #446/#447 `liveWorkerCapacityUsage`; **Q5** wake/warm-resume routes
through registration/refusal rules — #446/#447 `plan-wake-authority.test.mjs`;
**Q6** explicit legacy attestation only — #452; **Q7** #427/#429/#430/#383
remain external policy non-goals; **Q8** editability/recovery class derives from
durable ledger not raw status — #444/#451; **Q9** only fresh bound authoritative
Host observation confirms stop — #449; **Q10** operator/Tower/worker/reviewer
views via existing reads + generated refs/types — #448/#454, this closure;
**Q11** cycle authority copied on close and reloaded on legal extension — #453;
**Q12** optional additive ledger on schema v5 with canonical SHA-256 snapshot —
#444/#445.

### ADR 0033 — durable history, fail-closed recovery, retention and visibility

| Decision | Actual enforcement point(s) | Primary regression evidence |
|---|---|---|
| §1 One authoritative store + archive, atomic locked transitions; derived never repairs; Host outcome explicit unknown | `app/tower.js` `withStateLock`/`writeState`/`load`; `domain/state/schema.js`; `domain/plan/state.js` `planStateError`; `domain/plan/cycle.js` `planCycleStateError`; `domain/plan/discrepancies.js` `planOwnershipDiscrepancies`; `domain/plan/recovery.js` observation records | `state-schema.test.mjs`, `state-write.test.mjs`, `ownership-archive.test.mjs`, `ownership-audit-visibility.test.mjs`, matrix rows 8–10/12, properties `first terminal...`, `derived...recovery`, `close/archive...` |
| §2 Minimum immutable attempt record + complete plan history; terminal immutable except quarantine append | `domain/plan/attempts.js` `canonicalPlanAttemptSnapshot`/`attemptRecordError`/`planAttemptLogError`; `domain/plan/terminals.js` `planAttemptAuthorityError`/`arbitratePlanAttemptTerminalInState`; `domain/plan/revisions.js` `appendPlanRevision`/`planRevisionLogError`; `domain/plan/evidence.js` `planEvidenceLogError`; `domain/plan/cycle.js` `buildPlanCycleAuthority` | `plan-attempts.prop.mjs`, `plan-revisions.prop.mjs`, `ownership-archive.test.mjs`, matrix rows 6/8/12, properties `historical attempt...`, `first terminal...`, `missing...evidence`, `close/archive...` |
| §3 Recovery after restart/outage uses durable owner + fresh observation; explicit operator handling only | `domain/plan/recovery.js` `planRecoveryObservationTargets`/`evaluatePlanAttemptRecoveryObservation`/`applyPlanAttemptRecoveryObservationInState`; `app/scheduler.js` `tickScheduler`/`observeRecovery`; `host/plan-recovery.js`; `host/scheduler-runtime.js` `observeAgentLiveness`/`observePlanRecovery`; `domain/plan/choices.js` recovery gates | `plan-restart-recovery.test.mjs`, `plan-recovery-domain.test.mjs`, matrix rows 9–10, property `derived...recovery` |
| §4 Recovery decision table rows (terminal/fenced/scheduler alive/unknown/manual alive/unknown/pending no attempt/legacy) | `domain/plan/recovery.js` `derivePlanRecovery`/`activeRecoveryEntry`/`fencedRecoveryEntry`; `domain/plan/attempt-views.js` `planStopGates`; `domain/plan/audit.js` `requiredOperatorActionForNode`; `domain/plan/legacy.js`; `app/plan-control.js` `readPlanDag`/`readSchedulerStatus` | `plan-restart-recovery.test.mjs` each decision row + crash boundaries, `plan-legacy-resolution.test.mjs`, matrix rows 8–11, properties `missing...evidence`, `derived...recovery` |
| §5 Legacy labelled, no synthetic facts; explicit transition confirmation | `domain/plan/legacy.js` `derivePlanLegacyProvenance`/`resolveLegacyPlanNodeInState`/`legacyActiveUnownedEditRefusal`; `app/plan-legacy.js` `resolvePlanLegacyNode`; `domain/plan/state.js` read projection; `domain/facade/acl.js` tower-only `agent.resolveLegacy` | `plan-legacy-domain.test.mjs`, `plan-legacy-resolution.test.mjs`, matrix row 11 |
| §6 Complete retention/archive; sensitive-content prohibition in ledgers/audit | `domain/plan/cycle.js` `buildPlanCycleArchiveDocument`/`closePlanCycle`/`restorePlanCycleAuthority`/`reopenPlanCycle`/`planAuthorityCompleteness`; `app/plan-cycle.js` `archiveClosedPlanCycle`/`restoreClosedPlanAuthority*`; `domain/plan/audit-text.js` `sanitizePlanAuditText`; bounded token/sanitization in terminals/confirmed-stop/audit/attempts | `ownership-archive.test.mjs` (over every prior cap), `ownership-audit-visibility.test.mjs` credential/raw sentinels, matrix rows 6/12/13, property `close/archive...` |
| §7 Audit visibility role-separated; own attempt only for workers/reviewers; final views equally redacted | `domain/plan/attempt-views.js` `planAttemptVisibleToActor`/`replayPlanAttempt`/`planAttemptPage`/`projectConfirmedStop`/`projectPlanAttemptMetadata`; `domain/plan/audit.js` `planOwnershipAudit`/`planAttemptAuditEntry`; `domain/plan/state.js` `planReadView`; `domain/plan/recovery.js` `derivePlanRecovery` role projection | `ownership-audit-visibility.test.mjs`, matrix row 13, mutation proofs M6/M7 |
| §8 Authority vs derived display: doctor flags mismatch, never auto-repairs; no prohibited raw content | `domain/plan/discrepancies.js` `planOwnershipDiscrepancies`; `host/doctor-plan-ownership.js`; `domain/plan/audit.js` `requiredOperatorActionForNode`; `host/scheduler-runtime.js` read-only observations | `doctor-ownership.test.mjs`, `plan-ownership-doctor.test.mjs`, `ownership-audit-visibility.test.mjs` doctor discrepancy injection + verification-only, matrix rows 9–10/13 |
| §9 Operator-facing questions/views/quarantine/discrepancies distinct; unresolved choices settled by #443 spec | `domain/facade/acl.js` + `domain/facade/input.js` generated facade contract; `app/plan-control.js` `readPlanDag`/`readSchedulerStatus`; `domain/plan/audit.js`; [scheduler reference](../reference/scheduler.md#role-separated-audit-visibility-and-doctor-discrepancy-reporting-454) and [runbook](../operations/runbook.md#plan-ownership-audit-and-doctor-discrepancies); generated `docs/reference/tower-script.generated.md`, `types/index.d.ts` | `facade-contract.test.mjs`, `facade.test.mjs`, `types-surface.test.mjs`, `ownership-audit-visibility.test.mjs`, matrix row 13; generated `--check` gates below |

## 5. Ticket-to-enforcement and regression map (#444–#455)

| Ticket | Delivered contract | Main enforcement points (actual) | Primary focused regressions |
|---|---|---|---|
| #444 Authoritative plan revisions and replayable snapshots | `plan.revisionLog[]` immutable full snapshots/digest, CAS, replay metadata, future-only edit matrix | `domain/plan/edit.js` `applyHotEdit`; `domain/plan/revisions.js` `canonicalPlanSnapshot`/`canonicalPlanDigest`/`appendPlanRevision`/`replayPlanRevision`/`planRevisionLogError`; `app/plan-control.js` `hotEditPlan`/`registerCreatedPlan` | `plan-revisions.test.mjs`, `plan-revisions.prop.mjs`, `plan-scheduler.prop.mjs`, matrix rows 1–2/11–12 |
| #445 Scheduler-owned attempts with frozen input and bound evidence | Write-ahead attempt with owner scheduler, frozen revision/digest/snapshot; reviewer subject; retained evidence bound to tuple; no unbound reviewer mint | `domain/plan/ownership.js` `appendScheduledPlanAttempt`; `domain/plan/attempts.js` `canonicalPlanAttemptSnapshot`/`linkPlanAttemptRuntimeInState`/`settlePlanAttemptInState`; `app/scheduler.js` `claimScheduledAction`; `domain/plan/evidence.js` `appendPlanEvidence`/`evaluate*Evidence` | `plan-attempt-snapshots.test.mjs`, `plan-attempts.prop.mjs`, matrix rows 1–2/8, properties `historical attempt...`, `at most one owning...` |
| #446 Manual execution registration and ownership enforcement | Unified plan manual spawn/wake/resume registration; direct status patch refusal; shared budget; legacy non-plan unchanged; plain steer no ownership | `domain/plan/ownership.js` `checkManualPlanAttemptEligibility`/`appendManualPlanAttempt`/`liveWorkerCapacityUsage`; `app/plan-ownership.js` `registerManualPlanAttempt`/`registerManualWakeAttempt`/`preflight*`/`assertFacadePlanLifecyclePatch`; `app/spawn*.js` | `manual-ownership-registration.test.mjs`, `manual-ownership-rework.test.mjs`, `manual-ownership-scheduler.test.mjs`, `plan-wake-authority.test.mjs`, matrix rows 3/8/13 |
| #447 Live ownership transfer and explicit takeover | `agent.takeover`: live same attempt/worker transfer with audit, stops scheduler node only; unstarted acquires manual attempt and supersedes pending intents; gates/capacity preserved | `domain/plan/ownership.js` `transferLivePlanAttemptInState`/`detachSchedulerNode`; `app/plan-ownership.js` `takeoverPlanOwnership`; `domain/facade/acl.js` `agent.takeover` | `ownership-transfer.test.mjs`, `ownership-lock-scope.test.mjs`, matrix rows 3/8/13, property `at most one owning...` |
| #448 Fenced stop, terminal arbitration, automatic return | Fence durable before Host cancel; worker/reviewer first terminal wins/idempotent/conflicts quarantine; manual completion returns ownership; failed held; gates unchanged | `domain/plan/terminals.js` `fencePlanAttemptInState`/`recordPlanAttemptCancellationOutcomeInState`/`arbitratePlanAttemptTerminalInState`/`appendPlanAttemptQuarantineInState`; `app/plan-terminals.js` `fencePlanAttemptForStop`/`evaluateWorkerCompletionInState`/`evaluateReviewSubmissionInState`; `app/scheduler.js`/review/merge guards | `ownership-fence-terminal.test.mjs`, matrix rows 4–5/8, properties `first terminal...`, `at most one owning...` |
| #449 Confirmed stop and safe attempt replacement | Only fresh bound authoritative catalog inactive confirms; unreadable/timeout/callback/absence/restart no proof; replacement blocked until confirmed; late old output quarantined; wake containment | `domain/plan/confirmed-stop.js` `planAttemptHasConfirmedStop`/`evaluateConfirmedStopEvidence`/`recordPlanAttemptConfirmedStopInState`/`fencedAttemptReplacementRefusal`/`planWakeAuthorityRefusal`; `app/plan-terminals.js` `confirmPlanAttemptStop`; `app/plan-ownership.js` `preflightPlanReplacementGate`; `domain/plan/terminals.js` late quarantine | `ownership-confirmed-stop.test.mjs`, matrix rows 6/8–9, properties `missing...evidence`, `derived...recovery` |
| #450 Explicit failure choices and release controls | Held manual failure requires explicit `returnForRetry`/`releaseWithoutRetry`/`releaseOwnership`; audited append-only first-wins choice; no launch/retry on release; scheduler barriers | `domain/plan/choices.js` `applyManualOwnershipChoice`/`schedulerPlanAttemptGate`/`schedulerBlockingReleaseChoice`; `app/plan-choices.js` `applyManualOwnershipChoice`; `domain/plan/ownership.js` `unresolvedManualPlanHold`; `app/plan-ownership.js` release preflights | `ownership-manual-choices.test.mjs`, `manual-ownership-rework.test.mjs`, `plan-restart-recovery.test.mjs` choices, property `at most one owning...` |
| #451 Restart recovery and unknown liveness | Explicit recovery overlays/decision table; unknown/unreadable never dead/live/retry/transfer; pending-no-attempt not owner; proven never-launched explicit cancel | `domain/plan/recovery.js` `normalizeRecoveryObservation`/`recoveryObservationFromLiveness`/`planRecoveryObservationTargets`/`applyPlanAttemptRecoveryObservationInState`/`reconcilePlanAttemptRecoveryInState`/`derivePlanRecovery`/`planAttemptNeverLaunchedEvidence`; `host/plan-recovery.js`; `host/scheduler-runtime.js`; `app/plan-unlaunched.js` | `plan-restart-recovery.test.mjs`, `plan-recovery-domain.test.mjs`, matrix rows 8–10, property `derived...recovery` |
| #452 Legacy provenance labelling and explicit resolution | rc.4 records labelled `legacy / unknown-provenance` without rewrite; content edit/implicit adoption refused; tower-only `agent.resolveLegacy` adds audited attestation, existing paused/abandoned lifecycle only, no synthetic attempt | `domain/plan/legacy.js` `derivePlanLegacyProvenance`/`legacyActiveUnownedEditRefusal`/`resolveLegacyPlanNodeInState`; `app/plan-legacy.js` `resolvePlanLegacyNode`; `domain/plan/edit.js` legacy refusal; `domain/facade/acl.js`; `domain/plan/cycle.js` retains `legacyResolutions` | `plan-legacy-domain.test.mjs`, `plan-legacy-resolution.test.mjs`, matrix row 11 |
| #453 Complete cycle retention and archive continuity | Every revision/attempt/evidence/ownership/fence/confirmed-stop/quarantine retained beyond prior caps; close archives complete payload + verifies digest; legal extension reloads before append; archive immutable; closed ticks no-op | `domain/plan/cycle.js` `buildPlanCycleAuthority`/`buildPlanCycleArchiveDocument`/`planCycleArchiveError`/`closePlanCycle`/`restorePlanCycleAuthority`/`reopenPlanCycle`/`planAuthorityCompleteness`; `app/plan-cycle.js` `archiveClosedPlanCycle`/`findCommittedCloseArchive`/`hydrateClosedPlanForRead`/`restoreClosedPlanAuthority*`; reload call sites across `app/plan-control.js`, `app/plan.js`, `app/scheduler.js`, terminals/choices/spawn/review/merge | `ownership-archive.test.mjs`, matrix rows 8/12, property `close/archive...`; mutation M5 |
| #454 Role-separated audit visibility and doctor discrepancies | Operator/Tower complete redacted chain with freshness/actions/quarantine/receipts; worker/reviewer own attempt/digest/minimal state only; credentials/raw prompts/transcripts absent; doctor mismatch reports only, never repairs | `domain/plan/attempt-views.js` `planAttemptVisibleToActor`/`replayPlanAttempt`/`planAttemptPage`/`projectConfirmedStop`/`projectPlanAttemptMetadata`; `domain/plan/audit.js` `planOwnershipAudit`/`planAttemptAuditEntry`/`requiredOperatorActionForNode`; `domain/plan/discrepancies.js` `planOwnershipDiscrepancies`; `host/doctor-plan-ownership.js`; `domain/plan/audit-text.js` | `ownership-audit-visibility.test.mjs`, `doctor-ownership.test.mjs`, `plan-ownership-doctor.test.mjs`, matrix row 13, properties `first terminal...`, `derived...recovery`; mutations M6/M7 |
| #455 Adversarial integration closure and release gates | Cross-boundary matrix, durable property invariants, load-bearing mutation proofs, truth reconciliation, generated/surface/pack decisions, full bounded gates and this handoff | `tests/ownership-adversarial.test.mjs`, `tests/property/ownership-durability.prop.mjs`, this evidence map, documentation banner/runbook/reference links, measured pack manifest; no production facade/schema/config/tool change | All 13 matrix scenarios, all 7 new properties, 9 mutation proofs below, full static/docs/type/pack/offline gates below |

## 6. Red-first mutation proofs (actual runs, restored)

All mutations were applied temporarily to production source, the named test was
executed, the red was recorded, the exact source line was restored, and the
named test (or the final full suite for all restored code) was green again.
No mutation is committed. `git diff -- app adapters domain host tools` was empty
after restoration.

| ID | Single enforcement point mutated | Named red test command (worktree root) | Observed red on mutated tree | Restored |
|---|---|---|---|---|
| M1 | `app/scheduler.js` `claimScheduledAction`: skip `appendScheduledPlanAttempt` write-ahead (snapshot-before-launch) | `node --test --test-name-pattern="claim before edit" tests/ownership-adversarial.test.mjs` | Target failed at `assert.deepEqual(executed.map(e=>e.ok), [true])`: actual `[false]`, expected `[true]`; refusal `scheduler-plan-attempt-missing` — no valid attempt was committed before dispatch. | Green 1/1 after exact restore. |
| M2 | `app/plan-terminals.js` `evaluateWorkerCompletionInState`: disable `bound.state === 'fenced'` branch (unfenced/current-owner terminal guard) | `node --test --test-name-pattern="fenced worker mutation rights" tests/ownership-adversarial.test.mjs` | Target failed on late fenced completion: `TypeError: Cannot read properties of undefined (reading 'reason')`; the typed `plan-attempt-fenced` refusal/quarantine result disappeared. | Green 1/1 after exact restore. |
| M3a | `app/plan-terminals.js` worker completion guard: force `identical = true` (first-wins terminal receipt/arbitration) | `node --test --test-name-pattern="simultaneous terminal reports" tests/ownership-adversarial.test.mjs` | Target failed `exactly one terminal report may win`: accepted count actual `2`, expected `1` (second conflicting report returned ok:true duplicate). | Green after exact restore; target also green in final full matrix run. |
| M3b | `domain/plan/terminals.js` `arbitratePlanAttemptTerminalInState`: force `sameOutcome = true` (domain first-wins arbitration) | `node --test --test-name-pattern="first terminal write wins once" tests/property/ownership-durability.prop.mjs` | Property failed `Property failed after 1 tests`, counterexample `[interrupted, completed]`; actual status `'duplicate'`, expected `'conflict'` (conflicting second outcome was wrongly accepted as duplicate). | Green 1/1 after exact restore. |
| M4 | `domain/plan/confirmed-stop.js` `planAttemptHasConfirmedStop`: drop `isPlainObject(attempt.confirmedStop)` (confirmed-stop gate) | `node --test --test-name-pattern="confirmed stop and fresh replacement" tests/ownership-adversarial.test.mjs` | Target failed at premature replacement before confirmation: `premature.ok` actual `true`, expected `false`; mutated run launched `plan-attempt-2-M1-worker` with no confirmed stop. | Green 1/1 after exact restore. |
| M5 | `app/plan-control.js` `hotEditPlanBody`: remove `restoreClosedPlanAuthority` reload before append (archive reload-before-append) | `node --test --test-name-pattern="campaign close archives" tests/ownership-adversarial.test.mjs` | Target failed at legal extension `hotEdit`: `TowerToolError [tower:state-corrupt] tower state plan.revisionLog is authoritative history of a closed cycle and must be moved to the archived plan cycle, not left in hot state...` (extension refused instead of reloading archived authority). | Green 1/1 after exact restore. |
| M6 | `domain/plan/audit.js` `planOwnershipAudit`: disable `if (!operator)` operator-only guard (role redaction filter) | `node --test --test-name-pattern="role-redaction sentinels" tests/ownership-adversarial.test.mjs` | Target failed while worker called `mission.planDag`: `script failed ... output-limit` because full operator audit was projected to a non-operator and overflowed the bounded response (redaction/least-privilege filter removed). | Green 1/1 after exact restore. |
| M7 | `domain/plan/attempt-views.js` `planAttemptVisibleToActor`: early `return true` (non-operator attempt visibility filter) | `node --test --test-name-pattern="role-redaction sentinels" tests/ownership-adversarial.test.mjs` | Target failed worker view bound: `workerView.planAttempts.total` actual `3`, expected `1` (worker saw every attempt). | Green 1/1 after exact restore. |
| M8 | `domain/plan/ownership.js` `appendScheduledPlanAttempt`: disable `if (active)` duplicate active-owner guard (at-most-one active owner) | `node --test --test-name-pattern="at most one owning attempt per live node" tests/property/ownership-durability.prop.mjs` | Property failed with counterexample `["scheduler"]`: `AssertionError [ERR_ASSERTION]: Missing expected exception` — competing acquire for an active node was accepted instead of refused without mutation. | Green 1/1 after exact restore. |

Additional guard evidence already pinned by existing focused tests remains part
of the offline suite (for example fence-before-Host-cancel ordering and
per-root role filters in `ownership-fence-terminal.test.mjs` and
`ownership-audit-visibility.test.mjs`). The nine proofs above are the required
red/green mutation record for this closure.

## 7. Public surface, schema, privacy and generated-artifact decisions

- **Facade/inputs/outputs/errors/types:** #444–#454 already added the public
  calls and additive fields; #455 adds no production method, input, output,
  error code, type, config key, component, model-facing tool or approval gate.
  `npm run docs:check:generated*` (errors, tools, facade, config, events,
  blockers, types, components, locale, shapes) and `tsc --noEmit`/strict type
  checks enforce mutual consistency. No generated file was hand-edited and no
  generator output changed for #455.
- **Surface budget:** `node scripts/surface-baseline.mjs` measured the unchanged
  surface: 83 config keys / 24 sections / 3 tools / 12 visible components;
  profiles tower 2 tools/931 B, worker 1/386 B, reviewer 1/386 B; build 1,874 B.
  No growth/shrink occurred, so `scripts/surface-baseline.json` and the ADR 0004
  decision history were not edited and no new dated decision was required.
- **Schema:** remains additive schema v5. `plan.cycle` and the authority ledgers
  are optional; validation fails closed on malformed/decremented/duplicated
  records and a closed hot plan must carry only the compact archive pointer.
- **Packaging:** adding this architecture page changes the published file set,
  so `scripts/pack-manifest.txt` was regenerated by `node scripts/check-pack.mjs
  --write` only for that measured addition; no other manifest row changed.
  Test files are not packed.
- **Privacy:** durable plan ledgers/audit actions contain bounded identities,
  opaque refs, digests, states, timestamps and sanitized bounded reasons only.
  The matrix sentinel row is positive-control non-vacuous: existing raw
  `mission.completionReport` keeps its established access-controlled raw store,
  while plan ledgers, role views, activity and doctor exclude credential/Bearer,
  raw prompt/tool output/transcript/reasoning/report sentinels. Doctor
  discrepancy output is read-only, never auto-repair.
- **Operator docs:** [runbook](../operations/runbook.md#plan-ownership-audit-and-doctor-discrepancies)
  documents terminating/unconfirmed, confirmed-stopped, held manual choices,
  unknown/unreadable owner preservation, legacy resolution and archived-cycle
  extension actions. The design handoff carries a status banner pointing here
  without rewriting accepted ADR history (see [hot-edit-ownership-handoff.md](hot-edit-ownership-handoff.md)).

## 8. Final clean-tip verification record

The original clean candidate `3de67e3a` was tested at its clean tip (no source
mutation, no temporary `node_modules` junction left; the dependency junction
used during the run points only at the already-installed main `node_modules`
with verified TypeScript/fast-check and is removed before completion). The
R504 follow-up changes only `tests/property/ownership-durability.prop.mjs`,
this page and `tests/README.md`: no production file or offline `*.test.mjs`
file changed. The full offline-suite row is therefore retained from
`3de67e3a`, while the follow-up tip reran the affected property, docs, type
and consistency gates listed below. No release, tag, push or publish is
performed.

| Gate / command (worktree root) | Result |
|---|---|
| `node --test tests/ownership-adversarial.test.mjs tests/property/ownership-durability.prop.mjs tests/ownership-transfer.test.mjs tests/plan-revisions.test.mjs` | **exit 0 — 39 tests, 39 pass, 0 fail** (new matrix 13 + new properties 7 + transfer/revisions regression); re-run on the R504 follow-up tip. |
| `npm run test:property` | **exit 0 — 150 tests, 150 pass, 0 fail on the R504 follow-up tip**, PR tier includes all 16 property files / 150 cases: 119 harness cases at 3 seeds × 100 runs plus 13 direct fixed-run cases and 18 deterministic checks. |
| `TOWER_PROPERTY_TIER=long node --test tests/property/ownership-durability.prop.mjs` | **exit 0 — 7 tests, 7 pass, 0 fail**, each of the seven cases logged `tier=long runs=2000` (about 7.7 s locally). |
| `node scripts/test-shards.mjs --summary <outside-worktree-json> -- --test-concurrency=1` | **exit 0 at `3de67e3a` — 10/10 batches passed, 249 files, 0 failed batches/files**. 25 files per batch for batches 1–9 and 24 for batch 10, each batch run sequentially with `--test-concurrency=1`; summary written outside the worktree. The follow-up changes no offline `*.test.mjs` file. The exploratory first pass exposed one docs-truth failure caused solely by a surface-figure adjacency phrase in this new closure page (the deny-surface registration count wording, now reworded without adjacency); the page wording was fixed and `tests/docs-truth.test.mjs` re-run 54/54 green before this clean-tip rerun. |
| `node scripts/check-docs.mjs` | **exit 0** — docs ok: 3 tools, 49 blocker codes, 60 error codes, 28 events, 83 config keys, 12 visible components, version 3.0.0-rc.5. |
| `npm run docs:check:generated`, `:tools`, `:facade`, `:config`, `:events`, `:blockers`, `:types`, `:components`, `:locale`, `:shapes` | **all exit 0** — 60 error codes, 3 tools, 71 methods across 5 roles, 83 keys, 28 events, 49 blockers, 11 type aliases, component 83 keys, 26 locale files (13 specifiers en/zh), 3 shapes all in sync. |
| `npm run surface:check` (`node scripts/surface-baseline.mjs`) | **exit 0** — 83 config keys / 24 sections / 3 tools; 12 visible components; profiles tower 2/931 B, worker 1/386 B, reviewer 1/386 B; build 1,874 B / 3 tools (2 mounted); counts match committed baseline; no delta/decision edit. |
| `npm run architecture:check` | **exit 0** — `architecture: ok (waivers: 3)`. |
| `npm run shape:audit` | **exit 0** — `shape-audit: ok (waived: 0)`. |
| `npm run blockers:check` | **exit 0** — 49 emitted codes match 49 registry entries (33 gate, 15 merge, 3 rebase). |
| `npm run deny:check` | **exit 0** — deny-surface ok (8 owners, 20 deny-surface registrations). |
| `npm run docs:check:components` / `npm run docs:check:philosophy` / `npm run domain:check` | **all exit 0** — 12 visible/4 internal components/83 classified keys; 11 principles/33 ADRs; pure-domain share 42.0% (44,750/106,455). |
| `npm run support:check` | **exit 0** — Node >=24.9, DSH 0.4.0-rc.1, package engines/lock/host pin/live matrix/COMPATIBILITY v3.0.0-rc.5 agree. |
| `npm run workflow:check` | **exit 0** — 3 canonical legs run `npm run check` once, 4 required contexts, 18 actions SHA-pinned, nightly/perf jobs present. |
| `npx --no-install tsc --noEmit`; `npx --no-install tsc -p tsconfig.strict.json`; `npx --no-install tsc -p tsconfig.types.json` | **all exit 0** — default, strict and generated declaration programs pass. |
| `npm run types:coverage` / `npm run types:strict:check` | **both exit 0** — 355/355 shipped runtime `.js` files in tsc program (359 program files, 11 client-only exclusions); strict 12 files pinned, noImplicitAny over `domain/contracts/**`. |
| `npm run pack:check` (`node scripts/check-pack.mjs`) | **exit 0** — 554 files match `scripts/pack-manifest.txt` (one added row for this closure doc, regenerated with `--write` only for that set change). |
| `npm run release:prepublish` | **exit 0 on the clean final tip** — consistency check only: release-check `mode=prepublish` clean worktree plus support/docs/generated/pack checks in sync; no version bump, tag, publish or release action. An earlier run on the dirty working tree correctly refused with `dirty-worktree`; the clean-tip run is the applicable result. |
| `tower.verify.run` at final tip | **passing receipts recorded at the clean final tip** for the new adversarial suite and `tsc`, cited by `{ name, runId }` in `tower.mission.complete` and therefore in the mission completion report. |

Provenance/limitations: all results above are from this Windows Host worktree
with Node v24.22.3, real temporary Git repositories and the existing fake
Host/catalog/clock seams. No live model activation, live GitHub/forge network
call, tag, publish, push or release was performed; those are outside #455's
authorized scope. The dependency junction is removed before completion; no
main checkout file or Tower state was edited manually. If any gate fails or a
load-infrastructure flake appears, it is recorded verbatim rather than waived.
