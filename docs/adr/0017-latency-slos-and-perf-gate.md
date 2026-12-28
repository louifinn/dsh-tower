# ADR 0017: Latency SLOs, a fixture-matrix benchmark and a dual performance gate

- Status: Accepted — implemented in part: #347 (measurement harness), #348 (tunable `perf` config, advisory doctor latency row, dual CI gate), #349 (Phase-1 sync fast path and bounded diff/doctor) and #417 (portable runner-class-aware gate and coherent baseline provenance, see the 2026-12-28 amendment) are implemented; the #272 umbrella remains open
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-12-16); proposed by the Tower lead
- Ref: #272, #347, #348, #349, #259, #260, #262
- Implemented: 2026-12-17 for #347, #348 (baseline measured on `8d5eed36166d84cf8aa7636a20ed5920f3c8bd87`) and #349 (measured on `dad096ac2daf45be9d236d3b411ab4e7163e72b0`; see [performance report #349](../operations/perf-349.md)); #272 is not claimed complete by this record

## Context

Tower tools are synchronous requests inside the caller's turn. Some take
milliseconds; others (merge, teardown, discovery, verification) wait on git,
hooks, child processes or many filesystem operations. "It is slower than one
second" is not evidence that a tool should become asynchronous: slow paths can
usually be shortened, and a tool that reaches its target while staying
synchronous keeps the simpler contract.

`#271` added the per-call timing envelope (`diagnostics.timing`:
`requestedAt`, `completedAt` and `durationMs`, where `completedAt >= requestedAt` and
`durationMs === completedAt - requestedAt`; see `host/tool-timing.js`). At this commit
there are no `startedAt`, `waitMs` or per-phase fields in that envelope.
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

## Implementation status (2026-12-17)

