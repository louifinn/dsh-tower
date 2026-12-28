# Testing, discovery and evidence

Tower 2.1 can execute a repository's declared test discovery and turn its result into durable
completion evidence. Discovery is **opt-in by configuration**: a worktree with no
`package.json.tower.testDiscovery` block behaves exactly as before.

## Supported runtime

Tower publishes one support floor: Node.js 24.9 or newer and DeepSeek Harness `0.4.0-rc.1` (the
host package declares `engines.node ^24.22.3 || >=26.13.1`, identical to 0.3.0-rc.4; Tower's
published Node floor stays `>=24.9`). `scripts/support.json` is the single manifest; `npm run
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
(before `tower.mission.complete`; runs discovery and admits the completion only when it passes), or
`off` (the default: repository code runs only on an explicit `tower.test.run`).

## Receipts and gates

Each run stores a receipt under `<git-common-dir>/dsh-tower/test-runs/<mission>-<stamp>/` with
stdout/stderr files, SHA-256 hashes, exit codes, counts, required names, the worktree tip, and an
overall `ok`. `state.missions[].testRuns` keeps the most recent 50 receipts. The facade returns
`{ ok: false, output, fields }` with diagnostics on a refused/failing run; an automatic discovery
failure during `tower.mission.complete` produces `[tower:tests-failed]` (synchronously as a refusal,
or settlement on the durable completion job when it was admitted asynchronously).

- `tower.test.run({ missionId })` inside `tower_script` runs discovery on demand and records a
  receipt. Like the other job-backed methods it defaults to a durable detached job
  (`{ ok: true, detached: true, fields: { jobId } }`); pass `async: false` for the synchronous result.
- The receipt in `testRuns` is the only evidence shape. `tower.mission.complete` does not copy a
  `tests` check into the completion report; completion checks, batch close and `gates.requireChecks`
  read the same receipt.
- `gates.requireChecks` requires any recorded check or receipt; `gates.requireTests` requires a passing receipt
  for the current mission branch tip (`tests-missing`). Review is independent of this gate: with
  `review.mode:optional` (the default) or `off`, the tests gate still checks the branch tip.

## Completion evidence and run ids (#206)

A completion check is a claim, not a receipt. The legacy shape `{name, command?, exitCode?,
evidence?}` is still accepted, so a hand-written check keeps working; `checks` is what
`gates.requireChecks` reads and what review and preflight display.

`tower.test.run({ missionId })` records each run as a receipt with a durable `id` (`run-1`,
`run-2`, ...) that is unique within the mission and lives as long as the receipt does (the most
recent 50 are kept). `tower.mission.complete({ missionId, report, checks: [{name, runId}] })` accepts
a `runId` that names a receipt in that mission's `testRuns`: an unknown id, or one belonging to a
different mission, is rejected with `invalid-argument` before any state is written. The stored check
is exactly `{name, runId}`; adding `command`, `exitCode` or `evidence` alongside is allowed and
stored too.

`tower.mission.preflight({ missionId })` inside `tower_script` reports a check whose `command` or
`exitCode` is not corroborated by any command recorded in the mission's receipts as an advisory
warning with code `checks-unverified`. It never enters `blockers[]`, never flips `ok`, and names the
remedy in its message: record the run with `tower.test.run({ missionId })`, cite it with
`checks: [{name, runId}]` on `tower.mission.complete`, or drop the claim. `gates.requireChecks` is
unchanged and still defaults to off; `tower.mission.get({ missionId })` shows the mission's
`testRuns`, each with its `id`.

## Isolating a red under load (#302)

The offline suite is one `node --test` process per file, so a full run on a loaded host pits
timing-sensitive tests against agent sessions, the antivirus scanner and the search indexer. A red
from that run is ambiguous: it is either a real defect or a load-only timing failure. The bounded
runner (`npm run test:shards`, documented in [tests/README.md](../../tests/README.md)) already keeps
the same file set and runs it in sequential batches; `--isolate` answers the ambiguity:

```powershell
node scripts/test-shards.mjs --isolate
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

### Release evidence facts (#366)

