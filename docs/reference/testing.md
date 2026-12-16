# Testing, discovery and evidence

Tower 2.1 can execute a repository's declared test discovery and turn its result into durable
completion evidence. Discovery is **opt-in by configuration**: a worktree with no
`package.json.tower.testDiscovery` block behaves exactly as before.

## Supported runtime

Tower publishes one support floor: Node.js 24.9 or newer and DeepSeek Harness `0.3.0-rc.2` (the host
declares `engines.node >=24.9.0`). `scripts/support.json` is the single manifest; `npm run
support:check` fails when the package engines, the lock root engines, the mount-smoke host pin, the
live CI matrix or the newest [COMPATIBILITY.md](../../COMPATIBILITY.md) row disagrees with it. The
offline suite is plain `node --test`; jobs that boot the pinned host run Node 24.

## Configuration

`package.json` (testDiscovery version 1):

```json
{
  "tower": {
    "testDiscovery": {
      "version": 1,
      "commands": [
        {
          "id": "unit",
          "command": "node --test dist/tests/*.test.js",
          "format": "node-tap",
          "minCount": 1,
          "required": ["smoke"]
        }
      ]
    }
  }
}
```

| Field | Meaning |
|---|---|
| `id` | Unique, `[A-Za-z0-9][A-Za-z0-9._-]{0,63}`; also used in diagnostic file names. |
| `command` | Shell command executed with the worktree as cwd (Windows `pwsh`, POSIX `bash`). |
| `format` | `node-tap` (TAP `ok N - name` / `not ok`) or `json-array` (JSON array of `{name, ok?}`). |
| `minCount` | Minimum discovered tests for this command (default 1). |
| `required` | Test names that must appear and pass. |

`tests.*` in the Tower config controls admission, timeout, output cap and whether package discovery
is allowed. `tests.admission` is `spawn` (before a worker starts; fail-closed, no child), `complete`
(at `tower_complete`; default), or `off` (explicit `tower_test` only).

## Receipts and gates

Each run stores a receipt under `<git-common-dir>/dsh-tower/test-runs/<mission>-<stamp>/` with
stdout/stderr files, SHA-256 hashes, exit codes, counts, required names, the worktree tip, and an
overall `ok`. `state.missions[].testRuns` keeps the most recent 50 receipts. The tool returns
`ok:false` with diagnostics on failure; `tower_complete` throws `[tower:tests-failed]` when automatic
discovery fails.

- `tower_test({missionId})` runs discovery on demand and records a receipt.
- The receipt in `testRuns` is the only evidence shape. `tower_complete` does not copy a `tests`
  check into the completion report; completion checks, batch close and `gates.requireChecks` read the
  same receipt.
- `gates.requireChecks` requires any recorded check or receipt; `gates.requireTests` requires a passing receipt
  for the current mission branch tip (`tests-missing`). Review is independent of this gate: with
  `review.mode:optional` (the default) or `off`, the tests gate still checks the branch tip.

## Completion evidence and run ids (#206)

A completion check is a claim, not a receipt. The legacy shape `{name, command?, exitCode?,
evidence?}` is still accepted, so a hand-written check keeps working; `checks` is what
`gates.requireChecks` reads and what review and preflight display.

`tower_test` records each run as a receipt with a durable `id` (`run-1`, `run-2`, ...) that is unique
within the mission and lives as long as the receipt does (the most recent 50 are kept).
`tower_complete` accepts `checks: [{name, runId}]` where `runId` names a receipt in that mission's
`testRuns`: an unknown id, or one that belongs to a different mission, is rejected with
`invalid-argument` before any state is written. The stored check is exactly `{name, runId}`; adding
`command`, `exitCode` or `evidence` alongside is allowed and stored too.

