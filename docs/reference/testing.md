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
