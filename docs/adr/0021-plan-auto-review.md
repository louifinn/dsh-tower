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

## Implementation evidence (2026-12-21, R424 rework): M326 (#267 × #263/#358)

Decisions above are unchanged; this note records the realized contract after
the R424 hardening round.

- **Config and default off.** `plan.autoReview` adds `enabled: false`,
  `reviewerPreset: "tower-reviewer"`, `reviewerModel: ""`, `maxRounds: 3`,
  `timeoutMs: 120000`, `onReviewerError: "needs-human"`. Off creates only an
  inert `plan.review.status: "off"` marker: no pending gate, no reviewer round
  and no review event. When enabled, `reviewerModel` must explicitly name a
  profile `spawn.models` alias; empty/`inherit` never falls back to
  `spawn.defaults.reviewer` or the parent. Config schema, generated config
  reference, component classification and surface baseline include the setting.
- **Revision and digest binding.** `plan.reviews[]` and `plan.review` are
  additive on schema v5 in `state.plan`. A plan revision gets one reviewer
  round before its first spawn; `runPlanReviewRound` claims `running` durably
  with the snapshot and its claimed digest. A verdict commits only if the same
  revision/round/startedAt claim is current **and** the current plan digest
  still equals that claimed digest. A result arriving after a plan edit/revision
  or round change is discarded as stale. Same-revision plan-bearing drift
  (legacy `mission.update`) while the runner is pending discards the verdict
  (never a pass), consumes the bounded round and re-arms `pending` at round + 1
  on the new digest; at `maxRounds` it parks `exhausted` with
  `errorReason: "plan-content-drift"` and a needs-human notice. `finishRound`
  enforces the same guard defensively and never stamps the post-drift digest on
  a verdict. Any hot edit/human revise bumps the revision and arms a fresh
  bounded review round. `tests/plan-r424-review.test.mjs` drives this race with
  a deferred runner; `app/plan-review.js` owns the transaction and
  `domain/plan/review.js` the pure contract.
- **Verified read-only preset and actual route.** Host 0.3.0-rc.4's
  `agentPresets.list()` exposes only `{id,name?,description?,order?,broken?}` —
  no tool, permission or read-only metadata — while
  `compositionInventory()` exposes rows `{moduleName, enabled}`. Arbitrary or
  custom presets therefore cannot be proven read-only and are refused. The
  reviewer must use the built-in `tower-reviewer` whose active inventory
  includes `dsh-tower/reviewer` (the read-only allow-list policy) and only the
  reviewed read-only file tool modules; writable/extra-module/broken/unreadable
  registries map to `reviewer-preset-not-read-only` / `-missing` /
  `-not-verified` and needs-human. The reviewer uses a fresh child via
  `ctx.subagents.startActivation` with `outputSchema`, `maxDepth: 1`, and an
  explicit `reviewerModel` alias. The live owner Agent's planner route
  (`model.current()`, `options` fallback) is read; the configured alias must
  resolve to a distinct provider/model. After activation the actual live child
  is looked up in `ctx.get('agents')`; its resolved route must equal the planned
  route and differ from the owner route, otherwise the activation is disposed
  and the round fails closed (`reviewer-route-unverified` /
  `reviewer-route-not-distinct`). The actual `{provider, model,
  reasoningEffort?}` is recorded as `reviewerRoute` on the review row,
  `plan.review.reviewerRoute` and `tower.plan.reviewed` (alongside `model`/
  `modelAlias`), not merely the alias.
- **Independence and data safety.** The planner/tower agent id, name `tower`
  and preset `tower` are rejected as self-review. The snapshot is bounded plan
  data only (no tower reasoning/transcripts); plan text, human opinion and
  prior findings are escaped JSON in delimited untrusted-data blocks with
  marker escaping. Strict output validation makes a pass with a blocking
  finding or needs-human without an actionable suggestion malformed. Malformed
  output, missing runner, non-independent identity, errors and timeout all
  produce a durable needs-human review row with error and suggestion; never an
  automatic pass. `maxRounds` caps the loop; a further revise at exhaustion is
  refused/parked, and the human may still explicitly pass or reject.