Preflight reports a check whose `command` or `exitCode` is not corroborated by any command recorded
in the mission's receipts as an advisory warning with code `checks-unverified`. It never enters
`blockers[]`, never flips `ok`, and names the remedy in its message: record the run with `tower_test`,
cite it with `checks: [{name, runId}]`, or drop the claim. `gates.requireChecks` is unchanged and
still defaults to off; `tower_inspect` with `view:"status"` and a `missionId` shows the mission's
`testRuns`, each with its `id`.

## Isolating a red under load (#302)

The offline suite is one `node --test` process per file, so a full run on a loaded host pits
timing-sensitive tests against agent sessions, the antivirus scanner and the search indexer. A red
from that run is ambiguous: it is either a real defect or a load-only timing failure. The bounded
runner (`npm run test:shards`, documented in [tests/README.md](../../tests/README.md)) already keeps
the same file set and runs it in sequential batches; `--isolate` answers the ambiguity:

```powershell
npm run test:shards -- --isolate
```

Without `--isolate` the runner is unchanged: same batches, same output, exit 1 when any batch
failed. With it, a failed batch's output is parsed for the failing test files: the default reporter
prints a `test at <file>:<line>:<column>` line for each failing test, and a file-level `✖ <file>`
line for a file that crashes at import or times out. Both scans run on every failed batch, and each
failed file is re-run **alone**, one `node --test <file>` process at a time:

| Verdict | Meaning | Effect on the exit code |
|---|---|---|
| `real` | The file still fails when it runs alone. | Non-zero. The same red the required gate shows. |
| `load-only` | The file passed alone — on the first run, or on the confirmation run after a first failure. | Zero. Printed loudly and recorded, but not a gate failure. |
| `unparsed` | The batch failed but the output named no file. | Non-zero: the runner fails closed rather than guess. |

The batch totals are unchanged, so a summary line still reads `N batch(es), F file(s), K failed`; the
isolate pass then adds its own line with the real/load-only counts and prints `!!! LOAD-ONLY <file>`
for every failure that was cleared. The classifier records how many samples it took: a file that
passes on its first alone run is `load-only` with `attempts: 1`; a first alone failure is retried
once and only a passing retry makes it `load-only` (`attempts: 2`, `confirmed: false`); two
failures in a row keep it `real` (`confirmed: true`). A single loaded run is evidence, not a verdict.
The reporter fallback runs on **every** failed batch, not only when no `test at` line was found, so a
file that crashes at import is classified even when the same batch names other files. A `load-only` verdict does not mean the test is fine — it means
its assertion budget is too tight for a loaded host, which is a change to make, not a reason to retry
until green. `--isolate` parses the default reporter, so a forwarded `--test-reporter` is refused
with a usage error.

### The run summary

`--summary <path>` writes one JSON document so a later reader can tell "green after isolate" from
"green". With `--isolate` and no `--summary`, the default destination is
`<git dir>/test-shards-<stamp>.json`: the git directory, never a tracked file in the working tree
(the worktree layout is handled). The runner prints the path it wrote.

The document carries `version`, `generatedAt`, `command` (`size`, `isolate`, forwarded arguments),
`totals` (`files`, `batches`, `failedBatches`, `failedFiles`, `real`, `loadOnly`, `unparsedBatches`),
per-batch `batches[]`, and the flattened `isolated[]` entries. `outcome` is the field that separates
the three greens: `green` (no batch failed), `green-after-isolate` (every red was load-only) and
`red` (a real or unparsed failure remains). Each failure records `{file, verdict,
isolatedDurationMs, isolatedCommand, exitCode, firstLines, attempts, confirmed, confirmation?}`;
`isolatedCommand` is the exact command that can be re-run by hand, `attempts` how many isolated
samples the verdict took, `confirmed` true only for a `real` that failed twice, and
`confirmation` the retry's `{exitCode, durationMs}` when one ran.

## Stress lane (#312)

The load-sensitive class is real but should not be discovered by release PRs, so it is measured on
purpose, nightly, by a lane that never gates a pull request:

