# Performance report #349 — synchronous fast path on the fixture matrix

> **M323 historical note.** The tables below record 2.16-era measurements of the removed direct `tower_*` tools and are retained only as optimization history. The live 3.0 committed baseline is `scripts/perf-baseline.json`: 78 real `tower_script` rows recaptured on clean `c3ef7d5` (see [testing](../reference/testing.md#committed-baseline-format)); the 90-row `dad096a` baseline described below is no longer the live baseline.

This report records the measured before/after numbers for issue #349 on the #347 six-fixture matrix. All timing samples come from the #271 `diagnostics.timing` envelope (`durationMs = completedAt - requestedAt`) returned by the real registered Tower tool handlers; the harness never edits, drops or estimates a sample. Percentiles use the harness nearest-rank rule. Measurements were taken on a shared Windows x64 host (Node v25.8.1), not a quiet lab, so absolute milliseconds move with host load; each row's before and after are read against the same fixture shape only.

## Measurement provenance

- **Before (72 original rows).** Full matrix, `node scripts/bench-tools.mjs --json before.json --md before.md --baseline before-baseline.json`, harness defaults **--reps 15 --warmup 2**, against the tracked tree of base commit `d91b72a9f36d9c4f9627dbe77e7e11e99dc470de`. The report metadata records that commit and `dirty:true` only because untracked local scratch artifacts (`.bench/`) existed in the worktree at launch; no tracked file was modified until after the before run finished. The committed #348 baseline (72 rows, `--reps 5 --warmup 1`, clean `8d5eed36166d84cf8aa7636a20ed5920f3c8bd87`) is the historical cross-check.
- **Before for the three added hot tools.** `tower_mission`, `tower_send` and `tower_inbox` were N/A in the #347 harness. Their before numbers were measured against a clean archive of base commit `d91b72a` with the same fixture builder, registered handlers, timing envelope, warm-up 2 and 15 measured calls, using the same row definitions now in `scripts/bench/runner.mjs` (`tower_mission` single-mission `note`, `tower_send` message queued to the inactive fixture worker, `tower_inbox` tower read). The probe printed all 18 rows; its JSON write failed after measuring because the probe passed no coverage block, so these rows are transcribed verbatim from its measured stdout.
- **After (90 rows).** Clean commit `dad096ac2daf45be9d236d3b411ab4e7163e72b0` (`dirty:false`), full matrix, harness defaults **--reps 15 --warmup 2**, slow-disk delay 10 ms. Generated at 2026-12-17T11:10:16.762Z; JSON report `final15.json` and Markdown `final15.md` were produced by the same run.

## Phase-1 hot targets (p99 goal ≤ 300 ms per row)

| Target row (`tool[view] variant`) | Before worst p99 across fixtures | After worst p99 across fixtures | After p50 range | Goal | Result |
|---|---:|---:|---|---|---|
| `tower_finding list` | 847 | 65 | 3–63 | ≤300 ms | met |
| `tower_inspect[status] dashboard` | 4138 | 209 | 7–204 | ≤300 ms | met |
| `tower_inspect[status] mission-detail` | 1501 | 158 | 3–157 | ≤300 ms | met |
| `tower_inspect[roster] default` | 1064 | 80 | 2–79 | ≤300 ms | met |
| `tower_inspect[preflight] default` | 3543 | 227 | 11–187 | ≤300 ms | met |
| `tower_mission note` | 1253 | 206 | 19–201 | ≤300 ms | met |
| `tower_send queued-worker` | 1906 | 193 | 30–175 | ≤300 ms | met |
| `tower_inbox tower-read` | 2544 | 63 | 6–43 | ≤300 ms | met |

`tower_inspect diff` and `doctor` are explicitly budgeted rather than 300 ms targets (10000 ms read budget each); their measured after p99 remains far below the budget on all six fixtures.

| Budgeted view | Before worst p99 | After worst p99 | After p50 range | Budget |
|---|---:|---:|---|---:|
| `tower_inspect[diff]` | 5120 | 127 | 10–106 | 10000 ms |
| `tower_inspect[doctor]` | 20034 | 263 | 20–248 | 10000 ms |

### Residual targets and lower bound

Every hot target row reached p99 ≤ 300 ms on all six fixtures, including the deliberately delayed `injected-slow-disk` fixture. The worst hot-target p99 is 227 ms on `injected-slow-disk/tower_inspect[preflight] default`. No target is waived or relaxed.

## Full fixture matrix (all 90 measured call-SLO rows)

| Fixture | Tool / view / variant | Before p50 | Before p95 | Before p99 | After p50 | After p95 | After p99 | p99 change | After flags |
|---|---|---:|---:|---:|---:|---:|---:|---:|---|
| small | `tower_inspect[status] dashboard` | 409 | 1914 | 1914 | 7 | 14 | 14 | 99% | none |
| small | `tower_inspect[status] mission-detail` | 314 | 708 | 708 | 4 | 6 | 6 | 99% | none |
| small | `tower_inspect[roster] default` | 525 | 890 | 890 | 2 | 9 | 9 | 99% | none |
| small | `tower_inspect[diff] patch` | 1203 | 3665 | 3665 | 11 | 16 | 16 | 100% | none |
| small | `tower_inspect[preflight] default` | 1399 | 1745 | 1745 | 13 | 17 | 17 | 99% | none |
| small | `tower_inspect[findings] mission` | 239 | 559 | 559 | 2 | 2 | 2 | 100% | none |
| small | `tower_inspect[doctor] default` | 1569 | 1984 | 1984 | 20 | 38 | 38 | 98% | none |
| small | `tower_finding list` | 519 | 605 | 605 | 3 | 5 | 5 | 99% | none |
| small | `tower_recover status` | 510 | 1142 | 1142 | 2 | 4 | 4 | 100% | none |
| small | `tower_resource status` | 232 | 513 | 513 | 2 | 3 | 3 | 99% | none |
| small | `tower_batch status` | 236 | 549 | 549 | 2 | 8 | 8 | 99% | none |
| small | `tower_import map-status` | 232 | 626 | 626 | 2 | 6 | 6 | 99% | none |
| small | `tower_mission note` | 259 | 942 | 942 | 20 | 32 | 32 | 97% | none |
| small | `tower_send queued-worker` | 289 | 1660 | 1660 | 31 | 35 | 35 | 98% | none |
| small | `tower_inbox tower-read` | 265 | 1451 | 1451 | 6 | 9 | 9 | 99% | none |
| medium | `tower_inspect[status] dashboard` | 720 | 1010 | 1010 | 13 | 27 | 27 | 97% | none |
| medium | `tower_inspect[status] mission-detail` | 608 | 874 | 874 | 5 | 9 | 9 | 99% | none |
| medium | `tower_inspect[roster] default` | 529 | 1064 | 1064 | 2 | 5 | 5 | 100% | none |
| medium | `tower_inspect[diff] patch` | 1267 | 1951 | 1951 | 12 | 15 | 15 | 99% | none |
| medium | `tower_inspect[preflight] default` | 1379 | 3110 | 3110 | 15 | 23 | 23 | 99% | none |
| medium | `tower_inspect[findings] mission` | 234 | 603 | 603 | 2 | 3 | 3 | 100% | none |
| medium | `tower_inspect[doctor] default` | 2646 | 7273 | 7273 | 35 | 46 | 46 | 99% | none |
| medium | `tower_finding list` | 239 | 601 | 601 | 3 | 8 | 8 | 99% | none |
| medium | `tower_recover status` | 238 | 588 | 588 | 3 | 3 | 3 | 99% | none |
| medium | `tower_resource status` | 244 | 539 | 539 | 2 | 5 | 5 | 99% | none |
| medium | `tower_batch status` | 525 | 565 | 565 | 4 | 8 | 8 | 99% | none |
| medium | `tower_import map-status` | 519 | 881 | 881 | 3 | 8 | 8 | 99% | none |
| medium | `tower_mission note` | 256 | 947 | 947 | 21 | 49 | 49 | 95% | none |
| medium | `tower_send queued-worker` | 267 | 1820 | 1820 | 30 | 43 | 43 | 98% | none |
| medium | `tower_inbox tower-read` | 246 | 1147 | 1147 | 6 | 7 | 7 | 99% | none |
| large | `tower_inspect[status] dashboard` | 882 | 1503 | 1503 | 22 | 39 | 39 | 97% | none |
| large | `tower_inspect[status] mission-detail` | 581 | 675 | 675 | 4 | 6 | 6 | 99% | none |
| large | `tower_inspect[roster] default` | 503 | 681 | 681 | 2 | 4 | 4 | 99% | none |
| large | `tower_inspect[diff] patch` | 1205 | 5120 | 5120 | 19 | 23 | 23 | 100% | none |
| large | `tower_inspect[preflight] default` | 1407 | 1819 | 1819 | 20 | 25 | 25 | 99% | none |
| large | `tower_inspect[findings] mission` | 526 | 661 | 661 | 1 | 2 | 2 | 100% | none |
| large | `tower_inspect[doctor] default` | 5947 | 11067 | 11067 | 78 | 134 | 134 | 99% | none |
| large | `tower_finding list` | 539 | 723 | 723 | 5 | 29 | 29 | 96% | none |
| large | `tower_recover status` | 566 | 952 | 952 | 3 | 6 | 6 | 99% | none |
| large | `tower_resource status` | 235 | 670 | 670 | 3 | 8 | 8 | 99% | none |
| large | `tower_batch status` | 241 | 630 | 630 | 4 | 7 | 7 | 99% | none |
| large | `tower_import map-status` | 238 | 623 | 623 | 4 | 5 | 5 | 99% | none |
| large | `tower_mission note` | 253 | 686 | 686 | 23 | 29 | 29 | 96% | none |
| large | `tower_send queued-worker` | 273 | 1289 | 1289 | 43 | 59 | 59 | 95% | none |
| large | `tower_inbox tower-read` | 252 | 1602 | 1602 | 9 | 16 | 16 | 99% | none |
| many-worktree | `tower_inspect[status] dashboard` | 1331 | 4138 | 4138 | 36 | 51 | 51 | 99% | none |
| many-worktree | `tower_inspect[status] mission-detail` | 306 | 719 | 719 | 4 | 6 | 6 | 99% | none |
| many-worktree | `tower_inspect[roster] default` | 235 | 576 | 576 | 2 | 3 | 3 | 99% | none |
| many-worktree | `tower_inspect[diff] patch` | 1200 | 1262 | 1262 | 21 | 29 | 29 | 98% | none |
| many-worktree | `tower_inspect[preflight] default` | 1701 | 2317 | 2317 | 23 | 28 | 28 | 99% | none |
| many-worktree | `tower_inspect[findings] mission` | 233 | 1395 | 1395 | 1 | 2 | 2 | 100% | none |
| many-worktree | `tower_inspect[doctor] default` | 13120 | 20034 | 20034 | 119 | 125 | 125 | 99% | none |
| many-worktree | `tower_finding list` | 231 | 622 | 622 | 4 | 6 | 6 | 99% | none |
| many-worktree | `tower_recover status` | 241 | 551 | 551 | 2 | 4 | 4 | 99% | none |
| many-worktree | `tower_resource status` | 231 | 582 | 582 | 2 | 3 | 3 | 99% | none |
| many-worktree | `tower_batch status` | 237 | 579 | 579 | 3 | 4 | 4 | 99% | none |
| many-worktree | `tower_import map-status` | 231 | 553 | 553 | 3 | 5 | 5 | 99% | none |
| many-worktree | `tower_mission note` | 257 | 1176 | 1176 | 26 | 32 | 32 | 97% | none |
| many-worktree | `tower_send queued-worker` | 273 | 1261 | 1261 | 34 | 43 | 43 | 97% | none |
| many-worktree | `tower_inbox tower-read` | 239 | 2544 | 2544 | 7 | 8 | 8 | 100% | none |
| large-diff | `tower_inspect[status] dashboard` | 425 | 782 | 782 | 13 | 15 | 15 | 98% | none |
| large-diff | `tower_inspect[status] mission-detail` | 311 | 644 | 644 | 3 | 4 | 4 | 99% | none |
| large-diff | `tower_inspect[roster] default` | 236 | 619 | 619 | 2 | 2 | 2 | 100% | none |
| large-diff | `tower_inspect[diff] patch` | 1211 | 1595 | 1595 | 10 | 13 | 13 | 99% | truncated |
| large-diff | `tower_inspect[preflight] default` | 1410 | 1744 | 1744 | 11 | 12 | 12 | 99% | none |
| large-diff | `tower_inspect[findings] mission` | 235 | 606 | 606 | 1 | 2 | 2 | 100% | none |
| large-diff | `tower_inspect[doctor] default` | 1948 | 2123 | 2123 | 29 | 33 | 33 | 98% | none |
| large-diff | `tower_finding list` | 239 | 618 | 618 | 3 | 4 | 4 | 99% | none |
| large-diff | `tower_recover status` | 243 | 637 | 637 | 2 | 3 | 3 | 100% | none |
| large-diff | `tower_resource status` | 610 | 2114 | 2114 | 2 | 3 | 3 | 100% | none |
| large-diff | `tower_batch status` | 238 | 594 | 594 | 2 | 4 | 4 | 99% | none |
| large-diff | `tower_import map-status` | 233 | 534 | 534 | 2 | 4 | 4 | 99% | none |
| large-diff | `tower_mission note` | 249 | 924 | 924 | 19 | 20 | 20 | 98% | none |
| large-diff | `tower_send queued-worker` | 274 | 1906 | 1906 | 31 | 34 | 34 | 98% | none |
| large-diff | `tower_inbox tower-read` | 241 | 1201 | 1201 | 7 | 10 | 10 | 99% | none |
| injected-slow-disk | `tower_inspect[status] dashboard` | 1006 | 1311 | 1311 | 204 | 209 | 209 | 84% | none |
| injected-slow-disk | `tower_inspect[status] mission-detail` | 828 | 1501 | 1501 | 157 | 158 | 158 | 89% | none |
| injected-slow-disk | `tower_inspect[roster] default` | 640 | 898 | 898 | 79 | 80 | 80 | 91% | none |
| injected-slow-disk | `tower_inspect[diff] patch` | 1259 | 3639 | 3639 | 106 | 127 | 127 | 97% | none |
| injected-slow-disk | `tower_inspect[preflight] default` | 1630 | 3543 | 3543 | 187 | 227 | 227 | 94% | none |
| injected-slow-disk | `tower_inspect[findings] mission` | 326 | 627 | 627 | 63 | 64 | 64 | 90% | none |
| injected-slow-disk | `tower_inspect[doctor] default` | 2374 | 2835 | 2835 | 248 | 263 | 263 | 91% | none |
| injected-slow-disk | `tower_finding list` | 484 | 847 | 847 | 63 | 65 | 65 | 92% | none |
| injected-slow-disk | `tower_recover status` | 313 | 749 | 749 | 47 | 49 | 49 | 93% | none |
| injected-slow-disk | `tower_resource status` | 296 | 643 | 643 | 31 | 33 | 33 | 95% | none |
| injected-slow-disk | `tower_batch status` | 449 | 855 | 855 | 47 | 59 | 59 | 93% | none |
| injected-slow-disk | `tower_import map-status` | 329 | 690 | 690 | 47 | 64 | 64 | 91% | none |
| injected-slow-disk | `tower_mission note` | 495 | 1253 | 1253 | 201 | 206 | 206 | 84% | none |
| injected-slow-disk | `tower_send queued-worker` | 491 | 851 | 851 | 175 | 193 | 193 | 77% | none |
| injected-slow-disk | `tower_inbox tower-read` | 299 | 1230 | 1230 | 43 | 63 | 63 | 95% | none |

## Degradation flags and benchmark self-checks

- Flags on the normal after matrix: large-diff/tower_inspect[diff] patch {"truncated":true,"degraded":false,"budgetExceeded":false}. `large-diff` diff reports `truncated:true` because its 245,760-byte patch exceeds the default 64 KiB `maxBytes` cap — the ordinary capped-patch contract, with `degraded:false` and `budgetExceeded:false`. No normal row is degraded or over budget.
- Slow-disk injection self-check: PASS (delay 10 ms, wrapped hits 38, measured in-shim delay 593 ms, required at least 60 ms).
- Coverage: 9 measured tools, 13 N/A tools with reasons, 6/6 registered inspect views measured; no harness failures.
- Worst after row across the whole matrix: p99 263 ms (injected-slow-disk/tower_inspect[doctor] default). Before-run worst row: p99 20034 ms.
- Committed baseline regenerated separately at `--reps 5 --warmup 1` (the CI perf job configuration) on clean `dad096ac2daf45be9d236d3b411ab4e7163e72b0`: 90 rows, worst p99 252 ms on `injected-slow-disk/tower_inspect[doctor] default`, measured on a shared Windows host (not a quiet lab). The previous committed baseline had 72 rows at the same `--reps 5 --warmup 1` configuration from `8d5eed36166d84cf8aa7636a20ed5920f3c8bd87` (worst p99 11,150 ms on `many-worktree/tower_inspect[doctor]`); that is historical only. The baseline moved only because #349 adds the three hot tools as measured rows and records the measured faster numbers.

## Measurement oracle and gate scope

The **#347 harness is the measurement oracle**: it drives the real handlers and emits the report whose numbers every figure above comes from. `npm run perf:gate` is only a relative/ceiling guard over a produced report; it never measures anything. It checks the coarse ceiling (`perf.ciCoarseCeilingMs`, default 30,000 ms, about 119× the committed baseline's 252 ms worst row) plus baseline regression. With `perf.baselineRegressionTolerancePct` > 0 a row regresses only on a sustained slowdown: measured p99 **and** median p50 must each exceed `baseline + max(baseline × tolerancePct / 100, 50 ms)` computed from the matching baseline statistic, so the fixed 50 ms absolute noise floor still guards sub-noise baselines and a lone p99 spike is reported as an ignored `[tail-spike]` note (F199 — the first `perf` CI run failed two rows that sampled a single 362 ms and 229 ms hiccup against 28 ms and 46 ms baselines). A genuine jump beyond the floor still breaches and a large baseline keeps its relative allowance. Tolerance `0` is strict p99 any-increase with no floor and no median bound. The gate does **not** read or enforce the 300 ms Phase-1 hot-tool goal or `perf.syncP99TargetMs`.

**The After numbers above were measured at clean `dad096a`.** Later commits on the #349 branch (`73357d4`, `778a05a`, `04e3067`, and the R371/R372/F197 rework that added the noise floor and pre/post probe cache validation) are correctness, cache, bounded-view and gate changes not present in that measured tree. The committed baseline remains the clean-tree `dad096a` measurement (90 rows, worst p99 252 ms); its numbers were not altered to hide shared-runner jitter. A clean verification run on the final reworked tip is recorded in the M293 mission completion report as non-committed evidence.

## What changed (measured steps)

- **Repository resolution cache** (`adapters/repo-cache.js`, `adapters/git.js`): three Git spawns per cold `resolveRepo` became a validated in-process hit for unchanged `.git`/HEAD/commondir facts; a checkout, deletion, worktree removal or error invalidates.
- **Filesystem Git facts** (`app/refFacts.js`, `adapters/worktree-cache.js`, `adapters/worktree-change-cache.js`, `adapters/range-cache.js`, `adapters/worktreeOwnership.js`): branch/base/remote refs, the worktree registry, checkout status, merge-base/diff/log range facts and ordinary attached-worktree ownership are answered from filesystem/revision facts and Git answers cached against those facts; every stamp includes the facts that change the answer (HEAD/ref object id, index, config/exclude, every worktree entry or full commit ids) and unusual layouts keep the Git probe.
- **Single snapshot with cached validation** (`adapters/stateFile.js`, `app/read.js`): read-only `tower_inspect` loads reuse one parsed/validated snapshot keyed by state-file stat identity; the loader itself is the missing-state probe (no separate `exists` round trip), and `loadState` decides a warm hit from one stat with no state write. Mutation loads never opt in.
- **Bounded activity tail** (`adapters/activity-tail.js`, `adapters/store.js`): `readActivityTail` reads at most the trailing 8 KiB chunks it needs newest-first across rotated segments instead of parsing the whole log. The 4–5 MiB tests prove 12 entries are returned with ≤ one 8 KiB chunk read and 12 JSON parses.
- **Read paths write nothing** (`host/tool-runtime.js`, `tools/finding.js`, `tools/batch.js`): mixed read/write tools refresh the board only for mutations; pure read views and status actions change no state/activity/board/lock file; preflight keeps only its one documented `gate.aggregate` activity append.
- **Bounded diff/doctor** (`app/read.js`, `app/gate.js`, `app/tower.js`, `host/doctor.js`, `host/doctor-worktrees.js`, `host/inspect-budget.js`, `tools/views/doctor.js`): 10000 ms budgets, abort signals on every Git probe, a raced deadline for non-cooperative probes, six-way bounded worktree status concurrency behind one shared registry read, ancestry derived from merge-base when it equals the base tip, and explicit `degraded`/`budgetExceeded`/`truncated` markers only on degradation; normal output shapes are unchanged and pinned by tests.

## Verification

Deterministic unit/property suites and the static gates are enumerated in the mission completion report. The harness commands above are the measurement oracle; the committed baseline diff and `npm run perf:gate` validate the baseline against the documented CI configuration. No wall-clock threshold is asserted by unit tests.
