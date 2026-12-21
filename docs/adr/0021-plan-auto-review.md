# ADR 0021: An adversarial plan auto-review with a human revise loop

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-11-30); proposed by the Tower lead
- Ref: #267

## Context

Planning has no review or approval step. `tower_plan` validates scope, deps,
cycles and overlaps and may dry-run, then creates missions that the tower can
spawn. No independent reviewer sees the plan; the only human-facing artifact is
the board. Post-completion `tower_review` reviews a mission branch, which is too
late to catch plan-level mistakes such as overlapping scopes, a wrong DAG,
missing evidence or unrealistic tasks.

The implementation already uses `userQuestions` for artifact acceptance and
ownership takeover, but there is no plan-approval dialog, no plan review record
and no `plan.autoReview` config. A tower plans and executes in one context, so
model self-review would share the planner's bias. The owner wants optional,
default-off adversarial plan review: pass, or needs-human with revise
suggestions; on needs-human the human decides pass / revise / reject, a revise
may carry the human's own opinion, and the revised plan re-enters review.

## Decision

Accepted by the Tower owner on 2026-12-16 after reading the complete draft; this record is the decision.

The owner's 2026-11-30 grilling decisions, combined with the proposed design in
#267, settle the contract as follows.

1. **Default off.** `plan.autoReview.enabled: false` by default; with it off
   there is no plan-review behaviour change of any kind. When enabled, the
   settings live under `plan.autoReview`: reviewer preset/model (a fresh child
   context with read-only tools), `maxRounds` default **3**, `timeoutMs`, and
   `onReviewerError: "needs-human"`. These are new config keys and carry the
   usual surface-baseline, generated-docs and CHANGELOG obligations.