```powershell
npm run test:stress                    # known load-sensitive files, 4 at a time
npm run test:stress -- --concurrency 8 # more pressure
```

`scripts/stress.mjs` runs the files in `LOAD_SENSITIVE_FILES` — the union of the #302 ledger and the
#312 timing-sensitive list, including `tests/doctor-ownership.test.mjs`, which was a real red once
(F164) — concurrently, then re-runs each failure alone, one at a time. A file that passes alone is
reported `load-sensitive` and does not fail the lane; a file that still fails is `real` and does. The
exit code is therefore 1 only for a reproducible failure, which keeps the lane honest without turning
host slowness into a product red.

The lane is wired as a schedule-only job in `.github/workflows/test.yml` (daily cron and
`workflow_dispatch`, never on push or pull request) and is not one of the required contexts, so it can
never block a merge. Its rule is the release rule: a load-shaped red is either fixed (budget or
assertion, with the diagnosis in the change) or filed with evidence — the assertion, the budget and
the load it ran under. Retrying until green is not a resolution; `--isolate` shows the same
real/load-only distinction on demand for a local red.

## Tool-latency benchmark harness (#347)

The tool-latency benchmark is the developer-only measurement oracle for the latency program: it produces
measured per-tool and per-view latency distributions from the **real registered Tower handlers** on six
deterministic fixture shapes. It is opt-in by hand only. `npm run bench:tools` is not part of `npm test`,
`npm run check`, the required CI contexts or any release gate, and this change adds no thresholds or policy
gates (#348/#349 are later work). Its deterministic unit tests (`tests/bench-tools.test.mjs`) do run in the
offline suite; they contain no wall-clock assertions.

### Run it

```powershell
# full matrix, both report formats and the committed baseline format
npm run bench:tools -- --json bench-report.json --md bench-report.md --baseline baseline.json

# quick smoke on one fixture with reduced repetitions
npm run bench:tools -- --fixtures small --reps 3 --warmup 1 --md bench-smoke.md

# prove the slow-disk injection self-check on its own
npm run bench:tools -- --fixtures injected-slow-disk --reps 3 --warmup 1 --json slow.json --md slow.md

# print Markdown to stdout (also the default when no output flag is given)
npm run bench:tools -- --fixtures small --reps 1 --warmup 0
```

| Flag | Meaning |
|---|---|
| `--json <path>` | Write the full machine-readable report JSON (`-` writes it to stdout). |
| `--md <path>` | Write the human-readable Markdown report (`-` writes it to stdout). |
| `--baseline <path>` | Write the comparable baseline document in the committed baseline format (`-` to stdout). |
| `--fixtures <ids>` | Comma-separated subset of `small`, `medium`, `large`, `many-worktree`, `large-diff`, `injected-slow-disk` (default: all six, in that order). |
| `--reps <n>` | Measured calls per row (default 15). |
| `--warmup <n>` | Discarded warm-up calls per row before the measured ones (default 2). |
| `--slow-disk-ms <n>` | Delay added to each wrapped StorePort I/O call in `injected-slow-disk` (default 10; must be positive for the self-check to pass). |
| `--help` | Print usage. |

On Windows PowerShell the `npm.ps1` shim can consume the `--` separator before the arguments reach npm, which
turns `--fixtures small` into a positional value; if that happens use `npm.cmd run bench:tools -- --json ...`
or call `node scripts/bench-tools.mjs --json ...` directly. Both invoke the same `bench:tools` entry point.

Output files may be relative to the current directory; missing parent directories are created. The command
exits 0 on success, 1 when the slow-disk self-check fails, coverage is incomplete, a measured call throws or
a temporary fixture cannot be cleaned up, and 2 for a usage error. A failed self-check still writes the
reports it was asked for, with the failure recorded, before exiting 1. Temporary repositories live under the
OS temp directory and are removed through the shared bounded-retry teardown helper in every case.

### What is measured

The harness applies the real Tower composition with a minimal recording Cordis context (the same technique as
`tests/perf-latency.test.mjs`): `registerTowerTools(ctx, { deps })` with `deps` from `createDefaultDeps()`.
Every measured row executes the **registered tool definition's real `execute`** as the tower caller; nothing
in the measured operation is stubbed. It calls `configureTiming({ diagnostics: { timing: true } })` so the #271
envelope is enabled, and each sample is the returned envelope's measured `durationMs`. At this commit the #271
envelope exposes exactly `{ requestedAt, completedAt, durationMs }` (it has no `waitMs` or `phases` fields), so
`durationMs` is the one measured value taken per call. A missing, non-integer or inconsistent envelope is a
harness failure; the harness never substitutes another clock or edits a sample.

The only Host-boundary stand-in is a deterministic in-process `subagents.listDescendants` catalog returned by
`ctx.get('subagents')` (the roster view and the doctor's "service mounted" probe require that service, and the
standalone harness has no live DSH process). It reports the fixture's inactive roster rows; the Tower handler,
authorization, observation code, roster projection, repository resolution and board refresh all remain real.
The registered surface is the full in-process build surface; `tower_mode` is registered directly by the Host
entry rather than `registerTowerTools`, so it is listed as an explicit N/A row with that reason.

Measured call-SLO rows:

| Tool | View / operation | Notes |
|---|---|---|
| `tower_inspect` | `status` dashboard | full state load and dashboard projection |
| `tower_inspect` | `status` with `missionId` | mission detail, including the review projection |
| `tower_inspect` | `roster` | all inactive fixture roster rows through the deterministic Host catalog |
| `tower_inspect` | `diff` | patch for the fixture's diff mission (`M1`); default 64 KiB patch cap |
| `tower_inspect` | `preflight` | merge-gate read for `M1` (a complete gate verdict with blockers) |
| `tower_inspect` | `findings` | structured review findings of the fixture's findings mission |
| `tower_inspect` | `doctor` | health checks |
| `tower_finding` | `op:"list"` | read-only list projection |
| `tower_recover` | `action:"status"` | read-only lock status |
| `tower_resource` | `action:"status"` | read-only lease status |
| `tower_batch` | `action:"status"` | read-only batch summary |
| `tower_import` | `op:"map", action:"status"` | read-only legacy mapping list |

Every registered `tower_inspect` view at this commit (`status`, `roster`, `diff`, `preflight`, `findings`,
`doctor`) has its own measured rows. `plan` is not a registered `tower_inspect` view at this commit
(`INSPECT_VIEWS` in `domain/vocabulary.js` has no such entry), so the report includes an explicit N/A view row
with that reason. The mission-detail mode of `status` is measured as its own row.

`tower_wait` is reported **separately** in the `blocking` section and is excluded from the call-SLO rows and
aggregates: it is intentionally blocking, polling until its condition or timeout. The harness samples it on
an already-completed fixture mission (`until:"completed"`), so it returns immediately and the harness stays
bounded; the handler itself is still the real registered `tower_wait` with timing enabled.

Every other registered tower tool has an explicit N/A entry with a reason in the report's coverage block:
mutating tools (`tower_init`, `tower_plan`, `tower_mission`, `tower_review`, `tower_merge`, `tower_rebase`,
`tower_teardown`, `tower_complete`, `tower_inbox`), external-process or Host-interaction tools (`tower_spawn`,
`tower_send`, `tower_interrupt`, `tower_test`, `tower_verify`, `tower_reload`), and the Host-entry session
tool `tower_mode`. The runner computes coverage against the registered tool names and `INSPECT_VIEWS`; a
missing row, missing reason, duplicate accounting or unregistered measured name is a harness failure (exit 1).

### The six deterministic fixtures

Each fixture is a fresh local Git repository under `os.tmpdir()` with fixed local configuration, fixed
author/committer dates (`2026-01-01T00:00:00Z`), fixed file contents, no network and no dependence on the
operator's global/system Git configuration (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL` pointed at a
nonexistent file inside the temporary root, `GIT_TERMINAL_PROMPT=0`). Fixed local settings include
`user.name "Tower Bench"`, `user.email bench@tower.local`, `core.autocrlf false`, `core.safecrlf false`,
`core.fsmonitor false`, `commit.gpgsign false`, `tag.gpgsign false`, `gc.auto 0`, `maintenance.auto false`
and `protocol.file.allow always`. A fixed README.md is the one seed commit. The state document is created by
the real `tower_init` and `tower_plan` tools (missions `Bench mission M<n>`, distinct scope `src/m<n>/**` with
`allowMissingScope`, `tasksPerMission` tasks each) and then stamped into its target shape.

