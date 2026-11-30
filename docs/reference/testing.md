# Testing, discovery and evidence

Tower 2.1 can execute a repository's declared test discovery and turn its result into durable
completion evidence. Discovery is **opt-in by configuration**: a worktree with no
`package.json.tower.testDiscovery` block behaves exactly as before.

## Supported runtime

Tower publishes one support floor: Node.js 24.9 or newer and DeepSeek Harness `0.2.2-rc.5` (the host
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

## Trust boundary

Discovery commands are repository-controlled code. `tests.allowPackageDiscovery:false` disables the
package block; a CI or policy profile should set it when cloning untrusted repositories. The command
runs with the same OS permissions as DSH, in the mission worktree, with no network access added by
Tower. Output is capped at `tests.maxBytes` (16 MiB default) and one discovery run at
`tests.timeoutMs` (60 s default, shared by every command in that run); over-budget
runs fail closed.