2. **Trigger and revision binding.** Review runs after `tower_plan` and after
   every plan revision (the hot-edit transactions of #263, when present),
   before the first spawn of that revision. With #263 auto-start on, the plan
   gate must pass first. A pass is tied to the plan revision; any later edit
   invalidates it and forces a fresh review.
3. **Independence.** The reviewer is a fresh child agent with a different
   preset/model by default and read-only tools; it never sees the tower's
   private reasoning. It receives the plan snapshot (missions, DAG, scopes,
   tasks, kinds, risks, evidence/test expectations) plus bounded repository
   context. Plan text is clearly delimited, treated as untrusted input, and
   reviewer output is data, not instructions. Self-review is impossible
   because the reviewer is a distinct agent.
4. **Verdict schema.** `{verdict: "pass" | "needs-human", findings[],
   reviseSuggestions[], risks[], questions[]}`. `pass` requires no blocking
   finding. `needs-human` must carry at least one actionable revise suggestion
   (refused otherwise, mirroring the review-notes discipline).
5. **Human loop.** `needs-human` opens one `userQuestions` dialog with the plan
   summary, reviewer findings and three options: **pass**, **revise** (optional
   free-text human opinion), **reject**. A human `pass` records an override
   with an audited `authorizationRef` and unblocks execution. `revise` applies
   the plan edits through the hot-edit transaction, then re-runs auto review
   with the human's opinion and the previous findings attached; the loop
   repeats until reviewer pass or human pass, bounded by `maxRounds`. On
   exhaustion the plan parks as `needs-human` and never silently executes.
   `reject` leaves the plan unspawned and records the decision.
6. **Fail closed.** A reviewer error or timeout becomes `needs-human` — never an
   automatic pass. Only a reviewer `pass` or a human `pass` unblocks execution;
   the reviewer cannot approve execution by itself.
7. **Durable records.** `plan.reviews[]` in state holds `{revision, round,
   reviewer, model, verdict, findings, suggestions, at, human?: {decision,
   opinion, by, at}}`. Records are tied to the plan revision so an edit makes
   the previous pass stale and forces a fresh review.
8. **Observability.** `tower_inspect` shows plan-review state per revision,
   including `needs-human` waiting; the activity log records each round; the
   board shows the plan as reviewed or needs-human. Doctor reports plans that
   are enabled-but-unreviewed or whose review is stale relative to the current
   revision.

## Consequences

- Turning the feature on adds a blocking gate before the first spawn of each
  plan revision; turning it off (the default) leaves all plan/spawn behaviour
  unchanged.
- New config keys under `plan.autoReview`, a durable `plan.reviews[]` record,
  userQuestions integration and a reviewer-agent lifecycle (fresh child,
  bounded read-only tools) expand the surface and require tests for the
  dialog, timeout and error paths.
- Plans now carry review state in mission listings and the board; any plan
  edit must invalidate an old pass.
- The loop costs additional reviewer turns when enabled, bounded by
  `maxRounds` and fail-closed on errors; a human can always resolve a
  needs-human state explicitly.
- Tests must cover the pass path, needs-human → pass, needs-human → revise →
  pass (reviewer and human variants), round exhaustion, reviewer failure,
  self-review impossibility and injection-shaped plan text. Without #263's hot
  edit, the first implementation may expose only a single plan-review round per
  `tower_plan`; multi-round auto-review edits depend on #263's revisioned
  edits landing.

## Rejected alternatives

- **Reuse post-completion `tower_review`.** Too late: the cost is already spent
  and a branch review cannot fix a plan.
- **Model self-review in the tower session.** Not adversarial — it shares the
  planner's context and bias.
- **Auto-approve on reviewer timeout or error.** Violates fail-closed; the loop
  depends on an explicit human decision.
- **Unbounded review rounds.** The owner chose `maxRounds: 3`; exhaustion parks
  the plan as needed-human instead of looping or auto-passing.
- **Reviewer on the same preset/model as the planner.** The owner requires
  independence: a fresh child with a different preset/model and read-only tools.

## Implementation evidence (2026-12-21): M326 (#267 × #263/#358)

Decisions above are unchanged; this note records the realized contract.

- **Config and default off.** `plan.autoReview` adds `enabled: false`,
  `reviewerPreset: "tower-reviewer"`, `reviewerModel: ""`, `maxRounds: 3`,
  `timeoutMs: 120000`, `onReviewerError: "needs-human"`. Off creates only an inert
  `plan.review.status: "off"` marker: no pending gate, no reviewer round and no
  review event. Config schema, generated config reference, component
  classification and surface baseline include the setting.
- **Revision binding.** `plan.reviews[]` and `plan.review` are additive on schema
  v5 in `state.plan`. A plan revision gets one reviewer round before its first
  spawn; only a well-formed `pass` (or explicit human pass) bound to the exact
  revision and `plan.digest` unblocks. Any `mission.hotEdit`/human revise bumps
  the revision and arms a fresh pending review; legacy `mission.update` changes
  to plan-bearing fields are detected by digest drift and require a fresh bounded
  round. A result that arrives after the revision/round changed is discarded as
  stale. `app/plan-review.js` claims `running` durably before acting; pure
  contract (snapshot, prompt, verdict validation, independence, projections) is
  `domain/plan/review.js`.
- **Independence and data safety.** The reviewer is a fresh child via
  `ctx.subagents.startActivation` using the configured read-only preset
  (default `tower-reviewer`, never `tower`) and optional model-pool alias, with
  structured output schema `{verdict, findings, reviseSuggestions, risks,
  questions}`. The planner/tower agent id, the name `tower` and preset `tower`
  are rejected as self-review. The snapshot is bounded plan data only (no tower
  reasoning/transcripts); plan text, human opinion and prior findings are
  escaped JSON in delimited untrusted-data blocks with marker escaping.
- **Fail closed.** Malformed output, pass with a blocking finding, needs-human
  without an actionable suggestion, missing runner, non-independent identity,
  errors and timeout all produce a durable `needs-human` review row with an
  error and actionable suggestion; never an automatic pass. `maxRounds` caps the
  human-guided loop; exhaustion parks the plan as needs-human; a further revise
  is refused without editing and the human may still explicitly pass or reject.
- **Human loop and records.** `needs-human` opens one durable
  `plan.review.humanRequest` (`questionId: "tower-plan-review"`) and emits one
  `plan.review.verdict` automatic notice/wake. The explicit decision is collected
  through human-gated `mission.revisePlan` (`ctx.get("userQuestions")`); the tower
  may propose `edits`/`opinion` but cannot decide. Pass records the human
  override with `authorizationRef` derived from the answered question and
  `by: "human"`; revise applies the proposed edits atomically through
  `applyHotEdit` (revision bump), records the human revise on the prior round and
  re-runs review with opinion + previous findings at round + 1; reject leaves the
  plan unspawned. Missing channel, cancellation or no selection is
  `approval-unavailable`/`approval-declined` and records nothing. Durable rows
  follow `{id, revision, round, reviewer, model, verdict, findings, suggestions,
  risks, questions, at, digest, error?, human?}` and are bounded to 50.
- **Observability and evidence.** `mission.planDag` / `mission.schedulerStatus`
  expose per-revision status and `needs-human, waiting`; `scheduler.attention`
  carries blocked/needs-human conditions; `host/doctor-plan-review.js` adds a
  read-only doctor `plan-review` row warning on enabled-but-unreviewed, stale,
  needs-human/exhausted or rejected plans (no row when off), sharing
  `planReviewProjection`. Tests: `tests/plan-review.test.mjs`,
  `tests/plan-facade.test.mjs` (real `tower_script` + `userQuestions`),
  `tests/plan-scheduler.test.mjs` and the property suite. The interactive dialog
  is opened by `mission.revisePlan` rather than a detached background prompt
  because Host questions require a live turn/answerer; live-model reviewer
  activation remains release-environment verification.