The decision above is unchanged; this section records what actually shipped in
its first three executable slices (#347, #348 and #349) and what is still open.
The #349 rework amendment at the end of this section records the current
baseline provenance, the F197 noise floor and the shared-host policy.

- **#347 benchmark harness — implemented.** `npm run bench:tools` is the
  measurement oracle: it drives the real registered Tower handlers with
  `diagnostics.timing: true` over the six-fixture matrix and writes a full
  report (`dsh-tower.bench-tools.report` v1, with per-row p50/p95/p99, samples
  and degradation markers) and a stable baseline projection
  (`dsh-tower.bench-tools.baseline` v1, without volatile timestamps or
  environment data). It remains developer-only and outside `npm run check`,
  `npm test` and the shipped package.
- **#348 tunable `perf` config — implemented.** The section lives in
  `domain/config/schema.js`; `resolveTowerConfig` materializes these four
  bounded natural-number keys, rejects out-of-range, fractional, wrongly typed
  or explicit `null` values as `config-invalid`, and rejects unknown keys as
  `config-unknown-key`. Each key is classified `optional-config` in the
  component surface (tuning only, no new tool).
  - `perf.syncP99TargetMs` — default **1000**, range `1..600000`: the advisory
    synchronous call-SLO target for each row's measured p99. The Phase-1
    hot-tool p99 ≤ 300 ms goal (#349) is a separate optimization target, not a
    knob.
  - `perf.asyncAcceptanceP99TargetMs` — default **200**, range `1..600000`:
    the acceptance SLO target for a future asynchronous tool. It is validated
    and reported as not applicable now; #348 adds no async tool and no code
    compares a measured row against it.
  - `perf.ciCoarseCeilingMs` — default **30000**, range `1..600000`: the
    coarse absolute p99 ceiling enforced by the CI gate. The committed facade baseline (M323 addendum below) has 78 real
    `tower_script` rows measured on a shared Windows host from clean `c3ef7d5`
    at `--reps 15 --warmup 2`; its worst row is an injected-slow-disk row at
    389 ms, so 30,000 ms is about **77×** that worst row. (The original #348/#349
    90-row `dad096a` direct-tool baseline at 252 ms is historical only.) It catches catastrophic regressions only;
    it is neither the sync SLO target nor the 300 ms Phase-1 goal, and the
    gate does not enforce 300 ms.
  - `perf.baselineRegressionTolerancePct` — default **200**, range `0..1000`:
    the allowed relative regression above the committed baseline p99, guarded
    for positive tolerances by a fixed **50 ms absolute noise floor**. A row
    regresses only when it exceeds both: `allowed p99 = baseline + max(baseline
    × pct / 100, 50 ms)`. The floor stops single-digit-millisecond
    shared-runner scheduling jitter (4 ms → 18 ms or the exact boundary 4 ms →
    54 ms passes; 4 ms → 55 ms breaches) from producing a false regression,
    while a genuine jump beyond the floor still breaches and a large baseline's
    relative allowance is never widened. `0` keeps strict semantics: fails on
    any increase and the floor is inactive. A zero baseline with any positive
    measurement is an unbounded regression. The default requires more than a
    tripling of the relative allowance because a five-sample p99 is the row
    maximum and can double under shared-runner noise (#312). The floor was
    added by the #349 rework (2026-12-17) after lead finding F197.
- **Two threshold sets still coexist.** Target SLOs (sync p99 ≤ 1000 ms plus
  the 300 ms Phase-1 goal; future async acceptance p99 ≤ 200 ms plus per-kind
  job SLOs) describe how fast a tool should be; the #347 benchmark records
  the measured p99 and the advisory doctor row compares the latest recorded
  report against the sync target. The CI dual gate
  reads only `perf.ciCoarseCeilingMs` and `perf.baselineRegressionTolerancePct`.
  Async admission remains ADR 0013's separate gate — synchronous p95 > 120 s,
  more than 5% of calls near their declared deadline, or git-mutex wait > 60 s
  in more than 10% of merges, after the dossier and independent
  `fully-optimized` verdict — and no `perf` key changes it.
- **#348 doctor row — implemented.** The advisory `perf-latency` row reads
  at most 512 KiB from `<git-common-dir>/dsh-tower/perf-latest.json` (in the
  per-repository Tower state directory beside `state.json`), read-only and
  without taking the state lock. It reports the recorded source tip and time,
  whether the sync target passes or warns, at most three worst offenders with
  measured p99 and target, the async target as not applicable, and the report
  path. A missing, empty, oversized or malformed file is an honest `warn`
  saying no benchmark result is recorded yet, naming the command to produce
  one. Its status is only `pass` or `warn`, never `fail`, and the detail and
  action are length-bounded, so it can never change the doctor's `ok`.
- **#348 dual CI gate and waivers — implemented.** `npm run perf:gate`
  compares a produced report with the committed
  [`scripts/perf-baseline.json`](../../scripts/perf-baseline.json) (the
  current committed baseline: M323 addendum — **78 rows** from six fixtures at
  harness defaults `--reps 15 --warmup 2`, measured on a shared Windows host
  from the clean `c3ef7d5` tree, worst p99 389 ms; the earlier 90-row
  `dad096a` direct-tool baseline (252 ms) and #348-era 72-row `8d5eed3`
  baseline (11,150 ms) are history only) using thresholds resolved from the
  `perf` config: schema defaults overlaid by the repository layer
  `<git-common-dir>/dsh-tower/config.json` when present, with an invalid layer
  an explicit error rather than a silent fallback. A
  measured p99 above the coarse ceiling fails as `absolute-ceiling`. For a
  positive tolerance a row fails as `baseline-regression` only when measured
  p99 exceeds both the relative allowance and the 50 ms absolute noise floor
  (`allowed = baseline + max(baseline × pct / 100, 50 ms)`); tolerance `0` is
  strict (any increase fails, no floor). A failure exits `1` and names the
  tool, view (when any), fixture, variant, measured p99, ceiling or
  tolerance/noise floor and allowed p99, baseline p99 and computed regression.
  Both classes are evaluated independently. Missing
  or malformed input, schema or version mismatches, missing or extra rows,
  duplicate rows and measurement-configuration drift are explicit errors,
  never a pass.
- **Waiver rules (implemented).** A breach fails unless the invocation
  explicitly references a record id with `--waiver <id>` from
  [`scripts/perf-waivers.json`](../../scripts/perf-waivers.json) (currently
  empty) or a caller-named `--waivers <path>` file. Each record has a literal
  id, owner, grant date, inclusive expiry date, non-empty reason and an exact
  scope of tool, view, fixture, variant and breach class
  (`absolute-ceiling` or `baseline-regression`). It suppresses only that
  exact row and class; the other class on the row and every other row still
  fail. Wildcards, empty/blanket scopes, incomplete or malformed records,
  expired records and unreferenced records never suppress anything, and
  referencing an unknown, malformed or expired id is itself an error. There
  is no auto-waiver, no "ignore all" and no blanket waiver.
- **CI split (implemented).** `.github/workflows/test.yml` has a separate,
  bounded `perf` job (not one of the four required canonical contexts and
  absent from `npm run check` and `npm test`). It runs the benchmark at the
  baseline's `--reps 15 --warmup 2` configuration and then the dual gate,
  recording the report (checked for the expected schema and version; a breaching
  run is recorded too) for the doctor; waiver ids can only come
  from the explicitly referenced `PERF_WAIVER_IDS` repository variable.
  Shared runners enforce only the coarse ceiling and the baseline regression
  rule (relative tolerance with the 50 ms floor for positive tolerances) and
  never assert `perf.syncP99TargetMs` or the 300 ms Phase-1 goal as a hard
  target. The committed baseline is itself measured on a shared Windows host,
  matching the CI environment; it is not a quiet-lab measurement. Scheduled and manual
  runs additionally record a precision report at the harness defaults as
  advisory evidence that no gate reads. The workflow contract and package
  wiring are pinned by tests, and `npm run check` gains no benchmark runtime.
- **#349 sync fast path and bounded inspect views — implemented (2026-12-17; the direct-tool measurements below are historical and superseded by the M323 facade recapture).**
  The measured before/after on the six-fixture matrix is in
  [performance report #349](../operations/perf-349.md): before p99 was hundreds of ms to 20 s
  (the #348 baseline p99 on `many-worktree` doctor was 11,150 ms); after the validated
  cross-call repository/ref/worktree/range caches, single validated state snapshot, bounded
  activity-tail reader and parallel/bounded Git probes, every Phase-1 hot target row
  (`tower_finding` list, `tower_inspect` status dashboard/mission detail, roster and
  preflight, `tower_mission` note, `tower_send` queued delivery to an inactive worker and
  `tower_inbox` read) is **p99 ≤ 300 ms on all six fixtures**, including the deliberately
  delayed `injected-slow-disk` fixture (worst hot-target p99 227 ms). The worst row across
  the whole after matrix is `injected-slow-disk/tower_inspect[doctor]` at p99 263 ms (that
  figure and the then-baseline's 252 ms were measured on the clean `dad096a` tree for removed
  direct tools; they are retained as optimization history, not the live baseline); diff
  and doctor are explicitly bounded by a 10000 ms read budget and return
  `degraded`/`budgetExceeded`/`truncated` markers on a stalled, timed-out or oversized probe
  while normal output shapes are unchanged. Read views write no state, board, activity or
  lock file (preflight keeps its one documented `gate.aggregate` activity append) and the
  activity tail is read newest-first in 8 KiB windows, never as a whole-log parse. No tool
  became asynchronous. At #349 the baseline was regenerated at `--reps 5 --warmup 1` and grew from
  72 to 90 direct-tool rows; M323 later replaced it with the 78-row facade baseline above.
### Amendment — 2026-12-17 (#349 rework: R371/R372 and lead finding F197)

- **Status:** implementation status amended; the decision above is unchanged.
- **Baseline provenance and host policy (F293-1).** The current committed
  `scripts/perf-baseline.json` is the M323 addendum below: 78 real `tower_script`
  rows across six fixtures at harness defaults `--reps 15 --warmup 2`, measured
  on a shared Windows host (not a quiet lab) from clean `c3ef7d5`; its worst row
  is an injected-slow-disk row at p99 389 ms. `perf.ciCoarseCeilingMs` default
  30,000 ms is about 77× that worst row and is a coarse catastrophic bound only: `perf:gate` checks the
  ceiling plus baseline regression and does **not** enforce the 300 ms Phase-1
  hot-tool goal or `perf.syncP99TargetMs`. The #348-era 72-row `8d5eed3`
  baseline with an 11,150 ms worst row is historical only. The #347 harness is
  the measurement oracle; a quiet-host or scheduled precision bench is later
  work for precise SLO tracking, not the gate baseline. Later commits after
  `dad096a` on the #349 branch (correctness/cache/bounded-view/gate fixes) are
  not in the committed baseline.
- **Noise floor (F197).** For `perf.baselineRegressionTolerancePct > 0`, the
  baseline regression allowance is `allowed p99 = baseline p99 + max(baseline
  p99 × tolerancePct / 100, 50 ms)`, with a documented `NOISE_FLOOR_MS = 50`
  in `scripts/lib/perf-gate.mjs`. A row regresses only when it exceeds both
  bounds; 4 ms → 18 ms and the exact boundary 4 ms → 54 ms pass at the default
  200%, while 4 ms → 55 ms breaches. The relative branch stays cross-multiplied
  and integer millisecond semantics are kept for the floor branch; tolerance
  `0` stays strict any-increase with no floor, zero baseline with a positive
  measurement stays unbounded, and the 30,000 ms ceiling is unchanged. The
  floor is a noise guard for sub-noise baselines, never a licence for drift.
- **Correctness fixes from the rework.** `tower_inspect diff stat:true` runs
  `git diff --numstat` inside the same bounded `tower.diff` batch (F293-3);
  a bounded doctor whose worktree-link audit did not complete returns an
  explicit warn partial/not-checked `worktree-links` row and lists it in
  `skippedChecks` (F293-2); every probe-backed cache captures its validation
  fingerprint before Git and stores only when the post-probe fingerprint is
  identical (F293-4, with the status probe using `--no-optional-locks` so it
  does not rewrite the index stat cache). State snapshots require finite
  positive mtime/ctime/size identity (N372.1), `runDoctor` disposes an owned
  budget timer in `finally` (N372.2), and the activity tail skips an overlong
  newline-less/corrupt line beyond a 1 MiB cap in bounded chunks (N372.3).
  N372.4 (direct branch-tip prefetch/landing reader) is folded: those reads
  deliberately keep the no-spawn direct reader and the batched fallback rather
  than routing per-branch through `revParse`.
- **Verification evidence.** The clean-tip harness run and `perf:gate` verdict
  on the final reworked tip are recorded as non-committed verification
  evidence in the M293 mission completion report; they do not rewrite the
  `dad096a` baseline numbers.

- **Still open.** #272 remains the umbrella until its 2.12.0 and 2.13.0 children complete.
  The durable-jobs and async-admission work of #259/#260/#262 and ADR 0013 is untouched;
  no tool needed or received an async conversion.

### Amendment — 2026-12-18 (F199: a lone tail spike is not a regression)

- **Status:** implementation status amended; the decision above (the gate fails the CI job on a
  baseline regression) is unchanged, but the predicate for a regression is now a *sustained*
  slowdown.
- **Observed failure.** PR #354's first `perf` job run (ubuntu-latest, Node v24.9.0, same
  `--reps 5 --warmup 1` configuration) failed two rows while every other row measured three to
  four times *faster* than the Windows baseline:
  `tower_mission` on `small (note)` sampled `[5, 5, 362, 5, 5]` against a 28 ms baseline (allowed
  p99 84 ms, reported regression 1192.86%) and `tower_send` on `small (queued-worker)` sampled
  `[7, 7, 8, 229, 7]` against a 46 ms baseline (allowed p99 138 ms). With five samples the
  nearest-rank p99 *is* the row maximum, so one scheduler hiccup was scored as a 13× regression and
  the gate failed the release PR.
- **Amended rule.** For `perf.baselineRegressionTolerancePct > 0` a row regresses only when its
  measured p99 **and** its measured median p50 each exceed `allowed = baseline + max(baseline ×
  tolerancePct / 100, 50 ms)`, computed from the matching baseline statistic. A row whose p99
  excursion ends while the median stays inside is not a breach: it passes and is reported by name
  as an ignored `[tail-spike]` note, and the gate summary counts the ignored spikes so nothing is
  hidden. The `NOISE_FLOOR_MS = 50` floor and the cross-multiplied relative branch are unchanged and
  now apply per statistic; tolerance `0` stays strict any-increase on p99 with no floor and no
  median bound; the 30,000 ms ceiling still bounds p99 only; a zero baseline with any positive
  measurement is still unbounded.
- **Why the median and not a looser tolerance.** Raising
  `perf.baselineRegressionTolerancePct` would have hidden real drift on every row to absorb one
  outlier; pinning the job to a Windows runner would cost minutes per run and would not address the
  mechanism, because a single sample can spike on any shared host; raising `--reps` to twenty
  multiplies the job's runtime and still needs a policy for the maximum sample under a
  cross-host baseline; comparing medians alone would miss a sustained tail growth that is exactly
  what this gate exists to catch.
- **Residual at #349 (historical).** The baseline at that time was the shared-Windows `dad096a` measurement of 90 direct-tool rows; M323 supersedes it with the facade recapture below;
  the CI job on `ubuntu-latest` is a cross-host check whose verdicts come from the coarse ceiling
  and the noise floor, not from a host ratio. F198 (the `scripts/surface-baseline.json` sizing prose
  still quoting the historical 11,150 ms M291 row) remained open at the #349 close and was
  addressed by a later refresh recorded below.
- **Status amendment 2026-12-18 (2.13.0).** 2.13.0 ships opt-in background tools (`#259`, `#260`,
  `#262`) while the #347 harness still records only synchronous call-SLO rows. The async acceptance
  key is therefore validated and reported as `not applicable (no async tool measured)`, and no gate
  compares a measured row against it; async admission remains governed by ADR 0013. Statements in
  the 2026-12-16 decision above that "no async tool exists at this commit" describe that decision
  time only. The current `scripts/perf-baseline.json` is the M323 78-row `tower_script` recapture (worst
  p99 389 ms); the earlier M291 11,150 ms row and #349 90-row `dad096a` direct-tool baseline are history, not current evidence.

### Amendment — 2026-12-28 (#417 portable runner-class-aware gate and coherent baseline provenance)

- **Status:** implementation amended; the decision (dual gate, deliberate waivers, sustained
  regressions fail) is unchanged. This amendment supersedes the earlier status paragraphs above that
  describe the mixed-host Windows baseline or the `scripts/perf-baseline.json` v1 flat file.
- **Observed failure.** Release `3.0.0-rc.4` perf reports on the same commit passed and failed on
  different rows: Windows-era rows and separately Linux-recaptured cleanup rows were combined in one
  84-row baseline, and small shared-runner rows (15–41 ms baselines on `large`/`large-diff`) crossed
  both allowances on one run and returned normal on another. The baseline provenance named one
  Windows commit but its rows no longer came from one measurement environment.
- **Runner-class provenance (implemented).** `scripts/bench/runner-class.mjs` derives a stable
  portable class from provider, runner label, normalised image family, OS family, architecture and
  Node major, and records non-identifying context (runner image version, CPU model/count/memory and
  POSIX load average when exposed). CPU model and instantaneous load are context, not class
  identity, because one labelled shared-runner fleet varies both; volatile timestamps never enter the
  baseline. The harness stamps `meta.runner`/`meta.runnerClass` and every row with the class and
  records the in-job reference sample. `.github/workflows/test.yml` declares
  `DSH_PERF_RUNNER_LABEL: ubuntu-latest` and stays on `runs-on: ubuntu-latest`; the contract check
  rejects removing/changing that label or runner class and hard-coded gate-tolerance overrides.
- **Coherent baseline v2 (implemented).** `dsh-tower.bench-tools.baseline` v2 adds
  `provenance.runnerClass`/`provenance.runner`, per-row `runnerClass`, measurement `reference`, and
  optional `additionalCaptures`. `toBaseline` requires report runner provenance and cannot stamp a
  foreign row; `parseBaseline` rejects missing runner provenance, a row whose `runnerClass` differs
  from its capture (`mixed-host baseline rows cannot be silently committed`) and duplicate capture
  classes. `scripts/perf-baseline.json` stores the complete coherent primary Linux CI capture
  (GitHub-hosted `ubuntu-latest`, `ubuntu-26`, `linux-x64`, Node 24, clean source `7e321da`, 84 rows,
  worst p99 276 ms on `many-worktree` cleanup, slow-disk measured delay 334 ms, `reference:null`
  because the captured report predates per-row references) as its primary capture, plus a separate
  complete coherent local Windows capture (`local:local:windows-10:windows-x64:node24`, own clean
  source commit, 84 rows, CPU/image context, per-row `referenceMs` and measured `reference`) in
  `additionalCaptures`. Every capture carries its own complete `measurement` block (parameters,
  fixtures and required `reference` record/null), preserved by `captureFromBaseline` and validated
  by `parseBaseline` for primary and additional captures alike; the gate validates incoming report
  parameters against the matched capture's measurement, never the primary Linux measurement for a
  Windows report. The Windows additional capture's measurement and 84 per-row reference values are
  real harness measurements. No row is copied between captures. The old mixed-host baseline, the
  M323 78-row/389 ms recapture and the #349 direct-tool baselines are history only.
- **Same-class comparison only (implemented).** `evaluatePerfGate` selects the baseline capture
  whose runner class equals the report's; a report with no runner class, mixed row classes or a
  class absent from the baseline captures is an explicit error and no breach is computed against
  foreign timings. The summary and `--json` output surface the report/baseline runner provenance,
  all captured classes and `sameRunnerClass`; a cross-class error prints the provenance line and
  `no cross-class comparison applied`.
- **Bounded noise, not raised tolerance (implemented).** The existing 200% relative tolerance, 50 ms
  absolute noise floor, sustained p50+p99 bound and strict tolerance 0 semantics are retained and
  scoped to the same-class capture. Because a shared runner can stall for tens of milliseconds
  without code change, the harness measures a code-independent 10 ms timer reference immediately
  before and after every row. For positive tolerance, a measured reference at least 1.25× the
  same-class baseline reference scales the baseline p99/p50 explicitly by that ratio (cap 8×); every
  affected row is listed in `loadAdjustments` and printed as a `[runner-load]` note, breach text
  carries the factor, and the absolute ceiling is never scaled. Captures predating per-row references
  use the nominal healthy 10 ms reference fallback; tolerance 0 and legacy unprovenanced synthetic
  baselines stay static. A code regression does not slow the timer reference, so injected sustained
  regressions fail on every runner class; tests pin Linux CI, Windows and macOS classes.
- **Determinism check (implemented and wired in R467).** `scripts/bench/determinism.mjs` provides
  `checkVerdictDeterminism`/`assertVerdictDeterminism`, and the production
  `scripts/perf-gate.mjs --reports <path>,<path>...` mode (repeatable, two or more distinct real
  report files from independent measurements) is the actual consumer: each file is evaluated by
  the production gate, matched same-class baseline, thresholds and waivers; the command publishes a
  JSON/text summary (`stable`, `flipped`, `outcome` = `stable-pass`/`stable-fail`/`flipped`,
  `verdicts`, per-run errors/breaches and `determinism.flips`) and exits 0 only when every run
  passes, 1 on a stable failure or a verdict flip, and 2 on usage errors. It never re-evaluates one
  report object N times and never runs the benchmark. `tests/perf-runner-class.test.mjs` drives the
  production CLI with real report files in a temporary Git repository where one run passes and one
  fails, proving the flip is detected with nonzero exit, plus stable-pass, stable-fail and usage
  cases; the pure `checkVerdictDeterminism` calibration-workload cases remain supplementary unit
  coverage with no wall-clock assertions. The check is not currently a separate CI workflow step;
  no remote repeated CI run is claimed.
- **Not claimed.** Repeated real GitHub-hosted runs were not executed from this mission; the
  deterministic tests cover verdict stability and the real Windows harness was run on the committed
  Windows capture class. A future Linux CI run that reports a runner class other than the recorded
  primary capture is an explicit error prompting a deliberate recapture, not a silent pass.

See [config.md](../reference/config.md#performance-thresholds-perf-348) for
the keys, [testing.md](../reference/testing.md#dual-performance-gate-348) for
the gate, waiver schema and deterministic tests,
[doctor.md](../reference/doctor.md#doctor) for the advisory row, and
[release.md](../guide/release.md#performance-gate-and-waivers-348) for the
release/waiver procedure.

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


## Addendum (M323 facade recapture)

M323 / ADR 0026 replaced every measured direct `tower_*` tool with the single `tower_script` facade. The historical 90-row `dad096a` baseline measured removed tools and is retained only in the #349 report as history. `scripts/perf-baseline.json` was recaptured by the migrated real harness at clean commit `c3ef7d5` with defaults `--reps 15 --warmup 2`: 13 `tower_script` rows per fixture x 6 fixtures = 78 rows, `sourceDirty:false`, worst measured p99 389 ms. Threshold policy is unchanged: default coarse ceiling 30000 ms (about 77x the recaptured worst row), tolerance 200%, 50 ms noise floor. The gate reads the live baseline rows generically; no removed-tool waivers or fabricated pass values were added.