| Fixture | Missions | Tasks/mission (total) | Active linked worktrees | Merged | Completed | Planned | Roster entries | Review rounds | Stored review findings | Injected activity lines | Diff files × bytes/file (added bytes) |
|---|---|---|---|---|---|---|---|---|---|---|---|
| `small` | 4 | 2 (8) | 1 | 1 | 1 | 1 | 2 | 3 | 2 | 10 | 1 × 96 (96) |
| `medium` | 12 | 4 (48) | 3 | 4 | 3 | 2 | 6 | 9 | 12 | 40 | 10 × 1,024 (10,240) |
| `large` | 60 | 8 (480) | 10 | 20 | 16 | 14 | 20 | 42 | 72 | 300 | 24 × 1,024 (24,576) |
| `many-worktree` | 24 | 3 (72) | 20 | 2 | 2 | 0 | 24 | 8 | 12 | 120 | 8 × 512 (4,096) |
| `large-diff` | 16 | 4 (64) | 2 | 4 | 4 | 6 | 6 | 10 | 12 | 60 | 120 × 2,048 (245,760) |
| `injected-slow-disk` | 12 | 4 (48) | 3 | 4 | 3 | 2 | 6 | 9 | 12 | 40 | 10 × 1,024 (10,240) |

`injected-slow-disk` has exactly the `medium` state shape plus the explicit slow StorePort delay. Construction
details, identical across runs:

