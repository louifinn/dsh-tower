# ADR 0017: Latency SLOs, a fixture-matrix benchmark and a dual performance gate

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-12-16); proposed by the Tower lead
- Ref: #272, #347, #348, #349, #259, #260, #262

## Context

Tower tools are synchronous requests inside the caller's turn. Some take
milliseconds; others (merge, teardown, discovery, verification) wait on git,
hooks, child processes or many filesystem operations. "It is slower than one
second" is not evidence that a tool should become asynchronous: slow paths can
usually be shortened, and a tool that reaches its target while staying
synchronous keeps the simpler contract.

`#271` added the per-call timing envelope (`diagnostics.timing`:
`requestedAt`, `startedAt`, `completedAt`, `durationMs`, `waitMs` and phases).
ADR 0013 (`0013-durable-jobs-and-wakeups.md`) accepted durable jobs, an
optional `async: true` input and the rule that every async migration needs a
recorded optimization dossier and an independent `fully-optimized` verdict
before implementation. Neither record defines the latency targets, the fixture
matrix or how CI gates performance.

Shared GitHub runners are noisy enough that a hard millisecond assertion on
them becomes a load flake (the #312 lesson). The program needs targets precise
enough to drive optimization and a gate that fails reliably without pretending
a shared runner is a quiet lab.

## Decision

Accepted by the Tower owner on 2026-12-16 after reading the complete draft; this record is the decision.

The owner adopted the #272 SLO model in the 2026-12-16 grilling round. `#272`
stays the umbrella issue; its executable slices are separate issues.

1. **SLO model.** A synchronous tool call has a call SLO of **p99 ≤ 1000 ms**
   per call on the fixture matrix, including error paths. Pathological inputs
   must degrade explicitly (`truncated`, `degraded`, `budget-exceeded`) instead
   of hanging or silently overrunning. An asynchronous tool's call SLO is an
   **acceptance p99 ≤ 200 ms** (admission only); the work runs as a durable job
   with job SLOs defined per kind and fixture size. "Stable" means the p99
   over the fixture matrix: small, medium, large, many-worktree, large-diff and
   injected-slow-disk. Both halves are measured with the #271 envelope so call,
   queue, handler and job phases are visible. `tower_wait` (1000–600000 ms by
   contract) is intentionally blocking and excluded from the call SLO.
2. **Two threshold sets coexist.** The target SLOs above measure how fast a
   tool should be. Whether a tool may migrate to asynchronous jobs is still
   governed by ADR 0013's gate: synchronous p95 > 120 s, or more than 5% of
   calls approaching their declared deadline, or git-mutex wait > 60 s in more
   than 10% of merges — and only after the optimization dossier, residual
   lower-bound argument and independent `fully-optimized` verdict. A tool that
   meets its SLO after optimization stays synchronous. The owner may waive the
   gate for a named issue by recording the accepted cost; the waiver never
   replaces the dossier.
3. **The benchmark harness is the measurement oracle (#347).** One command
   drives the real Tower application/registered handlers with
   `diagnostics.timing: true` over the fixture matrix and emits machine-readable
   JSON plus a Markdown report with call counts, p50/p95/p99, fixture shape and
   degradation markers per tool and per `tower_inspect` view. The
   injected-slow-disk fixture must demonstrably slow the measured path (a
   fixture self-check fails if it does not). Wall-clock measurement lives in
   the harness, not in unit-test assertions; the harness is opt-in or
   CI-scheduled.
4. **A tunable `perf` config section (#348).** The owner chose configurable
   thresholds over code constants: every number the harness or gate compares
   against is exposed as a typed, validated, documented key under a new `perf`
   section (for example sync p99 target, async acceptance p99 target, CI coarse
   ceiling, baseline-regression tolerance). Keys carry defaults and bounds in
   `domain/config/schema.js` and follow the existing config-surface, component
   inventory and generated-reference obligations. Exact key names, defaults and
   bounds are settled in the child implementation issue and documented in
   EN/ZH `docs/reference/config.md`.
5. **The CI gate is dual (#348).** CI enforces a coarse absolute ceiling to
   catch catastrophic regression and a comparison against the recorded own
   baseline to catch drift. A breach fails unless an explicit, named, dated
   waiver is referenced; a blanket waiver is not allowed. Precise SLO tracking
   belongs to the benchmark report and a fixed/noise-controlled scheduled
   bench; CI does not assert a shared-runner wall-clock p99 as a hard target.
   The heavy benchmark must not inflate the ordinary `npm run check` runtime.
6. **The sync fast path is a first-class deliverable (#349).** Phase 1 of
   #272 — repository-resolution caching, single snapshot with cached
   validation, derived indexes, an activity-tail index, batched or parallel git
   probes, and budget/degrade for diff and doctor — is implemented and measured
   before any "fully optimized" claim. Its Phase 1 targets are p99 ≤ 300 ms for
   `tower_finding`, `tower_inspect` (status/roster/missionId/preflight),
   `tower_mission`, `tower_send` and `tower_inbox`, with diff/doctor explicitly
   budgeted. Read paths still never write state or rewrite the board and never
   parse the whole activity log.
7. **Issue shape.** #272 remains the umbrella tracking the program; its
   executable slices are separate issues (#347 harness, #348 config/report/CI
   gate, #349 sync fast path, with later phases opened when reached). Each
   slice carries the normal four labels and becomes `ready-for-agent` only when
   it is directly implementable. The class table in #272 (sync fast path,
   budget/degrade, async candidate, large-input async, intentionally blocking)
   is the working starting point until each tool's dossier records its final
   class.

## Consequences

- Every asynchronous conversion remains blocked on a per-tool dossier and an
  independent verdict; a waiver makes an issue schedulable, not exempt from the
  measurement proof.
- Sync tools acquire absolute targets (p99 ≤ 1000 ms; Phase-1 hot tools
  p99 ≤ 300 ms) and must report degradation explicitly rather than hang.
- A new `perf` config section becomes part of the user-facing surface, with
  config counts, generated references, docs in both languages and component
  classification updated together.
- The benchmark report, doctor latency row, baseline format and waiver records
  become maintained artifacts; CI gains jobs or scheduled runs that must stay
  within its runtime expectations.
- A tool that cannot reach its target with the available synchronous
  techniques must report measured numbers and a residual lower-bound argument
  instead of silently relaxing the target.

## Rejected alternatives

- **Classify async by current p99 (> 1 s means async).** Rejected by #272 and
  the owner: it skips optimization and uses the symptom as the justification.
- **Keep everything synchronous with budget limits only.** Truly unbounded
  stages (git hooks, worktree checkout, O(n) teardown) cannot be bounded by a
  timer; a timeout would replace a result with an error.
- **Make everything async.** Unnecessary loss of the simple request/response
  shape for cheap calls, more state/job surface, and no latency benefit.
- **Trust self-certified optimization.** The optimizer has no incentive to find
  the remaining optimization; an independent `fully-optimized` verdict is
  required before async conversion.
- **Assert strict 1000 ms / 200 ms p99 on shared CI runners.** Rejected in
  favour of the dual gate: a coarse absolute ceiling plus relative regression
  against the recorded baseline, with precision SLOs on a controlled bench.
- **Hard-code thresholds as constants instead of config keys.** The lead
  recommended this, but the owner chose the tunable `perf` config section and
  accepts its config-surface obligations.
- **One mega-mission implementing the whole #272 program.** The owner chose to
  keep #272 as the umbrella and open executable child issues so each slice can
  be planned, reviewed and measured independently.