The structured run summary above and the raw Node test logs feed release evidence. The dev-only
`scripts/release-evidence.mjs --emit` reads a plain-`green` summary plus the raw offline and
`tests/property/*.prop.mjs` outputs, derives the offline file list/count, property file count, pack
count and support pin from the tree, and writes a temporary facts JSON (never committed, and
excluded from the npm tarball). `--render` prints the canonical measured clause for the newest
`COMPATIBILITY.md` row; `--check --facts <file>` re-verifies the newest row and the newest evidence
block, naming the file, line, field, expected and actual for drift. The newest `COMPATIBILITY.md`
row is fail-closed: every structured category (tests totals and file count, shard batch plan,
property counts, pack count) must be present in recognized wording, and a missing or reworded
category fails with actual missing/unrecognized. The newest `tests/README.md` evidence block is
optional-by-presence: only numeric claims it actually states are compared (#229 keeps run-local
figures out of that block). The exact release-prep commands and the batch/arithmetic rules are in
the [release guide](../guide/release.md#release-evidence--the-one-place).
The always-on placeholder guard in `npm run docs:check` (also inside `npm run release:prepublish`
and `npm run check`) is separate: it rejects provisional uppercase markers in live release context
with file, line and token while ignoring frozen history and lowercase prose. Inline code is
deliberately scanned in the newest `COMPATIBILITY.md` row and newest `tests/README.md` evidence
block; the live `CHANGELOG.md` sections and release guides ignore inline and fenced code examples.

### Guarded documentation constants (#367)

Accepted ADRs and reference pages sometimes quote a number that an exported constant owns (the DSH Go
overview limits, the checkpoint bounds). Wrap such a claimed value in paired HTML-comment markers:
`<!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const -->`. `npm run docs:check` scans every
markdown page under `docs/` (including accepted ADRs and the zh mirrors), both READMEs,
`CONTRIBUTING.md` and `tests/README.md`. For each pair it imports the owning module from the tree
being checked and compares the live export with the claimed number; drift fails with the file, line,
constant, owning module, expected and found values. The registry in `scripts/lib/doc-constants.mjs`
maps constant names to modules and stores no values. Markers must be inline after prose on the same
line, with each pair on one line: a line beginning with `<!--` starts an HTML block that splits the
paragraph, so marker-led lines fail the gate. Unknown, malformed, non-numeric or unclosed markers
fail closed; examples inside inline or fenced code are ignored. The check runs inside
`npm run docs:check`, `npm run check` and `npm run release:prepublish`; `tests/docs-truth.test.mjs`
proves a changed export or an edited doc number turns it red.

### Documented npm-run flags and PowerShell (#355)

On Windows PowerShell the documented shape `npm run <script> -- --flag` does not forward the flags: after
`--`, PowerShell drops the separator; npm then consumes `--flag` as its own config, so the script receives
bare values or nothing and exits with a usage error. CI runs on bash, where the separator survives, so CI
cannot catch it. Current docs therefore show the direct-node form — `node scripts/bench-tools.mjs --json ...`,
`node scripts/perf-gate.mjs --report ...`, or `node scripts/test-shards.mjs -- --test-concurrency=1` when a
script forwards arguments after its own `--` — which works in PowerShell, cmd and bash. `npm run docs:check`
scans the docs tree without ADRs, both READMEs, `CONTRIBUTING.md` and `tests/README.md` outside frozen
release history, and rejects every unqualified `npm run <script> -- --flag` example with file and line. The
shape is matched across line wraps inside one paragraph or fenced code block — for example a documented
command split after `--` before a `--check` flag — and reported at the line where `npm run` starts; it never
spans two blocks. A paragraph or fenced code block passes only when it names PowerShell and gives the direct-node alternative,
so literal trap examples and explicitly bash/CI-only notes carrying that caveat pass. The guard lives in
`scripts/lib/doc-shell.mjs`; `tests/docs-truth.test.mjs` proves unqualified tampering fails while qualified
bash notes, literal trap examples and direct-node forms pass.

## Stress lane (#312)

The load-sensitive class is real but should not be discovered by release PRs, so it is measured on
purpose, nightly, by a lane that never gates a pull request:

```powershell
node scripts/stress.mjs                    # known load-sensitive files, 4 at a time
node scripts/stress.mjs --concurrency 8    # more pressure
```

`scripts/stress.mjs` runs the files in `LOAD_SENSITIVE_FILES` — the load-sensitive ledger from #302
and #312, including `tests/doctor-ownership.test.mjs`, which was a real red once (F164) —
concurrently, then re-runs each failure alone, one at a time. A file that passes alone is reported
`load-sensitive` and does not fail the lane; a file that still fails is `real` and does. The exit code
is therefore 1 only for a reproducible failure or an invalid inventory, which keeps the lane honest
without turning host slowness into a product red.

Before any child starts, the lane validates the whole inventory — the default list or a `--files`
override — against the repository root. Every entry must exist and be a regular file. A missing or
non-file entry is a configuration error, not a test result: the lane names every bad path, prints
nothing about a run, starts no test, and exits 1 without classifying anything as `load-sensitive` or
`real` (#398). A stale or renamed ledger entry therefore fails loudly as inventory drift instead of
masquerading as a reproducible product failure. The removed `tests/wait.test.mjs` (#357, ADR 0025) was
dropped from the default inventory for the same reason.

The lane is wired as a schedule-only job in `.github/workflows/test.yml` (daily cron and
`workflow_dispatch`, never on push or pull request) and is not one of the required contexts, so it can
never block a merge. Its rule is the release rule: a load-shaped red is either fixed (budget or
assertion, with the diagnosis in the change) or filed with evidence — the assertion, the budget and
the load it ran under. Retrying until green is not a resolution; `--isolate` shows the same
real/load-only distinction on demand for a local red.

## Tool-latency benchmark harness (#347)

The tool-latency benchmark is the developer-only measurement oracle for the latency program: it produces
measured per-tool and per-view latency distributions from the **real registered Tower handlers** on six
deterministic fixture shapes. It is opt-in locally: `npm run bench:tools` is not part of `npm test`,
`npm run check`, the required CI contexts or any release gate. Since #348 the separate CI `perf` job
runs a bounded benchmark and the dual performance gate, and the doctor `perf-latency` row reports the
latest recorded run (see [Dual performance gate (#348)](#dual-performance-gate-348)). Since #417 the
committed gate baseline is runner-class aware and coherent: its primary capture is the complete
84-row Linux CI measurement (`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`), and a
separate complete local Windows capture (`local:local:windows-10:windows-x64:node24`) is kept as its
own class instead of splicing rows from different hosts. The gate only compares a report with the
baseline capture of the same runner class and surfaces runner provenance (OS, label, image, CPU and
load context when recorded) in the report and gate output; the #347 harness is the measurement oracle
that produces the report. Precise SLO tracking on a noise-controlled or scheduled precision bench
remains later work and is not the committed baseline. #349's Phase-1 synchronous fast path is
implemented and measured on this matrix — see [Sync fast path measurements (#349)](#sync-fast-path-measurements-349-historical-direct-tool-measurements)
and [performance report #349](../operations/perf-349.md). Its deterministic unit tests
(`tests/bench-tools.test.mjs`) do run in the offline suite; they contain no wall-clock assertions.

### Run it

```powershell
# full matrix, both report formats and the committed baseline format
node scripts/bench-tools.mjs --json bench-report.json --md bench-report.md --baseline baseline.json

# quick smoke on one fixture with reduced repetitions
node scripts/bench-tools.mjs --fixtures small --reps 3 --warmup 1 --md bench-smoke.md

# prove the slow-disk injection self-check on its own
node scripts/bench-tools.mjs --fixtures injected-slow-disk --reps 3 --warmup 1 --json slow.json --md slow.md

# print Markdown to stdout (also the default when no output flag is given)
node scripts/bench-tools.mjs --fixtures small --reps 1 --warmup 0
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

On Windows PowerShell, `npm run bench:tools -- --json ...` is not the portable form: after `--`, PowerShell
drops the separator; npm then consumes `--json` (and every other `--flag`) as its own config, so the script
receives only bare positional values or nothing and prints its usage text. Direct
`node scripts/bench-tools.mjs --json ...` works in PowerShell, cmd and bash and invokes the same `bench:tools`
entry point; keep the npm form only in an explicitly bash/CI-only note with this PowerShell caveat and the
direct-node alternative.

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
`ctx.get('subagents')` (doctor's "service mounted" probe requires that service, and the standalone harness has no
live DSH process). It reports the fixture's inactive roster rows; the facade dispatcher, ACL, repository resolution,
handlers, state locks and reads/writes remain real. The production surface is the three live tools: `tower_script`,
direct `tower_mode`, and optional direct `tower_reload`. The harness reports only that facade surface as registered
tools; each measured row invokes the real registered `tower_script` definition and awaits one generated `tower.*`
method through the bounded VM runtime.

Measured call-SLO rows (all tool cells are the real `tower_script` registration):

| Facade method | Report concern / variant | Real operation |
|---|---|---|
| `tower.repo.status({})` | `status` / dashboard | full state load and dashboard projection |
| `tower.mission.get({ missionId })` | `status` / mission-detail | mission detail, including the review projection |
| `tower.agent.roster({})` | `roster` / default | all inactive fixture roster rows through the deterministic Host catalog |
| `tower.mission.diff({ missionId })` | `diff` / patch | patch for the fixture's diff mission; default 64 KiB patch cap |
| `tower.mission.preflight({ missionId })` | `preflight` / default | merge-gate read (a complete gate verdict with blockers) |
| `tower.mission.findings({ missionId })` | `findings` / mission | structured review findings of the fixture's findings mission |
| `tower.repo.doctor({})` | `doctor` / default | bounded health contract |
| `tower.repo.cleanup({})` | `cleanup` / default | read-only cleanup report: effective cleanup settings, state-only residual inventory, category-E unrecorded-worktree advisory, the pure A/B/C/D/F preview plan with decisions and aggregates, and the bounded recent actual cleanup activity window with truncation (#406–#412) |
| `tower.finding.list({})` | none / `list` | read-only reported-finding list projection |
| `tower.lock.status({})` | none / `status` | read-only state/commit/workspace lock status |
| `tower.job.list({})` | none / `tower-jobs` | read-only durable-job ledger |
| `tower.mission.update({ missionId, note })` | none / `note` | real state mutation on fixture `M1` (state lock, validation, atomic state write) |
| `tower.agent.send({ to, subject, body })` | none / `queued-worker` | real message persistence to inactive fixture worker (queued, no wake) |
| `tower.inbox.list({ limit: 20 })` | none / `tower-read` | real read of the tower caller's inbox through the pure facade path |

That is **14 real `tower_script` rows per fixture**, 84 across the six fixtures. The seven report concern labels
(`status`, `roster`, `diff`, `preflight`, `findings`, `doctor`, `cleanup`) name read concerns for
compare-by-concern reporting; they are no longer direct Host tools. The first six keep their historical labels, and
`cleanup` is the seventh registered read concern added by #406 through the read-only `repo.cleanup` facade method; #407–#412 extend that same method's read-only reply with the worktree plan, sandbox C, review-checkout D, leftover-shell F, opted-in abandoned A/B/D decisions and the bounded actual cleanup activity window without adding a tool or a measured row.
`plan` remains an explicit N/A concern with the reason that the historical inspect vocabulary never registered it.
No live tool is intentionally blocking since 3.0.0; the report keeps a separate always-empty `blocking` section for
schema/history compatibility.

The registered surface is exactly three tools. Only `tower_script` is measured (14 rows per fixture). The two other
registered tools have explicit N/A entries with reasons: `tower_mode` is the public Host-entry session-mode
affordance outside the script handler matrix, and optional `tower_reload` asks Host HMR to reload the plugin and is
not a Tower data path. The runner computes coverage against the live facade registration and read-concern labels; a
missing row, missing reason, duplicate accounting or unregistered measured name is a harness failure (exit 1).
Fixture construction uses bench-local compatibility helpers over collected internal command definitions only to
shape deterministic temporary repositories; those helpers are not shipped or model-facing tools. Every measured row
uses the real production `tower_script` registration.

### The six deterministic fixtures

Each fixture is a fresh local Git repository under `os.tmpdir()` with fixed local configuration, fixed
author/committer dates (`2026-01-01T00:00:00Z`), fixed file contents, no network and no dependence on the
operator's global/system Git configuration (`GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL` pointed at a
nonexistent file inside the temporary root, `GIT_TERMINAL_PROMPT=0`). Fixed local settings include
`user.name "Tower Bench"`, `user.email bench@tower.local`, `core.autocrlf false`, `core.safecrlf false`,
`core.fsmonitor false`, `commit.gpgsign false`, `tag.gpgsign false`, `gc.auto 0`, `maintenance.auto false`
and `protocol.file.allow always`. A fixed README.md is the one seed commit. The state document is created by
the bench-local fixture builder through its compatibility context over internal command definitions (missions
`Bench mission M<n>`, distinct scope `src/m<n>/**` with `allowMissingScope`, `tasksPerMission` tasks each) and then
stamped into its target shape. Those fixture-only helpers are never part of the shipped facade registration.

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

Before timing the injected rows, the harness makes three probes of the real `tower_script` definition
invoking `tower.repo.status({})` with timing enabled. For each probe it records the returned envelope `durationMs`, the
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
  (`node`/`platform`/`arch`), `runner`/`runnerClass` (#417: provider, runner label, normalised image
  family and image version, OS family, architecture, Node major, CPU model/count/memory and load
  average when the OS exposes one), `calibration` (the in-job timer reference sample: workload,
  configured delay, nominal healthy delay, per-row reference values, median and max) and `parameters`
  (`fixtures`, `repetitions`, `warmup`, `slowDiskDelayMs`, `quantileMethod`, `timingEnvelope`, `sample`).
- `fixtures[]` — `{ id, shape, actual }` with the exact declared shape and the actual built sizes above.
- `rows[]` — one entry per `(fixture, tool, view, variant)`: `calls` (measured calls only; warm-ups are
  discarded), `stats` (`p50`, `p95`, `p99`, `min`, `max` in milliseconds), `samplesMs` (the raw measured
  `durationMs` samples in call order), `flags` (`truncated`, `degraded`, `budgetExceeded`: true when **any**
  measured call in the row returned that condition), `flagCounts` (how many of the `calls` did),
  `runnerClass` (the class stamped from `meta.runner`) and `referenceMs` (#417: the row's in-job timer
  reference sample, measured immediately before and after the row; the gate uses it to scale
  positive-tolerance allowances explicitly when the runner is loaded).
- `blocking[]` — historically the same row shape for intentionally blocking tools; always empty in 3.0.0 and onward because none is registered.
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
`testsTruncated`, or an explicit `truncated` on a degraded diff/doctor result); `degraded` is a degraded
fallback result (status `stateError`, explicit `degraded` from a bounded diff/doctor result, or a partial
`observation`); `budgetExceeded` is a result answered at its own budget (`status:"partial"` /
`partial:true` on preflight, or explicit `budgetExceeded` on a bounded diff/doctor result). Read rows only against the same fixture: the
fixtures deliberately differ in state, worktree, diff and roster sizes, and `injected-slow-disk` exists to
show the explicit delay's effect rather than real disk speed. Markdown is rendered from the same report
object, so every number, flag count, self-check value and N/A reason in it matches the JSON.

<!-- r417-historical:begin: #349 direct-tool measurements, superseded by the 84-row facade baseline above -->
### Sync fast path measurements #349 (historical direct-tool measurements)

> **Historical only.** The before/after numbers in this subsection were measured on the removed 2.x direct tools. They are retained as optimization history and are not live tool names or the current baseline; see the #417 runner-class facade captures above.

The measured before/after table is in [performance report #349](../operations/perf-349.md). Before numbers
were the full six-fixture matrix at harness defaults (`--reps 15 --warmup 2`, base `d91b72a`); after numbers
were the same command on clean commit `dad096ac2daf45be9d236d3b411ab4e7163e72b0`. Every Phase-1 hot target
row reached p99 ≤ 300 ms on all six fixtures: `tower_finding` list worst p99 65 ms, `tower_inspect` status
dashboard 209 ms, status mission detail 158 ms, roster 80 ms and preflight 227 ms, `tower_mission` note
206 ms, `tower_send` queued worker 193 ms and `tower_inbox` read 63 ms. The worst row across the whole
after matrix is the budgeted `injected-slow-disk/tower_inspect[doctor]` at p99 263 ms; diff p99 worst is
127 ms. No normal row is degraded or over budget: `large-diff` diff still reports only the ordinary
`truncated:true` from the 64 KiB patch cap. Deterministic cache, bounded-tail, read-path and diff/doctor
budget tests live in `tests/sync-cache.test.mjs`, `tests/sync-read-path.test.mjs`,
`tests/activity-tail.test.mjs` and `tests/inspect-budget.test.mjs`.

<!-- r417-historical:end -->

### Committed baseline format

`--baseline <path>` (or the pure `toBaseline(report)` / `serializeBaseline(report)`) emits the stable
committed format the #348/#417 gate consumes: schema `dsh-tower.bench-tools.baseline`, version `2`, with
keys `schema`, `version`, `provenance` (`harnessVersion`, `fixtureVersion`, `sourceCommit`, `sourceDirty`,
`runnerClass`, `runner`), `measurement` (`repetitions`, `warmup`, `slowDiskDelayMs`, `quantileMethod`,
`timingEnvelope`, `sample`, `fixtures`, `reference`), `fixtures`, `rows`, `blocking`, `slowDisk`,
`coverage`, plus an optional `additionalCaptures` array for other runner classes. Each capture is one
coherent measurement environment: `provenance.runner` records provider, runner label, normalised image
family/version, OS family, architecture, Node major and CPU/load context when recorded; every row carries
`runnerClass` equal to that provenance, and fresh harness rows also carry their measured `referenceMs`.
Volatile `generatedAt` timestamps and the raw report `environment` stay in the full report's metadata;
`parseBaseline(text)` validates schema, version, row shape, runner provenance and every row/capture class,
and explicitly rejects volatile timestamp injection, missing runner provenance and any row whose
`runnerClass` differs from its capture (`mixed-host baseline rows cannot be silently committed`).
A capture that mixes rows from two hosts cannot be produced by `toBaseline` or accepted by `parseBaseline`;
different classes are stored only as separate explicit captures (`captureFromBaseline` preserves the
complete capture including its `measurement`, and `withAdditionalCaptures` refuses a duplicate class).
Every capture, primary or additional, carries and is validated for its own complete `measurement`
block: positive-integer `repetitions`, non-negative-integer `warmup`, finite non-negative
`slowDiskDelayMs`, non-empty `quantileMethod`/`timingEnvelope`/`sample`, a non-empty duplicate-free
`fixtures` list and a required `reference` key that is either `null` or a valid measured reference
record. `parseBaseline` throws structured `baseline additionalCaptures[i] ...` errors for a missing
or malformed extra-capture measurement; it never falls back to the primary capture's block. The gate
validates an incoming report's parameters and fixture set against the **matched** capture's
`measurement` (for example the Windows report against the Windows 15/2/10 block, the Linux report
against the Linux block).

A committed baseline is captured on the runner class that runs the gate, never by splicing rows from a
development machine. The committed baseline is [`scripts/perf-baseline.json`](../../scripts/perf-baseline.json),
generated with the harness as the measurement oracle at the harness defaults `--reps 15 --warmup 2`:
14 real `tower_script` call-SLO rows per fixture across the six fixtures, **84 rows per runner class**,
including the measured `repo.cleanup` read concern. Every measured row invokes the registered
`tower_script` tool and awaits a generated `tower.*` method; removed 2.x tool names are not live rows. The
seven read concerns (status, roster, diff, preflight, findings, doctor, cleanup) keep their concern
labels; `tower_mode` and optional `tower_reload` are the two explicit N/A tools. #417 recaptured it as
two coherent captures (168 row measurements in total):

- **Primary Linux CI capture** (`provenance.sourceCommit` `7e321da12787474b661bfe645cb2c3aab4c04579`,
  `sourceDirty:false`, class `github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`): the complete
  84-row report emitted by the `perf` job on the GitHub-hosted `ubuntu-latest` image (runner image
  `ubuntu-26.04`, version `20261214.36.1`, Node v24.9.0, linux/x64; CI logs recorded no CPU model or
  POSIX load average, so those context fields are honestly `null`). Worst row is
  `many-worktree/tower_script[cleanup]` at p99 **276 ms**, so default `perf.ciCoarseCeilingMs` 30,000 ms
  is about **108×** that worst row. The slow-disk self-check passed with hits 33, nominal 330 ms and
  measured in-shim delay **334 ms**. This capture predates per-row reference samples, so its
  `measurement.reference` is `null`; the gate conservatively uses the timer workload's nominal healthy
  10 ms delay as its reference fallback.
- **Additional local Windows capture** (`additionalCaptures[0]`, class
  `local:local:windows-10:windows-x64:node24`, clean source commit recorded in its own provenance):
  another complete coherent 84-row capture from the real harness on a Windows host, with OS/label/image
  (`windows-10` / `10.0.26200`), Node v24.22.3, CPU model/count/memory recorded, load honestly `null`
  (Windows exposes no POSIX load average), its own complete measured `measurement` block
  (`--reps 15 --warmup 2 --slow-disk-ms 10`; run only through the real harness, never hand-filled) and
  per-row `referenceMs` plus the measured `measurement.reference` (`node-timer-median`, the real
  observed median and the 84 per-row reference values) from the in-job timer workload. Its slowest
  clean capture row is the Windows `many-worktree` cleanup row (well under the same 30,000 ms
  ceiling); it is an explicit separate class, never compared with the Linux capture or spliced into
  it. All sample values, flags, artifacts, measurement and provenance are in
  [`scripts/perf-baseline.json`](../../scripts/perf-baseline.json), and `npm run perf:gate` round-trips it.

The previous mixed-host baseline (84 rows from clean Windows `15a23d2` with six Linux cleanup rows
recaptured separately), the M323 recapture (78 rows from clean `c3ef7d5361d04b6f973e707da57301df5e8c49ca` at the same
flags, worst p99 389 ms), earlier #349 numbers (90 rows from `dad096a` at `--reps 5 --warmup 1`, worst
252 ms) and the 72-row `8d5eed3` baseline are history only; they are not the live baseline. Regenerate a
changed baseline capture deliberately on the CI runner class that runs the gate, with the documented
flags and the same runner label/image, in the same change that updates the documented measurement
configuration; never copy individual rows from another host.

## Dual performance gate (#348)

The #347 harness stays the measurement oracle. #348 adds the tunable `perf` config section, the
advisory doctor `perf-latency` row and `npm run perf:gate`; #348 itself converts no tool to async.
2.13.0 later adds opt-in async tools (`#259`, `#260`, `#262`), while the #347 harness remains
synchronous-only and this section describes its sync measurements.

### Threshold sets

- **Target SLOs** describe how fast a tool should be. The synchronous call target is
  `perf.syncP99TargetMs` (natural `1..600000`, default `1000` ms) per call-SLO row; the Phase-1
  hot-tool goal of p99 ≤ 300 ms (#349) is a separate optimization target, not another key. The
  asynchronous acceptance target is `perf.asyncAcceptanceP99TargetMs` (natural `1..600000`, default
  `200` ms); it is validated and reported as not applicable because the #347 harness records only
  synchronous call-SLO rows and measures no async tool, even though 2.13.0 adds opt-in async tools.
  The harness does not measure asynchronous admission or per-kind job latency. It records measured
  sync p99; the advisory doctor row compares the latest recorded report against the sync target.
  Shared runners never assert these targets as hard targets.
- **The CI dual gate** describes when a shared runner fails: the coarse absolute ceiling
  `perf.ciCoarseCeilingMs` (natural `1..600000`, default `30000` ms; about **108×** the 276 ms worst
  row of the committed primary Linux CI capture: 84 coherent rows on
  `github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24` from clean `7e321da`, `--reps 15 --warmup 2`)
  plus the baseline regression rule driven by `perf.baselineRegressionTolerancePct` (natural `0..1000`,
  default `200` %), compared **only with the baseline capture of the same runner class**. A report
  from any other class is an explicit cross-class error; wall-clock timings from another OS, runner
  label/image or unsupported host are never silently compared. For a positive tolerance a row regresses
  only on a **sustained** slowdown: its measured p99 **and** its measured median p50 must each exceed
  the allowance computed from the matching baseline statistic,
  `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`, so the fixed **50 ms absolute
  noise floor** still guards sub-noise baselines (`allowed p99 = baseline p99 + max(baseline p99 ×
  tolerancePct / 100, 50 ms)`). At the default 200% a 4 ms row allows 54 ms (4 ms → 18 ms passes;
  4 ms → 54 ms is the exact boundary and passes; 4 ms → 55 ms breaches), while a 400 ms row still
  allows 1200 ms. The floor is a noise guard for single-digit-millisecond shared-runner scheduling
  hiccups, never a licence to drift: a genuine jump beyond the floor still breaches. The median bound
  exists because p99 from five samples is the row maximum: one scheduling hiccup in a shared-runner
  row (measured in CI as `[5, 5, 362, 5, 5]` against a 28 ms baseline) would otherwise fail as a 13×
  regression. Such a row passes and is reported by name as an ignored `[tail-spike]` note, so the gate
  never hides what it skipped; a slowdown that also moves the median still fails.
  **In-job reference sample (#417):** the harness measures a tiny code-independent 10 ms timer
  workload immediately before and after every measured row (`referenceMs`; the report also records the
  `calibration` summary). For a positive tolerance, when that measured reference is at least the
  documented 1.25× load threshold above the baseline reference for the same runner class, the gate
  scales the baseline p99 and p50 by the measured ratio (capped at 8×) before applying the relative
  tolerance and 50 ms floor. This is not a silent tolerance increase: every affected row is listed in
  the JSON `loadAdjustments` array and as a `[runner-load]` note with the measured/baseline reference
  and effective baselines, and any breach text carries the factor. The absolute ceiling is never
  scaled, and a code regression does not slow the reference workload, so a sustained regression still
  fails at normal load. Baseline rows captured before per-row references existed (the primary Linux CI
  capture) fall back to the workload's nominal healthy 10 ms delay; a legacy synthetic baseline with
  no real runner provenance stays fully static. Tolerance `0` keeps strict any-increase semantics on
  p99, does not use the floor and does not apply load scaling; a zero baseline with any positive
  measurement is an unbounded regression. The gate never reads `perf.syncP99TargetMs` and does
  **not** enforce the 300 ms Phase-1 target or the 1000 ms sync target: it checks only the coarse
  ceiling and the baseline regression rule on the matching runner class.
- **Async admission** stays ADR 0013's separate gate: synchronous p95 > 120 s, more than 5% of calls
  approaching their declared deadline, or git-mutex wait > 60 s in more than 10% of merges, after a
  dossier and an independent `fully-optimized` verdict. Those numbers are not `perf` knobs and no
  async conversion happens in this child. See [ADR 0017](../adr/0017-latency-slos-and-perf-gate.md)
  and the keys in [config.md](config.md#performance-thresholds-perf-348).

### Run it

```powershell
# 1. Measure the bounded sample configuration that matches the committed baseline.
node scripts/bench-tools.mjs --reps 15 --warmup 2 --json perf-report.json --md perf-report.md

# 2. Compare the report with the committed baseline and the coarse ceiling plus
#    baseline-regression rule (relative tolerance with the 50 ms noise floor).
node scripts/perf-gate.mjs --report perf-report.json

# 3. Same comparison, also record the report at the standard latest path
#    (<git-common-dir>/dsh-tower/perf-latest.json) for the doctor row. Any
#    report with the expected schema/version is copied for diagnosis: breaching
#    runs, malformed rows and reports missing usable provenance are recorded
#    too, and the advisory doctor row warns about them honestly, never a pass.
#    Malformed JSON or a wrong schema/version is refused and never recorded.
node scripts/perf-gate.mjs --report perf-report.json --record-latest

# Machine-readable result for tooling:
node scripts/perf-gate.mjs --report perf-report.json --json
```

| Flag | Meaning |
|---|---|
| `--report <path>` | Full report JSON. Default: `<state dir>/perf-latest.json`, the per-repository Tower state path `<git-common-dir>/dsh-tower/perf-latest.json`. |
| `--reports <paths>` | Determinism mode (#417, wired in R467): two or more independently measured real report files, given by repeating `--reports <path>` or comma-separated. Each file is evaluated by the same production gate, matched same-class baseline, thresholds and waivers. The command prints/returns a `stable-pass`, `stable-fail` or `flipped` summary with per-run verdicts, errors, breaches and `determinism.flips`, and exits `0` only when every independent run passes, `1` on a stable failure or a verdict flip, `2` for usage errors (fewer than two paths, duplicate paths, or combined with `--report`/`--record-latest`). It never runs the benchmark itself and cannot be combined with `--record-latest`. |
| `--baseline <path>` | Baseline in the #347/#417 baseline v2 format (runner-class captures). Default: `scripts/perf-baseline.json`. |
| `--waiver <id>` | Reference one waiver record by id; repeatable or comma-separated (`--waiver W-1,W-2`). Without it no waiver suppresses anything. |
| `--waivers <path>` | Waiver records file. Default: `scripts/perf-waivers.json`. |
| `--record-latest` | After the report parses as a JSON object with the expected report schema and version, copy it verbatim to `<state dir>/perf-latest.json` (creates the state directory if needed). A breaching run is recorded too so the doctor row can warn; a report with malformed rows or missing/unusable provenance is copied too, but the doctor row reports it as an honest `warn` and never a pass. Never rewrites the input report. |
| `--json` | Print the machine-readable evaluation result instead of the `perf gate:` summary lines. |
| `--help` | Print usage. |

Exit codes: `0` when every row passes or every breach is covered by a referenced valid waiver; `1`
on any failing breach or invalid input (missing/malformed report, baseline or waiver file, unknown/
expired/malformed referenced waiver, row or measurement mismatch); `2` for a usage error such as an
unknown flag or a wildcard waiver id. The gate resolves the thresholds from the schema defaults
overlaid by the repository layer `<state dir>/config.json` when present
(`resolveTowerConfig`); an invalid repository layer is an explicit error and never silently falls
back to defaults. The gate never runs the benchmark itself.

### Gate rules

- **Absolute ceiling:** measured p99 > `perf.ciCoarseCeilingMs` fails with `[absolute-ceiling]` and
  names the tool, view (when any), fixture, variant, measured p99, ceiling and baseline p99.
- **Baseline regression:** with `perf.baselineRegressionTolerancePct` greater than `0`, a row fails
  with `[baseline-regression]` only on a sustained slowdown: measured p99 **and** measured median p50
  must each exceed `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`, computed from the
  matching baseline statistic. The relative branch is cross-multiplied, so an exact percentage
  boundary is not a breach through floating-point rounding; the floor branch compares integer
  millisecond deltas against `NOISE_FLOOR_MS` (50 ms), so 4 ms → 54 ms passes and 4 ms → 55 ms
  breaches on both statistics. The failure names the row, measured and baseline p99, tolerance,
  computed regression percentage, noise floor in force, allowed p99, and the same four median fields
  (for example `measured p99=700ms, baseline p99=400ms, tolerance=30%, regression=75%, noise
  floor=50ms, allowed p99=520ms, measured p50=690ms, baseline p50=395ms, allowed p50=513ms`). The
  floor is a noise guard for sub-noise baselines; a genuine jump beyond the floor still breaches, and
  it never widens the relative allowance of a large baseline. A row whose p99 exceeds its allowance
  while its median stays inside is reported as an ignored `[tail-spike]` note (passing), because p99
  from five samples is the row maximum and a lone shared-runner hiccup is noise rather than drift.
  `perf.baselineRegressionTolerancePct: 0` preserves strict semantics: any increase over the baseline
  p99 fails, the noise floor is inactive, no median bound applies, and no load factor is applied. A
  zero baseline p99 with any positive measured p99 is an unbounded regression. For a positive
  tolerance, a measured in-job reference at least 1.25× the same-class baseline reference scales the
  baseline p99 and p50 explicitly and reports `[runner-load]`/`loadAdjustments`; the absolute ceiling
  is never scaled. The #347 harness remains the measurement oracle.
- **Runner-class provenance:** the report's `meta.runner` (or row tags) names one runner class; the
  baseline capture with that exact class is the only one compared. A report with no runner-class
  provenance, a report whose rows mix classes or disagree with `meta.runner`, a report class absent
  from the baseline captures, or a baseline row/capture with missing or mismatched `runnerClass` is an
  explicit error. A cross-class error produces no breach comparison against foreign timings; the gate
  prints a `perf gate: provenance — ...` line naming both sides (label, image, Node, CPU/load context
  where recorded) and says `no cross-class comparison applied`. A same-class run prints
  `same-class comparison`.
- **Independent classes:** both classes are evaluated for every row, so one row can carry both
  breaches. Only `rows` (the call-SLO rows) are compared; `blocking` is empty and stays outside the
  call SLO by contract.
- **Explicit errors, never silent passes:** the report must be schema
  `dsh-tower.bench-tools.report` v1 with a non-empty `rows` array and numeric `stats.p99` per row;
  the baseline must parse as `dsh-tower.bench-tools.baseline` v2 with runner provenance and one
  coherent runner class per capture. Duplicate rows, a report row absent from the same-class
  baseline, a baseline row absent from the report, a report whose measurement parameters
  (`repetitions`, `warmup`, `slowDiskDelayMs`, fixture set) differ from the **matched capture's**
  measurement, a missing or malformed measurement on any primary/additional capture, mixed-host rows,
  missing runner provenance and cross-class reports are all errors. A passing
  summary is one `perf gate: PASS` line with the row count, same runner class, thresholds (ceiling,
  relative tolerance and, for a positive tolerance, the baseline noise floor), explicit load-scaled
  row count when any, waived count, ignored tail-spike count and slowest measured p99; it is followed
  by the provenance line. `--json` exposes the same facts plus `reportRunner`, `baselineRunner`,
  `baselineRunnerClasses`, `loadAdjustments` and `sameRunnerClass`.

### Waiver records

Waivers are committed records, empty by default in
[`scripts/perf-waivers.json`](../../scripts/perf-waivers.json), with schema
`dsh-tower.perf-waivers` v1:

```json
{
  "schema": "dsh-tower.perf-waivers",
  "version": 1,
  "waivers": [
    {
      "id": "W-2026-001",
      "owner": "tower-maintainer",
      "date": "2026-12-17",
      "expires": "2027-01-31",
      "reason": "tracked catastrophic regression in the doctor view; optimization mission owns the fix",
      "issue": "#272",
      "ref": "docs/adr/0017-latency-slos-and-perf-gate.md",
      "scope": {
        "tool": "tower_script",
        "view": "doctor",
        "fixture": "many-worktree",
        "variant": "default",
        "breach": "absolute-ceiling"
      }
    }
  ]
}
```

- A waiver must be **explicitly referenced** by the gate invocation (`--waiver W-2026-001`) and must
  exist in the named waivers file. Unreferenced records are counted and ignored; they never suppress
  anything.
- `id`, `owner`, `reason` and the exact `scope` (`tool`, `view` — `null` for a tool without a view —
  `fixture`, `variant`, `breach`) are required literals. `date` is the grant date and `expires` is
  the last valid day (both real `YYYY-MM-DD` dates, `expires` not before `date`); the gate compares
  against the current UTC date, and the expiry day itself is still valid. `issue` and `ref` are
  optional provenance strings.
- `breach` is one of `absolute-ceiling` or `baseline-regression`. A waiver suppresses only the exact
  row and that one breach class: the other class on the same row and every other row still fail and
  must be waived separately.
- Any `*` or `?` wildcard, empty or blanket scope, missing owner/reason/id, malformed date, expiry
  before grant or unknown field is rejected as malformed. Blanket rules are not supported and there
  is no "ignore all" flag or auto-waiving.
- Referencing an unknown id, a malformed record or an expired record is an explicit error and
  suppresses nothing. With no `--waiver` id, waivers are never consulted.

### Doctor row and latest report

`host/doctor-perf.js` adds the advisory `perf-latency` row to `tower.repo.doctor({})` inside `tower_script`.
It reads only `<git-common-dir>/dsh-tower/perf-latest.json` (the `perf-latest.json` in `tower.paths.dir`,
beside `state.json`), at most 512 KiB, read-only and without the state lock. Missing, empty, non-file,
oversized or malformed reports are honest `warn`s saying `no benchmark result recorded yet`; a valid
run names its recorded source tip and time, whether `perf.syncP99TargetMs` passes or **warns** (with
at most three worst offenders: tool or tool/view, fixture, variant, measured p99 and target, plus a
count of the remaining offenders), that `perf.asyncAcceptanceP99TargetMs` is not applicable
(the sync-only harness measures no async tool), and the report path. The detail stays within 600
characters and the action within 400. The row is advisory:
its status is only `pass` or `warn`, never `fail`, so it cannot change doctor's `ok`. Record a run with
`node scripts/perf-gate.mjs --report <report.json> --record-latest`; the harness writes the report path you
pass to `--json`, and the gate copies a report with the expected schema and version to the standard
latest path (a breaching run is copied too, so the doctor row can warn; a malformed report is never
a pass there).

### CI wiring

[`.github/workflows/test.yml`](../../.github/workflows/test.yml) has a separate `perf` job (context
`perf`, `ubuntu-latest`, Node 24.9, `timeout-minutes: 45`, `cache: npm`). It is not one of the four
required canonical contexts and runs outside `npm run check` and `npm test`. Since #417 the job
declares its runner class with job-level `DSH_PERF_RUNNER_LABEL: ubuntu-latest`; the harness combines
that label with the GitHub-hosted image (`ImageOS`/`ImageVersion`), OS, architecture and Node major,
so the report class matches the committed primary capture
(`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`) instead of silently comparing against a
foreign host. On every push, pull
request and scheduled/manual run it installs dependencies with `npm ci`, runs the bounded benchmark
(`node scripts/bench-tools.mjs --reps 15 --warmup 2 --json "$RUNNER_TEMP/perf-report.json" ...`) and then
the gate (`node scripts/perf-gate.mjs --report "$RUNNER_TEMP/perf-report.json" --record-latest`). Waiver ids reach the
gate only through the explicitly referenced repository variable `PERF_WAIVER_IDS` (comma-separated,
empty by default), which the step translates into `--waiver <id>` arguments; nothing auto-waives.
Scheduled and manual runs whose bounded benchmark and gate succeed additionally record a precision
report at the harness defaults (15 repetitions, 2 warm-up calls) for advisory tracking only; the
step has no `always()` condition, so a failing earlier step skips it. No gate reads it and push/PR
runs stay on the bounded sample that matches the committed baseline. Reports are uploaded as the `perf-reports`
artifact with 7-day retention. The shared-runner job enforces only the coarse ceiling plus baseline
regression tolerance; it never mentions or asserts `perf.syncP99TargetMs`. The nightly failure
reporter also watches `perf`. `scripts/check-workflow.mjs` and `tests/workflow-contract.test.mjs`
pin the job's existence, step order, measurement flags, opt-in waiver variable, recorded runner
class (`runs-on: ubuntu-latest` plus `DSH_PERF_RUNNER_LABEL: ubuntu-latest`), no hard-coded gate
tolerance override, and the absence of the benchmark/gate from `npm run check` and canonical legs;
`evaluatePackageWire` rejects adding the heavy benchmark or gate to `check`/`test`.

### Deterministic tests

`tests/perf-config.test.mjs` pins perf defaults, type/bounds rejection, component classification and
generated-reference coverage; `tests/perf-gate.test.mjs` drives the pure gate with synthetic reports,
baselines and waivers and an explicit `today` (absolute, relative, both classes, boundaries,
waiver scope/match, unreferenced/unknown/expired/malformed/blanket records, missing or mismatched
rows, parameter drift, malformed inputs) plus CLI round-trips against the committed baseline;
`tests/perf-runner-class.test.mjs` (#417) pins portable runner-class derivation on Linux/Windows/macOS
inputs, per-row baseline provenance and mixed-host rejection (including a real temporary Git CLI
round-trip), same-class-only comparison, injected sustained regressions failing on every host class,
explicit reference-load scaling without hiding large regressions or scaling the ceiling, per-capture
measurement preservation/validation and matched-class parameter checks, and the committed capture
coherence. Its R467 production-integration test writes real report JSON files in a temporary Git
repository and spawns the production `scripts/perf-gate.mjs --reports ...` CLI: one passing and one
failing report produces a detected PASS/FAIL flip with nonzero exit and published
`stable/flipped/verdicts/runs` output, two passing reports give `stable-pass` (exit 0), two failing
reports give `stable-fail` (exit 1, not a flip), and usage errors exit 2. The pure
`checkVerdictDeterminism` calibration-workload cases remain supplementary unit coverage;
`tests/perf-runner-class.test.mjs` and `tests/bench-tools.test.mjs` use fake timers/injected contexts
only and do not assert wall-clock latency. `tests/doctor-perf.test.mjs` covers missing, malformed, oversized, passing and breaching runs,
the bounded output, runner-class provenance display and advisory-only behaviour;
`tests/workflow-contract.test.mjs` covers the CI job, including tamper tests for removing or changing
the perf job's runner class. None asserts a wall-clock latency.

## Review findings in fixtures

`tower.review.submit({ missionId, status, merge, findings, decision, checks? })` inside `tower_script` takes structured findings (#282): `findings: []` for a clean verdict, or one
`{ severity, requirement, file?, line? }` object per p1/p2 finding. Tower assigns each finding an
`F<mission>-<n>` id, and a later round must carry every id still open to close it, so an offline
fixture that submits a follow-up verdict copies the id from `tower.mission.findings({ missionId })` instead of restating the finding.

A stored row from before #282 is read as legacy prose (`findingsLegacy` is the projection name used by the `mission.findings` facade method); it is never backfilled with ids
and never closes or blocks anything. Only a fixture that writes state directly, rather than going
through `tower.review.submit`, may keep that prose string, and the fixture marks the row as a legacy
record in a comment. The structured contract and the prose refusal are pinned by
`tests/review-findings-shape.test.mjs`.

## Trust boundary

Discovery commands are repository-controlled code. `tests.allowPackageDiscovery:false` disables the
package block; a CI or policy profile should set it when cloning untrusted repositories. The command
runs with the same OS permissions as DSH, in the mission worktree, with no network access added by
Tower. Output is capped at `tests.maxBytes` (16 MiB default) and one discovery run at
`tests.timeoutMs` (60 s default, shared by every command in that run); over-budget
runs fail closed.