- **Missions and statuses.** The first `activeWorktrees` missions become `active`; the next `mergedMissions`
  become `merged`; the next `completedMissions` become `completed`; the remaining `plannedMissions` stay
  `planned`. Merged and completed missions keep their reviewed branch ref (`tower/bench-r<n>` at the seed
  commit) but no registered worktree. Mission `M1` is always the diff/preflight target; the findings mission is
  the first completed mission (all rows use mission ids recorded in the fixture metadata).
- **Real worktrees.** Every active mission gets a real linked worktree at `<root>/worktrees/m<n>` on branch
  `tower/bench-m<n>` (`git worktree add -b ... <baseCommit>`) with a real commit. `M1` writes `diff.files`
  files under `src/m1/` (`file-001.txt`, ...), each exactly `diff.bytesPerFile` bytes of deterministic content;
  every other active worktree writes one `src/m<n>/change.txt`. Linked worktrees therefore equal
  `activeWorktrees` (1 / 3 / 10 / 20 / 2 / 3).
- **Reviews and findings.** Each merged mission gets one clean round (`status:"clean"`,
  `mergeVerdict:"merge"`, `reviewedCommit` at its branch tip). The remaining `reviewRounds - mergedMissions`
  rounds cycle completed missions first, then active missions from `M2` onward; findings are distributed
  exactly across those rounds (at most one apart), with ids `F<missionNumber>-<n>`, severities cycling
  `p1`/`p2`/`p3`, and every third finding `fixed` (the rest `open`). Stored review findings sum exactly to
  `reviewFindings`, and each review status is a valid `clean` or `p2-<n>items` verdict.
- **Activity and roster.** `activityLines` deterministic JSONL rows are appended to
  `<git-common-dir>/dsh-tower/activity.jsonl` after the tool-written init/plan lines. `rosterEntries` inactive
  worker rows (`bench-worker-<n>`, `bench-agent-<n>`, `parentSessionId:"bench-tower"`) are stamped into state.