- **Human loop — detached dialog implemented, with truthful fallback.** After
  `finishRound` commits a needs-human/exhausted review, its durable
  `humanRequest {id, questionId: "tower-plan-review", revision, round,
  openedAt, status: "open", options}` emits one `plan.review.verdict` notice.
  The Host runtime's `maybeOpenPlanReviewDialog` then itself opens exactly one
  Host question when `ctx.get('userQuestions').ask` is available and the exact
  live owner root Agent exists. Installed rc.4's `UserQuestionService.ask`
  checks the live root/owner and forwards the agent-scoped waterfall to that
  session's UI; it does not require an active tool turn, so this detached
  runtime can open the dialog. The single question has id
  `tower-plan-review` and options Pass / Revise / Reject. Durable
  `humanRequest.autoOpen` (`opening` → `opened` → `answered`/`unavailable`/
  `abandoned`) plus the in-process dialog map dedupe repeated ticks/drains; a
  stale claim from a replaced runtime is marked `replacedStaleOwner` and one
  new dialog replaces it. Late answers verify the same revision/round/request
  id and never affect a newer review. Invalid answers are recorded answered/
  invalid and leave the plan needs-human without reopening.
  - Pass/Reject answers are audited via `recordQuestionAnswer` and
    `resolveHumanPlanDecision` with an authorizationRef derived from the
    answered interaction. Pass stores the human override (`by: "human"`,
    `passedBy: "human"`, `humanOverride`, `humanRequest.status: "answered"`);
    Reject leaves the plan unspawned. Both emit `tower.plan.reviewed` with
    `decision: "human-pass"`/`"human-reject"`; human revise instead emits
    `tower.plan.revised` (no fake reviewed verdict).
  - A Revise selection carries optional free-text opinion only. The detached
    dialog never invents structured edits: it records
    `humanRequest.lastAnswer {decision:"revise", opinion, at, nextAction}`,
    `humanOpinion`, and `autoOpen.state: "answered"` while the review stays
    needs-human at the same round. Explicit `mission.revisePlan`/the app-layer
    `resolveHumanPlanDecision({decision:"revise", edits, opinion})` applies
    structured edits atomically through `applyHotEdit`, bumps the revision,
    attaches previous findings/opinion, arms round + 1 and re-runs review. No
    automatic reopen loop exists.
  - Missing `userQuestions` or `NO_PROVIDER` records `autoOpen.state:
    "unavailable"` once and keeps the durable open request; missing live owner
    opens/claims nothing. The on-demand `mission.revisePlan` human gate remains
    available and records nothing on cancellation/missing selection. This
    environment cannot prove a connected GUI displayed or a human answered the
    background question: automated tests use a fake `userQuestions` service
    and live fake owner to prove one open, dedupe, durable answer metadata and
    real Pass/Reject mutations (`tests/plan-r424-runtime.test.mjs`); a real
    connected-UI dialog smoke and live-model reviewer activation remain
    release-environment verification, never claimed as run.
- **Durable records and validation.** Rows are bounded to 50 and carry `{id,
  revision, round, reviewer, reviewerAgentId?, preset?, model, modelAlias?,
  reviewerRoute?, verdict, findings, suggestions, risks, questions, at,
  digest, error?, human?}`. `planStateError` validates humanRequest options/
  statuses and autoOpen/lastAnswer shapes and bounds; `reviewerRoute` is typed.
- **Observability and evidence.** `mission.planDag` / `mission.schedulerStatus`
  expose per-revision status and `needs-human, waiting`; `scheduler.attention`
  carries blocked/needs-human conditions; `host/doctor-plan-review.js` adds a
  read-only doctor `plan-review` row warning on enabled-but-unreviewed, stale,
  needs-human/exhausted or rejected plans (no row when off). Evidence:
  `tests/plan-review.test.mjs`, `tests/plan-facade.test.mjs` (real
  `tower_script` + `userQuestions`), `tests/plan-r424-review.test.mjs`,
  `tests/plan-r424-runtime.test.mjs`, `tests/plan-r424-scheduler.test.mjs`,
  and `tests/property/plan-scheduler.prop.mjs`.

### R425 amendment: every exhaustion path carries the open request

The shared pure transition `exhaustedPlanReviewState` (backed by
`planReviewHumanRequest`) in `domain/plan/review.js` now writes
`questionId: "tower-plan-review"` plus a fresh durable open
`humanRequest { id: "prq-<revision>-<round>", questionId, revision, round,
openedAt, status: "open", options: [pass, revise, reject] }`, replacing any
previous answered/parked/auto-open metadata. All exhaustion paths use it:
natural `runPlanReviewRound` exhaustion (a passed review invalidated by
same-revision digest drift at `maxRounds`, or a pending round above the limit),
`requestPlanReview` exhaustion, discarded-drifted-verdict exhaustion, and a
human revise refused at `maxRounds`. `finishRound` uses the shared request
helper for needs-human. Consequently natural exhausted states now open the
Host runtime's single detached decision dialog and can be resolved by an
explicit audited human decision; no exhaustion state is left without an open
request. Tests: `tests/plan-r424-runtime.test.mjs` (natural passed-drift and
`requestPlanReview` exhaustion each open one dialog) and
`tests/plan-review.test.mjs` (refused revise parks with an open request).
