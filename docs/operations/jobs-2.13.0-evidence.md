# 2.13.0 evidence dossier for the #272 gate

This page records measured synchronous evidence for the long-running Tower operations that
[ADR 0013](../adr/0013-durable-jobs-and-wakeups.md) §The #272 gate says must be measured before
durable jobs and wakeups are admitted. It covers 2.13.0 and issues **#259** (durable merge),
**#260** (durable verification/test work), **#262** (the return/wake path), and **#272** (this
evidence rule). It changes no production code and advertises no `async` option.

The measurement is of this repository's real registered handlers on controlled fixtures. The
installed DSH Host (currently `0.3.0-rc.3`) is not the subject and was not used: the calls ran
in-process under Node, with the real Tower app/store/Git/test adapters, on the repository at base
commit `51c7928c20d3a6d15fc618ef978cc804fbf48fce`. It is not a frequency study of production merge
hooks or CI suites. The slow-tail fixtures are deliberate, as the gate requires; the fast
baseline is the context for everyday cost.

## Verdict at a glance

All numbers are measured milliseconds from the `diagnostics.timing` envelope unless marked as a
receipt duration. Percentiles use nearest-rank over every primary call; no sample was dropped.

| Path and fixture | N | p50 | p95 | max | Declared tool deadline | Near-declared-deadline calls | p95 > 120,000 ms? | Near > 5%? |
|---|---:|---:|---:|---:|---:|---:|---|---|
| `tower_merge`, slow pre-merge hook + contention | 20 | 134567 | 135356 | 135362 | 3960000 | 0 (0%) | **yes, crosses** | no |
| `tower_verify`, slow whitelisted test | 20 | 132554 | 140290 | 141360 | 6660000 | 0 (0%) | **yes, crosses** | no |
| `tower_test`, slow discovery suite | 20 | 140716 | 141063 | 141082 | 1920000 | 0 (0%) | **yes, crosses** | no |
| `tower_complete` with admission discovery | 20 | 174798 | 175201 | 175256 | 1980000 | 0 (0%) | **yes, crosses** | no |