- **Actual sizes.** The report records both the declared shape above and the sizes actually built from the
  temporary repository (`state.json` bytes, activity bytes and total lines, missions, tasks, reviews, stored
  review findings, roster entries, linked worktrees, seed commit and diff branch tip). `large-diff` adds
  245,760 patch bytes, above the default 64 KiB patch cap, so its `diff` row reports `truncated: true`.

### Injected slow disk and the self-check

The injected fixture wraps the **real StorePort adapter seam** — the object returned by `createStorePort()`,
provided to the app through `createDefaultDeps({ store })`. The shim leaves synchronous/pure helpers such as
`pathsFor` and `stateLockToken` unwrapped and makes each wrapped asynchronous disk I/O method (for example
`readJson`, `stat`, `exists`, `readActivityTail`, `readText`, `readdir`, lock reads and writes) `await` an
explicit timer delay first. It counts every wrapped call (`hits`) and accumulates the wall-clock milliseconds
it actually spent inside the awaited delay (`delayedMs`), measured with `Date.now` around the real `await`.
A zero delay is a deliberate no-op that still counts hits. Timing samples are always the envelopes returned
by the real handlers; the shim never creates or edits a sample.

Before timing the injected rows, the harness makes three probes of the real `tower_inspect` `status`
dashboard handler with timing enabled. For each probe it records the returned envelope `durationMs`, the
wrapped-call count and the measured in-shim delay. The self-check passes only when:

1. the configured delay is a positive number of milliseconds;
2. every probe made at least one wrapped StorePort call (`hits > 0`);
3. each probe's measured in-shim delay reached at least half its nominal delay
   (`floor(delayMs × hits × 0.5)`, minimum 1 ms) — a counter-only shim that returns without waiting measures
   ~0 ms and fails; and
4. each returned envelope's measured `durationMs` contains the measured in-shim delay (within 1 ms tolerance)
   — a claim of delay that the measured envelope does not contain fails.

Any failure is recorded in the report (`slowDisk.ok:false`, `slowDisk.reason`) and makes the CLI exit 1. The
check is causal and load-tolerant rather than a noisy control-vs-injected wall-clock comparison. The pure
`evaluateSlowDiskInjection` function and the shim are pinned deterministically by `tests/bench-tools.test.mjs`
(known evidence passes; delay 0, zero hits, counter-only, too-short sleep, envelope mismatch and non-numeric
samples all fail; a fake clock drives the shim with no real sleeping).

### Reading the report

The full report JSON has schema `dsh-tower.bench-tools.report`, version `1`:

- `meta` — clearly metadata, not baseline data: `generatedAt` (volatile ISO timestamp), `harness`,
  `harnessVersion`, `fixtureVersion`, `source` (`commit`/`dirty` of the benchmark checkout), `environment`
  (`node`/`platform`/`arch`) and `parameters` (`fixtures`, `repetitions`, `warmup`, `slowDiskDelayMs`,
  `quantileMethod`, `timingEnvelope`, `sample`).
- `fixtures[]` — `{ id, shape, actual }` with the exact declared shape and the actual built sizes above.
- `rows[]` — one entry per `(fixture, tool, view, variant)`: `calls` (measured calls only; warm-ups are
  discarded), `stats` (`p50`, `p95`, `p99`, `min`, `max` in milliseconds), `samplesMs` (the raw measured
  `durationMs` samples in call order), `flags` (`truncated`, `degraded`, `budgetExceeded`: true when **any**
  measured call in the row returned that condition) and `flagCounts` (how many of the `calls` did).
- `blocking[]` — the same row shape for `tower_wait`, kept separate from `rows` and excluded from the call SLO.
- `slowDisk` — the self-check result (or `null` when `injected-slow-disk` was not selected): `ok`, `reason`,
  `delayMs`, `hits`, `minHitsPerProbe`, `measuredDelayMs`, `nominalDelayMs`, `requiredMeasuredDelayMs`,
  `injectedSamples` (`{ durationMs, hits, delayedMs }` per probe).
- `coverage` — `registeredTools`, `measuredTools`, `blockingTools`, `na` (`{tool, reason}`), `inspectViews`
  (`registered`, `measured`, `na` with the unregistered `plan` reason) and `problems` (empty on success).

**Quantile rule: nearest-rank.** Sort the measured samples ascending; for a percentile `q` in `(0, 100]`,
`rank = ceil(q / 100 × n)` (1-based) and the value is `sorted[rank - 1]`. It is discrete, returns an actually
measured sample with no interpolation, and for even counts p50 is the lower median. A zero-millisecond
envelope is a real measurement and stays in the math. Estimates, smoothing, mirroring or dropped samples are
never introduced.

Flag meanings: `truncated` is a capped payload (the diff `truncated` field, `patchTruncated`,
`testsTruncated`); `degraded` is a degraded fallback result (status `stateError`, explicit `degraded`, or a
partial `observation`); `budgetExceeded` is a result answered at its own budget (`status:"partial"` /
`partial:true` on preflight, or explicit `budgetExceeded`). Read rows only against the same fixture: the
fixtures deliberately differ in state, worktree, diff and roster sizes, and `injected-slow-disk` exists to
show the explicit delay's effect rather than real disk speed. Markdown is rendered from the same report
object, so every number, flag count, self-check value and N/A reason in it matches the JSON.

### Committed baseline format

`--baseline <path>` (or the pure `toBaseline(report)` / `serializeBaseline(report)`) emits the stable format
#348 can consume later: schema `dsh-tower.bench-tools.baseline`, version `1`, with keys
`schema`, `version`, `provenance` (`harnessVersion`, `fixtureVersion`, `sourceCommit`, `sourceDirty`),
`measurement` (`repetitions`, `warmup`, `slowDiskDelayMs`, `quantileMethod`, `timingEnvelope`, `sample`,
`fixtures`), `fixtures`, `rows`, `blocking`, `slowDisk`, `coverage`. The baseline contains the comparable
measurement data only: volatile `generatedAt` timestamps and `environment` (`node`/`platform`/`arch`) stay in
the full report's metadata and never enter the baseline; `parseBaseline(text)` validates schema, version and
row shape and rejects volatile timestamp injection. There are no policy thresholds or gates at this commit.
When a machine-specific baseline is committed as part of #348, regenerate it with this format on a quiet
reference host rather than copying a loaded run's numbers.

## Review findings in fixtures

`tower_review` takes structured findings (#282): `findings: []` for a clean verdict, or one
`{ severity, requirement, file?, line? }` object per p1/p2 finding. Tower assigns each finding an
`F<mission>-<n>` id, and a later round must carry every id still open to close it, so an offline
fixture that submits a follow-up verdict copies the id from `tower_inspect` with
`view: "findings"` instead of restating the finding.

A stored row from before #282 is read as legacy prose (`findingsLegacy` is the projection name used by `tower_inspect`); it is never backfilled with ids
and never closes or blocks anything. Only a fixture that writes state directly, rather than going
through `tower_review`, may keep that prose string, and the fixture marks the row as a legacy
record in a comment. The structured contract and the prose refusal are pinned by
`tests/review-findings-shape.test.mjs`.

## Trust boundary

Discovery commands are repository-controlled code. `tests.allowPackageDiscovery:false` disables the
package block; a CI or policy profile should set it when cloning untrusted repositories. The command
runs with the same OS permissions as DSH, in the mission worktree, with no network access added by
Tower. Output is capped at `tests.maxBytes` (16 MiB default) and one discovery run at
`tests.timeoutMs` (60 s default, shared by every command in that run); over-budget
runs fail closed.