**Fully-optimized verdict.** The slow-tail synchronous path is shown to be a problem for every
measured path on the **p95 > 120 s** limb: the caller stays blocked while external hook/test
wall-clock runs. #349 already removed the Tower hot-path overhead it could remove; the remaining
tail is the operation itself (a Git hook, a test runner, and the git mutex held across that
hook), not milliseconds Tower can shave synchronously. On these fixtures the evidence crosses
the adopted threshold, so the gate's measured-evidence condition is met on the p95 limb without
an owner waiver. This is not evidence that everyday merges or tests are slow: the fast baseline
for the same four tools was single-digit seconds (see [Fast baseline](#fast-baseline-context)).
The other two threshold limbs are recorded plainly below: **no call approaches its declared
tool deadline (0% on all four paths)**, and **git-mutex wait >60 s occurs in 20% of the merge
sample only because of deliberately forced contention and includes four retryable `stale-base`
waits; among the 16 successful merges it is 0%**. This dossier states no waiver and infers none.

## Measurement provenance and method

- **Window.** Host clock is UTC+08:00. The recorded UTC timestamps are `2026-12-17T20:11:42Z` to
  `2026-12-17T20:23:06Z` for the slow runs, and `2026-12-17T20:23:49Z` to
  `2026-12-17T20:24:40Z` for the fast baseline (local `2026-12-18 04:11:42`–`04:24:40`).
- **Host.** Shared Windows x64 host, Microsoft Windows NT `10.0.26200.0`, Node `v25.8.1`, npm
  `11.21.3`, Git `2.55.0.windows.5`. It is not a quiet laboratory. The three slow
  `verify`/`test`/`complete` batches ran concurrently in separate Node processes on the shared
  host, including during fixture setup, and all their calls were launched in parallel; their
  slow absolute times include shared-host scheduling contention. The slow merge run followed in
  its own batch. The four N=5 baseline batches also ran concurrently and are directional context only.
- **Real handlers and timing envelope.** Each measured process called the real
  `registerTowerTools` surface through the repository's `scripts/bench/harness.mjs`
  `createBenchHarness(deps, { timing: true })`, with `diagnostics.timing: true`
  (`configureTiming` → `withTiming` in `host/tool-timing.js`). Every sample is the returned
  `timing.durationMs` (`completedAt - requestedAt`, integer epoch milliseconds) of the actual
  `tower_merge`, `tower_verify`, `tower_test`, or `tower_complete` definition. A thrown refusal
  carries the same envelope on its error; the supplemental merge refusal below uses that value.
  The harness never replaces a clock sample. The tool-clock wall check agreed with the envelope
  to normal millisecond quantization.
- **Declared deadlines.** Read from the registered `ToolDefinition.timeoutMs`, derived by
  `declareToolDeadline` / `deadlineFor` in `host/tool-deadline.js`: merge `3,960,000 ms`, verify
  `6,660,000 ms`, test `1,920,000 ms`, complete `1,980,000 ms`. These are the Host-facing
  ceilings, not the smaller repository-configured run budgets used inside a fixture.
- **Near-declared-deadline rule.** A call counts as near its declared deadline when
  `timing.durationMs >= ToolDefinition.timeoutMs - 60000` (inside the 60 s return slack that
  `host/tool-deadline.js` reserves). We also checked the stricter `>= 90% of declared deadline`
  rule; the count is zero for every row under both. The largest observed share of a declared
  deadline is 8.85% (`tower_complete`, 175256 / 1980000).
- **Percentiles.** Same nearest-rank rule as `scripts/bench/stats.mjs`: sort ascending,
  `rank = ceil(q / 100 × N)`, value `sorted[rank - 1]`. With N=20, p50 is the 10th value, p95 the
  19th (second largest), p99 the 20th; `max` is the 20th. p99 on N=20 is the maximum by
  definition. Percentiles are shown to allow auditing; the gate uses p95 and shares.
- **Thresholds.** Adopted by the owner in accepted ADR 0013: p95 **> 120,000 ms**, or **>5%** of
  calls near their declared deadline, or git-mutex wait **>60,000 ms in >10% of merges**.
  Inequalities are strict. Fast baseline N=5 is outside the gate comparison and is not pooled
  with N=20.
- **Samples dropped or excluded.** None of the primary 20+20+20+20 calls was dropped. The merge
  row keeps its four retryable `stale-base` attempts because those are real merge calls whose
  callers waited behind the holder. A separate one-call short-budget refusal is reported as a
  **supplemental** observation, not inside N=20. Short-delay smoke calls used only to validate
  the scratch harness are not part of any population. The fast N=5 baseline is a separate
  population.
- **Lock observation.** The `diagnostics.timing` envelope exposes only the three time fields,
  not named phases or a wait field. For git-mutex and state-lock waits we wrapped the real
  `StorePort` returned by `adapters/default.js`/`createStorePort` with a transparent observer
  around `withGitLock` and `withLock`; it neither changes options nor short-circuits the real
  lock. High-resolution `process.hrtime.bigint()` deltas measure time from port call until the
  callback starts (wait) and until it finishes (hold). An `AsyncLocalStorage` call tag attributes
  each acquisition to one concurrent tool call; the failure path records `state-locked` and the
  failed wait. The production `lock-holds.jsonl` written by the real adapter (git records carry
  `waitedMs`, `ms`, `budgetMs`, `phase`, `op`) is read afterward as independent telemetry.
  Receipt/command durations come from the persisted `mission.testRuns` entries in each fixture's
  real `state.json`, not from a second clock.

### Fixtures and exact commands

Scratch scripts lived in `%TEMP%\dsh-m295-evidence\` and are not committed. They imported the
mission worktree's modules directly; `node_modules` was the ignored dependency link used for
running the suite. Each fixture was a real temporary Git repository with fixed local identity,
a real `tower_init` owner (`tower-bench`), planned mission(s), a real linked worktree created by
`Tower.provision`, a real commit, and an active roster worker recorded by `Tower.recordSpawn`.
Measured calls used `callRegisteredTool` with the owning worker execution context where the tool
requires worker/reviewer participation. `recordSpawn` and prior receipts happened before the
timer; no measured call was stubbed.

Commands, run from the mission worktree:

```text
node %TEMP%\dsh-m295-evidence\measure-merge.mjs    slow 15 125 1 1000
node %TEMP%\dsh-m295-evidence\measure-verify.mjs   slow 20 125000 180000
node %TEMP%\dsh-m295-evidence\measure-test.mjs     slow 20 125000 180000
node %TEMP%\dsh-m295-evidence\measure-complete.mjs slow 20 125000 180000

node %TEMP%\dsh-m295-evidence\measure-merge.mjs    baseline 5 0 0 0
node %TEMP%\dsh-m295-evidence\measure-verify.mjs   baseline 5 0 180000
node %TEMP%\dsh-m295-evidence\measure-test.mjs     baseline 5 0 180000
node %TEMP%\dsh-m295-evidence\measure-complete.mjs baseline 5 0 180000
```

- **Merge fixture.** Each of 15 isolated fixtures and a 16th shared fixture used one or more
  reviewed, completed, build-shape missions with a committed file under `src/m1/**` (distinct
  directories per mission in the shared repo). The setup called real `Tower.complete`,
  `Tower.markRetired` for the finished fixture worker, and `Tower.submitReview` with a recorded
  `breakGlassReason` because this controlled fixture has no independent reviewer. In slow mode
  `.git/hooks/pre-merge-commit` was a real Git hook: `#!/bin/sh` followed by `sleep 125` (LF,
  executable bit set). It is invoked by the `git merge --no-ff <captured-tip>` that
  `app/merge.js` runs inside `withGitLock`. No hook existed in baseline mode. `spawn.maxLiveWorkers`
  was raised to 8 in the shared fixture's `<common-dir>/dsh-tower/config.json` so all six missions
  could have recorded workers.
- **Contention design.** The shared repository had six reviewed missions M1–M6. M1 (holder) was
  launched first. The script waited until `<common-dir>/dsh-tower/git.lock` appeared (at
  `+7313 ms` from launch), waited 500 ms more so Git was in the slow hook, then launched M2–M5
  (default 900,000 ms merge window; default mutex budget 970,000 ms) and M6 with
  `timeoutMs: 1000` (mutex budget 71,000 ms). All contenders prepared while HEAD was still the
  old base. M2–M5 were blocked on the mutex, acquired it only after the holder's 125 s hook and
  merge finished, then returned `ok:false` with the retryable `stale-base` blocker because base
  had moved. M6 never acquired: its short mutex budget expired and the tool threw
  `[tower:state-locked]`. This is deliberate fixture-induced contention, not an everyday merge
  mix. Primary merge N = 15 isolated + holder + four default waiters = 20; the M6 refusal is
  supplemental.
- **Verify fixture.** One active mission/worktree per sample with real commit containing
  `tests/slow.test.mjs`: `node:test` async test waits `125000 ms` then asserts `1 + 1 === 2`.
  Calls were `tower_verify({ missionId: 'M1', checks: [{ kind: 'tests', files: ['tests/slow.test.mjs'] }], timeoutMs: 180000 })`.
  The file is whitelist-valid (`tests/*.test.mjs`) and `180000` is within
  `VERIFY_MIN_TIMEOUT_MS=5000`..`VERIFY_MAX_TIMEOUT_MS=600000`; it is a per-check limit, not the
  declared tool deadline. Baseline uses the same file with a 0 ms delay and the same call.
- **Discovery fixture (`tower_test` and complete-with-discovery).** The committed `package.json`
  declared `tower.testDiscovery.version:1`, one command
  `node --test --test-reporter=tap tests/slow.test.mjs`, format `node-tap`, `minCount:1`, required
  test name `fixture pass`. Repository `<common-dir>/dsh-tower/config.json` set
  `tests.timeoutMs: 180000` (within 1,000..1,800,000) so the real 125 s suite can finish inside
  its run budget; `tests.admission` was `off` for explicit `tower_test` and `complete` for the
  completion path. `tower_test` was called as the owning active worker; `tower_complete` was
  called by that worker with `report:"M295 slow discovery completion fixture"` on a fresh
  fixture that had an admitted provisioned active worker and no prior receipts, so admission
  discovery ran as part of the timed call. Baseline removed only the test's delay (0 ms) and
  kept the same config and invocation. All 20 slow calls on each path passed/configured/ran one
  test; none timed out. Real durations include Node runner, PowerShell discovery shell, Git and
  receipt work, which is why they exceed the nominal 125 s sleep.

## Results by path

### `tower_merge` — slow pre-merge hook

Primary N=20 consists of 15 isolated slow-hook merges (all `ok:true`, mission `merged`), the
shared holder (`ok:true`, `merged`) and four blocked default waiters (`ok:false`, retryable
`stale-base`, mission still `completed`). Thus 16/20 succeeded and 4/20 are contention rejection
samples, all kept. The successful subset alone (N=16) has nearest-rank p50 **134579 ms**, p95
**135362 ms**, max **135362 ms** and still exceeds 120,000 ms; the gate table keeps all 20 as
launched. The hook's nominal `sleep 125` alone exceeds the p95 threshold; measured tool time
also contains Git hook startup, pre-merge checks, the actual merge/state commits and shared-host
load. No call is within 60 s of the declared 3,960,000 ms deadline (largest duration is 3.42% of
it); all primary calls are below the 900,000 ms default merge window and the holder's git lock
budget 970,000 ms.

### `tower_verify` — slow whitelisted `node:test` file

All 20 calls returned `ok:true`, check status `passed`, exit code 0, `summary:"1 passed"`, one
test point and a recorded receipt with fresh `runId` in that fixture mission's `testRuns`.
Harness tool duration p50/p95/max is **132554 / 140290 / 141360 ms**; the recorded per-command
receipt `durationMs` p50/p95/max is **126480 / 129455 / 129901 ms**. The persisted receipts also
name `by:"worker-m295-verify-N"` and `role:"worker"`. Even the receipt durations alone exceed
120,000 ms at p95. Tool overhead above the command includes validation, worktree assertion,
receipt persistence and host contention; removing it would not bring the command below the
threshold. Against the declared 6,660,000 ms deadline the largest call is 2.12%; all calls are
below the 180,000 ms per-check timeout they requested (78.53% at maximum), and none timed out.

### `tower_test` — slow discovery suite

All 20 explicit worker calls returned `ok:true`, `configured:true`, one parsed test, command
exit 0 and a fresh receipt id in `mission.testRuns` with `commit === tip === treeTip`.
Harness tool duration p50/p95/max is **140716 / 141063 / 141082 ms**; receipt command
`commands[0].durationMs` p50/p95/max is **130211 / 131176 / 131238 ms**. Receipt timing alone
exceeds 120,000 ms at p95. Calls are far from the declared 1,920,000 ms deadline (largest 7.35%)
while reaching 78.38% of the configured 180,000 ms run budget at maximum; all finished and
passed, none timed out. The tool adds discovery setup, Git tip reads and state receipt write on
top of a shell + Node runner that alone took over 130 s under observed load.

### `tower_complete` — completion with admission discovery

All 20 worker calls returned a completed mission (`mission.status === "completed"`), each with
one new persisted discovery receipt at the tip, `ok:true`, command exit 0 and one test. Harness
tool duration p50/p95/max is **174798 / 175201 / 175256 ms**; receipt command duration
p50/p95/max is **127141 / 127679 / 156574 ms** (the 156574 ms command is a real outlier kept in
the p99/max; it does not drive p95). The command receipt alone has p95 127679 ms > 120,000 ms.
The slow completion tool duration is about 22× the N=5 fast baseline (p50 174,798 / 7,909 ≈
22.1×; p95 175,201 / 7,965 ≈ 22.0×) because it also performs admission/completion
preparation, discovery setup, receipt write and completion state transition, amplified by all
20 calls finishing together on the shared host. Against declared 1,980,000 ms the largest call
is 8.85%, and no call is near that declared deadline. **Effective-budget caveat:** these calls
use a repository `tests.timeoutMs` of only 180,000 ms; the slow tool durations are 97.0%–97.4%
of that configured run budget (all 20 passed, none timed out). That is proximity to the smaller
repository-configured internal budget, not to the adopted Host-facing declared deadline; the
verdict table above intentionally uses the declared value the ADR names.

### Git-mutex waits and `state-locked` refusals

Git-mutex waits in the primary merge sample, high-resolution port observer and production
`lock-holds.jsonl` telemetry (integer ms, rounded independently by the store's clock):

| Role in shared fixture | Call | Outcome | Tool duration ms | Observed git wait ms | Production `waitedMs` ms |
|---|---|---|---:|---:|---:|
| Holder | M1 | merged `ok:true` | 135356 | 34.672 | 34 |
| Default-budget waiter | M2 | `stale-base` | 127422 | 125793.904 | 125796 |
| Default-budget waiter | M3 | `stale-base` | 127659 | 125991.167 | 125992 |
| Default-budget waiter | M4 | `stale-base` | 127491 | 125806.544 | 125808 |
| Default-budget waiter | M5 | `stale-base` | 127593 | 125962.103 | 125963 |

(Production rows are ordered by append time, not mission id; the observer and telemetry agree
on the wait after clock rounding.) Fifteen isolated slow-hook merges each had their
own repository mutex, yet under simultaneous launch observed waits ranged 6.031–2642.857 ms
(nearest-rank median 47.725 ms, rank 8 of 15; the integer production row rounds to 48 ms; see
raw appendix) and production `waitedMs` rounded to 6–2643 ms. They are
real lock-acquire overhead, but none approaches 60 s.

- Gate count for **wait >60,000 ms**: **4 / 20 = 20%** by both observer and production telemetry.
  The four are the default waiters behind the slow holder. Strictly **>10%**, so this limb
  **crosses** on the deliberately contended sample. The 4 waits are 125.79–125.99 s and their
  callers then returned retryable `stale-base`; those four calls still spent 127.4–127.7 s of
  caller wall time waiting.
- **Counter-view required by honesty:** among the 16 successful merges, waits >60 s are **0/16
  (0%)**; their observed max is 2642.857 ms (production telemetry 2643 ms). Baseline merges had
  waits 0.745–26.134 ms and 0/5 over 60 s. The 60 s crossing is entirely fixture-induced
  contention, not a claim that everyday merges queue that long.
- **Supplemental short-budget refusal (not in N=20).** M6 was invoked with `timeoutMs:1000`, so
  its git-mutex budget was `1000 + 2×5000 + 60000 = 71000 ms`. The call threw a `TowerToolError`
  with `code:"state-locked"`, `retryable:true`, envelope `durationMs:72942`, observed failed git
  wait `71008.355 ms`, `details.waitedMs:71009`, holder PID and `holderPhase:"merge"`,
  `details.heldMs:73646`, heartbeat age 426 ms (stale threshold 3000 ms). It refused instead of
  stealing the live lock, and the error message recommended retrying after the other writer.
  Because a refused acquisition never reaches `appendLockHold`, it is absent from production
  `waitedMs` rows and is evidenced by the observer + thrown error. Including it would give
  5/21 (23.8%) calls waiting >60 s, but the gate row stays N=20. All other merge calls in the
  primary sample had no `state-locked` refusal; none of the verify/test/complete calls had one.

### State-lock waits (supplemental instrumentation)

The state lock is separate from the git mutex. `wait` below is observer time until the state
callback starts; `hold` is time inside it. Every acquisition succeeded; no primary call refused
with `state-locked`.

| Slow run | Acquisitions | Wait p50 ms | Wait p95 ms | Wait max ms | Hold p50 ms | Hold p95 ms | Hold max ms | Refusals |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Merge (all 16 successes, 2 locks each; waiting merges never mutated state) | 32 | 1.864 | 99.558 | 364.662 | 16.872 | 1378.879 | 1385.794 | 0 |
| Verify | 20 | 1.658 | 2.047 | 2.241 | 87.078 | 415.804 | 536.374 | 0 |
| Test discovery | 20 | 16.343 | 347.113 | 347.125 | 400.785 | 768.140 | 1852.072 | 0 |
| Complete-with-discovery | 40 | 16.661 | 394.398 | 394.584 | 386.273 | 687.812 | 801.448 | 0 |

All observed state waits are sub-second. They are largest for test/complete because all 20
receipts finish nearly together and queue on the short receipt/completion transaction; the
maximum 394.584 ms is 0.66% of the 60,000 ms state-lock schema ceiling and far below the merge
wait threshold. Baseline state waits were also sub-second: merge 10 acquisitions max 330.133 ms;
verify 5 max 2.351 ms; test 5 max 367.241 ms; complete 10 max 1.643 ms. The only `state-locked`
throw anywhere here was the supplemental M6 **git-mutex** refusal above, not a state lock.

## Fast baseline context

Same real handlers, same config/call shapes, fixture test delay/hook removed; N=5 each as
separate context (not pooled, not threshold-scored). The four batches ran concurrently on the
shared host from `2026-12-17T20:23:49Z`; counts are integer milliseconds.

| Fast fixture path | N | Tool p50 | Tool p95 | Tool max | Receipt/command p50 | Receipt/command p95 | Receipt max | Success |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Merge (no hook) | 5 | 3887 | 3927 | 3927 | n/a | n/a | n/a | 5/5 `ok:true` |
| Verify (0 ms test delay) | 5 | 4205 | 4649 | 4649 | 734 | 2180 | 2180 | 5/5 passed |
| Test discovery (0 ms delay) | 5 | 6942 | 6978 | 6978 | 1957 | 3587 | 3587 | 5/5 passed |
| Complete + discovery (0 ms delay) | 5 | 7909 | 7965 | 7965 | 2001 | 2166 | 2166 | 5/5 completed |

These single-digit-second numbers still include process startup, real Git/Tower work and
shared-host noise. For even smaller ordinary Tower tools, the committed
[`scripts/perf-baseline.json`](../../scripts/perf-baseline.json) (#349, clean `dad096a`, 90 rows
on six fixtures, 5 reps/1 warmup) has its worst row at measured p99 **252 ms** on
`injected-slow-disk/tower_inspect[doctor]`; all its hot rows are sub-300 ms p99 after #349.
That baseline marks the long-running operations N/A, which is why this dossier measures them
separately. The contrast is the point: the typical path is seconds or milliseconds; the gate
is about the deliberately slow upper tail, not a claim that every call is slow.

## Residual lower-bound argument and what #349 already removed

[Performance report #349](perf-349.md) records the synchronous fast-path work: repository and
Git-fact resolution caches, one reused validated state snapshot for reads, a bounded activity
tail, read paths that no longer write, and bounded diff/doctor. Those changes attack Tower's own
hot-path overhead. They do not shorten a repository-controlled process's wall clock:

- `tower_merge` executes `git merge --no-ff <tip>` inside `gitMutexOptions({phase:'merge'})`. Git
  runs a repository's `pre-merge-commit` hook and the mutex remains held until the Git child
  returns. A synchronized `sleep 125` in that hook is 125,000 ms of lower-bound wall time that no
  Tower cache can skip; the handler also performed the merge and state commits, and its measured
  p50 was 134,567 ms. Even a sync path with zero Tower overhead would finish no earlier than the hook. The observed
  holder-held mutex and four waits ≥125.79 s follow directly from that lower bound: waiters
  cannot merge before the hook exits because the holder is entitled to the mutex for its window.
- `tower_verify` spawns `node --test tests/slow.test.mjs` as a child (no shell, whitelist only).
  The fixture test waits 125,000 ms before asserting. The persisted command receipt's p95 is
  129,455 ms and p50 126,480 ms, already >120,000 ms including runner startup/teardown. The tool
  p50/p95 include 5-12 s more than the command under shared load (receipt persistence and child
  orchestration), but removing all of it would still leave the measured receipt p95 above the
  threshold. Process wall time, not Tower work, is the lower bound.
- `tower_test` and completion admission spawn the declared discovery command through the
  repository's real shell/runner. Its receipt command duration p95 is 131,176 ms for explicit
  test and 127,679 ms for complete-with-discovery; both already exceed 120,000 ms, and the
  nominal sleep alone is 125,000 ms. Discovery harness overhead (PowerShell startup, stdout file
  I/O, tip/Git reads, parsing) is Tower work on top; the external suite is the irreducible part.
  Complete additionally did its check/completion preparation; its tool p50 174,798 ms is higher
  than the command receipt, but even replacing it by the bare command leaves p95 127,679 ms.
  The fast baseline's tool p50 was 6,942 ms (test) and 7,909 ms (complete), with command receipts
  1,957 ms and 2,001 ms: that is what the same Tower work costs when the repository's operation
  is fast, and the slow receipts' growth over those baseline command durations is the external
  suite's wall clock.

#349 therefore represents the relevant synchronous optimization baseline for Tower overhead;
the residual minutes here are the operation the caller requested. Making the tool `async`
does not make the hook or tests finish sooner — it stops holding the caller's turn while the
same lower-bound work runs. More sync tuning, a longer deadline, polling in `tower_wait`, or
splitting into smaller calls cannot remove an external 125 s wait, which is exactly the cost
ADR 0013's gate measures.

## Verdict against each adopted threshold and each issue

Threshold comparisons use the slow primary rows (N=20 each) because the ADR gate is about
whether the synchronous path's upper tail is a problem. Strictly:

| Adopted criterion | Threshold | Merge slow hook+contention | Verify slow | Test slow | Complete+discovery slow |
|---|---|---|---|---|---|
| Tool p95 | > 120,000 ms | **crosses** 135356 ms | **crosses** 140290 ms | **crosses** 141063 ms | **crosses** 175201 ms |
| Calls near declared tool deadline | > 5% | does not cross: 0/20 (0%) | 0/20 | 0/20 | 0/20 |
| Git-mutex wait > 60,000 ms | > 10% of merges | **crosses** on forced contention: 4/20 (20%); successful-only 0/16; baseline 0/5 | n/a (no git mutex; 0 acquisitions) | n/a | n/a |
| Fast everyday context | not scored (N=5) | p95 3927 ms | 4649 ms | 6978 ms | 7965 ms |

- **#259 (durable merge).** The slow-hook merge crosses the p95 criterion (p95 135356 ms) and,
  in the forced contention design, the git-mutex criterion (20% waited >60 s; four callers then
  received retryable `stale-base`, so the successful-only share is 0%). The near-declared-
  deadline criterion is below threshold (0%). Evidence shows the sync path is the problem when
  a merge hook occupies minutes: callers wait the hook plus the writer queue. On the ordinary
  no-hook fixtures it is fast (baseline p50 3887 ms). Async/durable job is admitted by the
  measured p95 evidence for the slow tail; this dossier does not implement it.
- **#260 (durable verification and tests).** All three paths cross only the p95 limb on their
  slow suites: verify p95 140290 ms, explicit test 141063 ms, complete-with-discovery 175201 ms.
  None crosses the near-declared-deadline limb (all 0%). Receipts alone exceed 120 s at p95 for
  all three. The sync path is shown to be the problem when a whitelisted suite or declared
  discovery command runs for minutes; it is not the problem on the 0 ms baseline (all ≤7965 ms
  p95). The internal configured-budget caveat for completion is explicit above and does not
  alter the declared-deadline count.
- **#262 (return path for a settled job).** This dossier measures the cost of waiting, not the
  live-wake mechanism. It shows the caller turn is held for the full lower-bound hook/test
  duration and would still be held if the call were merely renamed async without a completion
  delivery path. It does not demonstrate a live tower wake; ADR 0013's separate live-wake
  condition for #262 remains for the implementation/mission that delivers it.
- **#272 (evidence rule) and the fully-optimized decision.** The rule has now been run with the
  real handlers and timing envelope on N=20 per path. On deliberately slow fixtures, every
  measured path crosses **p95 >120 s**, and merge additionally crosses the mutex-wait criterion
  under controlled contention. **The near-declared-deadline limb does not cross anywhere; say
  that plainly rather than softening it.** The everyday baseline does not cross either p95
  threshold, so the evidence must not be cited as "all merges/tests are slow." The gate is an
  OR, and the crossed p95 limb is measured evidence, so no owner waiver is required for that
  limb and none is recorded or implied here. If the release lead discounted the slow fixtures
  or relied only on a limb that did not cross, a waiver would have to be signed by the owner
  **by name** in ADR 0013/its successor and would have to name the cost it accepts: callers of
  these sync tools cannot act or end their turn for the whole hook/suite wall clock (observed
  p50/p95 up to 134.6/135.4 s merge, 132.6/140.3 s verify, 140.7/141.1 s test, 174.8/175.2 s
  complete), bounded only by the declared deadlines and configured test budgets, and an
  interrupt discards the outcome the turn was waiting for. Scheduling 2.13.0 on the roadmap is
  not such a waiver. The honest fully-optimized conclusion: Tower's own overhead is already
  optimized and the ordinary path is fast, but the synchronous contract cannot optimize away
  external hook/test wall time, so for slow-tail workloads the sync path is genuinely the
  caller-starvation problem and the durable-job legs #259/#260 are justified by this evidence.

## Raw sample appendix

Integers are measured `diagnostics.timing.durationMs` in call order (N=20 slow; N=5 baseline).
Receipt durations are the persisted `mission.testRuns` values: verify top-level receipt
`durationMs`; test/complete `commands[0].durationMs`. Values are unedited; no smoothing.

### Primary slow-tail tool samples

```text
tower_merge (15 isolated in fixture order, shared holder, four shared waiters M2-M5):
132523, 132558, 134620, 134663, 132532, 134579, 134647, 134598, 132878, 135345, 132841,
134576, 134567, 135362, 134804, 135356, 127422, 127659, 127491, 127593

tower_verify:
131679, 131668, 130869, 130941, 129654, 130735, 129681, 140290, 136995, 139939, 135991,
135457, 135474, 134345, 133354, 132534, 132554, 134336, 132007, 141360

tower_test:
135718, 136697, 140724, 135734, 135753, 134168, 140727, 140743, 141082, 134844, 140720,
140719, 138102, 140716, 135709, 141063, 140711, 140720, 141059, 140719

tower_complete (with admission discovery):
174586, 174599, 175256, 175144, 175149, 174599, 175161, 174566, 175138, 175141, 174599,
174797, 174747, 174673, 174798, 175141, 175201, 175143, 174766, 175149
```

### Slow persisted command/receipt durations

```text
tower_verify receipt.durationMs:
125979, 125767, 126802, 126433, 126218, 126769, 126152, 129455, 127310, 129901, 126636,
126150, 127381, 126986, 126480, 126132, 126238, 127263, 125799, 129092

tower_test receipt.commands[0].durationMs:
127055, 127997, 131176, 127004, 127057, 127146, 130566, 131238, 130625, 127827, 130211,
130268, 128807, 130454, 126798, 130537, 129864, 130803, 130360, 130237

tower_complete receipt.commands[0].durationMs:
126802, 126337, 127282, 127167, 127679, 156574, 127211, 126470, 127290, 127187, 126875,
126777, 126849, 126775, 126835, 127245, 127218, 127220, 126935, 127141
```

### Slow merge git-mutex waits (ms)

```text
Observer (hrtime, 15 isolated then shared holder then four default waiters):
31.240, 6.031, 46.945, 2624.554, 351.895, 2642.857, 22.406, 34.903, 1028.124, 47.725,
18.565, 365.825, 2272.392, 21.746, 364.235, 34.672, 125793.904, 125991.167, 125806.544,
125962.103
Supplemental M6 refused wait (not in N=20): 71008.355; code state-locked; envelope 72942 ms.

Production `lock-holds.jsonl` waitedMs (integer, 15 isolated then shared append order):
31, 6, 47, 2625, 352, 2643, 23, 35, 1028, 48, 19, 366, 2272, 22, 365,
34, 125796, 125808, 125963, 125992
```

### Slow state-lock wait samples (observer ms, hidden port phases)

```text
tower_merge (32 acquisitions; 15 isolated pairs then shared holder pair):
57.549, 1.175, 55.492, 1.321, 1.864, 2.708, 57.925, 1.012, 58.844, 0.976, 58.574, 1.693,
3.119, 1.064, 2.634, 0.767, 95.985, 1.024, 364.662, 1.256, 56.237, 1.268, 80.690, 1.523,
99.558, 1.087, 4.532, 0.818, 31.027, 0.995, 6.274, 1.062

tower_verify:
1.458, 1.658, 1.510, 1.140, 1.489, 1.434, 1.416, 2.241, 1.474, 2.047, 1.843, 1.792, 1.825,
1.805, 1.654, 1.473, 1.768, 1.968, 1.909, 1.907

tower_test:
1.630, 1.007, 31.330, 1.037, 1.159, 2.055, 16.343, 16.471, 329.289, 1.097, 31.254, 347.125,
1.770, 347.113, 1.119, 28.204, 2.098, 31.067, 27.157, 31.160

tower_complete (40 acquisitions):
1.693, 30.855, 1.806, 29.911, 6.261, 0.923, 17.260, 1.384, 394.398, 1.710, 1.255, 30.375,
394.536, 0.958, 1.416, 29.566, 1.409, 57.458, 1.140, 17.327, 14.560, 30.483, 26.216, 16.661,
26.567, 41.082, 14.853, 393.835, 11.423, 14.443, 31.208, 46.640, 89.534, 0.800, 70.341, 1.324,
26.433, 5.424, 394.584, 1.845
```

### Fast baseline raw samples (N=5 each, separate from gate)

```text
tower_merge tool: 3857, 3864, 3906, 3927, 3887
tower_verify tool: 3783, 4628, 4649, 4205, 3809
tower_test tool: 6978, 6900, 6942, 6928, 6958
tower_complete tool: 7909, 7965, 7778, 7918, 7232

tower_verify receipt: 2180, 734, 966, 635, 571
tower_test command receipt: 3587, 1422, 1957, 1596, 2549
tower_complete command receipt: 2122, 2166, 2001, 1801, 1154
merge git waits observed: 0.914, 0.745, 11.605, 0.983, 26.134
```
