# Tools reference

Repository identity is the calling main session's cwd only (#274, ADR 0028): canonicalized with
realpath, trailing separators stripped, and case-insensitive comparison on Windows (the checkout's
detected case mode is honored where recorded). The cwd must canonically equal the Tower repository
root — the main checkout that owns `<git-common-dir>/dsh-tower/state.json` — and the cwd's Git
common dir must equal the state's `commonDir`/`repoRoot` and any active workspace-lock binding.
Symlink/junction spellings that resolve to the same directory are accepted; a subdirectory, a
linked worktree used as the main session, a foreign repository, a broken `.git`, or a mismatched
state/lock is refused with `repo-invalid` naming the current and required canonical paths and writes
no state. A workspace-lock binding may only confirm the cwd repository, never select another one; a
lock common-dir mismatch is `repo-invalid`, not `workspace-busy`. Since 3.0.0 the explicit `repoRoot`
parameter is removed from every tool (#277): no schema advertises it, and a call carrying `repoRoot`
is refused with `invalid-argument` and a 3.0.0 migration message naming the removal — even when the
value equals cwd or is `undefined` — before any prompt, authorization or state write. `tower_init`
takes no repository argument and initializes only the session cwd.
`init.autoGitInit` is the policy master switch for a non-Git cwd (#275,
[ADR 0029](../adr/0029-human-authorized-auto-git-init.md)): the host asks the human through
`userQuestions` **before any lock or `git init`**, with options `Initialize anyway` (id
`initialize`) and `Cancel` (id `cancel`), naming the canonical cwd, the existing-file count, and
that existing files stay untracked and never appear in mission worktrees. Only an explicit
`initialize` answer lets plain `git init` at that cwd run (respecting `init.defaultBranch`),
followed by one empty initial commit using configured `user.name`/`user.email` or the fixed
`dsh-tower <dsh-tower@localhost>` fallback, and then `tower_init`; existing files are never
staged or committed. `auto_git_init:false` always refuses without a prompt and
`auto_git_init:true` can only confirm an enabled policy, never override `init.autoGitInit:false`.
Declines, cancels and unanswered dialogs return `approval-declined` with zero side effects; a
same-turn repeat fails fast without re-opening the dialog and a later turn may ask again. No
`userQuestions` service (or a failing channel) fails closed with `approval-unavailable`. The
approved bootstrap writes an atomic mode-`0600` pending marker at
`<git-common-dir>/dsh-tower/init-authorization.json`: if `tower_init` fails afterwards the
repository and marker remain with no state, and a retry completes without prompting, folds the
record into optional top-level `state.authorization` (schema stays v5), then removes the marker.
The existing `tower/init` result/event and one init activity entry carry the authorization
summary; doctor adds no authorization check for legacy repositories. A broken `.git` is never
initialized over, and an existing Git HEAD that is unborn or an orphan branch is refused with
“make an initial commit first” without a prompt or automatic commit.
Spawned workers/reviewers are the one exception: they run in their mission worktree/sandbox and
must resolve to the same Git common dir as the parent, recorded on the roster row as
`expectedCommonDir`; a child resolving elsewhere is refused with `repo-invalid` before its tool
handler runs. `tower_mode` entering/taking over from a non-Git cwd is allowed with a notice to run
`tower_init` there, while repo-scoped tools stay exposed in that cwd and return actionable
`repo-invalid` refusals naming `tower_init`. `tower_reload` keeps its repository-optional escape
hatch (it may run without a repository to reload a broken profile).
## Tool sets

The default profile registers **18 tools**: `tower_init` (`op:"init"`/`"adopt"`), `tower_plan`,
`tower_spawn`, `tower_mission`, `tower_interrupt`, `tower_merge`, `tower_rebase`,
`tower_teardown`, `tower_send`, `tower_inbox`, `tower_finding`, `tower_inspect`
(six read-only views), `tower_complete`, `tower_review`, `tower_verify`, `tower_mode`,
`tower_recover` and `tower_wait`.
The build still exposes up to 23 tools when every optional row is on: the 18 default tools plus `tower_batch`
(`tower-batch`), `tower_import` (`tower-import`), `tower_resource` (`tower-leases`),
`tower_test` (`tower-tests`) and `tower_reload` (`tower-hmr`).

What each profile **advertises** is narrower than what ships. The tower session does not mount
`tower_complete`, `tower_review` or `tower_verify` — `tower_complete` is owned by worker/survey role
sessions, `tower_review` by reviewer role sessions, and `tower_verify` (#202, #252) by the mission's
owning worker and its assigned reviewer (#163 Phase 5). Calling one from a tower session anyway fails
with an actionable `not-authorized` hint naming the role entry (`tower_spawn({role:"worker"})` or
`tower_spawn({role:"reviewer"})`) instead of an unknown-tool error. The measured profile surfaces are
tower 15 tools / 36,184 B of input schema, worker 7 / 26,058 B, and reviewer 6 / 12,385 B;
`docs/reference/surface-budget.md` records the baseline and every change.

## Per-agent exposure masks (0.3.x, ADR 0016)

DSH 0.3.x registers a tool from its single argument and silently drops the second `{ when }`,
so ADR 0009's step-time ladder no longer hides anything there. Tower keeps the registration
unchanged and installs the same decision as one mask per live agent instead
([ADR 0016](../adr/0016-scoped-tool-exposure.md)):

- on `agent/created` — and once for every agent in `ctx.agents.list()` when the plugin installs —
  Tower calls `agent.ctx.tools.restrict({ deny })` and keeps the disposer; `agent/disposed` lifts it;
- `deny` is strict (ADR 0016 Q2): every registered tower tool name the preset's own allow-list
  (`PRESET_ALLOWS`, the #163 L0 contract), the agent's role (#163) and the exposure ladder (#164) do
  not admit, so a hidden tool is absent from the model's list and prompt;
- the preset modules install that same allow-list with `restrict({ allow })` when the host's
  restrictable namespace covers the preset's live tools (0.3.0-rc.1: the native tools were registered
  globally). `names()` and `names(ctx)` are unscoped reads, and 0.3.0 throws when an `allow` name is
  not a restrictable inherited tool. On 0.3.0-rc.2 the Web bundle mounts `dsh-tool-fs`,
  `dsh-tool-fs-search` and `dsh-tool-pwsh` inside each preset's own scope, so `read`, `write`, `edit`,
  `glob`, `grep` and `pwsh` are that scope's own registrations: they are offered to its child agents
  but excluded from `restrictable`, which only `restrict({ deny })` can mask. When a declared
  non-retired name is outside the restrictable namespace the preset inverts the mask instead —
  `restrict({ deny: offered ∪ known ∪ restrictable − intendedAllow })`. The offered namespace unions
  `getAll()`, `getAll(ctx)` and `getAll(scopeKey)`; `known` is `names(scopeKey).known`, which includes
  the preset scope's own registrations even under a PTC root (its `getAll()` lists only `run_code`),
  and `restrictable` is the inherited set `restrict({ allow })` would accept. `run_code` is never
  denied. Declared native tools stay visible while non-allowed tools (`tower_spawn`, `tower_merge`,
  and the rc.2 fs tools `apply_patch` and `read_image`, which no shipped preset declares) stay hidden.
  The retired `skill` name is offered by neither host and still drops;
- a preset-scope provider may register after the policy row (rc.2 starts preset rows concurrently;
  `dsh-tool-fs` defaults `applyPatch` to `edit` and registers `apply_patch` with `read`/`write`/`edit`,
  and registers `read_image` later through `ctx.inject(['attachments'])`). After installing the deny
  mask — and even when the first deny set is empty — the preset listens for the host's `tools/change`
  event on its ctx, recomputes the same union, and adds an additive `restrict({ deny: [new names] })`
  for names not already denied. The listener is owned by the preset plugin's lifecycle (through
  `ctx.on`, and tied with `ctx.effect` when present); the re-entrant event emitted by our own
  `restrict` call is a no-op, so one burst extends the mask at most once. A throw during the refresh
  is caught into the bounded failure ledger (the `tool-masks` row warns) and never disturbs the
  agent loop; this closes the rc.2 gap where undeclared late fs tools were inherited visible;
- dropped names go into a bounded ledger (8 entries) that the `tool-masks` doctor row prints, and the
  mask row's attempt ledger (20 entries) reports every derivation. The drop ledger records which
  dropped names the host actually offered: `tool-masks` stays a pass for retired unknowns such as
  `skill`, but warns — naming the preset and the offered names — if a live declared tool was dropped.
  A preset `restrict()` that throws, during the first install or a late `tools/change` refresh, is
  recorded in the bounded failure ledger (8 entries of at most 300 characters) and turns the doctor
  row into a warning naming the preset and reason;
- the masks are re-derived after every tower tool call (the same moment the phase memo resets) and
  on the next `agent/pre-step` after a mode toggle; a mid-step change can leave one step on the
  previous mask, which ADR 0016 accepts (Q1);
- the capability is detected, never version-checked
  (`typeof agent.ctx?.tools?.restrict === 'function'`), and every failure fails open: a missing API
  or a throwing `restrict` leaves that agent on the unconditional surface. No config key and no
  schema change.

The supported pin is `0.3.0-rc.4` (ADR 0016 Q5): on 0.3.x hosts the masks hide tools per agent. On
`0.2.2-rc.5` hosts the `{ when }` ladder remains the gate, the host registry cannot enumerate
names, and a mask installs only where the scoped `restrict` API is present and accepts the deny
list. The real 0.3.0-rc.4 mount smoke loads 18 of 18 tower tools, 3 skills, 4 presets, `/tower`, and 1 bundle row.

## Default-off subsystems

The five component rows below ship `disabled: true` in the bundled `cordis.patch.yml`. Closing a
row removes exactly its tools; `tower_inspect`'s `doctor` view lists each row with its tool and the enable step, and
reports it as "disabled by component <id>". To enable one, set its
`disabled` flag to `false` in `cordis.patch.yml` (or omit the flag) and restart DSH.

| Component row | Tool(s) | Enable |
|---|---|---|
| `tower-batch` | `tower_batch` | remove `disabled: true` from the `tower-batch` row and restart DSH |
| `tower-import` | `tower_import` | remove `disabled: true` from the `tower-import` row and restart DSH |
| `tower-leases` | `tower_resource` | remove `disabled: true` from the `tower-leases` row and restart DSH |
| `tower-tests` | `tower_test` | remove `disabled: true` from the `tower-tests` row and restart DSH |
| `tower-hmr` | `tower_reload` | remove `disabled: true` from the `tower-hmr` row and restart DSH |

The tools still exist and stay in the all-on 23; they are off, not deleted.

## Verification whitelist (#202, #252)

A reviewer preset has no shell, and a worker without the whitelist could only record its declared
discovery command, so a check could otherwise only restate prose. `tower_verify` gives the mission's
owning worker and its assigned reviewer four read-only things to run in the mission worktree —
never a command string, never a shell, and never an arbitrary argument list:

| `kind` | What runs | Arguments |
|---|---|---|
| `tests` | `node --test <files>` | `files`: 1–30 repository-relative `tests/*.test.mjs` paths; absolute paths, `..` segments, and shell text are rejected before anything executes |
| `tsc` | the worktree's own `typescript` with `--noEmit` | none |
| `shards` | `node --test` on one batch of the default 25-file `tests/*.test.mjs` plan | `batch`: 1-based batch number (default 1); it never runs the whole suite |
| `red` | #342: `node --test <one file>` twice — at the tip in the mission worktree, then in a clean detached temporary checkout of the mission base commit with the tip's copy of that file written over it | `files`: exactly one repository-relative `tests/*.test.mjs` path; no `batch`, no command, no shell. Both runs share the per-check `timeoutMs` deadline and cancellation; the temporary checkout is always removed |

```
tower_verify({missionId:"M7", checks:[
  {kind:"tests", files:["tests/verify.test.mjs"]},
  {kind:"red", files:["tests/regression.test.mjs"]},
  {kind:"tsc"},
], timeoutMs:120000})
```

Every check runs sequentially in the mission worktree and is recorded in `mission.testRuns` with its
own `runId` and source. The result row is `{check, kind, command, status, exitCode, durationMs,
summary, truncated, runId, by, role, tip}` (`by`, `role` and `tip` are present when recorded), and
the top-level result also carries `by` and `role`; `status` is `passed`, `failed`, `inconclusive`,
`timeout`, `error` or `unavailable`, and `not-red` for a red check whose test also passes at base. A
`red` check also carries `redProofId` (when a receipt was recorded) and `redProof` (the outcome and
both run results, recorded or not). A test-class check is `passed` only when the runner's own summary reports at least one
executed test. A check that exits `0` without executing a single test is `inconclusive` (#279), and a
check that exits `0` while printing no test-runner summary at all is `inconclusive` too (#320): the
count is unknown, not zero. Either way the receipt keeps `exitCode: 0` and the runner's last output
line, but `ok:false`, `inconclusive:true` and a `reason` say what happened, so a broken glob or test
selection cannot record a green receipt for a run that ran nothing. On an Electron host, `tests`, `shards` and `tsc` resolve a plain `node`/`node.exe` from
`PATH` (and the platform's common Node directories), never the Electron executable itself; only when
none is installed do they fall back to `process.execPath` with `ELECTRON_RUN_AS_NODE=1` (#320, #325),
and a plain Node host keeps `process.execPath`. A test-class receipt also carries the parsed per-test
points `tests: [{name, ok, directive?}]` and the runner's executed `count`; at most 100 points are
stored (`testsTotal`/`testsTruncated` beyond that, failures first when the parsed list exceeds the
window), and a failing run's `summary` names the failing tests as `<failed> failed: <names> (+N more)`
in a bounded line instead of trailing assertion punctuation (#325).
`timeoutMs` defaults to 120000, must be 5000–600000, and a timeout kills the whole process tree
before it records `status: "timeout"`, with a different guarantee per platform and a bounded 2 s
attempt either way:

- **Windows**: `taskkill /T` against the spawned orchestrator while its pid is still openable, and only
  a direct kill if taskkill cannot run, exits non-zero, or overruns the bound. `node --test` starts one
  child per test file, and killing the parent first would make taskkill exit 128 without enumerating
  anything, stranding them (F104/F105).
- **POSIX (Linux, macOS)**: the process table (`ps -A -o pid=,ppid=`) is read *before* anything is
  signalled, the transitive descendants of the orchestrator are collected from it, then the process
  group is killed (which reaches the orchestrator itself), then every collected descendant. The group
  kill alone is not enough: a descendant spawned with `detached: true` calls `setsid(2)` and lands in
  a new session and process group, so the group signal reports success while it keeps running (F107).
  A `ps` that cannot run, exits non-zero, prints an unparseable table, or overruns the bound degrades
  to the group kill plus a direct kill of the orchestrator.

A missing worktree `node_modules` makes `tsc` record `unavailable` with the
remedy: install dependencies, or spawn with `spawn.nodeModules: "link"` (M166). The tool is
read-only: it changes no mission status and writes nothing except the run receipts.

### Red-proof receipts (#342)

A red proof is the A/B claim that one named regression test fails at the mission base commit and
passes at the tip. `tower_verify({checks:[{kind:"red", files:["tests/regression.test.mjs"]}]})` runs
the test twice with the same plain-Node runner and the same timeout/cancellation discipline as
`tests`, never a command string and never a shell. The tip run happens in the mission worktree. The
base run happens in a fresh detached temporary `git worktree` created at the mission's recorded base
commit — `worktree.baseCommit`, the commit provisioning forked from (it falls back to
`mission.baseCommit` and is never advanced by a rebase) — with the tip's copy of the named test file
written over it, so the base does not need to contain the file. The temporary checkout gets
best-effort `node_modules` visibility: the recorded `worktree.nodeModulesLink` target, or the
repository root's `node_modules` when that is absent. A missing optional dependency then shows up
as a load failure at base, which is inconclusive, never red. Both child runs and every git step
share one per-check `timeoutMs` deadline (default 120000, 5000–600000) and cancellation signal; a
timeout kills the process tree as it does for the other kinds. A small slice of that same deadline
(`min(5000 ms, timeoutMs/5)`) is reserved for cleanup, so the runs and their cleanup together
never outlive the configured `timeoutMs`; the tip run is told the budget it actually received.
Cleanup in `finally` removes the dependency link, the temporary worktree and its directory and
prunes stale metadata; the mission worktree is only read by the tip run and is never modified or
cleaned.

The red condition is exact. It is **red** only when the tip run is `passed` (exit 0, at least one
executed test reported by the runner, no failing parsed point) **and** the base run exited non-zero
with at least one named failing test point parsed from the runner's output. The synthetic
file-level point Node prints when the whole file crashes while loading is not a failing test, so a
load/import crash without a named failing test is `inconclusive`, never red. A test that also
passes at base (base exit 0) is reported as `not-red`: `status:"not-red"`, `ok:false`, and no
receipt is stored. A tip that is not green ends the check as `failed`, `inconclusive`, `timeout` or `error` accordingly (with `redProof.outcome` `tip-failed`, `inconclusive` or the run status); only the `red` outcome records a receipt, and only a verified proof makes the check `passed`. Both runs are always
returned in the tool output as `check.redProof = {outcome, recorded, test, baseCommit, tipCommit,
baseResult:{exitCode, status, summary, failed}, tipResult:{exitCode, status, passed, count?, summary},
reason?, receipt?}`; `baseResult.failed` lists the bounded failing test names and the summary is a
single clipped line, never the TAP stream.

Only a red outcome is stored, on the mission as `mission.redProofs` (bounded to 50 entries, oldest
dropped first; the state schema stays v5 and older states without the optional array stay valid).
The receipt is `{id:"red-N", missionId, test, baseCommit, tipCommit, baseResult:{exitCode, summary,
failed:[names]}, tipResult:{exitCode, passed, count?}, at, by, role, agentId?}`, with a stable
per-mission id returned as `redProofId`. The tip-side run is also recorded as an ordinary
`testRuns` receipt with `kind:"red"`, its `runId`, the same `by`/`role`/`agentId` source and the
worktree `commit`/`tip`; a `not-red` or `inconclusive` attempt is `ok:false` there and can be
cited only as the failed attempt it is. An attribution source (`by` and `role`) is required.

A receipt is verified only while all of its bindings hold: `missionId` is this mission, its
source is admissible by the same owning-worker/assigned-reviewer rule as other receipts, it has
the red shape, `baseCommit` equals the mission base commit, and `tipCommit` equals the mission's
current branch tip. Any other state is inadmissible: `stale` (the tip moved past `tipCommit`),
`foreign` (another mission's receipt), `base-mismatch`, `inadmissible` (source), `not-red` or
`malformed` (tampered/non-red record), and `unknown` for a cited id the mission does not record.
A stale receipt never becomes verified again; re-run the proof at the new tip.

The evidence is citable, not free text. `tower_complete` checks accept `{name, runId, redProofId?}` and
`normalizeChecks` refuses a `runId` that is not in the mission's `testRuns`; `tower_complete`
additionally refuses a `redProofId` that is not a recorded red-proof receipt of this mission: an
unknown id, a foreign-mission id (naming the owning mission), or a receipt whose shape, source or
base is inadmissible is rejected with `invalid-argument` before any state write. A stale-tip id is
accepted as a citation and warned about, never silently verified. a reviewer can cite the
same id in its `tower_review` checks (for example `checks: ["run-3"]`), because a review check is a
string list. Only the mission's owning worker and its assigned reviewer may call `tower_verify`; an
unrelated worker or reviewer is refused by the mission-participation guard, the tower profile does
not mount the tool, and a survey has no worktree. A worker still uses `tower_test` for its declared
discovery.

Each `tower_verify` receipt records `by` (the actor's roster name), `role` (`worker` or `reviewer`),
`agentId`, and the same full worktree HEAD sha in both `commit` and `tip`; `tower_test` discovery
receipts keep their existing shape without source fields, and pre-#252 receipts without a source
stay admissible. Preflight resolves a cited receipt against the mission tip: a passing receipt at
the tip from the owning worker or the assigned reviewer suffices, and the check row names the source
(`passed at <sha> (worker receipt by <name>)` or `(reviewer receipt by <name>)`, with `by` and `role`
also on the row). A receipt recorded at another tip is `stale` (`no recorded run at <tip>`) even when
it passed or belongs to the reviewer; a receipt for another mission, from a worker other than the
owner, from any other role, or with an incomplete source is `inadmissible` and never passes. An
outside `record_check` run and a legacy receipt without a source keep the `passed at <sha>`,
`failed at <sha>`, `no recorded run` and `no recorded run at <tip>` resolutions. Each
`checks-unverified` warning names the source when it has one and points at `record_check`,
`tower_verify` or `tower_test`; the warning stays advisory and never blocks a merge.

### Red-proof warnings: claim versus receipt (#342)

Every completion-check resolution row carries an optional `redProof` dimension when the check
claims red or cites a receipt: `{state, code, warning, receiptId?, test?, baseCommit?, tipCommit?,
reason?}`. A check claiming red *and* citing a verified receipt at the current tip has
`state:"verified"` and **no warning**; if it has no other run evidence it resolves as `passed` with
`resolution:"verified red proof <id>: <test> fails at base <base12> and passes at <tip>"`. A
citation is checked even without claim wording. Two advisory warning codes — never blocker codes
and never in `blockers[]` — carry the rest:

- `red-proof-unverified` (`state:"claimed-unverified"`): the check's `name`, `command` or
  `evidence` matches the pinned claim phrases — `red proof`/`red-proof`/`redproof`,
  `fails at base`/`fails at the base commit`/`fails on base` (and `failing` variants),
  `fails without the fix`/`change`/`patch`, `red at base`, `red -> green`/`red to green`/`red→green` —
  and no `redProofId` is cited. The warning names the check, quotes the claim and points at
  `tower_verify {kind:"red"}` and the returned `redProofId`.
- `red-proof-inadmissible` (`state:"stale"`, `"unknown"`, `"foreign"`, `"base-mismatch"`,
  `"not-red"`, `"malformed"` or `"inadmissible"`): the cited `redProofId` is not recorded on this
  mission or its receipt is not admissible. The warning names the check and receipt id and gives
  the reason, including the recorded and current tips for a stale receipt, plus the re-run remedy.

`tower_complete` returns the same warnings in its reply's `warnings[]` array resolved against the
completion branch tip (including `checks-unverified` and the red-proof codes);
`tower_inspect({view:"preflight"})` re-resolves every declared check against `branchTip` and
replaces those unbound warnings with the tip-bound rows, so a moved tip brings the warning back.
Preflight and completion both expose the state on `checks[].redProof`, making claimed-unverified
red proof distinguishable from a verified receipt. Like `checks-unverified`, red-proof warnings
never block a merge.

`tower_mission` uses `id` (alias `missionId`); every other mission-scoped tool uses `missionId`
(alias `id`). Other input aliases: `task_done`/`taskDone`, `task_drop`/`taskDrop`,
`task_drop_reason`/`taskDropReason`, `clear_blockers`/`clearBlockers`,
`include_read`/`includeRead`, `dry_run`/`dryRun`, `timeoutMs`/`timeout_ms`,
`mission_id`/`missionId` on `tower_finding`, `agent_id`/`agentId` on
interrupt, `include_gate`/`includeGate`, `include_archived`/`includeArchived` on the `inspect`
status view, and `retire_missing`/`retireMissing` and `retireUnreadable`/`retire_unreadable`
on `tower_init({op:"adopt"})`. Aliases are
accepted by the server but are no longer advertised in the tool schemas (#163 Phase 2), so they
cost no bytes on every request.
Outputs use canonical camelCase names.

Every successful result of a tool registered through the standard path (`define()`) and called by
a child (a worker, reviewer or survey session) also carries an optional `inbox` note while that
caller has unread mail (the mode command is registered directly and is not wrapped):
`{unread, latest: [{from, subject, at, broadcast}]}`. It is read-only — only `tower_inbox` consumes
mail — lists at most three entries, each subject truncated to 60 characters, never a body, marks a
message addressed to `all` with `broadcast: true`, and is skipped on `tower_inbox` itself, absent
from every tower call, and never attached to a refused call. See
[ADR 0015](../adr/0015-child-inbox-note.md).

## Base consistency check

`tower_plan` and `tower_spawn` refuse to run when the checkout is not the recorded base. Before any
state write or agent start, they compare the live HEAD with `state.base`; a different branch (or a
detached HEAD) throws `[tower:base-mismatch]`, naming both sides and the two remedies: check out the
recorded base, or, when that checkout is the intended base and no mission is in flight, run
`tower_init({base:"<branch>", reanchor:true})`. A refused call writes no state, so a plan on the
wrong branch can no longer succeed only to strand its missions at merge time (#215). `tower_inspect`
`status` shows `base` and `head` side by side and adds `baseWarning` when they differ; `headDetached`
marks a detached checkout. `tower_init({reanchor:true})` still refuses while a non-terminal mission
exists and now lists the blocking mission ids.

## One stance per repository

Tower mode and a Ralph loop (`@deepseek-ai/dsh-tool-ralph`, the community `dsh-ralph`, or any other
implementation of the same stance) are mutually exclusive per repository: the loop's `/ralph` command
is shadowed while Tower mode is active (commands are not tools, so the command-owner table covers
them), its tool names are denied by #161's owner-derived `mode.denyTools` default — that list applies
in full to a session in Tower mode, while a session blocked only by another session's workspace lock
keeps its session-local tools (see [Workspace lock](#workspace-lock)) — entering Tower mode
with a live loop either stops and records it or refuses the entry (`mode.ralphPolicy`, default
`stop`), and round agents are refused while the repository is under Tower mode — which is why a
renamed entry point cannot restart a loop under a live tower. `tower_inspect({ view: "doctor" })`
reports a live loop as an environment fact.
A Ralph loop *inside* a Tower worker is not a conflict: the worker owns one mission in its isolated
worktree and reports through `tower_complete`. See
[ADR 0010](../adr/0010-tower-ralph-mutual-exclusion.md).

## Worker context, bounded Tower summary, checkpoints and idempotent attempts (#264, ADR 0019)

`tower_spawn` accepts three optional additive fields; omitting them keeps the historical
`fresh` spawn unchanged:

- `context: "fresh"` (default) starts a brand-new managed child in the mission worktree.
  `context: "worker:<roster-name>"` names a **stopped** Tower-owned roster row of the same
  mission with role `worker` on a branch-worktree, build-shaped mission (build or artifact);
  reviewer, survey, foreign-mission, running/active/reserved, retired/superseded and unknown targets
  are refused with `invalid-argument`/`invalid-transition` before any write (a retired row's old
  child is never woken; name the mission's current owner worker row or use fresh).
  `context: "tower"` starts a **new** worker with a bounded Tower-authored summary supplied in
  `instructions` (see "Tower-authored summary" below); it is never silently treated as fresh and
  never forks or reads a transcript. Only a worker on a branch-worktree, build-shaped mission
  (build or artifact) may use either `worker:<name>` or `tower`; a reviewer, survey, other role or
  shape is refused with `invalid-argument` before any write. `op:"takeover"` cannot be combined
  with worker context or `context:"tower"`.
- `environment: "auto" | "reuse" | "recreate"` (default `auto`) is valid only with
  `context:"worker:<name>"`. `auto` resumes in place when the recorded environment proves valid
  and otherwise recreates from a checkpoint; `reuse` resumes only in place and refuses an
  invalid environment with no fallback and no writes; `recreate` never wakes the old child and
  always starts a fresh worker in a new branch/worktree at a checkpoint. An explicit
  `environment` with `context:"fresh"` or `context:"tower"` is refused with `invalid-argument`
  without writes (`tower` always starts a new worker and never reuses a child environment).
- `attemptId` is an optional caller-supplied idempotency token: 1-120 characters from
  `[A-Za-z0-9._:-]`, starting alphanumeric. It is stored on the attempt as `requestId`, distinct
  from Tower's generated `attempt-<uuid>` `attemptId`. The first durable attempt write consumes
  it; one token can start/activate at most one worker across all missions and roster names.
  A retry with the same token is refused deterministically with `invalid-transition`
  (`details.reason:"duplicate-attempt-token"`, `details.existing`, `details.attemptId`, and a
  remedy to retry without `attemptId` or with a new token); a token presented for a different
  mission/target is refused the same way with `details.mismatch`. No second activation or
  `sendMessage` is performed. Calls refused before the first attempt write (validation errors
  and pre-write environment/stop refusals) consume nothing because the token is checked before
  the claim/environment work and written atomically under the state lock. The spent token is
  mirrored into a durable additive `state.attemptTokens` index
  (`{requestId, attemptId, missionId, rosterName, environment, context, agentId, state}`),
  written in the same lock as the attempt and refreshed as the attempt attaches its child and
  ends. The ordinary `state.attempts` ledger still prunes the oldest ended attempts beyond its
  500-record cap, but `attemptTokens` is intentionally **never pruned**: after the owning attempt
  row leaves `state.attempts`, fresh/reuse/recreate calls still check the same durable index
  under the state lock and refuse the old token as `duplicate-attempt-token` with the same
  `details.attemptId`/`details.existing` and remedy. The index is additive on schema v5 and
  validated by state semantics (valid token syntax, unique requestId/attemptId, non-empty
  mission/roster, known environment/state).

**Tower-authored summary (`context:"tower"`, Phase 2).** `instructions` is the one existing input
and the only source of the bounded summary; there is no second summary field and no
transcript/fork API is called. With `context:"tower"` it is required, must be non-blank and is
limited to **8,000 Unicode characters** (code points; `summaryChars` reports that same count). A
missing, non-string, blank/whitespace-only or oversized summary is refused with
`invalid-argument` before any precheck, reservation, attempt or write, naming the measured length
and the 8,000 limit (`details {reason:"tower-summary-missing"|"tower-summary-invalid"|
"tower-summary-blank"|"tower-summary-too-long", field:"instructions", length, max:8000}`) with a
`nextAction`. Reviewer/survey roles and shapes, `op:"takeover"` and explicit `environment` are
also refused before any write. A refused call changes no state revision, roster row, attempt,
owner generation or child activation. A valid call takes the ordinary fresh cold-start path only:
it provisions a new checkout and calls `subagents.startActivation` once under the `worker` preset
with the usual worker protocol; it never calls `subagents.sendMessage`/wake, never resumes,
reuses or attaches to an old child and never reads a Tower or worker session log. The briefing
keeps the repo, mission, worktree and Rules sections and adds one dedicated **Tower-authored
context summary** section whose header says it is a bounded summary written by the Tower, is
**not an old transcript** and is not a forked or inherited session; the summary text is
`instructions` verbatim. It is not repeated as `Extra tower instructions` (that block remains
only for `fresh` and `worker:<name>`). Nothing omitted from the summary reaches the worker: a
decision present only in the Tower conversation is absent from the briefing. The `fresh` default
and `worker:<name>` briefing bytes and semantics are unchanged. The spawn result, roster row and
attempt record `context:"tower"`, `environment:"fresh"`, `summarySource:"tower"` and
`summaryChars:<N>` (the summary text itself is never persisted); the durable attempt-token row
and the spawn activity lines carry the same source and length. `attemptId` follows the same
idempotency rule: the first durable attempt write consumes the token and a retry with the same
token (even with the same summary) is refused as `duplicate-attempt-token` without a second
activation or `sendMessage`; refused pre-write calls consume nothing. The state schema remains
v5; `summarySource` and `summaryChars` are additive optional attempt, roster and token-index
provenance validated by state semantics (`summarySource:"tower"` only with `context:"tower"`,
`summaryChars` an integer of 1-8,000).

**Live host limits (installed DSH 0.3.0-rc.4, M302 evidence).** Stock managed
`subagents.startActivation` always creates a fresh independent child and has no
fork/resume/source/cwd option; a stopped `tower-worker` child is not forkable through stock
managed APIs. The only in-place (warm) resume path is the existing message-driven
`subagents.sendMessage(exec.agent, target.agentId, [briefing], {signal})` path, used for exactly
one call only to the named stopped child after the predicate below proves its checkout; it
cold-resumes the same session with its saved preset/cwd. No private host API or raw
`ctx.agents.resume` is used. In-place resume returns on delivery with `resumed:true`,
`messageId`, `environment:"reused"` and an activation without a completion result (`wait:true`
reports `waitUnsupported:true`); later completion/watchdog, interrupt or death writers close the
new attempt/turn. `tower_spawn` never claims true transcript cloning: an in-place resume sees its
own prior transcript, while a recreated worker gets fresh context plus the bounded checkpoint
briefing and **no transcript copy**.

**Reuse predicate (all must hold for in-place reuse).** The target row is a stopped roster row
of this mission, role worker, with the recorded `agentId`; the catalog observation is
authoritative (at least one descendant) and reports the child not running (a missing row is
absence of evidence, not a stop); no earlier attempt for that row is still open; the mission
records a worktree whose path exists as a real directory (not a symlink/junction), is a
registered worktree of this repository (same git common dir) and passes Tower's ownership check
(recorded realpath, attached recorded branch, not detached); the roster `cwd` and `branch`
match the recorded mission worktree; the recorded parent session matches the live Tower
session; HEAD is a full commit descended from the prior attempt's recorded tip
(`lastTip ?? startTip`), and the recorded tip is retrievable. Dirty and untracked files are
allowed and preserved in place. If stop state is unverified (catalog unreadable/empty/unknown,
or a still-open prior attempt) the call fails closed without waking.

**In-place resume.** Tower claims the attempt and a short-lived `resumeClaim` under the state
lock, sends exactly one guarded `sendMessage` with a bounded checkpoint briefing, then confirms
in one state write: the same row/agentId becomes `active` again with a fresh `spawnedAt`,
`generation`, `environment:"reused"`, `context`, `checkpointId`, `resumeOf`, and an open `wake`
turn prompted by the message id. The prior outcome facts are preserved as `previousOutcome`,
`previousState`, `previousAttemptId` and related fields; the prior attempt stays ended. A new
attempt record carries `environment:"reused"`, `context`, `requestId`, `checkpointId`,
`resumeOf`, `priorCause`, `priorResumable`, `startTip` and `lastTip`. If `sendMessage` throws or
the message is otherwise undelivered, Tower clears the claim, marks the row `failed` (never
active) and closes the new attempt with the classified cause, `resumable` and `remedy`; the
caller gets `invalid-transition` (`agent-not-resumable` when the host reports it not resumable)
with `details {reason, resumable, remedy}`. Recovery is one explicit call with a new token.

**Recreation from a checkpoint.** When the environment is invalid/missing/foreign/stale and the
policy is `auto` (or always for `recreate`), the old child is never woken. Tower selects the
newest checkpoint whose `tip` is a retrievable full commit and an ancestor of (or equal to) the
prior attempt's recorded tip (`lastTip ?? startTip`). A checkpoint with a missing tip, non-commit
or non-ancestor sha is skipped; if none is valid the call refuses with `invalid-transition`
(`details.reason:"no-valid-checkpoint"`, `resumable:false`) and a remedy to record a checkpoint
or use `context:"fresh"` — it never silently falls back to fresh. Otherwise Tower retires the old
roster row (`retired`, `outcome:"replaced by <new name>"`, `previousOutcome` preserved), creates
a **new** branch and worktree (`<mission branch>-r2`, `-r3`, … under the worktree root, never
overwriting or adopting the old checkout/branch) at the checkpoint tip, activates one fresh
worker under the next free default name (`<target>-2`, …) unless the caller supplied an unused
`name`, and records `environment:"recreated"`, `checkpointId`, `resumeOf`, `priorCause`,
`priorResumable` and the new `worktree` on the attempt/roster row. The checkpoint briefing is
appended to the regular worker briefing and bounded to 6000 characters: it names the checkpoint
id/sequence/tip, compact task snapshot counts, open tasks (up to 20, text clipped), last worker
report/residue excerpt (≤1200 chars) and bounded `git diff --stat` (≤1200 chars), and states
honestly that no transcript was copied and uncommitted changes are absent from the new checkout.
Recreation is checkpoint-guided fresh context, not native transcript inheritance.

**Checkpoints (`mission.checkpoints`, schema v5 additive).** Each entry is
`{id, seq, at, tip, tasks, note, source, attemptId?, rosterName?}`: `id` is
`ckpt-<missionId>-<seq>` (monotonic, never reused), `at` epoch ms, `tip` a retrievable full
40-hex commit, `tasks` the compact snapshot `[{text, status}]`, `note` at most 500 characters,
`source` `explicit` or `task_done`, and provenance naming the mission's **worker** attempt/roster
row at capture: the current worker roster owner (`mission.owner` matching a worker row, else the
newest non-retired worker row) and the newest attempt for that row. Reviewer attempts are never
chosen even when they are the newest started attempts on the mission; if no worker attempt exists
(e.g. a mission never spawned, or a checkpoint recorded directly by the tower without a worker
row) provenance is omitted and no `lastTip` moves. A mission keeps at most **24** entries and
**32,768 UTF-8 bytes** of serialized checkpoints; oldest entries are pruned first. A snapshot
keeps at most **40** tasks, texts clipped to **160** characters. `mission.checkpointSeq` records
the last allocated sequence and the worker attempt's `lastTip` advances to the checkpoint tip
when the tip descends from that attempt's previously recorded tip (`lastTip ?? startTip`). The
advance is a compare-and-swap inside the state lock: the lock-free preparation returns the
recorded tip its ancestry proof saw (`expectedTip`), and the locked write advances only when the
same worker attempt's current recorded tip still equals that value. A late older capture after a
newer advance is still appended as a checkpoint but never rewinds `lastTip`; valid-candidate
selection also prefers the most advanced valid ancestor tip over a higher-seq late older-tip
capture. Surveys carry no checkpoints. Explicit capture is `tower_mission({id,
checkpoint:{note?}})` — a tower-only, single-mission action (`not-authorized` for workers/
reviewers; rejected on the bulk form) that records the current mission branch tip and task
snapshot under the state lock and refuses cleanly when no valid branch/commit tip exists or the
shape is wrong. Automatic capture happens on `task_done` (single and atomic bulk forms, one
coherent snapshot per marking): the branch tip is read lock-free once per mission, then the
checkpoint is written in the same state revision as the task edit with note `task done: <text>`;
a `task_done` with no valid branch/commit tip still succeeds, records no bogus sha, and writes a
`checkpoint skipped after task_done: …` activity row. `tower_inspect` shows checkpoints in
`missionId` status detail as `detail.mission.checkpoints` and `detail.checkpoints` (bounded list,
oldest first), never on dashboard mission rows; attempt projections include `requestId`,
`environment`, `context`, `checkpointId`, `resumeOf`, `priorCause`, `priorResumable`, `startTip`,
`lastTip` and `tip`; agent-scoped roster/status rows expose `environment`, `context`,
`checkpointId`, `resumeOf`, `lastAttemptId` and previous-outcome facts.

## Roles

Roster roles are resolved from `exec.agent` + the roster. Mission-scoped tools (`tower_interrupt`,
`tower_init`, `tower_plan`, `tower_spawn`, `tower_merge`, `tower_rebase`, `tower_teardown`) are
**tower only**, as are `tower_init({op:"adopt"})` and the `tower_mode` write actions. `tower_reload`
is tower-only and is the one tool registered as repository-optional in `host/tool-profiles.js`: it
may run without a repository to reload a broken profile; under #274 the no-repository escape hatch
stays available; the tool takes no repository argument, and a supplied `repoRoot` is refused as an
undeclared key with the 3.0.0 migration message (#277). The row is still gated by the `tower-hmr`
component row. `tower_batch` create/close/abandon,
`tower_resource` acquire/release, `tower_import` and review-exemption planning are tower-only; the
`tower_import` read-only `status` action is open to roster roles. A worker may call `tower_mission`
only for `task_done`/`task_drop`/`task_start`/`task_stop`/`blocker`/`note` and one pending widen request
(`request:{scope,reason,allowMissingScope?}`); status changes, scope edits and widening, `deferred`,
`clear_blockers`, `resolveWiden` and `completed` are tower-only (completion must go through
`tower_complete`). A roster reviewer may read findings but not mutate them; it may attach one pending
`request` to its `tower_review` verdict. Only the tower resolves any request, with `tower_mission({resolveWiden})`. Violations throw `[tower:not-authorized]` or
`[tower:invalid-transition]`.

## Tools

| Tool | Parameters | Purpose / notes |
|---|---|---|
| `tower_init` | `op?` (`init` default / `adopt`), `base?`, `auto_git_init?`, `snapshot_dirty?`, `reanchor?`, `retire_missing?`, `retireUnreadable?` (alias `retire_unreadable`), `confirm?` | `op:"init"` creates `<git-common-dir>/dsh-tower/state.json`. It takes no repository argument and initializes only the session cwd; since 3.0.0 a call carrying `repoRoot` is refused as an undeclared key with a 3.0.0 migration message (#277), even when the value equals cwd. A non-Git cwd may be initialized only at that exact cwd when `init.autoGitInit` is enabled: the host first asks the human through `userQuestions` (canonical cwd, existing-file count, untracked/mission-worktree warning, exact `git init` + one empty initial commit + `tower_init` steps; options `Initialize anyway`/`initialize` and `Cancel`/`cancel`) before any lock or `git init`; only an `initialize` answer runs plain `git init` (respecting `init.defaultBranch`) plus one empty initial commit (configured `user.name`/`user.email` or `dsh-tower <dsh-tower@localhost>`), while `auto_git_init:false` always refuses without a prompt and `auto_git_init:true` can only confirm the enabled policy. Declines/cancels/no answer return `approval-declined` with zero side effects and same-turn fail-fast; a later turn may ask again; a missing `userQuestions` service is `approval-unavailable`. The approved bootstrap writes an atomic mode-`0600` marker at `<git-common-dir>/dsh-tower/init-authorization.json`; a failed `tower_init` keeps the repo and marker, and a retry folds it into optional `state.authorization` (schema stays v5) without re-prompting, then removes the marker. The existing `tower/init` result/event and one init activity line record the authorization summary; doctor adds no legacy authorization check. A broken `.git` is refused and never handed to `git init`, and an existing Git root with an unborn or orphan HEAD is refused with “make an initial commit first” without a prompt or automatic commit. `snapshot_dirty` records a dangling snapshot commit of uncommitted tracked changes used as the mission baseline; `reanchor` changes base only when no non-terminal mission exists (the refusal lists the blocking mission ids). `op:"adopt"` reconciles the roster with the durable catalog: provably gone agents are retired (default) or marked `missing` (`retire_missing:false`). `op:"adopt"` also returns `missions[]`, a read-only worktree residue report for every non-terminal mission with a recorded worktree: `{id, status, branch, tip, lastCommit:{sha, at}, worktreePath, dirty:{files, paths, sample}, lastActivityAt, class, suggestedAction}`; `class` is `dirty`, `clean`, `unmerged`, `missing`, `external` or `unknown`, and `suggestedAction` names the next step (`none` for a clean checkout). It never changes `retire_missing` semantics. The adopt read is bounded: each distinct parent catalog read races a per-parent deadline (20000 ms, the observation default) and a parent that does not answer in time is reported as `unavailable: observe-timeout` in `parentStatus`, with `parentAuthoritative[parent]` false and only the observed rows in `activity` — a timed-out catalog is never treated as empty. The reply carries `counters {parents, deadlineMs, timedOut, unreadable, cancelled, empty, authoritative}` and two activity lines, `adopt: catalog` and `adopt: worktrees`. A parent that cannot be read leaves its rows `unjudged`; the supported way out is the operator action `retireUnreadable:true` (or one roster name) together with `confirm:"RETIRE_UNREADABLE_CATALOG"`: it retires only rows whose parent catalog could not be read in that same call, writes `outcome`/`outcomeAt` and `retiredBy:"tower"` on each row plus one activity line naming the parent and the failure, and refuses a missing or wrong `confirm`, a retired row, and any row whose catalog answered (an authoritative answer proves the row alive, so that is not an unreadable-catalog retirement). Tower-only for both ops. |
| `tower_plan` | `missions[]` (`title` — printable Unicode, NFC-normalized, ≤120 characters, `scope[]`, `tasks[]?`, `deps[]?`, `kind?` — `build`/`survey`/`artifact`, `artifacts[]?` ≤20, `context?`, `references[]?` ≤20, `reviewPolicy?`, `reviewExemptionReason?`, `allowMissingScope?`, `key?`), `dry_run?` | Create missions `M1..`; overlapping build scopes auto-add a dependency; rejects unknown deps and cycles. `dry_run:true` runs every validation without writing state, creating a mission or bumping the revision: it returns `{dry_run, ok, revision, missions:[{index, key?, wouldBeId, title, kind, scope, deps, overlaps}], problems}` where `wouldBeId` is the id the mission would receive, `deps` are resolved to ids, `overlaps` names the planned or open missions whose scopes overlap, and `problems` is the complete list (`kind` `scope`/`mission`/`key`/`deps`/`cycle`/`component`) instead of the first failure. A real plan that fails reports that same complete set in `details.problems`. A per-mission `key` is a plan-local handle for `deps` in the same call (trimmed, ≤64 characters, not `M<n>`-shaped, unique, never persisted); a dependency may name an existing mission id, a key, or a would-be id, and cycles are still rejected before anything is created. It first checks the checkout: when HEAD is not `state.base`, planning refuses with `[tower:base-mismatch]` (naming both sides and the remedies) and writes no state. Mission ids stay ASCII (`M1`, `M2`); invisible characters and over-long titles are rejected with `invalid-argument`. `kind:"artifact"` declares concrete deliverable paths in `artifacts[]` (no globs, each inside the scope); they must be committed at the tip before completion and the merge then waits for a human acceptance of that tip. `reviewPolicy:"none"` requires a non-empty reason; when the review gate is on, preflight also requires `gates.allowReviewExemption`. `scope` is a list of file globs relative to the repository root; a directory-shaped entry (`docs/guide/`, or a bare `docs/guide` that exists at plan time) is stored as the explicit subtree glob `docs/guide/**` — see [Mission scopes](#mission-scopes). Every entry is checked against `git ls-files` at plan time: an entry that names a tracked directory but matches nothing in it is rejected with `invalid-argument`, naming the nearest existing prefix and up to five tracked candidates. Pass `allowMissingScope:true` on that mission to accept paths the mission will create; the acceptance is recorded as one `scope.unverified` activity entry and the stored scope is unchanged. Planning a `**` mission while other build work is planned or active also returns a non-blocking `broad-scope` warning (see [Planned edits, deferral and pauses](#planned-edits-deferral-and-pauses)) naming the missions it would fence. |
| `tower_mission` | `id` (alias `missionId`) or `missions[]` (each `{id, ...same fields}`) / `ids[]` shorthand, `atomic?`, `status?`, `task_done?`, `task_drop?`+`task_drop_reason?`, `task_add?`, `task_start?`, `task_stop?`, `blocker?`, `clear_blockers?`, `note?`, `scope?` (full list or additive `{add, remove}`), `allowMissingScope?`, `widen?`, `request?`, `resolveWiden?`, `deferred?`, `pause_cause?`, `authorization?`, `record_check?`, `fold_notes?`, `checkpoint?` (`{note?}`, tower-only single form), `accept?`, `accept_note?`, `full?` | Update one mission (`id`) or many (`missions`, or `ids` for lifecycle-only fields). Worker-safe fields are task/blocker/note; `merged` cannot be set here. `task_add` appends 1–20 non-empty strings (≤200 characters each) at the task-list tail as `open` tasks without reordering existing indexes; it is allowed on planned, active, paused, and blocked missions, and refused with `invalid-transition` (no state change) on completed, merged, or abandoned ones. Appended `open` tasks therefore keep `tower_complete` closed until they are done or dropped. `task_start` starts the first task containing the text (`open` → `in_progress`); at most one task per mission is in progress, so a second start is refused with `invalid-argument`, names the running task and the two ways out (`task_done` or `task_stop`), and a `done`/`dropped` match names the status it found. `task_stop` returns the in-progress task to `open` and refuses when nothing is running or the text names another task. `task_done` finishes the in-progress task. `in_progress` is persisted in `state.json` (schema v5, no migration) and is a task status, never a mission lifecycle status; pausing or abandoning a mission returns its in-progress task to `open` in the same state write. `blocked` is derived from an open blocker (record `blocker`, never `status:"blocked"`); `clear_blockers` resumes it to `active`. A paused mission records `pause_cause` (user/failure/resource/dependency); a planned mission can be paused only with an explicit cause, and `status:"planned"` returns a paused mission to planning (the cause is cleared, no authorization) while resuming to `active` honors `mode.requireResumeAuthorization`. `scope` edits a planned mission's fence (which stays planned) and widens an active or completed one (which starts), following the same tracked-file presence rule and directory expansion as planning. `allowMissingScope:true` with `scope` accepts entries that match no tracked file yet (paths the mission will create) for a plan, a planned edit, or a widening; the acceptance is recorded as one `scope.unverified` activity entry and the flag is not stored on the mission. `deferred` steps a planned or active mission that owns paths (build or artifact) out of the widen overlap ordering: while true, another mission's edit or widening may overlap it, and `false` rejoins. The flag affects ordering decisions only while the mission is planned or active. `widen` (single form only) decides in one call how a widening treats its conflicting neighbours: `mode:"refuse"` (default) names every conflict with its status and kind and changes nothing, `mode:"defer-conflicts"` defers the conflicting planned neighbours in the same call, `restoreDeferrals:true` clears exactly the flags this receiver recorded, and `keepStatus:true` leaves a completed mission completed with `scopeGeneration+1` so a reviewer can spawn at once. See [Widen modes](#widen-modes-one-call-instead-of-manual-choreography-219). Worker-only `request:{scope,reason,allowMissingScope?}` records one pending widen request (`wreq-<mission>-<n>`) in the mission's bounded `widenRequests` history (at most 50, pruning only resolved records) without changing scope, scopeGeneration, status, deferred or owner: one revision adds the record, one `mission` activity row and a notification in the tower inbox. `scope` also accepts the additive `{add, remove}` shape, preserving unlisted paths; `resolveWiden:{requestId,approve,mode?,status?,dryRun?}` is the tower-only atomic decision (idempotent on the same decision, validated tracked paths, one state revision, no leftover neighbour deferral, `dryRun` previews without writing). See [Widen requests and atomic resolveWiden](#widen-requests-and-atomic-resolvewiden-251). `fold_notes:true` (tower only, single form only) is the audit action for the review note channel: it marks this mission's own open review notes `folded` and appends one `done` historical task per note (`folded review note N3.2: …`), so a release sweep can cite them as completion evidence. It is one revision bump with one activity entry, never reopens or blocks the mission, and refuses a note whose review row names another mission. See [Blocking finding, review note, filed finding](#blocking-finding-review-note-filed-finding). `record_check:{ name, ok, commit?, detail? }` (single form only) records a run performed outside Tower — a hand gate, a CI job — against a check the completion report already declared. It appends `{name, ok, commit, recordedAt}` (plus `detail`) to the mission's `checkRuns` (at most 50) and bumps the revision once. `name` must be one of the mission's declared checks (`completionReport.checks`); an undeclared name is refused with `invalid-argument` naming the declared checks, and the field cannot be combined with other updates in one call. `commit` defaults to the mission branch tip and must otherwise be a full 40-character lowercase sha. Preflight compares the recorded commit with the branch tip on every read: a run at the tip resolves the check as `passed at <sha>` or `failed at <sha>`; a run left behind by a rebase reads `no recorded run at <tip>` (the old sha stays visible) and warns again. `accept:true` records the human acceptance of an artifact mission's committed tip: the tool asks the human through the DSH approval channel, stamps the current branch tip, and refuses with `approval-unavailable` when the channel is missing — no argument can make an acceptance agent-made (a worker call is refused with `acceptance-human-only`). The bulk form is one closed object: `missions` carries the same per-item fields as the single form except `accept`/`accept_note` (acceptance stays single-mission), `ids` only applies lifecycle fields, and `atomic` (bulk only, default `true`) makes the batch all-or-nothing — one revision, one activity per mission plus one `mission.bulk` record, and an invalid or unknown id rolls the whole batch back before any write; `atomic:false` applies items in order and reports `{id, ok, mission?, error?, code?}` per item with the successful missions. The reply is a summary by default: `{revision, mission: missionSummary, changed}` (bulk: `{revision, atomic, missions, results}` with `changed` per item), where `changed` names the touched fields (`status`, `note`, `tasks`, `scope`, `blockers`, `deferred`, `folded_notes`, …) so a caller knows what happened without the body; `full:true` returns the previous full objects. |
| `tower_inspect` | `view` (`status`/`roster`/`diff`/`preflight`/`findings`/`doctor`), `missionId?` (required for `diff`/`preflight`/`findings`), `maxBytes?`, `offset?`, `limit?`, `includeGate?`, `includeArchived?`, `format?`, `checks?`, `compact?`, `fields?`, `reviews?` (`none`/`verdicts`/`full`; status with `missionId`: default `verdicts`; ignored by other views and by status without `missionId`), `detailFields?` (alias `detail_fields`; status with `missionId`: top-level keys of `detail` to keep after projection), `sinceRevision?` (alias `since_revision`), `agent?` (one agent's row + activity), `tail?` (with `agent`: newest N activity summaries on `status`/`roster`; with `roster` and no `agent`: newest N rows; default 5, max 50), `stat?`, `plan?` (preflight: default true; `false` skips the resolution plan) | One read-only tool for six views of the same state (#163 Phase 3; `findings` is #282). `findings`: one row per Tower-assigned id carrying `severity`, `file`, `line`, `status`, `openedRound` and `closedRound`, plus `findingsLegacy` prose for the pre-#282 rounds that have no ids (never backfilled) and `open` counts per severity. `status`: dashboard by default; both the dashboard and mission detail report `pendingWidenRequests:{count, oldestAgeMs}` (0/0 when none) and `detail.mission.widenRequests` carries the request history; `missionId` returns that mission's detail with review bodies projected by `reviews`: `verdicts` (the default) keeps one small header per linked review row (`id`, `seq`, `round`, `status`, `mergeVerdict`, `reviewer`, `reviewerRole`, `reviewedCommit`, `at`) and no `notes`/`findings`/`decision`/`checks` bodies, `none` returns `reviews: []`, and `full` returns the previous reply modulo key order (the same top-level envelope, the complete stored review rows, and no `reviewCount`); `verdicts` and `none` only project `detail.reviews` and add `reviewCount` (linked review rows loaded into the detail window, newest up to ten) — the default changed from `full` to `verdicts` (#250), and archived mission detail follows the same rules; a `missionId` read enriches only that mission and never assembles the whole mission index, while it still reads the compact archive index so the reply keeps the historical numeric `archivedMissions` and `archive` view; `offset`/`limit` page active missions (default 20, max 100; the reply carries `total`/`offset`/`limit`/`nextOffset` — a page is never the whole table, see [The status paging contract](#the-status-paging-contract)); `includeGate` adds gate digests; `includeArchived` appends archived summaries; `format:"markdown"` returns the board, always rendered in full (`sinceRevision` filters only the JSON output); `fields:["id","status"]` projects each mission row to exactly those keys and never applies to `detail`; `detailFields:["mission","reviewCount"]` keeps exactly those top-level keys of the missionId detail after projection (unknown keys are omitted, and the two fields arguments never cross levels); `reviews` and `detailFields` are accepted on every view and ignored outside status with `missionId`; every mission row and the `missionId` detail also carry the derived `execution` (`executing` while a task is `in_progress`, otherwise `idle`) and `taskInProgress` (the running task's text, or `null`) — a projection of the task list, never a lifecycle status; `sinceRevision` keeps only rows stamped at a later state revision: `missions` is the filtered mission list; `roster` is the filtered roster row **count** — roster rows themselves come from the `roster` view (`agent`/`tail`), which ignores `sinceRevision`; only the spawn, interrupt and roster writers stamp rows, while `tower_plan`, `tower_mission`, `tower_complete`, `tower_test` (test-run receipts), merge, review and the worktree writers leave no stamp and are omitted for a positive value (0 means no filter and returns every row); `status` with `missionId` returns that mission's projected detail (see `reviews`/`detailFields` above) and ignores `sinceRevision`; archived summaries carry no stamp, so `includeArchived` adds none for a positive value; test-run receipts (`testRuns`) appear only in `missionId` detail, never in list rows; #264 checkpoints appear in `missionId` detail as `detail.mission.checkpoints` and `detail.checkpoints` (bounded 24, oldest first) and the attempts projection carries environment/context/checkpoint/resume/startTip/lastTip provenance — dashboard rows carry no checkpoints; non-terminal missions with a worktree also carry `worktreeDirty` and `uncommittedPathCount` (one bounded `git status` read per mission, `null` when it cannot be read); a newer/corrupt `state.json` degrades to a read-only on-disk diagnostic instead of failing. `roster`: roster with live activity (`running`/`inactive`/`missing`/`unknown`), `stale` flags, `lastObservedAt` (the last authoritative catalog sighting), and the dead-agent diagnostics `failureReason` (why the last activation failed; any non-failure outcome clears it) and `previousOutcome` (the outcome a replacement retired); `agent` selects one row by name or agent id and `tail` keeps the newest N rows; with `agent`, `roster` returns only that row's `{agent, activity: [{at, event, text}]}` and never the whole table (`tail` defaults to 5, max 50), and `status` with `agent` returns that row plus its bound mission and bounded activity instead of a dashboard page (`agent` and `missionId` are exclusive). `status` without `agent` is the dashboard and has no tail: on `status`, `tail` requires `agent` and is otherwise refused with `invalid-argument` (on `roster` it also keeps the newest N rows when `agent` is absent), so it is never silently ignored. With `compact:true` those two agent views keep only the identity `{name, role, missionId, state}` (status also keeps the bound mission as `{id, status, kind}`) and leave the bounded activity tail as its own field. `diff` (requires `missionId`): merge-base diff, files, commits, capped patch (`maxBytes`); `stat:true` replaces `patch`/`truncated` with per-file `{path, added, deleted}` counts (binary files are `null`) and never returns patch bytes; safe for reviewers. `preflight` (requires `missionId`): `{ok, status, blockers[], warnings[], order[], cycle, branchTip, baseTip, changedFiles, review}`; `status` is `"complete"`, or `"partial"` when the view's own 60000 ms budget expired before every check finished — a partial reply also carries `phase` (the check that spent the budget: `activity`, `gate`, `state` or `plan`), `unfinished` (each skipped check and why), `hint`, `elapsedMs` and `deadlineMs`, and blockers already computed stay in `blockers[]`, but a partial result is never a clean verdict: only `status:"complete"` with an empty `blockers[]` means "no blockers"; warnings are advisory and never enter `blockers[]` or flip `ok` — for example `checks-unverified` when a declared completion check has no recorded run at the mission's current branch tip (each such warning carries the check's `state` and its resolution: `passed at <sha>` or `passed at <sha> (worker|reviewer receipt by <name>)` when sourced, `failed at <sha>` with the same optional source suffix, `no recorded run`, `no recorded run at <tip>` when only an older commit has a run, `not admissible (<reason>)` for a receipt from another mission or an unacceptable source; a sourced passing row also carries `by` and `role`), and `review-notes-open` when the mission's reviews still carry open non-blocking notes (#221); the result also carries a `checks` array with one resolution per declared check, so preflight shows evidence bound to the commit it was recorded on — a cited `runId` whose receipt was recorded by the owning worker or assigned reviewer at the tip (including a `tower_verify` receipt), a legacy `tower_test` receipt, or a `tower_mission({record_check})` outside run at the tip passes, while a run left on an older commit or a `tower_verify` receipt from a moved tip warns again after a rebase (#252); each blocker carries an ordered `resolution` list and the result carries a top-level `order` — dependency merges ancestor-first, then `rebase`, then the remaining steps — plus `cycle`, which is `null`, or a `dependency-cycle` conclusion naming the involved mission ids with a `break-dependency-cycle` step. A dependency that cannot be merged (a survey) is planned as `complete-mission`, not a merge. This is diagnosis only: preflight never merges or rebases. `plan:false` skips the resolution plan, the expensive step once blockers exist: the reply keeps the gate's `blockers` without `resolution`, with `order:[]` and `cycle:null`, and carries a `hint` only when there was a plan to omit. Review blockers only appear with `review.mode:required`, and artifact missions report `acceptance-missing`/`acceptance-stale` instead (the gate still accepts a recorded human verdict as the whole-tip approval); it rethrows state errors because no gate can be computed from unreadable state. `doctor`: concept-budget surface, git, state schema, config, presets/subagents/HMR, locks, workspace lock, roster, worktree realpath/ownership, test config, leases, the terminal-mission archive and the Ralph stance (`environmentContract.ralphLoop` plus a `ralph-stance` check); returns `{ok, checks[], surface, stateLock, gitLock, stateSchema, archive, environmentContract}` and never writes; `checks:true` returns only `{ok, checks}` with the full check rows, and `compact:true` returns the bounded summary `{ok, total, counts, checks}` (#368): `total` is the full row count, `counts` maps every status (`pass`/`warn`/`fail`/`skip` are always present, plus any other status actually reported) and sums to `total`, and `checks` lists only the non-passing rows, each keeping its complete original fields (`id`, `status`, full `detail`, `action`, copy). Passing rows are omitted (their number is `counts.pass`), and a missing or malformed `checks` degrades to zero rows instead of throwing; compact wins when both flags are set. `roster`/`diff` require a known actor, `diff` also requires mission participation; `status`/`preflight`/`doctor` stay public so a broken repository can be diagnosed. |
| `tower_spawn` | `missionId` (alias `id`), `op?` (`spawn` default / `takeover`), `role` (`worker`/`reviewer`), `name?`, `instructions?` (extra tower instructions; with `context:"tower"` the required bounded Tower-authored summary), `worktreeRoot?`, `wait?`, `includeDirtyBase?`, `context?` (`fresh` default / `tower` bounded Tower-authored summary / `worker:<name>` stopped-worker resume), `environment?`, `attemptId?`, `full?` | Provision/reuse the worktree and start a subagent. Worker uses `tower-worker`; reviewer requires a `completed` mission and uses the read-only `tower-reviewer`; with `review.mode:off` the reviewer role is refused with `[tower:review-disabled]`. `op:"takeover"` replaces a live worker entry that is no longer running (increments ownerGeneration); the old `takeover:true` field is rejected with the replacement path. `wait:true` waits for the result, bounded by `spawn.maxWaitMs` (default 90000); a wait that expires returns `timedOut:true` with `timeoutMs` in the report and an activity line, and never changes the roster row (the child may still be running and stays takeover-able). The old `waitMs` field is rejected with that config path. Only one live worker per mission; `spawn.maxLiveWorkers` caps the repository. The report names the placement in `worktree`: `{path, branch, baseCommit}` for a branch worktree and `null` for a survey that reads the shared checkout or a detached sandbox. Spawn runs the same base check before provisioning, so a mismatched checkout starts no agent. With `spawn.nodeModules:"link"` the spawn creates `<worktree>/node_modules` as a junction to the baseline checkout's installed `node_modules` and records `{target, path, createdAt}` as `mission.worktree.nodeModulesLink` and on the roster row; the target must already exist (otherwise the spawn is refused with `invalid-argument` and a remedy) and the report carries the same `nodeModulesLink`. The whole pre-flight — the repository queue plus every read and write up to the roster reservation — runs under one `spawn.preflightTimeoutMs` deadline (default 180000), so a spawn that cannot progress fails as `[tower:spawn-unavailable]` with `details {phase, elapsedMs, rollback?}` naming the phase it reached instead of hanging. Only the mission's own non-terminal roster rows contribute a catalog read (#239), so a fresh spawn reads no catalog while a takeover reads one parent and reuses that observation. An expiry in `observe` names the phase, the elapsed time and the catalog read as the slow part, and advises a retry or raising the key rather than enabling a service that answered. `rollback` appears once a phase could have written (from `provision` on) and is absent before that, because nothing had been written yet. The deadline stops the pre-flight between its writes: every write it had already made (the reservation, the worktree, a detached sandbox) is released before the failure returns, and `details.rollback` reports each as released, removed, `none` or — when it could not be undone — `kept` with the path and reason, which is the only case that leaves cleanup to you. A `reviewer` is the placement that reads oddly but is correct: it borrows the reviewed mission's completed branch worktree for its briefing and creates only the detached review checkout, so `rollback.worktree` is `kept` while the checkout it did create is disposed of by path. That release is bounded to two seconds: when the unwind is still running, `details.rollback` is `{status:"pending", note}` instead of a per-artifact report, and the activity log records the outcome — a pending rollback means read the log, not that the writes survived. A spawn that waits behind another spawn for the same repository past that bound fails with `phase:"queue"` and `{waitedMs, depth}`, and `tower_inspect({view:"status"})` reports the live queue as `spawn.depth` and `spawn.oldestWaitMs`. One discovery run in the pre-flight is bounded cumulatively by `tests.timeoutMs`. A same-mission predecessor is refused only when liveness is `live`. A `quiet` predecessor refuses a plain spawn; pass `op:"takeover"` to replace it, and the takeover is recorded as one activity line. A `gone` or `unknown` predecessor does not block: the spawn proceeds, retires the previous row and appends one activity note naming its verdict — the internal takeover is bookkeeping, not a claim that the agent answered. With `context:"tower"` (ADR 0019 Phase 2), `instructions` is required and must be a non-blank Tower-authored summary of at most 8,000 Unicode characters; missing, blank or oversized summaries, reviewer/survey roles or shapes, `op:"takeover"` and explicit `environment` are refused with `invalid-argument` before any write and start no child. A valid tower call is an ordinary fresh cold start under the worker preset: it never forks or reads the Tower conversation or any transcript, never sends a warm message or resumes a child, adds one clearly labelled Tower-authored context summary section to the briefing (not repeated as Extra instructions; omitted facts stay absent), leaves fresh and `worker:<name>` semantics and bytes unchanged, and records `context:"tower"`, `environment:"fresh"`, `summarySource:"tower"` and `summaryChars` on the spawn result, roster row and attempt (source and length on the token index and activity; never the summary text). The driver details, reuse predicate and checkpoint fallback for `worker:<name>` are in "Worker context, bounded Tower summary, checkpoints and idempotent attempts" above. The reply is the placement summary: the report's small fields (`name`, `agentId`, `role`, `missionId`, `preset`, `provider`, `worktree`, `nodeModulesLink`, `sandbox`, `created`, …), `rosterEntry` and `activation:{childId}`; a `wait:true` reply also carries the child's `output`, `stopReason`, `timedOut`, `timeoutMs` and `diagnostic`, and `full:true` adds the report-only fields (`maxDepth`, `agentOptions`) and returns the receipt verbatim. |
| `tower_send` | `to`, `subject`, `body`, `scope?`, `interrupt?`, `wake?`, `consentRef?` | Durable message to a roster name, `tower`, or `all`. A running roster agent is steered into its current turn; a stopped one keeps the message for its next turn. `interrupt:true` (tower only) stops the running turn first, then delivers. It never terminates ownership: the row stays live and owned, and the turn stop is recorded as `turnInterruptedAt`/`turnInterruptReason` plus a `turn interrupted: …` activity line — only `tower_interrupt` records `state:"interrupted"`. `wake:true` starts a turn for a stopped agent, and when a turn starts it repairs the row (`state:"active"`, fresh `spawnedAt`, `wokeAt`/`wokeFrom`, terminal outcome fields cleared) so prechecks, the watchdog and `tower_inspect` see the new turn; when that agent cannot be resumed it throws `agent-not-resumable` and leaves the row untouched. Activity that cannot be observed (the catalog errors or returns no rows) is never treated as stopped: `wake:true` on a live row reports `woke:false` and says that no wake is claimed, while on a non-live row (`inactive`, `retired`, `failed`, `interrupted`, `missing`, `stale`) it refuses that target's wake before delivery and reports `pushed:false` — the message stays queued in the inbox and the row is left untouched, so retry once the catalog answers (`tower_inspect` view:`roster` shows the row); an explicit `interrupt:true` is still attempted and reported instead of silently skipped. That wake refusal is deliberately skipped when the caller asks for `interrupt:true` (tower only) or when the repo config sets `send.interruptDefault: true`: the call is an explicit interrupt, not a refused wake, so the combination is intended rather than a bug (N225.1). Each per-target delivery is bounded by `SEND_DELIVERY_DEADLINE_MS` (20000 ms, a module constant, not a config key) and by the call's cancellation signal. A target whose host does not answer within the budget does not hold the call or the rest of a broadcast: its receipt is `{target, pushed:false, interrupted:false, woke:false, delivered:false, timedOut:true, reason, details:{deadlineMs, waitedMs, phase:"deliver"}}` — the message stays persisted in its inbox, the roster row is not repaired, and no wake or turn-stop is claimed for that target. Delivery is unconfirmed, not disproved: the host may still deliver the message after the call returned, so read the roster before spawning a replacement (see [A wake that does not answer](../operations/runbook.md#a-wake-that-does-not-answer)). One `type:"send"`, `phase:"deliver"` activity line records the timeout. A call whose signal aborts during delivery fails as the catalogued `cancelled` with `details.phase:"deliver"` before `recordDelivery` and writes one corresponding activity line. `consentRef` is recorded for audit. Rate-limited by `send.maxPerMinute`. |
| `tower_inbox` | `limit?`, `include_read?`, `minWaitMs?` (0–60000, default 0) | Read and acknowledge messages addressed to the caller; the reply reports `counts {pending, deadLetter, total}` and marks each returned dead letter; `pending` counts what still needs a decision, not ordinary child completions (#333), and unread messages block `tower_complete`. Acknowledgements are stored as `ackAt` per reader (#253). With `minWaitMs` greater than 0 and no unread mail, the call waits bounded (no state lock held across the wait) until new mail arrives or the timeout elapses, returning `waitedMs` and `timedOut`; a resolved widen request notifies the requester so one worker turn can wait for its outcome. See [Bounded inbox wait](#bounded-inbox-wait-251). |
| `tower_complete` | `missionId` (alias `id`), `report`, `checks?`, `files?`, `resolves?`, `async?` | Worker reports completion (mission becomes `completed`, ready for preflight and optional review). Requires current owner, no open or in-progress tasks/blockers, ≥1 commit, no unread inbox; an artifact mission additionally needs every declared deliverable present in the committed tip. A task that is still `in_progress` is refused with the `tasks-in-progress` gate blocker (error `invalid-transition`; `details.blockers` carries the code) until it is finished with `task_done` or returned with `task_stop`, and the mission keeps its current status. `report` is capped at `gates.maxReportBytes` (default 32768 UTF-8 bytes): a larger report is rejected with `invalid-argument` and a `nextAction` to file the full text in the mission worktree, never truncated; the stored report records `reportBytes`. `checks` records `{name, runId?, redProofId?, command?, exitCode?, evidence?}` evidence: `runId` names a receipt in the mission's `testRuns` (from `tower_test` discovery or `tower_verify`), and an unknown or foreign id is rejected with `invalid-argument` before any state write; the owning worker may record verification receipts with `tower_verify` before citing them (#252). `redProofId` (#342) names a recorded red-proof receipt in `mission.redProofs` returned by `tower_verify({kind:"red"})`: an unknown or foreign-mission id, or a receipt whose shape, source or mission base is inadmissible, is refused with `invalid-argument` before any state write, while a receipt from an older tip is accepted as a citation and reported inadmissible/stale. A check whose `name`, `command` or `evidence` claims a red proof without a verified receipt is warned about as `red-proof-unverified` (or `red-proof-inadmissible` for a bad citation); a verified receipt bound to the branch tip produces no red-proof warning. The reply's `warnings[]` carries these advisory warnings plus `checks-unverified`, resolved against the completion tip, and never turns them into blockers. The red-proof receipt, its exact condition and the warning rules are under [Red-proof receipts](#red-proof-receipts-342) and [Red-proof warnings](#red-proof-warnings-claim-versus-receipt-342). A command/exit-code claim or cited receipt that no admissible passing run at the branch tip corroborates is reported by preflight as the advisory `checks-unverified` warning with its resolution (`passed at <sha>` with a source suffix when recorded, `failed`, `no recorded run`, `no recorded run at <tip>`, or `not admissible`), never a blocker; a cited receipt passes only when it is a passing run for this mission at the tip recorded by the owning worker or assigned reviewer; an outside run is recorded with `tower_mission({id, record_check})`, and a move of the tip (a rebase) brings the warning back. `gates.requireChecks` can demand checks. When configured, test discovery runs automatically and adds a `tests` check; failure throws `[tower:tests-failed]`. A mission whose worker already stopped — the row is `retired`, `failed`, `interrupted`, `missing` or `stale` — is refused with `[tower:invalid-transition]` and the message `agent <name> is <state>; a stopped worker cannot report completion`, never silently accepted. The refusal carries a `nextAction` (rendered as `— next: …`) naming the supported route: spawn a short-lived bookkeeping worker on the same mission that re-runs the gates and calls `tower_complete`, and never set the status to `completed` by hand, because a hand-set completion records no report, no checks and no evidence (#232). When the dead row carries a `residue`, the `nextAction` quotes it (`the stopped worker left 3 file(s) changed on <branch>`). `files` is the worker's own claim about which paths it touched (1–500 repository-relative strings, ≤400 characters each, deduped and sorted). It is a claim, never the authority: the recorded footprint is derived from the branch diff at completion. That diff is anchored on the merge base of the recorded base branch and the mission branch tip — the same anchor `tower_inspect({ view: "preflight" })` uses — so a branch that was rebased after another mission landed reports only its own files, never the base-side paths a rebase replayed underneath it. The stored report carries `footprint: {scope, scopeGeneration, widenAt, widenedTo, changed, insideScope, outsideScope, declared, mismatch, mismatchNote}`. `changed` is the union of the diff and the declaration, so a file the worker declares but never committed is still named; `insideScope`/`outsideScope` split that union with the mission fence as it stood at completion, compared in the checkout's detected case mode so the record and the merge gate can never disagree (a read-only shape puts everything outside); `declared` echoes the normalized claim; `widenAt` is the `at` stamp of the activity record for the widen that raised `scopeGeneration`, or `null` when the fence was never widened; `widenedTo` is the scope at completion when `scopeGeneration > 1`, otherwise `null`, so a later reader can tell a planned fence from a widened one. A disagreement between the declaration and the diff is never a refusal: `mismatch` lists `<file> (declared, absent from the branch diff)` and `<file> (changed, not declared)` (only when something was declared), and `mismatchNote` repeats them in one sentence. The footprint is omitted when the diff could not be read, because a completion is never refused for a git failure. When the completion lands outside the fence, `tower_inspect` view `preflight` names those paths in the `out-of-scope` blocker's `detail` and carries the full list as `blocker.details.outsideScope`. The reviewer briefing renders the outside-scope split, the mismatch note and a widen note only when there is one, so an in-fence completion adds no prompt noise. The footprint rides the existing `tower.mission.completed` event (`{missionId, revision, at}`); this release adds no new event for it. When test discovery runs, it is one cumulative run bounded by `tests.timeoutMs` before the receipt and completion locks. `resolves` (optional, at most 100 finding ids such as `["F188"]`) declares the findings this mission resolves (#343). Ids are validated now against this repository's ledger: an unknown id is refused with `finding-not-found` naming it before any write, while already-closed ids are tolerated and reported. The declaration is stored on `completionReport.resolves`; nothing closes at completion — the findings stay open until `tower_merge` records this mission merged, which stamps each still-open one `fixed` with the merged commit, time and `resolvedBy` in the same state write. When `resolves` is given the reply carries `resolves: {declared, pending, alreadyClosed:[{id,status}]}`. See [Finding closure at merge](#finding-closure-at-merge-343). |
| `tower_interrupt` | `to?` (roster name), `agentId?`, `reason?` | Interrupt one running roster agent via `subagents.interrupt` and record `state:"interrupted"` — but only from evidence. A catalog read decides liveness first (#287): `live` keeps the pre-#287 behaviour; `quiet` delivers the stop but records only `turnInterruptedAt`/`turnInterruptReason` and a `turn interrupted (unconfirmed): …` activity, never the terminal `interrupted` state and never an attempt close, and the receipt is `{ok:true, interrupted:false, requested:true, reason, details:{liveness}, note}` saying the stop could not be confirmed; `gone` retires the row instead of leaving it `active`: the verdict is written through the adopt path's own retirement writer (`tower.markRetired`, one state write), and the receipt is `{ok:true, interrupted:false, retired:true, entry, reason, details:{liveness, retired}, nextAction}`; a row that is already terminal is reported with `retired:false` and is not rewritten. A catalog read that times out is weak evidence, so it takes the `quiet` path rather than refusing. Only `unknown` refuses with `invalid-argument`, `details.liveness` and a remedy, writing no state. Before the first wait the call appends exactly one `interrupt.requested` activity row (target, reason, actor) without the state lock; that row is evidence, not a latch, and the stop's landing is recorded by the normal interrupt/adopt rows. The whole path is bounded: the declared budget for `tower_interrupt` (120000 ms) minus a 15000 ms cushion is one absolute deadline shared by the roster read, the catalog read, the stop and the state write, and an expiry returns `{ok:false, interrupted:false, pending:true, requested, reason, details:{budgetMs, declaredBudgetMs, waitedMs, phase}, nextAction}` — never a bare Host timeout. `requested:true` means the stop was already delivered and only its state write did not finish; `nextAction` says to retry or let the next `tower_spawn`/reconcile retire the row. A weak read never becomes the `interrupted` state; `tower_send({interrupt:true})` remains the turn-only stop. |
| `tower_finding` | `op?` (`report` / `list` default / `update`), `id?`, `status?`, `note?`, `fixCommit?`, `resolvedBy?`, filters (`type?`, `severity?`, `missionId?`, `resolvedBy?`, `open?`, `limit?`), `compact?`, `full?`, `title?`, `summary?`, `details?`, `suggested_fix?`, `location?` | One finding lifecycle (#163 Phase 4; provenance and fix links #343; compact list rows #368). `report` needs `type` (bug/improve/vuln/idea), `title`, `summary`, `details`, `suggested_fix`; finds start as `open`. Provenance records the reporting actor: `by` and `reportedByRole` (plus the historical `reportedBy`), and `missionId` defaults to the calling mission when one owns the call; an explicit known `missionId` overrides. `list` reads one by `id` or filters by `status` (`open`/`triaged`/`fixed`/`wontfix`/`all`), `type`, `severity`, `missionId` (the mission a finding concerns) and `resolvedBy` (the mission that fixed it); list rows carry the audit fields. By default `list` returns those full summary rows unchanged (`limit` default 50, max 200; newest first), and a single-`id` read always returns the complete stored finding (including `details`, `suggested_fix` and `notes`) for diagnosis. `compact:true` (#368) projects only list rows to a whitelist of follow-up fields — `id`, `title`, `type`, `severity`, `status`, `missionId`/`location` when present, `fixCommit`, `resolvedBy`, and `fixedAt` when fixed — omitting the prose bodies (`summary`, `details`, `suggested_fix`, `notes`) and bookkeeping metadata (`seq`, `branch`, `reportedBy`, `by`, `reportedByRole`, `at`, `updatedAt`, `closedAt`); it keeps `counts`, `total`, `filtered`, `action:'list'`, every filter and the same limit, and marks the reply `compact:true`. `full:true` is the explicit spelling of the default full rows and returns today's shape unchanged; `compact:true` together with `full:true` is refused with `invalid-argument` (omit one). A single-`id` read stays full even when `compact:true` is passed. `update` needs `id` plus `status`, `note`, `fixCommit` and/or `resolvedBy`; statuses `open → triaged → fixed`/`wontfix`, reopen allowed. Marking `fixed` stamps `fixedAt` and `closedAt`, and an explicit link may be given with it: `fixCommit` is 7-40 hex characters (stored lowercase) and `resolvedBy` must name a known mission (`mission-not-found` otherwise). `fixCommit`/`resolvedBy` may also backfill an already-fixed finding without a status edge, but are refused on a finding that is not fixed; reopening clears `closedAt`, `fixedAt`, `fixCommit` and `resolvedBy`. Only the tower or a worker may mutate; a reviewer can list/read. See [Finding closure at merge](#finding-closure-at-merge-343). |
| `tower_review` | `missionId` (alias `id`), `status` (`clean`/`p1-Nitems`/`p2-Nitems`), `merge` (`merge`/`fix-then-merge`/`hold`), `findings`, `decision`, `checks?`, `notes?` (≤10, each ≤400 characters), `breakGlassReason?`, `request?` (`{scope, reason, allowMissingScope?}`) | Reviewer verdict bound to the current tip. `findings` is an array of structured finding objects — `severity` (`p1`/`p2`/`p3`), optional `id`, `file`/`line`, `requirement`, optional `status` (`open`/`fixed`/`wontfix`) and `note` — and `checks` is an array of non-empty strings. Tower assigns `F<mission>-<n>` ids: a new finding omits `id` and starts `open`, a later round must carry every still-open id and close it with `fixed` (or `wontfix` plus a note), and a clean verdict requires every finding closed. Prose findings are refused with the shape example; the #314 refusal is superseded by the structured array (#282). Reviewer must be the assigned reviewer (or tower break-glass). Optional `request` records one pending widen request on the mission in the same revision as the verdict: shape and tracked-path validation run before the write, the verdict still lands, and the request is approved or declined by the tower with `resolveWiden`. Not registered when `review.mode:off`; a repository-level `off` refuses the submission with `[tower:review-disabled]`. A later route may record a verdict for the same reviewed tip while the mission is active: it appends to that round (`appended:true`) without changing the status; a verdict for a moved tip is rejected with an explanation. Inside one round the newest recorded verdict (highest `seq`) is the one the merge gate, landed-merge detection, status and briefing evaluate: a later clean verdict supersedes an earlier non-clean verdict of the same round. `notes` is the non-blocking channel: a list of short observations recorded on the review row, never part of `findings`, never a status, never a blocker — it does not change the verdict, the mission status or `ok`, and preflight only counts them in an advisory `review-notes-open` warning — a `clean` + `merge` verdict may carry notes and still merges. See [Blocking finding, review note, filed finding](#blocking-finding-review-note-filed-finding). |
| `tower_merge` | `missionId` (alias `id`), `timeoutMs?` (alias `timeout_ms`), `record?`, `full?`, `async?` | Merge after a green gate. `async:true` (default `false`) returns an accepted, deduplicated-able job handle with no `ok` flag and runs this same pipeline as a durable background job — see [Durable jobs](#durable-jobs-259-adr-0013). Records already-landed merges (`reconciled`), recovers a failed call whose commit exists (`recoveredFromFailure`), and separates `merge-hook-failed` from `merge-conflict`. The default reply is the commit facts (`mergedCommit`, `baseTip`, `branchTip`, `parents`, …); `full:true` adds the mission summary and the recorded `merged` stamp. When the mission's completion report declared `resolves`, the same state write that records the merged mission marks each still-open declared finding `fixed` with `fixCommit` (the merged commit), `resolvedBy` (this mission) and `fixedAt`/`closedAt`; the reply carries `resolvedFindings: {missionId, mergedCommit, declared, closed:[{id,status,resolvedBy,fixCommit,fixedAt}], alreadyClosed:[{id,status}], unknown?}`. Already-closed findings are reported and keep their evidence; they never fail the merge. A refused or failed merge closes nothing; a declared mission that never merges leaves its findings open. The `record` path and reconciled already-landed merges close them the same way. See [Finding closure at merge](#finding-closure-at-merge-343). |
| `tower_rebase` | `missionId` (alias `id`), `externalTip?`, `adoptTip?`, `continue?`, `abort?` | Rebase the branch onto the base in its worktree. The decision is judged from the branch's real `HEAD`, never from a recorded tip: every reply that judges the branch tip carries `recordedTip`, `recordedBase`, `actualTip`, `actualMergeBase` and `baseTip`, and a recorded tip this call cannot trust — one that diverged from the real tip, or one the real tip no longer descends from — is reported as `status:"externalTip"` with `externalTip:true` and a `hint` naming `adoptTip` — that case is never `alreadyUpToDate`. A record that is a proper ancestor of the real tip (the branch merely advanced under it) does not need a rebase of the record itself: when the base is not yet contained the call rebases the branch onto it as usual, and when the base is already contained it answers `externalTip` with `needsRebase:false` — never `alreadyUpToDate`, because the tip is no longer the reviewed commit. `externalTip:true` is the read-only form of the same comparison (`externalTip:false` when the record matches; it never rebases). `adoptTip:true` re-records the real tip in one state write (`mission.rebase = {at, oldTip: recordedTip ?? actualTip, newTip: actualTip, baseTip}`), clears a `rebase-conflict` blocker and returns `status:"adopted"`; the next call then compares the real values. A conflict still aborts the git rebase (the worktree stays clean), blocks the mission and records `mission.rebase = {at, oldTip, newTip: null, baseTip, conflict: {paths, base, ours, theirs}}`; the same facts ride the result's `conflict` and `blockers[0].details`, with the three shas read from the unmerged index (`null` when a stage does not exist, e.g. an add/add conflict has no stage 1). `continue:true` finishes that conflict — `git rebase --continue` with the editor suppressed when a rebase is in progress, or the branch the operator already finished by hand — and returns `status:"continued"`; because the replay stopped on a conflict, the resolved tip changed code after the review, so the record carries `conflictResolved:true`, `reviewWaived` is `false` and the stale-tip gate still demands a new review — only a conflict-free rebase waives re-review. A further conflict re-reports the facts and keeps the mission blocked. `abort:true` runs `git rebase --abort`, restores the pre-rebase tip, drops the conflict facts and the blocker while keeping the record with `newTip: null`, and returns `status:"aborted"`. The four flags are mutually exclusive (`invalid-argument`); the call refuses while the worker runs or the worktree is dirty (`continue`/`abort` are the exception, because a conflict leaves the worktree dirty by definition). Already-contained branches return `alreadyMerged` untouched, and `alreadyUpToDate` is answered only when the real tip contains the base and either no tip was recorded or the record names the real tip. |
| `tower_teardown` | `force?`, `exclude?`, `orphans?`, `dry_run?` (alias `dryRun`), `full?` | Remove eligible merged/abandoned worktrees and branches; running agents are always kept. Liveness is decided only from the evidence the call actually has and follows the #242 fail-closed rule (#287): a row whose verdict is `live`, `quiet` or `unknown` keeps its worktree and the decision reason names the verdict; only `gone` is removed. When the subagent catalog cannot be read (it throws, or answers with no rows), a roster row still in a live state (`reserved`/`active`) is `quiet`/`unknown` and keeps its worktree, and the decision reason names the catalog failure; an authoritative read that reports the row `inactive`/`missing` or does not list it is `gone` and allows removal. The landed check resolves the recorded base through `refs/heads/<base>`, then the recorded `baseCommit` anchor, then `baseTag`, then `refs/remotes/origin/<base>`: a deleted base name whose recorded anchor survives still reports a completed mission as `record it first` instead of treating the branch as missing, and only a wholly unresolvable base raises `git-failed`. Each removal retries a transient lock (EPERM/EBUSY/EACCES) up to three times and its decision carries `attempts`; a permanent failure keeps the mission record and reports the final error. The candidates are independent, so removals run through a bounded four-lane pool (the named `TEARDOWN_CONCURRENCY` constant, never an unbounded `Promise.all`): a candidate that fails keeps only itself, and the decisions stay in mission order. Every successful removal is recorded in one state commit under a single short state lock whose revision is revalidated before the write, so N removals write `state.json` once; if the revision moved mid-batch, the call fails closed with `[tower:stale-base]` and a rerun records the already-removed checkouts. The final pass applies the `archive` policy while the `tower-archive` component row is mounted: terminal missions whose worktree is gone are moved to `<git-common-dir>/dsh-tower/archive/` once `archive.afterDays`/`archive.maxMissions` says so, and `archived` lists their ids. `dry_run` writes nothing and returns `archivePreview` (`{missions: [{missionId, reason}], year}`) computed from the same policy inputs on the state after the worktree removals and detached-sandbox cleanups the run plans, so a real run with the same inputs and successful cleanups archives exactly those ids. `orphans: true` opts into a sweep of git worktrees under the configured root that no mission, sandbox or review record references (#185): every git registration gets one decision, only clean checkouts are removed (a dirty one is kept, a registration whose directory is gone is pruned), and the main checkout, every state-referenced path and every path outside the root are always kept. The report is `orphanWorktrees: {root, decisions, removed, pruned, leftovers, leftoversRemoved, leftoversReleased}`, and a dry run previews it without removing or pruning anything. A call without `orphans` never looks at these checkouts. A recorded `node_modules` junction (`spawn.nodeModules:"link"`) is unlinked before the git removal and its target is never touched; an unrecorded link or junction at the worktree top level keeps the checkout with a `keep` decision and a `links` reason (teardown never follows or deletes a link it did not create). After a removal, leftover top-level entries are settled without recursion: the recorded link is unlinked, unrecorded links and files are kept, and only proved-empty directories are removed; the decision lists each outcome as `residuals`, and a removed recorded link as `nodeModulesLink`. The same sweep also removes the leftover review-checkout shells git no longer registers: a directory directly under the root is removable only when it is empty, or when every one of its entries is a link whose canonical target lies inside the repository or the worktree root — the shape `spawn.nodeModules:"link"` leaves behind. Such a link is unlinked, never followed, and its target is untouched; any other entry (a real file, a directory, or a link pointing anywhere else) keeps the shell, and the reason names it. `leftoversReleased` counts the recorded worktree paths that a `worktreeRemovedAt` stamp released to the sweep, so an empty `leftovers` list is never ambiguous. `exclude` ids that match no mission or roster row are listed in `unmatchedExclude` with a `keep` decision whose reason is `exclude did not match any mission`. Nothing is deleted; `archive.afterDays:0` archives a just-torn-down mission immediately. The default reply is `{ok, dryRun, removed, counts, decisions}`: decisions are one-liners `{missionId, action, reason, branch?, repaired?}` and the `orphanWorktrees` summary has one-liners plus counts, never checkout paths. `full:true` returns the decision objects verbatim (checkout paths, `attempts`, `residuals`, linked targets). |
| `tower_mode` | `active?` (`true`/`false`/`"takeover"`), `reason?`, `authorization?` | Without `active`: report mode, last change, paused goal, any Agent Team left on entry (`releasedTeam`: role, members, suspended), denied tools, store path, plugin version, HMR availability, workspace-lock holder, and the Ralph stance (`ralph: {policy, runs, rounds, liveRounds, detail}`) the entry policy acts on. With `active`: `true` enters, `false` leaves, `"takeover"` transfers repository ownership from an inactive owner after explicit user approval. Writes require a non-empty `reason` and `mode.allowAgentControl:true`; `takeover` also requires `authorization`, the audit reference recorded on the activity entry. Entering with a live Ralph loop either releases it (default `stop`, reported as `ralphReleased`) or fails with `[tower:invalid-transition]` under `mode.ralphPolicy:"refuse"`. Entering or taking over from a non-Git cwd is allowed with a `notice` to run `tower_init` there; entering/taking over from a subdirectory, linked worktree, broken `.git` or foreign repository is refused `repo-invalid`. |
| `/tower takeover <reason>` | — | Human-only ownership transfer, available even with `mode.allowAgentControl:false`. |
| `/tasks`, `/tower tasks` | — | Read-only live-roster panel for humans: one line per live roster agent (mission, role, name, short branch, state, silence since its last recorded event, that event), most silent first, capped at 20 rows, with `N live, M stale` counts and the `tower_interrupt` remedy in the footer. Costs no model turn and performs no writes (no `state.json`, activity log, or modes-store touches). Staleness is the same `spawn.staleMs` rule `tower_inspect`'s `roster` view and the merge gate use. The plugin claims `/tasks` only when the host profile defines no other `tasks` command; `/tower tasks` is the always-available alias, and which one this profile got is stated in the command description (#160). |
| `tower_reload` | — | Dev-only: ask DSH HMR to reconcile the profile and reload the Host plugin from disk. Registered while the `tower-hmr` component row is on (the row ships off); scheduled after the result (default 50 ms); fails with `reload-unavailable` without HMR. Registered in `host/tool-profiles.js` as the one repository-optional tool, so it works without a repository to fix a broken profile; the no-repository escape hatch remains under #274, and since 3.0.0 the tool takes no repository argument — a supplied `repoRoot` is refused as an undeclared key with the 3.0.0 migration message (#277). |
| `tower_recover` | `action` (`status`/`clear-stale-lock`/`clear-workspace-lock`), `confirm?`, `force?` | Recovery diagnostics plus an explicit stale-lock repair for the state writer lock, the short-lived state-commit mutex (`state.commit.lock`) and the repository workspace lock (`<git-common-dir>/dsh-tower/tower.lock`). Use `status` when a mutation reports `state-locked`/`state-commit-busy`, or when `tower_inspect`'s doctor reports a leftover `commit-lock`; it reports `stateLock` and `commitLock` with the owner's `{pid, startedAt, ageMs, heartbeatAgeMs, stale}`, or `{unreadable:true, path, error}` when the file exists but does not parse (a torn write — an unreadable record is a wedge, not "no lock"). `clear-stale-lock` requires `confirm:"CLEAR_STALE_LOCK"` and only moves a record whose PID is provably dead to a unique numeric `.recovered-<timestamp><tick>` backup (never colliding even when two recoveries land in one millisecond; named in the output: `backup` for the state lock, `commitBackup` for the commit mutex). `force:true` additionally clears a live-but-silent PID (a recycled PID or a stopped process) and an unreadable record; without `force` an unreadable record is refused with `state-commit-lock-unreadable`/`state-lock-unreadable` and an executable `nextAction`. A moved record is always renamed, never unlinked. `status` also reports `workspaceLock` for the repository workspace lock: `{path, bytes, mtime, held, self, stale, corrupt, unreadable, torn, aged, reclaimable, pid, sessionId}`. A torn record (empty, whitespace only, or not a lock object) is auto-reclaimed by the next acquisition only once its mtime is older than the 30s torn grace window; a fresh torn file and every parseable record keep their existing behavior. `clear-workspace-lock` requires `confirm:"CLEAR_WORKSPACE_LOCK"` and moves that record to `tower.lock.recovered-<ts>` under the same rules: without `force` only a torn record past the grace window or a record whose PID is provably dead is moved; a live holder, an unprovable PID, a fresh torn file and an unreadable file are refused with the path, byte size, mtime and an executable `nextAction`. `tower_recover` runs before the workspace-lock gate (so it stays callable while every other repository tool reports `workspace-busy`, whose message now names the lock path, size and mtime), but recovery remains ownership-bound. Recovery never resets state or worktrees, and clearing the commit mutex does not replace the writer fence: every commit still verifies the state-lock token and the exact `state.json` bytes and classifies the landed revision, so a writer that lost the race fails closed. |
| `tower_wait` | `missionId?` (alias `id`) or `agent?` (exactly one), `until?` (`settled` default / `completed` / `inactive` / `any-change` / `verdict`), `timeoutMs?` (1000–600000, default 30000) | One bounded blocking wait over exactly one mission or roster agent (#201). Polls `state.json` once per round, never holds the state lock across the wait, never writes state or activity, and yields between rounds. Returns exactly one conclusion: `{status:"reached", waitedMs, target, detail}` when the condition holds; `{status:"died", waitedMs, target, detail}` for `until:"verdict"` when the reviewer ends without submitting a round, with the named reviewer, cause, reason and last activity (see [Waiting for a review verdict](#waiting-for-a-review-verdict)); `{status:"timeout", waitedMs, target, last}` with the last bounded observation when it does not (no full tables); or `{status:"unknown", waitedMs, target, reason}` when the target is absent (answered at once) or the state was never readable — transient reads are retried inside the wait, an immediate terminal `not-initialized`/`ENOENT` answer carries `attempts:1`, an expired deadline carries the retry count, and both carry `lastReason` — an absent target is never a timeout. `until:"verdict"` waits on a `missionId` target only; an `agent` target is refused with `invalid-argument`. Tower-only; see [Waiting on one target](#waiting-on-one-target). |
| `tower_test` | `missionId` (alias `id`), `async?` | Run the worktree's `package.json` `tower.testDiscovery` and record a receipt; `ok:false` on failure. The receipt carries `{id, missionId, commit}`: `commit` is the worktree `HEAD` at run time, read through the git adapter, so a moved tip no longer counts the receipt as passing (#310). A run that exits `0` without executing a test is `inconclusive` (`ok:false`, `inconclusive:true`, `reason`), never a pass (#279). A run whose output carries no runner summary is never a pass either (#320): `tower_verify` records `inconclusive`, and `tower_test` records `malformed-output` or #279's `inconclusive`. Use `tower_complete` for automatic admission checks. One discovery run is bounded cumulatively by `tests.timeoutMs`. |
| `tower_batch` | `action` (`create`/`status`/`close`/`abandon`), `missionIds?`, `exclusions?`, `requiredChecks?`, `receiptPaths?`, `batchId?`, `checks?`, `treeTip?`, `receiptHashes?`, `reason?` | Finite evidence batch. Create freezes members/checks/receipts; close verifies every required check and receipt hash; merged members are eligible; abandon retires a stale open batch without deleting missions. Membership is immutable. |
| `tower_resource` | `action` (`acquire`/`release`/`status`), `name?`, `holder?`, `token?`, `ttlMs?`, `force?` | Advisory per-repository lease in `<common>/dsh-tower/leases.json`. No OS CPU/memory hard cap. A live lease is released only by its holder token; an **expired** lease is recovered by an explicit `force: true` release (never taken over automatically). |
| `tower_import` | `op?` (`snapshot` inferred from `sourcePath` / `map` default), `sourcePath?`, `action?` (`map`/`status`), `sourceHash?`, `oldId?`, `newMissionId?` | One legacy-resource tool (#163 Phase 4). `snapshot`: read-only import of a legacy DSH `state.json`; the full payload goes under `<common>/dsh-tower/legacy/<sha256>.json` and state stores a summary only. `map`: audit-only legacy-id mapping; mappings are append-only. `action:"status"` lists mappings. Never activates/adopts/resumes paused missions. Tower-only except the read-only `status` action. |

### An undeclared argument is refused, not dropped

Every tool declares a closed input object, and a call carrying a top-level key that
tool does not declare is refused before its handler runs with
`[tower:invalid-argument]`, naming the keys, the tool and the plugin version, never
returning `ok:true` (#230: 2.9.7 sent `task_add` to `tower_plan`, lost every task and
still reported success). The accepted set is the tool's own declared keys plus the
alias names its row lists. Since 3.0.0 `repoRoot` is no longer accepted: it was removed
from every tool (#277), and a call carrying it — even when it equals the session cwd or
holds `undefined` — is refused through this same path with a 3.0.0 migration message
naming the removal. The session cwd is the only repository identity (#274); there is no
alternative repository-selection parameter. Nested values are not re-validated.

### Reading less than the whole view

The read views accept projections, so a caller can bound a large response. Most
are opt-in and leave every default shape unchanged; the one deliberate default
change is the `missionId` status detail (#250), whose review rows now default to
`verdicts` instead of the complete `full` rows — pass `reviews:"full"` for the
previous reply. Each line is one arm of one tool:

```json
{"tool":"tower_inspect","arguments":{"view":"doctor","compact":true}}
{"tool":"tower_inspect","arguments":{"view":"doctor","checks":true}}
{"tool":"tower_inspect","arguments":{"view":"status","missionId":"M7"}}
{"tool":"tower_inspect","arguments":{"view":"status","missionId":"M7","reviews":"none","detailFields":["mission","reviewCount"]}}
{"tool":"tower_inspect","arguments":{"view":"status","missionId":"M7","reviews":"full"}}
{"tool":"tower_inspect","arguments":{"view":"status","fields":["id","status","owner"]}}
{"tool":"tower_inspect","arguments":{"view":"status","sinceRevision":41}}
{"tool":"tower_inspect","arguments":{"view":"status","offset":20,"limit":20}}
{"tool":"tower_inspect","arguments":{"view":"roster","agent":"worker-m1","tail":5}}
{"tool":"tower_inspect","arguments":{"view":"diff","missionId":"M7","stat":true}}
```

`sinceRevision` uses the per-row `revision` stamps. Only the spawn, interrupt and
roster writers stamp rows (spawn reserve/outcome, interrupt, and roster
observation/retirement/watchdog changes); `tower_plan`, `tower_mission`,
`tower_complete`, `tower_test` test-run receipts, merge, review and the worktree
writers (`tower_spawn` provisioning, `tower_rebase`, `tower_teardown`) bump
`state.revision` without stamping rows, so a positive value omits those changes.
Test receipts live in `testRuns` and appear only in `missionId` detail, never in
list rows; each receipt carries a durable `id` (`run-N`) that a completion check
can cite as `runId`. In the JSON dashboard, `missions` is the filtered mission list and
`roster` is the filtered roster row **count**; roster rows themselves come from
the `roster` view (`agent`/`tail`), which ignores `sinceRevision`.
`status` with `missionId` returns that mission's projected detail and ignores
`sinceRevision`; archived summaries carry no stamp, so `includeArchived` adds
none for a positive value. Pass `0` to read every row (no filter). The filter
applies to the JSON output only: `format:"markdown"` always renders the full
board. `compact` on `doctor` returns `{ok, total, counts, checks}` (#368): `total` is
the full check-row count, `counts` gives the count per status (`pass`/`warn`/
`fail`/`skip` always present, any other reported status added, summing to
`total`), and `checks` keeps only the non-passing rows, each with its complete
original `detail`, `action` and copy fields. Passing rows are omitted — their
number is `counts.pass` — so a smaller doctor report never hides a failure or a
warning. `checks:true` alone still returns every check row in `{ok, checks}`
without the diagnostic sections, and the default report stays the full
diagnostic. The same idea bounds the finding ledger:
`tower_finding({op:"list",compact:true})` keeps `counts`/`total`/`filtered`
and a whitelisted identity/locator/status row, omitting metadata and prose,
while the default list and single-id reads stay full. With `missionId`, the detail also carries
`turns`: the last three turn-ledger records for the mission (see
[the turn ledger](#the-turn-ledger-who-produced-a-commit-295)).

`reviews` selects how much of each review row a `missionId` status detail returns
(#250). `verdicts` (the default) keeps one bounded header per review row —
`{id, seq, round, status, mergeVerdict, reviewer, reviewerRole, reviewedCommit, at}`
— and drops `notes`, `findings`, `decision`, `checks` and other prose. `none`
returns `reviews: []`. Both bounded modes add `detail.reviewCount`, the number of
linked review rows loaded into the detail window (the newest up to ten; it is
not necessarily every round ever recorded). `full` returns the previous reply
modulo key order: the same top-level envelope (numeric `archivedMissions` and
the `archive` view) plus the complete review array and no `reviewCount`. The
default changed from `full` to `verdicts`; pass `reviews:"full"` to read review
bodies. `verdicts` and `none` differ from that old reply only in
`detail.reviews` and the added `reviewCount`. Archived missions follow the same
projection. `detailFields` keeps exactly the named top-level keys of the final
`detail` (after the review projection and the `turns`/`attempts` enrichment;
unknown keys are omitted). `fields` keeps projecting only the `missions` rows
and never lands on `detail`; `detailFields` never changes the `missions` rows.
`reviews` and `detailFields` are accepted on every view and on `status` without
`missionId`, where they are ignored. A `missionId` read preserves the historical
top-level envelope for hot and archived missions alike: it reads the compact
archive index once so `archivedMissions` stays the numeric count (or `null` with
`archive.unreadable: true` and its message when the index is unreadable) and
`archive` stays the archive view. It still never calls the whole-index `status()`
path or assembles the mission index: only the requested mission is enriched, and
a hot mission's reply adds no archived summary rows to `missions` (an archived
mission still loads its archive summary and record).

### Synchronous read fast path and bounded inspect views (#349)

Tower tools stay synchronous by default: #349 shortens the reads instead of converting a tool to async. (2.13.0 later adds only an explicit opt-in `async:true` on `tower_merge`, `tower_verify`, `tower_test` and `tower_complete`; see [Durable jobs](#durable-jobs-259-adr-0013).) The measured before/after table on the six-fixture matrix is in [performance report #349](../operations/perf-349.md).

- **Repository resolution cache (`adapters/repo-cache.js`).** `resolveRepo` caches only successful resolutions and re-validates each hit from the filesystem facts that define the answer: the `.git` entry/pointer, `commondir` and `HEAD` (attached branch). A checkout/switch, repository deletion or recreation, linked-worktree move/removal and any unreadable fact is a miss; error paths never store a failure. Every probe-backed cache (repository resolution, worktree registry and status, commit-range facts and structured range entries) captures its validation fingerprint **before** starting Git and stores the answer only when the post-probe fingerprint is still identical (Rework F293-4): an edit, config change, branch switch or worktree add/remove racing the probe skips storage instead of caching an old answer under the new stamp. The per-call frame memo from #240 still collapses duplicates inside one call.
- **Filesystem Git facts.** Branch tips, remote refs and the recorded base/anchor are read from loose or packed refs in the shared git dir (`app/refFacts.js`) and fall back to the original Git command for unusual/missing refs. The worktree registry (`git worktree list --porcelain`) and checkout status (`git status --porcelain=v1 -z`) are cached against filesystem stamps covering HEAD/index/config/exclude and every working-tree entry (`adapters/worktree-cache.js`, `adapters/worktree-change-cache.js`): any workspace edit, staged or committed change, add/remove, branch switch or repository-config edit forces a fresh probe. The status probe runs `git --no-optional-locks status --porcelain=v1 -z`, so this read path never rewrites the index stat cache; a probe whose fingerprint still moves (for example a concurrent edit or config change) skips storage, and a later stable probe answers from cache. Immutable commit-range facts (merge-base, name-status, numstat, log, and patches up to 512 KiB) are cached only when both endpoints are full lowercase commit ids (`adapters/range-cache.js`); symbolic ranges such as `main..HEAD` are never cached. Worktree ownership (`adapters/worktreeOwnership.js`) proves the ordinary attached worktree from its `.git` entry, HEAD and `commondir`, and keeps the original Git probes for every mismatch or unusual layout.
- **Single snapshot with cached validation (`adapters/stateFile.js`, `app/read.js`).** A read-only `tower_inspect` load reuses one parsed, schema-and-semantics validated state snapshot while the state file's stat identity (finite positive mtime/ctime/size plus inode) is unchanged; a state write, migrated/newer/corrupt document or any error drops it immediately. An in-memory or synthetic store whose stat reports only a zero mtime has no provable identity, so snapshots are disabled for it and every read parses fresh (Rework N372.1). Mutation loads and `persist:true` always parse and validate fresh. Derived lookups (task/review/finding maps, the per-call branch-tip map) are computed from that one snapshot rather than by reloading the document per sub-view.
- **Bounded activity tail (`adapters/activity-tail.js`).** `readActivityTail(file, limit)` walks the live log and then rotated segments newest-first in 8 KiB windows from the end and stops as soon as `limit` valid lines are collected. The result is chronological and still tolerates corrupt/truncated lines; a read path never reads or parses the whole activity log to show its tail. An unterminated/corrupt line longer than `ACTIVITY_TAIL_MAX_LINE_BYTES` (1 MiB) is skipped like any other corrupt line while scanning backwards in bounded chunks, without holding or repeatedly concatenating its bytes (Rework N372.3); valid lines older than it are still returned.
- **Read paths write nothing.** Status, roster, findings, diff, doctor, `tower_finding op:list`, `tower_batch action:status`, `tower_recover action:status`, `tower_resource action:status` and `tower_import op:"map" action:"status"` write no state, activity, board or lock file. Mixed read/write tools pass a board predicate (`host/tool-runtime.js`): only their mutating operations refresh the board. `preflight` keeps its #294 contract — a complete evaluation appends only its one `gate.aggregate` activity row and never writes state, board or lock files; a partial evaluation writes none.
- **Bounded diff and doctor.** `diff` has a 10000 ms read budget (`app/read.js`, `DIFF_BUDGET_MS`) and `doctor` has a 10000 ms read budget (`host/doctor.js`, `host/inspect-budget.js`, `DOCTOR_BUDGET_MS`). Every Git probe receives an abort signal and the remaining time; doctor worktree status probes overlap with a bounded concurrency of 6 behind one registry read, and `assertWorktree` reuses that registry read for the call. Normal inputs keep their exact pre-#349 shapes and add no marker keys; `maxBytes` truncation of a patch remains the ordinary `truncated:true` with no degradation markers. When the budget is exceeded, a Git probe times out, or a patch exceeds the Git adapter output buffer, the view returns explicit partial data: `diff` adds `degraded:true`, `budgetExceeded:true`, `truncated:true`, `degradedReason`, `budgetMs`, `elapsedMs` and `hint` (with empty `files`/`commits`/`patch` when the range could not be read). `diff` with `stat:true` runs its `git diff --numstat` probe inside that same budget, abort signal and raced deadline as part of the single `tower.diff` call (Rework F293-3); the view never issues a follow-up probe on its own or on possibly empty degraded refs, a stalled/overflowed numstat returns the same explicit degraded markers with no fabricated `stat`, and a successful `stat:true` result keeps its historical shape (`{...rest, stat}` with no `patch`/`truncated`). `doctor` returns `ok:false`, the same explicit `degraded`/`budgetExceeded`/`truncated` markers plus `degradedReason`, `budgetMs`, `elapsedMs` and `skippedChecks`, a warn `budget` check row, and partial warn rows for `worktrees`, `worktree-links` and `worktrees-orphans` naming what was not checked. When the budget expires during worktree inspection the `worktree-links` audit did not complete (or never started): it is listed in `skippedChecks` and reported as an explicit **warn** partial/not-checked row saying how many worktrees were link-checked and that the result is not a clean pass — never `pass`/`no dangling or unrecorded worktree links` (Rework F293-2); only a completed audit uses the ordinary link renderer. A probe that ignores its abort signal is still bounded by the raced deadline. No tool became asynchronous.

### The aggregate gate reports, it does not block (#294)

A complete `tower_inspect({ view: "preflight" })` writes exactly one
`gate.aggregate` activity row — a `status:"partial"` evaluation writes none,
because a truncated read is not a verdict — naming the mission, the branch tip
it judged, the base it compared against and how many of the declared checks are
corroborated at that tip (`corroborated N/M declared checks`). The row reuses
the same resolution as the `checks-unverified` warning and records what the gate
saw; it is not a second opinion, changes no blocker and does not make
`tower_merge` wait.

`tower_inspect({ view: "doctor" })` adds one advisory `aggregate` line that
reports the newest usable full-gate row (whose base is at or behind the current
base), with N counting the merge commits since, in one of three states:

- `aggregate: last full gate passed at <sha>; N mission(s) merged since` when
  the row's `ok` is true;
- `aggregate: last full gate completed with blockers at <sha>; N mission(s)
  merged since` when the evaluation completed but the gate refused — a refusal
  is never reported as a pass;
- `aggregate: no recorded full gate` when there is no usable row.

The line is always `warn`: it never fails and never changes the doctor's `ok`.
Neither the row nor the line gates anything; they make a stale release wave
visible, and the runbook step that reads them is in
[the release checklist](../guide/release.md#1-prepare-the-release-commit).

### A receipt may only claim what was executed (#279)

`tower_test`, the automatic `tests` check and every test-class `tower_verify`
check read the runner's own summary, not only its exit code. `node --test` (and
`tap`) exit `0` when the selection matched nothing — a broken glob, a stale
`--test-name-pattern`, a renamed file — so a zero exit is a pass only when the
runner reports at least one executed test.

A run that exits `0` and reports zero tests is **inconclusive**, never
`passed`:

- the stored receipt keeps `ok:false` and `exitCode:0`, carries the runner's last
  output line (`stdoutTail`), and adds
  `inconclusive:true`, `reason:"no tests ran: the command exited 0 without executing a test"`;
- `tower_test` returns the same verdict (`ok:false`, `inconclusive:true`,
  `reason`) instead of a green receipt;
- `tower_verify` reports the check with `status:"inconclusive"`,
  `inconclusive:true` and the same `reason`, and because no check passed the
  call's top-level `ok` is `false`, so the turn can never be recorded as passing
  evidence;
- `tsc` and every non-test check keep the exit-code rule: a type check that
  compiled no file is still what its exit code says.

A test-class run whose output carries **no** summary line at all is the other
unknown (#320): the command exited `0`, but nothing in its output says a test
executed. `tower_verify` reports it as `inconclusive` with its own
`reason:"no test-runner summary: the command exited 0 but printed no test count"`:
the count is unknown, not zero. `tower_test`'s declared discovery commands parse
their configured format, so output the parser cannot read is already
`malformed-output`, never a pass. A non-zero exit is still `failed`, summary or
not.

Test-class children are spawned with `ELECTRON_RUN_AS_NODE=1` when Tower itself
runs inside Electron (#320), so `process.execPath` starts as Node instead of a
second app instance. The variable is on the discovery environment allow-list;
nothing else about that filtered environment changes.

An inconclusive run is not a failed run — nothing proved the code wrong. It is
also not evidence — nothing proved the suite green. Re-run with a selection
that executes tests, or with a runner that prints its summary.

### What an acknowledgement means (#253)

`tower_inbox` acknowledges the direct messages it returns. The acknowledgement is a
durable timestamp per reader, `ackAt: {<reader>: <ms>}`, written by the read that
returned the message under the same single state lock and in the same revision
as the rest of the page — not re-derived from `readBy`/`readAt` at display time.
A broadcast has no single addressee to answer: it is recorded per reader in
`readBy`/`readAt`, its `ackAt` stays null, and no acknowledgement is invented.
`readBy` and `readAt` keep their old meaning; a message read before `ackAt`
existed is backfilled from its `readAt` on its next read, so one read of a
backlog settles every entry once.

The reply also reports the queue's shape without reading any body:

```json
{"reader":"tower","counts":{"pending":3,"deadLetter":1,"total":49}}
```

- `pending` counts messages that still need a decision: direct messages whose
  intended target has not acknowledged them yet, excluding dead letters (they
  can never be answered) and settled legacy ordinary child endings (#333). A
  broadcast has no addressee, so it is never counted. A child that finishes
  normally — cause `report` with its roster row healthy and terminal
  (`inactive`) — is recorded in the attempt ledger and writes no inbox message
  at all. A stored message that carries the structured attempt fields (`kind`
  and/or `cause`) is therefore always an abnormal ending and stays pending until
  acknowledged, even when its cause is `report` and its row is `inactive` or is
  later retired by a replacement. Only queued text-only legacy notifications —
  no `kind` and no `cause`, addressed to `tower`, with the subject exactly
  `<name> died: report` / `<name> ended: report` or a body line matching the old
  template `attempt <id> for <name> on <missionId> ended: report` (optionally
  ` (signal)` then `.`) — may be settled from the roster row: they do not
  inflate `pending` while that row is `inactive`, or was later `retired` by a
  replacement after the report, and they stay visible on a plain read until read
  so history is not rewritten. Such legacy rows cannot distinguish an ordinary
  report from an abnormal one; every other row state, and ordinary mail that
  merely mentions `ended: report`, still counts as pending. The rule is derived
  from the stored message and roster row; no stored state is migrated.
- `deadLetter` counts messages whose target roster row is `retired`, `failed`,
  `missing` or `interrupted` **and** whose mission has no live replacement row.
  Each returned message carries `deadLetter:true` when that applies. Dead letters
  are visible, not errors and not silently dropped: mail to an `inactive` or
  `stale` row, or to a mission that still has a live row, stays pending.
- `total` is every recorded message.

The counts describe the whole message store, not the reader's slice. There is no
new input key: `limit` and `include_read` keep their meaning, and an
`include_read` read re-reports the same acknowledgements (a second read
acknowledges nothing new and writes nothing).

`tail` bounds one target at a time. With `agent` it caps that agent's activity
summaries on the `status` and `roster` views; on `roster` without `agent` it keeps
the newest N rows. `status` without `agent` renders the dashboard, which has no
bounded tail, so that combination is refused with `invalid-argument` naming
`agent` instead of being silently ignored.

### The status paging contract

`status` without `missionId` returns one page of JSON and describes that page, so
a caller can predict the next call from the reply alone (#233). Naming a mission
is still the cheapest read; paging is what to use when a listing is unavoidable.
`format:"markdown"` is the exception: it renders the whole board and does not
page.

| Field | Meaning |
|---|---|
| `limit` | The effective page size actually applied: the requested `limit`, clamped to 1–100, or **20** by default. Echoed on every paged response, so a clamped request is never a surprise. |
| `offset` | The page start actually applied: the requested `offset` when it is a positive integer, otherwise `0`. |
| `total` | How many missions match the current filter (`includeArchived`, `sinceRevision`, …), not just this page. |
| `nextOffset` | The `offset` of the next page, or `null` on the last page. `offset + missions.length < total` is the same test. |

Three properties follow, and none of them depends on the size of the state:

- **A page is bounded.** `missions.length <= limit`, and `limit <= 100` even when
  the caller asks for more, so no call can return a whole large table — the
  incident behind #233 was 104 missions and 422 roster rows in one reply.
- **Paging terminates.** Walking `nextOffset` (`0, nextOffset, …`) reaches
  `total` in `ceil(total / limit)` calls and the last page reports
  `nextOffset: null`. An offset past the end is an empty page with
  `nextOffset: null`, never an error.
- **Pages are stable.** Pages are cut from the same ordered id list, so the union
  of a walk is every matching mission exactly once, in dashboard order.

`missionId` replaces paging rather than combining with it: it returns that one
mission's row plus `detail` (with `reviews` defaulting to `verdicts` and
`detailFields` able to select top-level detail keys) and ignores
`offset`/`limit`/`sinceRevision`. A `missionId` read does not assemble the whole
mission index — only the requested mission is enriched — but it still reads the
compact archive index so its top-level numeric `archivedMissions` and `archive`
view match the historical reply. On the
`roster` view the same narrowing is `agent` (one row plus its bounded activity
tail) with `tail` capping that tail (default 5, max 50); without `agent`, `tail`
keeps the newest N rows instead. `doctor` uses `compact` (counts plus
non-passing rows only) or `checks` (all check rows without diagnostics) for its
bounded form. Messages are never part of a status page: read them with `tower_inbox`,
which pages on its own `limit`.

### What a dead worker leaves behind

When the watchdog marks a row `stale` (the catalog stopped answering past
`spawn.staleMs`), the sweep also records the residue that worker left, so nobody
has to reconstruct the death with `git status` and a hunk-by-hunk read of the
diff (#231). One record, counts and shas only:

```json
{"at":1760000000000,"filesChanged":3,"branch":"tower/m7-…","tip":"4f2a…","dirty":true,"cause":"interrupted"}
```

`filesChanged` is the `git status --porcelain` entry count, `tip` is the worktree
`HEAD`, `dirty` is `filesChanged > 0`, and `cause` (absent when there is none) is
the bounded reason the row already carried. Every string field is capped at 120
characters; the record never holds file contents, a diff, or a per-file list, and
a missing worktree degrades to `filesChanged: 0` instead of failing the sweep.

It surfaces in exactly two places, and neither is a default page:

- **Per-agent detail only.** `tower_inspect({view:"roster",agent:"worker-m1"})`
  returns it as `agent.residue`; `compact:true` keeps the identity fields and no
  residue. The default `roster` table, the `/tasks` panel, and the `status`
  dashboard never carry it, so a long mission cannot grow them.
- **The successor's spawn.** A worker death is copied onto the mission as
  `predecessorResidue`, `tower_spawn` copies that onto the new roster entry
  (`report.rosterEntry.predecessorResidue`), and the worker briefing renders a
  `A previous worker on this mission died before completing:` paragraph with the
  real count, branch and tip. A clean predecessor leaves no record and no
  paragraph.

Only a worker death is mission news: a dead reviewer keeps its own per-row
residue but never becomes a "previous worker" paragraph in a worker briefing.
The record is the most recent worker death, not a history — a dirty death
replaces the previous record and a clean death erases it, so the paragraph
always describes the immediate predecessor. An F73 revival deletes the row's
residue and, when the mission record names that row, the mission copy: a worker
proven alive is not a death. An accepted `tower_complete` clears the carry-over
too, because the successor has resolved what the warning described, so a fix
worker spawned for a later review round hears about no old death.

Each death appends one `watchdog` activity line after the usual
`stale <names>; idle <names>` line: `residue worker-m1: 3 file(s) changed on
tower/m7-… at 4f2a…`. The recovery procedure is the runbook's
"A worker died mid-mission".

### A live child that yields nothing (#309)

`running` only says the catalog still lists the agent. In the 2.9.13 wave a
worker was listed `running` for 75 minutes with zero edits and a 743 KB session,
and the only way to notice was a manual `git status` in its worktree. The roster
now records what each activation has *produced*, sampled from the mission
worktree alone — never from a session transcript:

| field | meaning |
| --- | --- |
| `spawnedAt` | when this activation started; a `wake:true` row gets a fresh one, never the previous turn's |
| `lastEventAt` | the last instant the row showed life; starts at `spawnedAt` and advances only on observed work (a new edit set, a commit count that moved, a fresh file mtime) — never on a catalog sighting |
| `lastWriteAt` | the newest mtime among the changed files; `null` until the child writes something, monotonic afterwards |
| `edits` | working-tree entries with changes (`git status --porcelain` count) |
| `commits` | commits after the activation's own start (`progressBase..HEAD` via `git rev-list --count`); the first sample pins `progressBase`, and a wake resets it so the resumed turn starts from the real `HEAD` and reports 0, never the previous turn's count |
| `progressUnknown` | the last sample could not be read; the facts are unknown, not zero |

A live row is `stalled` when `now - max(lastWriteAt ?? spawnedAt, lastEventAt) >
STALLED_WINDOW_MS`, where `STALLED_WINDOW_MS` is 20 minutes (a module constant
in `host/tool-progress.js`, not a config key). `tower_inspect({view:"roster"})`
derives the verdict at read time, so a row that crossed the window since the
last tick is flagged on the next read, and renders the numbers that justify it:

```json
{"name":"worker-m1","state":"active","stalled":true,
 "progress":{"edits":0,"commits":0,"lastWriteAt":null,"lastEventAt":1760002460000,
             "lastWrite":"never","lastEvent":"41 min ago",
             "summary":"edits: 0, commits: 0, last write: never, last event: 41 min ago"}}
```

A row whose facts are unknown is never stalled: the view reports
`stalled:false` with a `stalledReason` naming the failure (`facts unknown: git
status failed`). The same goes for a row with no sample yet and for a window that
is disabled. Unknown is not evidence of work either: it neither enters nor
leaves the verdict, so a later sample resumes the same transition instead of
writing a second row.

Sampling is bounded and cheap. On each watchdog tick that reaches the roster
sweep, the host samples every live row that records a checkout it owns:
`store.stat` on the worktree, one `git status` (`worktreeChanges` when the
adapter has it) and one `git rev-list --count`, each git read carrying a 2 s
timeout, plus at most 32 file mtimes. A survey row is never sampled, and neither
is a reviewer row: both placements are read-only (the shared or detached survey
checkout, and the detached review checkout a reviewer preset has no shell to
write to), so the dirt and commits around them are not that child's progress,
and a write-based verdict would flag every long read-only review or survey. A worktree that is missing records nothing; any read that
fails marks the sample unknown instead of writing zeros. The facts and the
verdict are written only when something moved, so an idle child costs two git
reads and no state write per tick.

Transitions are their own news: exactly one `stalled <name>: <numbers>` activity
line when a row enters the verdict and exactly one `recovered <name>: <numbers>`
line when observed work ends it. Both are ordinary `watchdog` lines appended
under the state lock, so the activity tail
`tower_inspect({view:"status"})` already renders shows the transition
without a special read, and a tick that sees the same verdict writes nothing.

### Inference health on the roster (#365)

`stalled` measures worktree progress only (#309). A child whose provider is
retrying can be alive and thinking with zero edits for longer than the window.
`tower_inspect({view:"roster"})` therefore carries three additive, read-time
fields per row and on the non-compact single-agent roster reply (`compact:true`
keeps only `{name, role, missionId, state}`, and the `status` view is
unchanged):

| field | meaning |
| --- | --- |
| `health` | `working`, `retrying`, `idle` or `unknown` |
| `modelRetries` | highest `retry` recorded across the Host `llmRetry` projection entries for the current step; present whenever `health` is known, absent for `unknown` |
| `healthReason` | bounded stable token naming why `health` is `unknown`; present only with `unknown` |

The observation comes from the live Host, not from files or transcripts:

- `ctx.get('agents').get(agentId)` is the live-agent registry. A live agent's
  `status` is `running` or `idle`. No handle means no live agent and yields
  `health:"unknown"` with `agent-not-live`; that alone is neither `idle` nor
  `stalled`.
- For a live agent, `ctx.get('sessionProjections').stateOf(agent.session,
  'llmRetry')` reads the `llmRetry` session projection registered by the Host
  `llm-retry` plugin (stateVersion 1; not a wire projection). `agent.session`
  is passed as an opaque handle; Tower never reads session logs, transcripts or
  events. The state is a plain record keyed by provider and policy, each value
  `{retry: integer >= 0, retryId: string}`. `modelRetries` is the highest valid
  `retry` across entries, or 0 for an empty record.

The verdict is:

- `running` + readable `llmRetry` record with a positive retry ->
  `health:"retrying"`, with `modelRetries` set to that highest value. The Host
  sets `llmRetry` on `llm/retry` and resets it to `{}` on `step/start` or
  `turn/end`; `llm/retry-started` does not reset it. A non-empty record on a
  running step therefore means "the current step has attempted provider
  retries". It remains after a retry succeeds until the next step or turn
  boundary, so `retrying` does not prove the child is sleeping or in backoff at
  this instant, and the projection has no timestamp: Tower does not report
  `lastModelActivityAt` or a retry time.
- `running` + a valid empty or all-zero record -> `health:"working"`,
  `modelRetries: 0`.
- live `idle` -> `health:"idle"`. `modelRetries` is 0 unless a readable
  projection reports a residual value; that residual never makes an idle row
  `retrying`. Idleness comes from the live `status`, so an unavailable or
  malformed projection does not turn a live idle row `unknown`.
- Anything uncertain -> `health:"unknown"` with `healthReason` and no
  `modelRetries`: missing or hostile agents service (`agents-unavailable`,
  `agents-lookup-threw`), throwing agent lookup (`agent-lookup-threw`), no live
  handle (`agent-not-live`), unreadable or unexpected status
  (`status-unavailable`, `status-unknown`), missing session
  (`session-unavailable`), missing or unavailable projection service or
  `stateOf` (`projections-unavailable`, `projections-lookup-threw`), throwing
  projection read (`projection-read-threw`), undefined projection state
  (`projection-unavailable`), or a record/entry that is not a plain object
  with a finite nonnegative integer `retry` (`projection-malformed`). A blank
  or non-string `agentId` is `invalid-agent-id`; an unexpected catch-all is
  `probe-threw`. Tokens are fixed strings, never Host error text, and the probe
  never throws into the view.

The boundary and limits:

- This is the shape verified on the installed DSH desktop Host 0.3.0-rc.4. The
  read seam is `sessionProjections.stateOf`, which that Host marks deprecated
  and logs once per registry; it is guarded and optional, so if a Host lacks it
  or changes the projection the fields degrade to `unknown` rather than
  guessing. Unknown is not evidence of a stall and not evidence of work.
- Only selected rows are probed, once each, synchronously: `agent`/`tail`
  narrow the roster first. There is no catalog, transcript, timer or polling
  read. No new config key, schema field, tool argument, state write or activity
  row is added; `health`, `modelRetries` and `healthReason` are recomputed per
  read and never persisted on the roster row.
- `stalled` and `progress` keep the #309 worktree rules unchanged. A retrying
  child with zero edits is `{health:"retrying", stalled:false}` before the
  20-minute window and `{health:"retrying", stalled:true}` after it; a working
  or unknown child crosses the same worktree window independently.

### Bounded catalog reads (#239, #286, #316)

Every roster observation goes through one entry point, `observeCatalog` in
`host/tool-observers.js`. It is bounded twice: each parent catalog read races the
caller's `AbortSignal` against `OBSERVE_PER_PARENT_MS` (20000 ms, the same value
as `OBSERVATION_DEADLINE_MS`), and the whole observation against
`OBSERVE_DEADLINE_MS` (30000 ms), with at most `OBSERVE_CONCURRENCY` (4) reads in
flight. The budgets are module constants, not config keys, and they are always
below the host tool deadlines. The bound is a bound, not a cache: a later call
reads the catalog again. The same reader backs the merge/rebase/spawn gates, the
`tower_init({op:"adopt"})` pass, `tower_send`, `tower_interrupt`, the watchdog
sweep, and the status, roster and preflight views.

One call is bounded by its caller's budget instead of those constants: the
`tower_spawn` pre-flight's own read. The pre-check forwards the resolved
`spawn.preflightTimeoutMs` and the reader takes one headroom term
(`TOOL_DEADLINE_SLACK_MS`, 60000 ms) off it for the phases that follow the read,
so the read window is `max(min(20000, budget), budget - 60000)` — 120000 ms at
the default 180000 ms budget. Above the reader's 20 s floor the observation therefore expires *before* the
pre-flight deadline, which is what lets the refusal name the budget the operator
can raise; at or below that floor the window is the budget itself, so the
pre-flight deadline may win instead and the refusal falls back to its own copy
naming the same key. The config maximum applies before the share is taken. With no explicit bound and inside a `tower_spawn` call
frame, the read inherits the same derivation (#316).

A read that times out, is aborted, or fails is named, not dropped: the
observation keeps one entry per requested parent and lists every parent it did
not cover in `unfinished:[{parent, reason, elapsedMs}]`, where `reason` is
`deadline`, `aborted` or `unreadable`. Timed-out and aborted reads are normal
outcomes; only a broken roster view throws. A parent that answered with an empty
descendant list is complete but non-authoritative (#F73), so it is not
`unfinished`.

The tools report the partial shape instead of looking complete. `tower_inspect`
views add a top-level `observation:{unfinished, elapsedMs, deadlineMs}` only when
at least one parent is unfinished; `status` carries it for the single-agent read
and for `includeGate`, `roster` for the table and single-agent reads, `preflight`
answers `status:"partial", phase:"activity"` with one named `unfinished` row per
parent (plus any downstream check that did not finish), `tower_send` attaches it
to the delivery result, and `merge`/`rebase`/`teardown`/`adopt` attach it to their
result. A parent that timed out is `unavailable: observe-timeout` with
`parentAuthoritative[parent] = false`, so a partial read can never prove absence
and never feeds the watchdog's stale count.

A `preflight` observation is scoped to the mission in play (#339): it reads only
the parent catalogs of that mission's live roster rows, and reads none when the
mission has no live rows, so an unrelated hanging parent cannot spend its
budget. When the activity read still times out or leaves a parent unread,
preflight keeps `status:"partial"` and `partial:true` but still evaluates the
deterministic merge gate and computes the ordered plan from the observation it
has (an unobserved catalog is passed as no parent proven `ok`, never as clean).
The partial result keeps the real `blockers`, `order`, `cycle`, `warnings` and
`checks`, sets `liveness:"unproven"`, and appends a `liveness-unproven` warning;
live roster rows whose parent could not be read also carry the gate's
`worker-status-unknown` blocker. The gate and state/plan get a bounded 15000 ms
verdict grace after the activity budget, inside `tower_inspect`'s declared
90000 ms limit. A partial evaluation still writes no `gate.aggregate` row and is
never a clean verdict; `tower_merge` re-evaluates the gate itself and does not
treat a partial preflight as approval.

A spawn pre-flight that sees a timed-out catalog refuses instead of starting a
worker: `[tower:spawn-unavailable]` with `details {phase:"observe",
reason:"observe-timeout", elapsedMs, budgetMs,
observation:{timedOut, parents, deadlineMs, unfinished:[{parent, reason}]}}`.
The message names the budget that sized the read and the knob that raises it
(`spawn.preflightTimeoutMs = N ms`), and a `nextAction` that first offers a
retry, then raises `spawn.preflightTimeoutMs` so one full catalog read fits
inside the pre-flight, and finally names the adopt `retireUnreadable` operator
confirmation, so a wedged catalog is never resolved by hand-editing
`state.json`. The spawn never claims the row is stopped; it says the row stays
unproven until the catalog answers or the operator retires it.

The watchdog runs one pass at a time (single-flight: a second call while a pass is
running returns `skipped:"in-flight"` instead of stacking reads), bounds the whole
tick (180000 ms) as well as each catalog read, and records, per repository, the
last pass — duration, parents read, timed-out parents, unfinished parents, failed
reads, last skip — plus that repository's lifetime completed/skipped/hung counters.
A timed-out pass turns the row `warn`; a refused beat belongs to no repository, so
it is reported as process-wide detail (`N skipped, H hung`) rather than as one
checkout's verdict — a wedged catalog cannot look like an idle one. The counters are keyed by repository root, so one checkout's degraded
pass never warns another checkout, and the row follows the last completed pass for
the repository being inspected: a clean pass clears an earlier `warn` while the
lifetime numbers stay in the detail. `tower_inspect({view:"doctor"})` renders the
row as warn-only `catalog-observations` (next to `observation`): a pass that
skipped or left parents unfinished is `warn`, never `fail`, because health cannot
depend on a remote catalog answering.

### The attempt ledger: every death has a cause

A roster row alone cannot say why a child stopped: after a restart it is a state
with no story. `state.attempts` is the durable ledger behind every spawn (#265).
It is an optional top-level array — no schema-version bump, like `baseCommit` —
and one record is:

```json
{"attemptId":"attempt-…","missionId":"M7","rosterName":"worker-m7","agentId":"child-3","startedAt":1760000000000,"endedAt":1760000012345,"at":1760000012345,"state":"ended","cause":"provider","code":"tool-internal","signal":null,"message":"provider crashed: 503","lastEvent":"activation failed after the child started","checkpointId":null,"resumable":true,"remedy":"wait for the provider to recover, then spawn a replacement; the worktree is kept","partialOutputRef":null}
```

The record shape is fixed, and every field beyond the original ledger is optional,
so a document written before them still validates on schema version 5: `at` repeats
the ending time, `resumable` says whether spawning a replacement can resume the
work, `remedy` is the concrete next step the notification repeats, and
`partialOutputRef` is a durable pointer to output the dead child left behind (`null`
when none). An open record carries none of them.

`tower_spawn` writes the `started` record **before** it reserves the row or calls
`startActivation`. That ordering is the guarantee: if the process dies in either
window, the next reader still has a started attempt to classify instead of a row
with no cause, or no row at all. `recordSpawn` attaches the child id when the
activation returns.

Every ending is classified through one closed vocabulary: `report` (the child
finished or reported), `crash`, `quota`, `timeout`, `cancelled`, `interrupted`,
`provider`, or `unknown`. Only `tower_interrupt` may write `interrupted`.
`unknown` is never terminal: it records that the cause could not be observed yet
and leaves the attempt `started`, and the next **authoritative** observation must
resolve it to a concrete cause (a catalog-confirmed disappearance is `crash` — the
row vanished without a report — an inactive row is `report`, a reaped stalled
reservation is `timeout`). That is the
#241 rule applied to deaths — an unknown observation never becomes a state fact.
A `failed` row is bookkeeping, not an observation: the post-activation refusal
path writes `failed` while the child it started may still be running, so an
authoritative catalog that still reports that child `running` keeps the attempt
open until the child stops.

The vocabulary names the death, not the tool that caused it. #265's design table
therefore maps onto it: `report`, `timeout`, `quota`, `provider` and `unknown` keep
their names; a deliberate **kill** is `cancelled` before activation and
`interrupted` for `tower_interrupt` (only the interrupt writer may record it); and
a **catalog-confirmed** disappearance is `crash` with `code:"catalog-confirmed"` —
the child did not report, an authoritative catalog proved it is gone. A cause no
reader can classify is `unknown`, never silence: it stays open, records the
observation in `lastEvent`, and the next authoritative sweep classifies it. An
open attempt carries no ending fields, so it has no `remedy` of its own — the
remedy arrives with the classified ending.

An unexpected ending (`crash`, `timeout`, `quota`, `provider`) must not leave its
mission `active` with no live worker. The same state write that closes the attempt
marks the mission `blocked` with the `worker-died` blocker, whose text names the
attempt, the cause and the remedy — spawn a replacement, or clear the blocker
deliberately. A mission with another live roster row is left alone; `report`,
`cancelled` (a deliberate stop) and `interrupted` settle the row without blocking.
`tower_inspect({view:"status",missionId:"M7"})` projects the last ten attempts,
open or ended, newest first; `tower_inspect({view:"doctor"})` adds the
`dead-attempts-recovery` row, which warns while a dead attempt has no replacement
on a mission that is not settled, and an open attempt older than the orphan grace
with no roster row at all.

Every ending is written once, under one state lock, by one writer: the attempt's
end and the roster transition (`failed`, or `interrupted` for a deliberate stop;
an ordinary `report` leaves the row `inactive`). The per-cause helper (#333)
drives the attempt writer's activity wording: `report` is never called a death —
`<name> ended: report — attempt <id>` when `recordAttemptDeath` closes the
attempt (including the swallowed-outcome fallback), and `<name> ended: report
(attempt <id>)` when a sweep resolves it — a deliberate interrupt says
`<name> interrupted` in those lines, and every other terminal cause keeps
`<name> died: <cause>…`. The normal `recordSpawnOutcome` and `recordInterrupt`
paths do not use that helper: they log their own spawn line (`<name> <state>:
<outcome>`, for example `worker-m1 inactive: completed`, or `<name> interrupted:
<outcome>`), so a healthy completion is never described as a death there either.

An ordinary ending — cause `report` with the roster row healthy and terminal
(`inactive`) — is not a death and is not a tower decision: its durable attempt
record is written, but it posts **no** inbox message. Every abnormal ending —
`crash`, `quota`, `timeout`, `cancelled`, `provider`, `interrupted`, or a
`report` that leaves a non-inactive row (or no row at all) — posts exactly one
`state.messages` entry addressed to `tower` with `kind:"agent-died"`. The subject
reuses the same per-cause wording: `<name> ended: report`, `<name> interrupted`,
or `<name> died: <cause>`. The message carries the `attemptId`, `missionId`,
`cause` (with `code`/`signal` when known), whether the child can be resumed, and
the next action, so `tower_inbox` is the notification and the deduplication
record at once: reporting the same `attemptId` a second time is a no-op, never a
second message. The guarantee survives a swallowed error: when the outcome write
itself throws, the fallback still records the ending and the mission transition,
so an invisible error cannot become an invisible death. The ledger is capped at
500 records and prunes the oldest **ended** attempt only — a `started` record is
evidence, so it is never evicted.

### The turn ledger: who produced a commit (#295)

The attempt ledger says how a turn ended; `state.turns` says which turns
existed and what each one produced. It is another optional top-level array on
the same schema version 5, so an older document without it loads unchanged:

```json
{"id":"turn-…","missionId":"M7","agentId":"child-3","rosterName":"worker-m7","reason":"wake","openedAt":1760000000000,"closedAt":1760000012345,"outcome":"completed","tip":"a1b2c3d","promptedBy":"message-…"}
```

A turn opens when `tower_spawn` activates a child (`reason:"spawn"`) and when
`tower_send({wake:true})` starts a stopped worker again (`reason:"wake"`,
`promptedBy` is the persisted message id). It closes exactly once, in the same
state write as the fact that ended it: `tower_complete` writes `completed` and
the branch `tip` (best effort: an unreadable ref records `null`), an interrupt
writes `interrupted` and `died` records `died` (a `cancelled` attempt closes as
`cancelled`). At most one turn per agent is open; when a new turn opens and the
previous one has no recorded ending, the lost one is closed as `interrupted`.
An unconfirmed interrupt (`interrupt:true` with `wake:true`) deliberately leaves
the turn open, because the child may still be running (#287).

The ledger is capped at 500 records and prunes only the oldest **closed** turn —
an open turn is never evidence to evict. `tower_inspect({view:"status",
missionId:"M7"})` projects the last three turns in the mission detail; it stays
read-only. The audit it answers is same-agent rework: the newest `completed`
turn names the commit the turn ended on and the wake message that prompted a
resumed turn, while completion and review keep binding to commits.

## Durable jobs (#259, ADR 0013)

`tower_merge` (#259), `tower_verify`, `tower_test` and `tower_complete` (#260)
each accept an optional boolean `async` (default `false`). Absent or `false`,
the handler runs the existing synchronous path and returns exactly today's
result bytes, including merge's `record` and already-landed reconciliation
paths, verify's per-check receipt result, test discovery's lossless payload and
the completion reply. A non-boolean `async` is `invalid-argument` before any row.

`true` keeps the same authorization and validation as today before anything is
minted. For `tower_merge` that is tower-only authorization plus `timeoutMs` and
`record` validation: an unknown mission returns the existing `mission-missing`
blocker shape, a branchless shape throws `invalid-transition`, and a mission
without a worktree returns the existing `branch-missing` blocker. For
`tower_verify` it is worker/reviewer authorization, mission participation, the
closed whitelist and `tests/*.test.mjs` path rules, timeout bounds and the
worktree check. For `tower_test` it is the same actor/worktree checks, the
`tower-tests` component switch and the worktree `package.json`
`tower.testDiscovery` validation; a disabled component, an opted-out or absent
discovery block returns the existing synchronous `configured:false` refusal
payload without a job row. For `tower_complete` it is the full
`tower.checkCompletion` admission (owner, tasks/blockers, commits, artifacts,
cited `runId`/`redProofId`, report size and no unread inbox); a refusal throws
its existing error and creates no row. Bad auth/shape always keeps its existing
error; synchronous output bytes stay unchanged when no abort occurs, and sync
callers use the same pre-write receipt/commit cancellation boundaries as the
background pipeline.

When accepted, the reply is the union's second branch — no `ok` flag:

```json
{"accepted":true,"job":{"id":"job-1","kind":"verify","status":"running","missionId":"M1","requestedAt":1760000000000},"deduplicated":true,"nextAction":"job-1 (verify M1) is running; …"}
```

The same branch is declared for `kind:"merge"`, `"verify"`, `"test"` and
`"complete"`; `tower_merge`'s example names `merge`. The mint and the background
start are separate: one short state lock writes the row, then the task runs in a
fresh detached async-local frame with its own Tower instance (never the
call-scoped Tower or state cache) and its own runtime AbortController signal.
Each kind reuses the one existing pipeline, not a copy, so its synchronous
bytes and the background work cannot drift:

- **`tower_verify`** re-validates the closed whitelist on the fresh Tower and
  runs the same sequential runner: every whitelisted check runs, a failed,
  timed-out, errored, unavailable, inconclusive or non-red check never stops
  the next. Each test-run receipt and each red-proof receipt is recorded with
  the captured `source` (`by`, `role`, `agentId`) and tip binding, but only if
  its write begins before cancellation. Cancellation prevents every new command
  and every new receipt/red-proof write from starting: the signal is checked
  immediately before each write and travels into the recording layer's
  cancellable state-lock wait and pre-write boundary. All checks passed settles
  `completed` with bounded `result:{ok:true, summary, runIds, data}` (the compact
  check list); any non-passed check settles `failed` with catalogued
  `error.code:"tests-failed"`, a message naming each non-passed check/status
  and bounded `details.checks` carrying its `runId`. Receipts or red proofs
  already durably committed — including a write that was in flight and landed
  while the abort raced it — remain real evidence in `mission.testRuns` /
  `mission.redProofs` and are never rolled back. If an abort is observed before
  the next write begins the job settles `cancelled` with `result:null` and a
  `cancelled` error (never a pass) while naming the landed receipts in
  `details.receipts`; if the final receipt/red-proof write was the last action
  and landed, the pipeline returns its actual pass/fail outcome and the job
  settles `completed`/`failed` on that truth. A completed verify job therefore
  never claims `ok:true` when a check failed or was inconclusive; a cancelled
  job never carries a result or claims a pass.
- **`tower_test`** runs the existing `runMissionDiscovery` pipeline on the
  fresh Tower, keeping the `tower-tests` component switch and the "zero tests
  is inconclusive, never a pass" rule. Discovery command and receipt-write
  boundaries follow the same rule: an abort kills/prevents new commands and
  prevents a receipt write that has not begun, so a cancellation observed
  after the command finishes but before the receipt write starts settles
  `cancelled` with no receipt. The receipt write itself checks the signal
  before its lock wait and before the state write; a receipt transaction
  already in flight that lands is returned as real evidence and, because it is
  the final write of this pipeline, the job settles the actual outcome — a
  configured conclusive pass settles `completed` with bounded result
  `runIds:[receipt.id]` and compact counts; a failing, unconfigured or
  zero-tests/inconclusive discovery records its receipt as before and settles
  `failed` with `tests-failed` and bounded diagnostics; a command that
  exceeded the discovery time budget settles `failed` with `tests-timeout`.
  A cancelled job has `result:null` and never claims a passing outcome. A job
  outcome never changes mission status.
- **`tower_complete`** keeps the ordered pipeline: `checkCompletion` validates
  admission at acceptance, background discovery runs when `tests.admission` is
  `complete`, then `tower.complete` re-validates admission in its own
  preparation and settlement/write transaction on fresh state. The discovery
  receipt is recorded before the completion attempt; if its write has not
  started when the abort is observed it is not recorded, while a receipt
  already recorded (including one whose in-flight write landed while the abort
  raced it) remains evidence in `mission.testRuns` if completion is refused or
  cancelled. The linked signal is threaded into the completion state-lock
  wait and the pre-write guards inside the transaction: an abort before or
  while waiting for that lock, or before the completion mutation/state write
  begins, settles `cancelled` and writes no completion (the mission stays
  active with no completion report). Once the completion state write has
  durably landed, the job settles `completed` with the real bounded result
  (including the completed mission projection, commit count and unread count)
  and a `completed` notice even if the abort arrived during or immediately
  after that write; a landed completion is never reported as cancelled, and
  that real `completed` outcome wakes its captured live owner exactly as any
  other completed job below. A
  refusal or other post-acceptance failure settles `failed` with its underlying
  catalogued code (`invalid-argument`, `tests-failed`, `git-failed`,
  `stale-base`, …) and message; no completion write is attempted for a refused
  admission.
- **`tower_merge`** keeps the one merge pipeline (`observeActivity` → gate →
  recorded `mergeIntent` → `gitMutex` → merge → mission record) and its
  `merge.timeoutMs` window, exactly as #259 shipped.

Per owner decision 2 the `merge` job survives the submitting turn interrupt
and is never tied to its signal. A `verify`, `test` or `complete` job is
cancelled with the submitting turn: the tool passes the call's live
`exec.signal` to the runtime only after acceptance, the runtime links it to
the job's own controller (a merge ignores it), and an explicit turn abort
aborts the run signal so the existing adapters kill the running child and the
pipelines observe cancellation at explicit boundaries. A running child is
still killed and settles the job `cancelled` first-wins with
`error.code:"cancelled"`, `result:null`, one `tower-jobs` notice and no wake.

Cancellation is enforced at boundaries before new work or new durable writes,
never by retroactively rewriting what already landed:

- **No new command or receipt/red-proof write after abort.** Verify's per-check
  receipt and red-proof writes and discovery's receipt write (tower_test and
  completion discovery) check the signal immediately before each write; the
  app recording layer (`recordTestRun`, `recordRedProof`) also accepts the
  optional signal and checks it before the lock wait, after acquiring the lock
  and before its state mutation/write, so waiting for the state lock is
  cancellable and an already-aborted call takes no lock and writes nothing.
  The runtime no longer blanket-converts a successful return into `cancelled`
  after the fact.
- **Receipts or red proofs already committed stay evidence.** A transaction
  already in flight when the abort arrives is allowed to land: the committed
  receipt/red proof remains in `mission.testRuns`/`mission.redProofs`, is not
  rolled back, and no later write begins. If it was the final write of the
  pipeline and the actual outcome is reported, the job settles that truth
  (`completed` for a real pass, `failed` with its underlying code such as
  `tests-failed` otherwise). If the abort is observed before another write
  begins, the pipeline throws the catalogued `cancelled` error and the job
  settles `cancelled` with `result:null`; its error names the receipts already
  landed in `details.receipts`, which remain evidence but are never presented
  as a passing job. A cancelled job never carries a result and never claims
  `ok:true`.
- **Completion commit boundary.** The linked signal travels through
  `commitCompletion` into `tower.complete`'s state-lock acquisition and
  pre-write guards. An abort before or while waiting for the lock, or after
  acquiring it but before the completion mutation/state write begins, throws
  the catalogued `cancelled` outcome, writes no completion (mission stays
  active, no completion report, no completed notice). Once the completion state
  write has durably landed, the job settles `completed` with the real result
  (completed mission projection, commits, unread count) and one completed
  notice even if the abort arrived during or immediately after that write;
  it is never settled `cancelled`.

An already-aborted signal is the existing acceptance cancellation and creates
no row; one observed just after acceptance starts no work and still settles the
minted row cancelled. On normal turn completion `exec.signal` is not aborted,
so the job finishes; the listener is removed at settlement/disposal. Plugin
disposal/HMR aborts the runtime controller and suppresses old settlement, so
only `unknown` reconciliation remains for rows that did not finish. Jobs run
only in this DSH process and are not resumed.

**Ledger.** `state.json` gains optional root `jobs` and `jobSeq` at schema
version 5 — no migration, legacy documents stay valid. A row is
`{id:"job-<n>", kind, status, missionId, agentId, agentName, inputDigest,
requestedAt, startedAt, settledAt, host:{pid,boot}, result, error, noticeId,
notifiedAt}`. `kind` is one of `merge|verify|test|complete` (#259 emits `merge`; #260 emits
`verify`, `test` and `complete`); `status` is `running` or a terminal
`completed|failed|cancelled|unknown`. `inputDigest` is sha256 over canonical
JSON of the substantive input with `async`, `full` and `signal` excluded
(repository identity is never an input argument; a `repoRoot` key is refused
before the handler, #277): merge hashes `missionId` plus the supplied `timeoutMs`/`record`;
verify hashes `missionId`, the supplied `checks` and an explicit `timeoutMs`;
test hashes `missionId`; complete hashes `missionId` plus each present
`report`/`result`/`checks`/`files`/`resolves` in canonical key order. `jobSeq` is monotonic; `job-<n>` is never reused. Newest 100
terminal/unknown rows are retained per repository; `running` is never pruned.
Result (`{ok, summary, runIds?, data?}`) and error
(`{code, message, details?}`) summaries are capped at 8 KiB with a
deterministic `… [truncated]` marker; evidence remains in the merge record and
mission records, never copied here.

**Acceptance key and single-flight.** `(kind, missionId, inputDigest)` is the
idempotence key. The same key while a row is `running` returns that job with
`deduplicated:true` and starts nothing; a settled matching row never blocks a
fresh call, which mints the next id. At most one `merge` job per repository may
be active, and at most one repository-code job across all three kinds
(`verify|test|complete`) per mission. A different async key or kind while a job
is active, or any synchronous `tower_verify`, `tower_test` or `tower_complete`
while a repository-code job holds that mission (and a synchronous `tower_merge`
while a merge job is active), is refused with the catalogued `job-active` error
naming the holder in its message and `details.holder`; jobs are not queued and
a sync call with no active holder behaves exactly as before.

**Settlement and notice.** One state-lock transaction is first-wins: only
`running` can enter one terminal status, the bounded `result` or `error` is
written, and one message from the synthetic sender `tower-jobs` is appended to
the captured submitting owner (`tower` for the root session, or the roster
address) through the existing message store. Its id is stored as `noticeId`; the
terminal transaction itself never wakes anyone and leaves `notifiedAt` `null`.
A late or duplicate settlement cannot overwrite a terminal row or append a second notice, and a
notice-store failure leaves the terminal row persisted with `noticeId:null`.
The notice is the durable signal visible to `tower_inbox`; it reuses the
existing inbox counts and acknowledgement rules, and an unread notice still
blocks `tower_complete`. A background failure (for example a gate `stale-base`
blocker, a failed merge/hook, a non-passed verify check, failed or
inconclusive test discovery, refused completion admission, or a thrown
catalogued error) settles `failed` with `result:null`, the underlying code in
`error.code` and its message; it is not a tool error. A cancelled job settles
`cancelled` with `error.code:"cancelled"`; `unknown` is only the reconciled
crash state. Result summaries never claim `ok:true` unless the underlying
work actually passed, and every result/error stays bounded at 8 KiB.

**Owner wake (#262, ADR 0013).** After that terminal transaction commits the row
and its durable `tower-jobs` notice *and* the Tower state lock has been released,
the one background runner that performed a first-wins settlement makes one
best-effort wake handoff for an actual terminal `completed` or `failed` outcome
only. It never wakes for `cancelled` (including a turn-interrupt cancellation
before a boundary), `unknown`, crash/reload reconciliation, a duplicate or late
settlement (`settled:false`), teardown, or a runtime already disposed while the
settlement was in flight. A settled `completed` caused by a turn abort that
arrived only after the final completion/receipt write landed is still the real
`completed` outcome and wakes normally. A notice-store failure (`noticeId:null`)
skips the wake because there is no durable notice to name; no synthetic notice
id is invented.

- **Only the captured submitting owner.** Acceptance records
  `agentId = String(exec.agent.id)` (the Host Agent/Session id) and the roster
  address `agentName` (`tower` for the root, the worker/reviewer roster name for
  a child). Settlement resolves that same id again; there is no broadcast, no
  cross-agent nudge, no substitution of the root for a missing child and no
  forged sender. The wake text's source kind is `tower-jobs`, not `tower_send`.
- **Exact Host seam (installed Host 0.3.0-rc.3, M296).** ADR 0013's earlier
  `subagents.sendMessage` sketch is superseded: it needs another live tree-member
  sender and refuses to wake `tower`. The composed Host service is
  `ctx.get('agents')` (`AgentRegistry.get(ownerId)`), the same seam shipped
  `dsh-tool-jobs` uses. Tower does not add `agents` to its plugin `inject` list;
  absence must degrade composition rather than be fatal. `host/job-wake.js`
  looks it up lazily at settlement with optional `ctx.get('agents')?.get(ownerId)`.
  If the context/service/registry/owner is absent or the owner is no longer
  live, the result is `{attempted:false, delivery:"skipped", reason}` and the
  durable inbox notice is the only delivery. For a child worker/reviewer, a
  naturally settled subagent is disposed while idle and removed from the
  registry; only a still-live child is woken, otherwise it gets no wake and no
  root proxy. The root `tower` session stays registered while idle, which is the
  intended flagship target.
- **Synchronous idle/busy branch.** When `owner` is live:
  `owner.status === "idle"` calls `owner.followup(message)` and returns
  `{attempted:true, delivery:"followup"}`: the Host starts/queues a new turn for
  the woken owner (its `maintenance` phase reports `idle`, so the wake latches
  until maintenance finishes). Any other status calls `owner.inject(message)`
  and returns `{attempted:true, delivery:"inject"}`: a next-step message in the
  current turn with no new turn. The status read and call are one synchronous
  section; settlement never awaits `whenIdle()`, a model response or a timer,
  and has no retry queue or retry counter. The wake call is made outside every
  Tower state lock so a woken owner can immediately re-enter Tower tools and the
  state lock. A throw while reading status or invoking `followup`/`inject` is
  caught as `{attempted:true, delivery:"skipped", reason:"wake-threw"}` and
  logged in the runtime's in-memory bounded diagnostics; it never rejects into
  the background task.
- **Message shape.** The pure builder in `host/job-wake.js` imports no Host
  package and returns a fresh plain, deeply frozen UserMessage:
  `{id: randomUUID(), role:"user", content:[{type:"text", text}], source:{kind:"tower-jobs", form:"notice", summary}}`.
  Every attempted wake gets a unique id. The text names only the job id, kind,
  `completed`/`failed` status, mission id and inbox notice id
  (`Tower job notice: job-1 (merge) settled completed for mission M1; inbox notice msg-1.`);
  it carries no instructions, prompt, result summary or error body. The
  `notice` summary names the same job/status/kind/mission/notice facts and is
  capped at 120 characters. A message can only be built for `completed` or
  `failed`.
- **`notifiedAt` is the attempt marker, not a success claim.** The terminal
  transaction leaves it `null`. Only when `wakeJobOwner` actually invoked
  `followup` or `inject` (`attempted:true`, including a throw from that call)
  does the runtime make one short best-effort second state-lock transaction,
  `markJobNotified`, setting `notifiedAt` to the attempt timestamp on that same
  `completed`/`failed` row in the same plugin boot. It changes only
  `notifiedAt` (plus the ordinary `revision`/`updatedAt`): status, result,
  error, `noticeId`, messages and `jobSeq` are untouched, so no second notice
  is appended and first timestamp wins. A skipped lookup
  (`agents-unavailable`, `owner-not-live`, lookup throw) is not a delivery
  attempt and leaves `notifiedAt:null`; cancelled, unknown, reconciled and
  teardown rows always leave it `null`. `notifiedAt` proves only that Tower made
  the attempt, not that a new turn started, the message was admitted or a model
  answered. If the marker write itself fails, the runtime logs a bounded
  diagnostic and does not retry the wake or the write; the terminal row and
  durable notice remain authoritative and the error is never a job failure.
- **Limits.** Only an owner still live in `ctx.get('agents')` can be woken.
  There is no cold-session resume, no `session_send_message`, no
  `whenIdle()` await and no root proxy for an absent child; after a DSH quit,
  HMR reload, closed session or natural child disposal the durable inbox notice
  waits for the next turn. A runtime disposed while its final settlement write
  is in flight suppresses the stale wake: the already-committed terminal row
  and notice still stand with `notifiedAt:null`, while a settlement suppressed
  before commit stays `running` for the next instance to reconcile `unknown`.
  No config key, injected Host dependency, event name, root field or job read
  surface is added; the wake is one fixed behavior for `completed`/`failed`.
- **Live verification status (2.13.0).** The installed Host sources were surveyed statically (M296), and this wiring is covered by fake-Host unit tests plus real async-tool integration tests in `tests/job-wake.test.mjs` and `tests/job-wake-integration.test.mjs`. The release lead's recorded installed-Host live-wake probe on the real Desktop DSH `0.3.0-rc.3` for candidate `e2f6824` passed go/no-go as **GO for the observed idle-root, completed-merge path**: the root submitted `tower_merge({missionId:"M299", async:true})` and received accepted `job-1` (`running`, no `ok`); root turn 376 ended at `2026-12-18T02:51:32.964Z`; the job settled `completed` at `02:52:13.485Z` and merged M299 at `62cb05c15c9d1b40fd570baaf3fa0cae5ba6cf6b` with durable `tower-jobs` notice `msg-206`; the best-effort wake recorded `notifiedAt`; and the root auto-started turn 377 at `02:52:13.591Z` with `user/message` at `02:52:13.727Z`, source `{kind:"tower-jobs", form:"notice", summary:"job job-1 completed (merge) for mission M299; notice msg-206"}`, with no human input. That live observation covers only the idle root's `followup` for a completed merge job. The busy-owner `inject` path, a failed-job wake, live `cancelled`/`unknown` or reconciliation paths, live HMR/disposal and the notice-only restart/cold path were not exercised live; they rest on fake-Host unit tests, real-tool integration tests or reason-verified static coverage. The [operations runbook](../operations/runbook.md) records the protocol and its recorded result.

**Crash reconciliation.** A `running` row is trusted only when its `host.pid`
is alive and its `host.boot` equals the current plugin instance's boot id. The
exact point is an **authorized, non-cancelled mutating tool call**: `define()`
invokes the runtime's `reconcileAuthorizedMutation` only after authorization,
the role check, the workspace lock and inside the handler frame, and only when
an explicit read-only predicate does not classify the call as a pure read and
the tool has not declared `skipReconcile`.
Generic `openTower(root)` stays pure and never reconciles: authorization
pre-opens, denied calls, already-cancelled calls (including their cancellation
recording) and every read-only call never reconcile and leave state bytes,
revision, messages, job rows, notices and locks untouched even when stale
`running` rows exist. Denied calls leave activity untouched. Pure reads never
reconcile and write no reconciliation or `type:"job"` activity; ordinary pure
reads (`tower_inspect` non-preflight views, `tower_wait`, list/status modes,
import status) leave activity untouched. The one documented exception is
`tower_inspect` view `preflight`: a complete evaluation still appends its single
`gate.aggregate` activity row (none on partial), and never state, board or
locks. An already-cancelled call's existing #285 cancellation recorder may
still append its one sanctioned `type:"cancelled"` activity row, but no
reconciliation or `type:"job"` activity comes from it.
Pure reads are `tower_inspect` (all views; only a complete `preflight` appends
its documented `gate.aggregate` activity row), `tower_wait`, and the read-only
modes of mixed tools: `tower_finding` default/`list`, `tower_batch`
`status`, `tower_resource` `status`, `tower_recover` `status`, `tower_import`
`op:"map"` `action:"status"`, plus the preview/inspection modes `tower_plan`
`dry_run:true`, `tower_teardown` `dry_run:true`, and `tower_rebase`
`externalTip:true` (those three also do not refresh the derived board).
`tower_inbox` writes read receipts, so it is mutating; every tool without an
explicit `readOnly` classification defaults to mutating so a new tool
reconciles. `tower_recover` is the one mutating tool that opts out: its
`clear-stale-lock` and `clear-workspace-lock` actions repair lock records
themselves and reach the handler without a pre-handler reconciliation, so
`clear-stale-lock` can observe and rename the dead state lock instead of an
implicit lock acquisition reclaiming it first; `status` is already a pure read.

The first authorized mutation in a plugin instance rewrites untrusted running
rows of that repository to `unknown` once, under the state lock, using a
non-memoized Tower (`stateMemo:false`, fresh parse; a memoized read snapshot is
never passed in or replaced by a fresh instance). That writes the terminal
rows, appends one `tower-jobs` notice per row with no wake attempt and
`notifiedAt:null`, and caches the no-op for later mutations of this boot. A new DSH process or an in-process HMR
reload (same pid, different boot) reconciles at its first authorized mutation
the same way; until then reads truthfully show the raw persisted `running`
rows. Concurrent authorized mutations serialize on the lock; a second reconcile
sees terminal rows and writes nothing. A failed reconciliation is not cached
and retries on a later authorized mutation; because it never mutates the
read-cache snapshot, a following `tower_inspect` sees only persisted state.
Live pid plus the current boot is left `running`. This is record-only
durability: nothing resumes after DSH quit; a new call re-runs the work.
Accepted and settled transitions also append free-form `type:"job"` activity
lines (the row is the source of truth). There is no job read surface in this
increment: `tower_inspect` and `tower_wait` contracts are unchanged and
operators read the ledger in state or the notice in the inbox.

## Liveness: live, quiet, gone, unknown

`state.roster` says what Tower last wrote; it cannot say whether the child is
still answering. Every row in the `roster` view and the single-agent `status`
view therefore carries one small `liveness` object (#287):

```json
{"catalog":"present","verdict":"live","reason":"the subagent catalog reports this agent running","lastObservedAgoMs":1200,"lastHeardAgoMs":1200,"attemptId":null}
```

| Verdict | Evidence |
|---|---|
| `live` | A catalog read reports this agent `running`. This beats any Tower-written row state: a stale row is never allowed to call a proven-live child dead. |
| `quiet` | The row is not proven stopped and is not proven running: the catalog read is absent, unreadable or non-authoritative, or the row is terminal with an open attempt, or it last wrote within `spawn.staleMs`. A working child that cannot be observed is quiet, not dead. |
| `gone` | An authoritative read reports the row `inactive`/`missing`, or is authoritative for the parent and does not list the agent; or the row is `interrupted`; or it is terminal with no open attempt. |
| `unknown` | No authoritative read settled it and the row has not written within the quiet window and holds no open attempt. Unknown is the honest answer, never a disguised `gone`. |

`catalog` records what the read established: `present` (the parent answered),
`absent` (the parent answered and did not list the agent), `unreadable` (the
catalog threw, returned no rows, or the parent is not authoritative) or `unknown`
(no observation was supplied). `lastObservedAgoMs` measures only the catalog
observation; `lastHeardAgoMs` measures the newest roster timestamp;
`attemptId` names the open attempt that keeps a terminal row `quiet`.

The three dispatch rules use the same object, so they cannot disagree:

- **`tower_interrupt`** interrupts `live`; `quiet` delivers the stop but records
  only the turn stop (`turnInterruptedAt`/`turnInterruptReason` plus a
  `turn interrupted (unconfirmed): …` activity), never the terminal `interrupted`
  state and never an attempt close, and returns
  `{ok:true, interrupted:false, requested:true, …}` saying the stop could not be
  confirmed; `gone` retires the row through the adopt path's own writer
  (`tower.markRetired`, one state write) and returns
  `{ok:true, interrupted:false, retired:true, entry, details:{liveness, retired}}`
  with a `nextAction`, leaving an already-terminal row untouched
  (`retired:false`). Every call appends one lock-free `interrupt.requested`
  activity row before the first wait, and a catalog read that times out takes
  `quiet` instead of refusing. Only `unknown` refuses with `invalid-argument`,
  the liveness evidence and a remedy, and writes no state.
- **`tower_spawn`** refuses only `live`. `quiet` refuses unless the caller names
  `op:"takeover"`, which is recorded in one activity line; `gone`/`unknown`
  proceed and append one activity note naming the previous verdict.
- **`tower_teardown`** keeps `live`, `quiet` and `unknown` and removes only
  `gone` (#242 fail-closed); every keep reason names the verdict.

When an authoritative sweep ends the last open attempt of a mission that is
still `active` with a terminal death other than the ordinary `report` ending
(a reported child may still call `tower_complete`), the same state write marks
the mission `blocked` with the registered `worker-died` blocker: its detail
names the cause, the attempt id and the remedies, one activity line records it,
and recording a replacement worker clears the blocker in that spawn's state
write (the manual route stays `tower_mission({clear_blockers:true})`). A mission
with another live worker is untouched. The doctor's
`dead-attempts` row repeats the warning for unexpected deaths (crash, timeout,
quota, provider) in the last 24 hours that still have no replacement row and no
mission movement, while its `stopped-attempts` row reports ordinary endings
(report, cancelled, interrupted) that ended without completing the mission and
without a replacement.

## Waiting on one target

`tower_wait` is the second half of the bounded read story (#201). Instead of
polling `tower_inspect` in a loop, a caller names one mission or one roster agent
and gets exactly one conclusion back:

```json
{"tool":"tower_wait","arguments":{"missionId":"M7","until":"settled","timeoutMs":120000}}
{"tool":"tower_wait","arguments":{"agent":"worker-m7","until":"any-change"}}
```

| Result | When | Payload |
|---|---|---|
| `reached` | The condition held at a poll: the mission reached `completed`/`merged` (`completed`), its status is `completed`/`merged`/`blocked`/`paused`/`abandoned` (`settled`) or every row of it is settled with no rows counting as inactive (`inactive`); the agent row state is settled (or the row is gone); or the observed projection changed (`any-change` — the mission summary, the agent summary, or a roster row of the target's mission; not task lists, notes, blockers or test runs). | `status`, `waitedMs`, `target`, `detail` (the `until` value and the mission/agent summary). |
| `timeout` | The condition did not hold before the timeout elapsed. | `status`, `waitedMs`, `target`, `last` — the last bounded observation (revision, the target row, and at most five roster rows; never full mission/roster tables). |
| `unknown` | The target does not exist, or the state never became readable before the timeout elapsed. | An absent target answers at once with `status`, `waitedMs`, `target` and `reason`; an unreadable state also carries `attempts` (the number of failed reads) and `lastReason` (the last failure) — including the immediate terminal `not-initialized`/`ENOENT` answer, whose `attempts` is 1 and whose `lastReason` is the same `reason`. Do not retry the same target blindly; re-read the roster or mission list. |

A failed `state.json` read is not a conclusion by itself (#315). On a loaded
machine a poll can lose the race against a writer renaming the file, so the wait
retries a failed read inside its own budget — first after 250 ms, then doubling
up to a 2 s cap and never past the deadline. Only a deadline that expires while
the state is still unreadable answers `unknown` (with `attempts` and
`lastReason` naming the failure); a read that succeeds after one or more
failures continues the wait normally, and `reached`/`timeout` receipts are
unchanged. The one exception is the wait's first read reporting a tower that was
never initialized: that answer is terminal and immediate, because there is no
catalog to observe and waiting cannot create one.

`until:"settled"` is the default. For an agent target it means that roster row's
state is one of `inactive`, `retired`, `failed`, `interrupted` or `missing` —
independent of the bound mission, and a row that disappears mid-wait counts as
`missing` for `settled`, `inactive` and `any-change`; `stale`, `reserved` and `active` are not settled, because staleness
is an observation-health fact and not a lifecycle fact (#210/#211). For a
mission target, settled means the mission status is `completed`, `merged`,
`blocked`, `paused` or `abandoned`. `until:"inactive"` means every roster row of
that mission is settled, so a mission with no rows is inactive at once.
`until:"completed"` means the bound mission is `completed` or `merged`,
including when the target is an agent.

`until:"any-change"` compares one bounded projection of the target on each poll:
the mission summary (`id`, `status`, `kind`, `owner`, `title`), the agent summary
(`name`, `agentId`, `role`, `missionId`, `state`) and, for a mission target, every
roster row of that mission. Task lists, notes, blockers and test-run receipts are
not part of it, so a change that only touches those does not wake the wait; read
`status` with `missionId` for them.

### Waiting for a review verdict

`until:"verdict"` (#300) is a mission-target mode; an `agent` target with it
is refused with `invalid-argument`. A reviewer is spawned after its mission is
already `completed`, so the default `settled` wait returns before any verdict
exists. The verdict wait instead waits for a review round of that mission — or
for its reviewer to end without one:

```json
{"tool":"tower_wait","arguments":{"missionId":"M7","until":"verdict","timeoutMs":120000}}
```

Each poll reads the mission's review rows, its reviewer roster rows and the
attempt ledger, all through the same single read-only `state.json` load. The
**waited-for reviewer** is the mission's newest reviewer activation: the latest
reviewer roster row for the mission, ordered by its activation start (the newest
of `spawnedAt`, `wokeAt` and `reservedAt`; a wake starts a new activation).

A review round belongs to that activation — and can satisfy `until:"verdict"` —
only when it is attributable to it (#300/R340):

- it is for this mission, and its `reviewer` is the waited-for roster row's own
  `name`; a late round from another reviewer is not this activation's verdict;
- it is not a tower break-glass round (`reviewerRole:"tower"`, reviewer
  `"tower"`). A tower break-glass review is an operator verdict on the mission,
  never a verdict from the watched reviewer activation, so it does **not**
  satisfy `until:"verdict"`: the wait keeps waiting and then times out while the
  reviewer is live, or returns `died` if the reviewer ends without its own round;
- its `at` is at or after the activation start — a round recorded before the
  activation is history; and
- when the waited-for roster row records a non-empty `reviewCommit` (the tip a
  spawned reviewer was bound to), its `reviewedCommit` equals that recorded
  commit. A verdict by the right reviewer on a stale or different tip is
  history, not the awaited verdict. A legacy roster row without `reviewCommit`
  falls back to reviewer identity plus activation time.

When several rounds are attributable to the activation, the newest recorded one
wins. A non-matching round never turns a later reviewer death into `reached`:
if the watched reviewer ends without an attributable round of its own, the wait
returns `died`.

| Result | When | Payload |
|---|---|---|
| `reached` | A review round attributable to the waited-for activation (own reviewer name, at/after activation start, on its recorded `reviewCommit` when set, and never a tower break-glass round) landed: either it was already recorded when the wait started (the first poll returns it at once, even though the mission is `completed`) or it appeared during the wait. When several rounds belong to the activation, the newest recorded round wins. | `status`, `waitedMs`, `target`, `detail`: `until:"verdict"`, the mission summary (`id`, `status`, `kind`, `owner`, `title`), and `verdict` — `id`, `seq`, `round`, `status`, `mergeVerdict`, `reviewer`, `reviewerRole`, `reviewedCommit`, `at`. The verdict is bounded: findings, notes, checks and decision prose stay on the stored review. |
| `died` | The waited-for reviewer ended without submitting a round for its activation. Evidence is the attempt ledger record ending (an `ended` attempt for this reviewer whose ending is at or after the activation start) and/or a terminal roster row (`inactive`, `retired`, `failed`, `interrupted` or `missing`, including a reviewer row that vanishes mid-wait). `stale` is an unconfirmed absence, not an ending, so it keeps waiting. An attempt ending recorded before the current activation (an old turn of a woken reviewer) is ignored. | `status`, `waitedMs`, `target`, `detail`: `until:"verdict"`, the mission summary, `reviewer` (`name`, `agentId`, `role`, `missionId`, `state`, plus the row's timestamps, bounded `outcome` and persisted `stalled` flag when present), `cause` (the attempt's terminal cause when the ledger recorded it, otherwise the roster state), `reason` (one bounded sentence naming the reviewer and why it ended), and `lastActivity` — `{at, event, source}`, where `event` is the attempt's last recorded event, the roster outcome or the roster state. `attempt` carries the bounded attempt ledger record (`attemptId`, `state`, `cause`, `code`, `signal`, `startedAt`, `endedAt`, `lastEvent`, `message`, `resumable`) when the ledger recorded the ending. `died` is neither success nor a timeout. |
| `timeout` | The budget expired while the reviewer was still running or before any reviewer was spawned; no round belongs to the current activation. | The usual bounded `last` observation (revision, mission summary, at most five roster rows) plus `last.reviewer` — the waited-for reviewer row with its identity, state, timings and bounded outcome — and `last.attempt` when a started or ended attempt is known. |

`died` and `reached` carry `detail` and no `last`; a `timeout` carries
`last` and no `detail`. A wait still never writes state or activity while it runs, holds no
lock between polls, and cancels at the next poll boundary; a cancelled wait leaves only the
wrapper's one `cancelled` activity row described under
[Cancellation and declared budgets](#cancellation-and-declared-budgets-245-246). It does not poll
`state.reviews` as a separate service: the verdict is part of the same bounded
wait result, and a reviewer that ends without submitting is reported as
`died` rather than silent success or a bare timeout.

Guarantees:

- **Bounded.** `timeoutMs` is an integer between 1000 and 600000 (default
  30000). A wait never blocks forever; out-of-range and ambiguous targets
  (`missionId` and `agent` together) are refused with `invalid-argument` naming
  the boundary, and `until:"verdict"` on an `agent` target is refused the same
  way.
- **Read-only.** A wait re-reads `state.json` once per round, takes no state
  lock, writes no state or activity, and yields to the event loop between
  rounds (a 500 ms poll interval; a failed read backs off 250 ms, doubling to a
  2 s cap, never past the deadline), so it cannot starve a concurrent writer.
- **Tower-only.** The tool is exposed in the tower profile and `host:active`;
  the worker, reviewer and survey presets do not mount it. A worker reports
  progress through `tower_complete`, and a role preset must stay non-blocking.

## Mission scopes

A `scope` entry is a **file glob** relative to the repository root, matched by
`fileInScope` as a pure glob: `*` matches within one path segment, `**` matches any
depth (including none), `?` matches one non-separator character, and every other
character is literal. A scope entry therefore names files, never a directory: the
literal entry `docs/guide` matches only the file with exactly that name, not the files
below it.

`tower_plan` keeps that matcher unchanged and instead normalises directory-shaped
entries when it stores a new plan; the `scope` of a `tower_mission` planned edit or
widening gets the same treatment:

| Entry written | Stored scope | Why |
|---|---|---|
| `docs/guide/` | `docs/guide/**` | A trailing separator states "directory", even before it exists. |
| `docs/guide` | `docs/guide/**` | The planning checkout has a directory at that path (probed once at plan time). |
| `docs/guide` (no such directory) | `docs/guide` | It may name an existing file or a file a mission will create; it stays literal. |
| `docs/guide/**` | `docs/guide/**` | Already an explicit subtree glob; unchanged. |
| `docs/*.md` | `docs/*.md` | A glob entry is a file pattern; unchanged. |
| `.` | `**` | The repository root is the whole tree. |

The stored scope is always the explicit glob, never the directory spelling, so the
gate, the briefing and `tower_inspect` all show the exact fence. Only **new input** is
normalised: a scope already stored on a mission is never rewritten, so a mission
planned before this rule keeps its literal entry (and keeps rejecting files below the
directory) until the tower widens the scope explicitly. When the directory probe fails,
the entry stays literal instead of failing the plan.

Recommended spellings for a directory subtree are `docs/guide/**` and `docs/guide/`.
Avoid the bare `docs/guide`: it is expanded only while that directory exists at plan
time, so the same text can mean a file or a whole subtree depending on the repository.

### A scope entry must name something

Expansion above describes how an entry is stored; presence decides whether it may be
planned at all. Planning checks the raw entries against `git ls-files` before
normalising them, so a typo is caught before a mission exists instead of after a
spawn, when the only way out is abandoning and replanning the mission (#200).

A raw entry passes when it is `**`, `.`, a directory-shaped entry (a trailing
separator, or a bare path that is a directory in the planning checkout), or when it
matches at least one tracked path. It also passes when its static prefix — the text
before the first `*`, `?` or `[`, up to the last separator — is outside every tracked
tree: planning cannot know whether a mission will create that tree, so `src/**` on a
README-only repository is a future tree, not a typo. Root-level literals (no
directory prefix) are unverifiable for the same reason and stay legal, so an unknown
dependency keeps its own error and the gate fences the path as before.

Everything else is a known territory without a match: an entry whose prefix is
tracked (or exists in the checkout) but which matches no tracked file is rejected
with `invalid-argument`. That includes a glob that matches only ignored files in a
checked-out directory. The message names the first failing entry, the nearest
existing prefix and up to five tracked candidates in that directory; `details.problems`
carries `{entry, reason, closestPrefix, candidates}` for each one, and
`details.operation` says whether a plan (including a planned mission's scope edit) or a widening was rejected:

```text
[tower:invalid-argument] no tracked file matches "tests/teardown*.test.mjs"; nearest
existing prefix "tests"; tracked files there: tests/cleanup.test.mjs — next: use a
tracked path such as "tests/cleanup.test.mjs", or pass allowMissingScope: true to
accept a path a mission will create
```

Case is folded for presence only: a case-only mismatch is the fence's comparison
decision (#90), not a missing path, and nothing is rewritten. When the entry really is
a path a mission will create, pass `allowMissingScope:true` with that mission in
`tower_plan`, or with the `scope` of a `tower_mission` edit or widening. The call
accepts the entries without proof and records one `scope.unverified` activity entry
naming them. The flag is an input decision, not part of the stored mission, and the
stored scope is unchanged. `tower_mission` validates the new entries with the same
rule: a planned mission edits its fence and keeps the planned-edit ordering, while an
active or completed mission widens it and starts it; `allowMissingScope:true` is
available in both cases. The two operations differ only in the rejected entry's
`details.operation` (`"plan"` or `"widen"`): either rejection spells out the presence
rule above and its next action names `allowMissingScope:true`, so a caller who knows the
mission will create the path can opt in explicitly.

A mission whose scope is `**` owns every future path, so any later planned edit or
widening by another in-flight mission overlaps it. `tower_plan` therefore returns a
non-blocking `broad-scope` warning when a new whole-repository mission is planned while
other owning work is planned or active: the warning names the missions such a fence would
block and suggests planning the release-preparation mission last, deferring it, or
pausing it before another mission widens. The plan itself still succeeds.

### Planned edits, deferral and pauses

A planned mission has not started, so `tower_mission` treats its `scope` as a planning
edit: the fence is replaced, `scopeGeneration` increments, and the mission stays
`planned`. Presence and directory rules are the same as planning, and
`allowMissingScope:true` is available for paths the mission will create.

A planned or active mission that owns paths (build or artifact) can set `deferred:true` to
step out of the widen ordering: while deferred, its scope no longer blocks another
mission's planned edit or widening, so release-preparation work can be planned last
without rewriting the fence.
`deferred:false` rejoins the ordering, and once the mission is terminal the flag no
longer affects any decision.

### Widen modes: one call instead of manual choreography (#219)

A widening used to be fenced by every overlapping planned or active neighbour, so a
caller who needed the fence had to defer the neighbours by hand, widen, restore the
receiver's status and un-defer the neighbours again — 2N+2 `tower_mission` calls for N
neighbours, plus a status patch before a reviewer could spawn. The single-mission form
takes one optional `widen` object that decides all of that in the same call:

| `widen` field | Meaning |
|---|---|
| `mode:"refuse"` (default) | Change nothing. If the new fence overlaps a neighbour, the call fails and names **every** conflicting neighbour with its status and kind — `widened scope overlaps mission M2, M3; retire them, pause them, mark them deferred, or add an explicit ordering (M2: planned build, M3: active build)`. Nothing is written. |
| `mode:"defer-conflicts"` | Defer the neighbours that may be deferred, then widen in the same call: every conflicting **planned** neighbour gets `deferred:true`, the receiver records them in `deferralsCreated`, `scopeGeneration` increments once, and the whole call is one revision bump. |
| `restoreDeferrals:true` | Clear exactly the flags this receiver recorded in `deferralsCreated` and forget the record. A neighbour a human deferred by hand is untouched. May be sent with or without `scope`. |
| `keepStatus:true` | Keep an already-started receiver's status instead of returning it to `active`. On a completed mission this leaves it `completed` with `scopeGeneration+1`, so `tower_spawn role:"reviewer"` works immediately without an intermediate status patch. Ignored for a planned edit, which stays `planned` either way. |

Only a planned neighbour is ever auto-deferred. An **active or blocked** neighbour has
work in flight, so `defer-conflicts` refuses instead of deferring it: `a deferral would
strand in-flight work: M3: active build; only a planned neighbour can be deferred`. A
completed neighbour is refused with `only a planned neighbour can be deferred`. Every
refusal happens before the first mutation, so a failed widen leaves the state exactly as
it was — the neighbours keep their flags and the receiver keeps its scope and status.

The result carries the widen descriptor `{mode, deferred, restored, statusKept}` next to
`{revision, mission}`, so a caller can see which neighbours it moved. A planned-mission
scope edit reports the same `{revision, mission}` shape with `scope` and
`scopeGeneration` set and no status change (`widen` is `null`), which is how a caller
tells a planning edit from a widening: the edit keeps `planned`, the widening starts the
mission (or keeps it with `keepStatus`).

Each neighbour the call moves gets its own activity entry in
`<git-common-dir>/dsh-tower/activity.jsonl` (`{at, type:"mission", missionId, text}`):
the receiver records `scope widened` (plus the deferral/restore sentences), a deferred
neighbour records `deferred by widen of M<n>`, and a restored one records
`deferral restored by M<n>`. All of them share one `revision`, because the whole call is
a single atomic write — the process-local events in [events.md](events.md) do not carry
per-neighbour records, so the activity log is where the neighbour mutations are audited.

`widen` is single-mission only: the bulk `missions[]` form refuses it with
`tower_mission widen is only available on the single-mission form` because one call that
mutates a neighbour cannot be applied per item of a batch, and the `ids` shorthand
applies lifecycle fields only.

A mission paused from `planned` must carry an explicit `pause_cause`.
`status:"planned"` returns a paused mission to planning, clears the cause, and needs no
authorization; only `status:"active"` follows `mode.requireResumeAuthorization`. Paused
missions are skipped by the widen overlap check, so pausing is another way to release
an ordering block.

When `git ls-files` fails or returns nothing, presence cannot be proved and planning
proceeds without the check; the gate still fences the stored scope as before.


### Additive scope shape (#251)

A direct tower `scope` edit accepts the historical full array or the additive
`{ add?: string[], remove?: string[] }` object. The full array keeps replacement semantics;
the additive form starts from the stored scope, removes exactly the named existing entries
and appends the additive `add` entries, so adding one path never restates or drops another.
Unknown keys, an empty object, `{add:[],remove:[]}`, a path in both lists, removing a path
the mission does not currently hold, and a removal that would leave the scope empty are
all refused with `invalid-argument` without a write. `add` entries get the same directory
expansion and tracked-file presence check as a full-list edit; `allowMissingScope:true`
applies to them and records one `scope.unverified` activity entry. A planned mission keeps
its planned-edit ordering and stays `planned`; an active or completed mission widens.

On a widen request, a full array names paths to **add** on approval (the current scope is
preserved), while `{add, remove}` gives both sides explicitly. The stored request keeps the
normalized requested shape. Approval resolves it into the final scope and reports `added`,
`removed`, `scopeBefore` and `scopeAfter`.

### Widen requests and atomic resolveWiden (#251)

`tower_mission({ id, request: { scope, reason, allowMissingScope? } })` is the worker-only
way to ask for wider scope. It validates the scope shape, reason and tracked-file presence
(directory expansion included) before writing, then adds one record
`{id:"wreq-<mission>-<n>", scope, reason, requestedBy, requestedRole:"worker", requestedAt, status:"pending", allowMissingScope?}`
to `mission.widenRequests` (bounded at 50 per mission; resolved records are pruned oldest
first, pending records are never dropped, and a full pending ledger is refused). Request ids
come from the never-reused `mission.widenRequestSeq`. The request does not change `scope`,
`scopeGeneration`, `status`, `deferred` or `owner` and starts no transition; one state
revision records it, appends one `mission` activity row and enqueues a message to the `tower`
inbox naming the request id. A worker trying `scope`, `widen`, `deferred` or `resolveWiden`
while its request is pending is refused with the pending request id in the message.

`tower_inspect({ view: "status" })` reports `pendingWidenRequests: { count, oldestAgeMs }`
(both 0 when the queue is empty); status with `missionId` also returns the bounded request
history in `detail.mission.widenRequests`.

`tower_mission({ id, resolveWiden: { requestId, approve, mode?, status?, dryRun? } })` is the
tower-only single-mission decision; `request`, `resolveWiden` and `id`/`actor` cannot be
combined with other updates or bulk forms. Looking up an unknown id is refused naming it;
every approval validation refusal also carries the request id. Repeating the same decision
on an already-resolved request is idempotent (`{ ok:true, requestId, status, alreadyResolved:true,
changed:[], outcome }` with no write, revision bump, message or activity). A conflicting
later decision is refused with the request id and current status.

- `approve:false` marks the request `declined` with `resolvedAt`, `resolvedBy` and
  `outcome:{decision:"declined", scopeChanged:false}` in one revision; scope, scopeGeneration,
  status and every neighbour are untouched. One result message is enqueued to the requester.
- `approve:true` applies the requested paths atomically. The default `mode:"defer-conflicts"`
  temporarily yields every conflicting path-owning non-terminal neighbour (`planned`, `active`,
  `blocked`; paused, deferred and terminal missions stay excluded) and restores them in the
  same revision — no `deferred` flag, `deferralsCreated` entry or second restore call survives.
  The outcome reports `{decision:"approved", mode, scopeBefore, scopeAfter, added, removed,
  conflicts:[{id,status,kind}], deferred, restored, statusBefore, statusAfter, statusKept,
  scopeGenerationBefore, scopeGenerationAfter}`, and the reply also carries `widen:{mode,
  deferred, restored, statusKept}`. `mode:"refuse"` refuses on any conflict and names every
  neighbour. Approval keeps the mission status: planned stays `planned`, active stays `active`,
  completed stays `completed` (the accepted `status:"keepStatus"` is also the default), so a
  reviewer can spawn without a status patch.
- `dryRun:true` runs the same validation and returns the computed `outcome` (plus top-level
  `scope`, `conflicts`, `deferred`, `restored`, `statusKept` and `widen`) without writing state,
  bumping the revision, enqueueing mail or appending activity. Invalid requests still fail.
- Approval re-runs tracked-file validation unless the request carried `allowMissingScope:true`;
  a failure names the request id, nearest prefix and tracked candidates from the existing
  presence helper and leaves the request pending with state unchanged. Unverified approvals
  record one `scope.unverified` activity row.

Approval and decline enqueue one result message (`from:"tower"`, subject naming the request id
and outcome) to `requestedBy` in the same transaction. `tower_review` accepts the same optional
`request` shape (`{scope, reason, allowMissingScope?}`) and records it on the reviewed mission as
`requestedRole:"reviewer"`: its shape and path validation run before the write, the verdict
row still lands in that same revision, and `tower_inspect` counts it in the same
`pendingWidenRequests` queue for `resolveWiden` to approve in one call.

### Bounded inbox wait (#251)

`tower_inbox` accepts optional `minWaitMs` (integer 0–60000, default 0). When it is positive
and the caller has no unread mail, the call waits without holding the state lock (read-only
polls about every 25ms) until new mail for that reader arrives or the timeout elapses. It then
returns the ordinary inbox payload plus `waitedMs` and `timedOut` (false when mail arrived or
no wait was requested). Only returned messages are acknowledged as before; a timeout writes
nothing and reports its bounded wait honestly. A resolveWiden outcome message wakes a worker
waiting in the same turn. Values outside 0–60000 or non-integers are refused with
`invalid-argument`.
## Blocking finding, review note, filed finding

A reviewer has three places to put an observation, and picking the wrong one is what
makes a review either expensive or dishonest (#221):

| Channel | Use it when | What it costs |
|---|---|---|
| **Blocking finding** — `status:"p1-Nitems"` / `"p2-Nitems"` with `findings` and `merge:"hold"` or `"fix-then-merge"` | the branch is wrong: a defect that changes behaviour, or that makes a documented claim false | the mission returns to `active`, the worker needs a rework round, and `review.mode:required` blocks the merge until a clean verdict is recorded |
| **Review note** — `notes:["…"]` on any verdict, including `clean` + `merge` | the branch is correct to land, but something should still be looked at: a stale count, a wording nit, a duplicated comment, polish | nothing: the verdict, the mission status and the merge gate are unchanged; the note stays on the review row until the tower folds it |
| **Filed finding** — `tower_finding({op:"report"})` | the observation is about something other than this branch (another mission's file, a repository-wide pattern, a tool defect) | a finding row that outlives this branch and can be triaged on its own |

A note is not a weaker finding, it is a different channel: `notes` may not carry a
verdict, may not set a status, and never enters `blockers[]` or changes `ok` on
`tower_inspect({ view: "preflight" })` or the answer `tower_merge` gives. What preflight
does report is the count: one advisory `review-notes-open` warning per mission with open
notes, in the same shape as `checks-unverified`, so release prep never has to remember the
notes are there.
The two tests that pin this are in `tests/review-modes.test.mjs` (a noted clean verdict
produces the exact blocker set of an unnoted one, with `gates.requireChecks` on and off)
and `tests/review-lifecycle.test.mjs` (a clean verdict with notes leaves `gate.ok:true`).
Use a note instead of dropping the observation: in the 2.9.8 wave a reviewer briefed to
report only blocking defects left stale tool counts in the Chinese README through a
release, because silence has no owner.

Notes are capped (at most ten per verdict, each at most 400 characters) and they
accumulate per round: a `p1` rework keeps round 1's notes on review `R1` while round 2's
verdict appends its own to `R2`. Nothing is replaced. `tower_inspect` with
`view:"status", missionId:"M1"` returns the review rows with their `notes`
(`{id, reviewId, round, reviewer, at, text, state}`); the paged mission rows keep the
compact `{id, round, status, mergeVerdict, reviewer, reviewerRole, reviewedCommit, at}`
digest and never carry notes.

Notes never block anything, so they cannot be forgotten silently either:
`tower_inspect({ view: "doctor" })` reports a `review-notes` check that is `warn` while any note is open
(naming the mission ids and note ids) and `pass` when none is; a warning never flips `ok`, and
`view:"preflight"` carries the same fact as the advisory `review-notes-open` warning. Folding is the
audit action that clears both:

```text
tower_mission({ id: "M42", fold_notes: true })
```

That call marks the mission's own open notes `folded` (stamping `foldedAt`), appends one
`done` task per note so the task list carries the folded history, and records one
activity entry — one revision bump in total. It is tower-only (`only the tower can fold
review notes`) and single-mission only: a bulk call, or a bulk item, that sets
`fold_notes` is refused with
`tower_mission fold_notes is only available on the single-mission form` rather than
being reported as an unknown field, and a note whose review row names a different
mission is refused rather than claimed. A release-prep mission can then cite
`folded N review notes into the task list` as completion evidence. The folded task
text is bounded at 200 characters and marks a cut with `…`, so a long note is clipped
visibly instead of silently.

## Finding closure at merge (#343)

A finding is closed by evidence, not by remembering to update it later. A fixing mission
declares what it resolves with `tower_complete({ resolves: ["F188", ...] })`; the ids are
validated at completion admission against this repository's finding ledger and stored on
`mission.completionReport.resolves`. An unknown id is refused with `finding-not-found`
naming it, before any state or activity write; because the ledger belongs to one
repository, an id from another repository is unknown here. Already-closed ids (`fixed` or
`wontfix`) are tolerated and reported in the completion result's
`resolves.alreadyClosed`; still-open/triaged ids are the `resolves.pending` list. Nothing
closes at completion: a mission that never merges leaves every declared finding open,
and ordinary state writes never touch it.

`tower_merge` closes the declared findings. The closure is applied to the same state draft
as the merged mission record and is persisted by the same state write (and therefore the
same revision), under the merge's state lock: each still-open/triaged finding becomes
`fixed` with `fixCommit` set to the full merged commit, `resolvedBy` set to the merging
mission id, and `fixedAt`/`closedAt`/`updatedAt` set to the merge's timestamp. A merge
whose git step fails, whose hook refuses the commit, or whose gate refuses it leaves the
findings untouched; there is no earlier or later closure write that could disagree with
the merge record. The persisted mission carries a `resolvedFindings` receipt
(`{at, commit, closed, alreadyClosed, unknown?}`); its presence makes the closure
idempotent and means a finding manually reopened later is not silently re-closed by an
unrelated state write. The same persistence gateway is used by reconciled already-landed
merges and by the tower-authored `record:{reason,commits}` path, so both close the
declared findings too. Already-closed ids are reported in the merge result's
`resolvedFindings.alreadyClosed` and keep their original evidence; they never fail the
merge. One `finding` activity row per newly closed finding is appended after the write,
e.g. `F188 fixed (merged M252 <merged commit prefix>)`, alongside the merge activity row.

`tower_finding({ op: "update" })` can record the same link manually, which is also the
backfill route for the stale entries: `id` plus `status:"fixed"` and optionally
`fixCommit` (7-40 hexadecimal characters; stored lowercase) and `resolvedBy` (a known
mission id, active or archived for backfill; `mission-not-found` otherwise). `fixCommit`/`resolvedBy` may also be added to
an already-fixed finding without a status edge, and are refused on a finding that is not
fixed. Reopening (`status:"open"`) clears `closedAt`, `fixedAt`, `fixCommit` and
`resolvedBy`.

Provenance rides every report: `by` is the reporting actor's name, `reportedByRole` its
role, and `missionId` defaults to the calling mission when one owns the call (an explicit
known `missionId` overrides). The historical `reportedBy` field is still written. All of
these fields are optional additions on state schema v5; findings and reports written
before #343 load unchanged, and list rows show `null` for absent link fields.
`tower_finding({ op: "list" })` filters by `status` (including `open`), `missionId` (the
mission a finding concerns) and `resolvedBy` (the mission that fixed it), so a retro can
ask "what is still open", "what concerns M1", or "what did M252 close". Lists are bounded
(`limit` default 50, max 200, newest first). `compact:true` (#368) narrows each list row
to `{id,title,type,severity,status,missionId?,location?,fixCommit,resolvedBy,fixedAt?}`
while keeping `counts`/`total`/`filtered`/`action` and marking the reply `compact:true`;
the default and `full:true` rows keep today's summary-row and audit fields, and a
single-`id` read returns the complete record including `summary`, `details`,
`suggested_fix` and `notes`. `compact:true` with `full:true` is refused.

`tower_inspect({ view: "findings", missionId })` is the #282 review-findings projection
(one mission's structured review findings, with `openedRound`/`closedRound`); it is not
this ledger. The ledger surfaces are `tower_finding` list/read, the `tower_inspect`
`status` dashboard and mission detail (counts and `recentFindings`/`findings` read the
same state) and the doctor row below; they reflect a merge closure immediately.

`tower_inspect({ view: "doctor" })` adds a warn-only `findings` row for high/critical
findings that are still `open` or `triaged` and either (a) claimed by a merged mission's
`resolves` list or persisted receipt while still open (legacy inconsistent data), or (b)
stale: no update for more than 14 days, measured from `updatedAt` falling back to `at`.
The row names up to five findings with their severity, status and reason (claimed by a
merged mission, or stale N days), passes when there are none, and never reports `fail`:
health and merge outcomes do not depend on it. Its action points at the backfill update
above.

## Workspace lock

With `mode.workspaceLock:true` (the bundled patch enables it), the first repo-scoped Tower tool call
from a Tower-mode session acquires `<git-common-dir>/dsh-tower/tower.lock`; another session gets
`[tower:workspace-busy]` until the holder runs `/tower off` or the record is cleared with
`tower_recover` (`action:"clear-workspace-lock"`, `confirm:"CLEAR_WORKSPACE_LOCK"`) once its PID is
provably dead or a torn record has aged past its grace window. `mode.workspaceStaleMs` is the
diagnostic staleness window only: a live foreign holder is never taken over because its heartbeat is
old. `mode.workspaceLockScope:"mutations"` skips the lock for read-only tools. Code default is off;
the shipped patch is on for Kimi-compatible single-active-tower behavior.

The lock does not transfer the whole deny list to the blocked session (#238). A session blocked only
by a foreign lock keeps the session-local tools (`todo_write`, `create_goal`, `get_goal`,
`update_goal`) and is denied only the orchestration rows; the refusal names the holding session, its
root and when the hold started (the record's `since`, or `last active` from the heartbeat for a legacy
record without one), and names the holder's branch only when that holder is a live Tower-mode entry in
this process — a cross-process holder prints none (F147). Its remedies are executable as stated: run
`/tower off` in the holding session, or, only after the holder is provably gone, clear the record with
`tower_recover` (`action:"clear-workspace-lock"`, `confirm:"CLEAR_WORKSPACE_LOCK"`) and retry; a live
foreign lock is never taken over in place. A session that is itself in Tower mode keeps the full list.
An unreadable or corrupt lock fails closed: orchestration stays denied and the holder reads as
`another Tower session`. `mode.denyTools` still configures the full list; the narrower foreign-lock
scope is derived from the owner inventory, not a config key.
See [deny.md](deny.md#scope-tower-mode-versus-a-foreign-workspace-lock-238).

### Per-call timing envelope (#271)

`diagnostics.timing:true` (default off) makes every Tower tool call report its own
duration without changing any other field. A successful result gains exactly one optional
key, `timing:{requestedAt, completedAt, durationMs}` in epoch milliseconds: `completedAt`
is never before `requestedAt`, and `durationMs` is the exact difference. The envelope is
added by the registration wrapper after the tool body returns, so `ctx.emit` and the board
refresh still see the untimed value.

A refused call carries `timing` on the thrown `TowerToolError` (the only programmatic
channel failure has); its message and `[tower:<code>]` prefix are byte-identical to the
disabled run. The two Tower-mode guards can only return a reason string, so an enabled
denial keeps that reason verbatim and appends
` [timing: {"requestedAt":…,"completedAt":…,"durationMs":…}]` — a queue/guard refusal is
timed for the same reason a handler failure is.

Nothing is persisted: no state field, no activity line, no review or evidence row. With
the key off the same call returns and refuses with byte-identical output and no `timing`
key at all. A tool payload that already carries its own `timing` field is a contract bug;
the wrapper raises a `TypeError` naming #271 rather than replacing it.

### Cancellation and declared budgets (#245, #246)

The Host can abort a started call by aborting the `exec.signal` it passed to the tool. Tower
honours that signal in every blocking phase that can outlive a turn: the spawn queue wait, the
catalog read (`tower_interrupt` and spawn pre-flight), every state-lock and git-mutex wait, test
discovery and `tower_verify` child processes, the `tower_wait` poll loop, and a running git
child (the `tower_merge` merge command and its `pre-merge` hook, whose process tree is killed).
The tool wrapper installs the call's signal as ambient context for the duration of the handler,
so a lock wait is cancellable even in a handler that does not thread the signal by hand —
`tower_init` and `tower_review` included. A call that begins after its signal is already aborted
is refused at `phase:'entry'` before it validates arguments or takes a lock. When a refused spawn
rolls back what it wrote, that rollback runs with cancellation suppressed for the rest of the
call, so releasing a reservation is never refused by the same abort; every primary phase keeps
the signal. A cancelled call stops at that phase and fails with the
catalogued `cancelled` code: `details:{cancelled:true, tool, phase, elapsedMs}` names where it
stopped, and `tower_spawn` adds `details.rollback` (or, after activation,
`details.agent:{name, agentId}` and `details.started:true`). A cancelled `tower_merge` adds
`details.mergeLanded` and the tip facts only when its merge child process was killed (`phase:'git'`);
a cancel while it waits for the git mutex or a state lock reports the phase alone. When the merge
commit already exists the refusal is not a merge failure — running the call again reconciles and
records it instead of merging twice; when nothing landed the intent is retained and the call is safe
to retry. Cancellation is never reported as `tool-internal` or as a timeout. Every cancelled call
leaves exactly one wrapper-written activity row of type `cancelled` in `activity.jsonl`:
`{at, type:"cancelled", tool, phase, elapsedMs, missionId?}`. (A cancelled `tower_send` also keeps its
pre-existing `{type:"send", outcome:"cancelled"}` row; that row's type is `send`, not `cancelled`.) It
is appended through the same best-effort `appendActivity` path as the spawn pre-flight rows, with
one write and no state lock; it never changes mission status, receipts, roster or blockers. `phase` is
the phase that actually consumed the budget — `entry` before authorization, `queue`, every spawn
pre-flight phase (`open`, `resolve`, `observe`, `roster`, `ownership`, `services`, `provision`,
`discovery`, `reserve`, `activate`, `record`), the merge's `state-lock`/`merge`/`git` phases, and
each tool's own blocking phase (`wait`, `verify`, `deliver`, `discovery`, `catalog`, `state-lock`,
`git-mutex`) — falling back to `handler` only for a generic race with no phase fact. `missionId` is
present when the arguments genuinely name a mission: explicit `missionId` or the `mission_id` alias,
plus `id` only on tools whose input maps it to a mission (`tower_mission`, `tower_complete`,
`tower_inspect`, `tower_merge`, `tower_rebase`, `tower_review`, `tower_spawn`, `tower_test`,
`tower_verify`, `tower_wait`). `tower_finding`'s `id` is the finding id, so a cancelled finding call
is attributed only when it also supplies `missionId`/`mission_id`. The row is activity only, never
one of the 26 process-local events; a non-cancellation error and a call that was never cancelled write
no `cancelled` row. The tower_inspect status projection adds `cancellationsLastHour` to every mission
row (and to the `detail.mission` of a `missionId` reply): the count of that mission's `cancelled`
rows whose `at` falls in the last hour, `0` when none. The status reply already carries its bounded
recent-activity tail; when that tail has no `cancelled` row the zero count adds no read, and only a
tail that names a cancellation triggers one bounded `readActivityTail` (at most the newest 500
entries) to count the window. The count is therefore bounded, not exhaustive: an in-window
cancellation older than those newest 500 activity rows is not counted. Rows without a mission id
cannot be attributed and are not counted. An abort observed at a
phase boundary writes no state after that phase (only the wrapper's one `cancelled` activity row); one that lands after a lock was acquired but before
the critical-section callback starts releases the lock and runs no callback, failing with the same
`cancelled` facts (F154 item 3). A cancelled spawn that had already left the queue keeps its queue
slot until the abandoned pre-flight reaches its next gate and stops, so `spawn.depth` counts it and
a retry queues behind it instead of overlapping it. It is safe to retry from a live
turn; if a spawn reports that the worker WAS started, inspect the roster first and do not reuse the
name. A duck-typed `{aborted:true}` stub is tolerated for the host test
doubles.

One discovery run is bounded cumulatively by `tests.timeoutMs`, not once per command: the first
command receives the configured value, each later command receives the smaller of that value and
the time left, and commands that are never started are recorded with a `run budget was spent`
error instead of silently disappearing. A run therefore cannot spend `MAX_COMMANDS ×` its
configured budget.

Every shipped tool also declares an outer `ToolDefinition.timeoutMs` above the internal budget it
wraps, so a Host timeout policy can stop a call that outlives the turn and report
`TOOL_TIMEOUT`. The declared bound never adds a second knob: because the declaration is fixed at
registration while the repo config and the per-call argument are not, it is a ceiling over every
accepted value, derived from the documented maximum budget plus a 60 s slack, except `tower_inspect`:
its preflight view answers `status:"partial"` at a 60000 ms budget, so the declaration adds 30000 ms
and stays at 90000 ms, below the Host call limit. The budget counts
every lock wait the path can enter: one 60000 ms state-lock wait per lock, and, where a path can
queue behind a merge holder, that holder's own in-window waits (one merge window plus two
state-lock waits) plus the git-lock margin. A path that can enter the git mutex more than once
counts each entry: `tower_init`'s act and restore sections, `tower_review`'s checkout and record
sections, and `tower_teardown`'s two removal sections. The adopt path of `tower_init` also reads one
parent catalog per distinct parent, each bounded by the reader's 20000 ms observation deadline; the
declaration counts the documented live-roster ceiling (`spawn.maxLiveWorkers`, 64 at its schema
maximum) serially as 64 × 20000 ms, so an adoption over a roster at that ceiling stays inside the
bound even though the reader overlaps at most four reads at a time. Adopt reads the parent of every
roster row, retired ones included, not only the live ones, so a roster wider than the live-roster ceiling can
outlast the declared bound; every parent read is still capped at 20000 ms. The per-tower config
still answers
`deadlineFor(name, config)`, and `tower_merge` clamps its effective window to the 1800000 ms
`mergeWindowMs` ceiling, so a larger `merge.timeoutMs` or `timeoutMs` argument is bounded rather
than silently surviving the host deadline.

| Tool | Wrapped budget (at its ceiling) | Declared `timeoutMs` |
|---|---|---|
| `tower_merge` | the git-mutex wait behind a merge holder (one 1800000 ms window + two 60000 ms state-lock waits + the 60000 ms margin) + its own window and two state-lock waits | 3960000 |
| `tower_spawn` | one 1800000 ms discovery run + the 600000 ms pre-flight cap | 2460000 |
| `tower_complete` | the 1800000 ms discovery run + the receipt and completion state-lock waits (2 × 60000 ms) | 1980000 |
| `tower_test` | the 1800000 ms discovery run + its receipt state-lock wait | 1920000 |
| `tower_wait` | its 600000 ms cap | 660000 |
| `tower_verify` | at most 10 checks × (600000 ms cap + 60000 ms state-lock receipt) | 6660000 |
| `tower_init` | two git-mutex waits behind a merge holder (its act and restore sections; each is one 1800000 ms window + two 60000 ms state-lock waits + the 60000 ms margin) + its commit state-lock wait + the adopt catalog read (the live-roster ceiling: 64 parents × 20000 ms; a roster wider than the ceiling can exceed this) | 5360000 |
| `tower_review` | two git-mutex waits behind a merge holder (checkout and record sections) + two state-lock waits | 4140000 |
| `tower_rebase` | the git-mutex wait behind a merge holder + three state-lock waits | 2220000 |
| `tower_teardown` | two git-mutex waits behind a merge holder (both removal sections) + three state-lock waits | 4200000 |
| `tower_inspect` | its 60000 ms preflight budget (the view returns `status:"partial"` there) | 90000 |
| every other tool | the 60000 ms state-lock ceiling | 120000 |

The table is generated from `host/tool-deadline.js`; adding a tool without a declaration fails
`tests/cancellation.test.mjs` because the walk covers the whole registered surface. A non-default
config changes the config-sensitive answer (the R233 regression pins `merge.timeoutMs: 60000` to
`480000` — two 60000 ms windows plus four 60000 ms state-lock waits plus the git-lock margin plus
the slack), and the declaration itself is the ceiling the default walk sees.

## Tower session projection (Host read-only Remote) (#269, ADR 0022)

The Host entry provides a read-only Cordis service under the `towerUi` key from inside its apply effect. It is a projection, not a tool: it registers no tool, prompt, event, config key, error code, state field or activity record. The installed DSH 0.3.0-rc.4 Typert Gateway discovers it through its generic SRC path: the instance carries a frozen `typertRemote` binding `{service, serviceKey:'towerUi', namespace:'towerUi'}`, and the class prototype carries the frozen string-keyed descriptor `"@deepseek-ai/dsh-typert-protocol/remote-methods"` with `{version:1, methods:[{method:'snapshot', invocation:{kind:'direct'}, resources:<frozen reader map>}, {method:'taskDetail', invocation:{kind:'direct'}, resources:<frozen reader map>}]}`. Both markers share one frozen `resources` map `{towerUi: <frozen reader function>}` whose reader deliberately returns an empty list. The Gateway's `callResources()` treats an empty reader list as invalid resources (`undefined`), so every non-owner Peer is refused with `remote-access/denied` reason `resource-invalid` before `ctx.remoteAccess.decide()` is consulted, independently of any permissive policy binding; owner Peers skip resource resolution and are allowed. Declaring no readers would instead make `callResources()` fall back to the GLOBAL resource and let `remoteAccess` policy decide, which is why the readers are required for owner-only access. No generated strict artifact, codegen package, Gateway import, Typert protocol runtime import or new dependency is needed.

| Wire endpoint | Host method | Wire `args` |
|---|---|---|
| `towerUi/snapshot` | `async snapshot(request, signal)` | `{request:{sessionId, cursor?, limit?}}` |
| `towerUi/taskDetail` | `async taskDetail(request, signal)` | `{request:{sessionId, missionId, taskIndex?}}` |

`signal` is the final Host parameter and is injected by the Gateway; it is never a wire field. A client calls the owner-only `/api` channel with the raw RPC shape, for example `connection.rpc.call('/api', 'towerUi/snapshot', {args:{request:{sessionId, cursor, limit}}}, signal)`, and receives the Gateway envelope `{ok:true, value}` or `{ok:false, error}`. TypeScript consumers get the exact shapes from `TowerUiSnapshotRequest`, `TowerUiTaskDetailRequest`, `TowerUiSnapshotResult`, `TowerUiTaskDetailResult`, `TowerUiService` and the other `TowerUi*` declarations in [the published types](../../types/index.d.ts). Every successful response is a fresh plain JSON-safe object with no `undefined` members: absent optional values are `null`.

### Session gate and unavailable answers

The service lazily reads the live Agent with `ctx.get('agents')?.get(request.sessionId)` (not a plugin inject dependency) and checks Tower mode for the Agent's key (`agentKey(agent)`, falling back to the requested `sessionId`). No cwd or path is ever returned. A missing, null or empty `sessionId`, no agents service, a missing Agent, an unreadable Agent, a missing/non-string cwd or a cwd that resolves to no repository answers `active:false, available:false` with no state read. A wrong `sessionId` type (for example a number) is `invalid-argument`.

- Snapshot unavailable answer: `{active:false, available:false, reason:'mode-off'|'session-unavailable', revision:null, missions:[], nextCursor:null, totals:{missions:0,done:0,open:0,inProgress:0,executing:0}}`.
- Task-detail unavailable answer: `{active:false, available:false, reason:'mode-off'|'session-unavailable', revision:null, missionId, mission:null, tasks:null, task:null}`. The validated `missionId` is echoed; `taskIndex` is not included in this shape.

`reason:'mode-off'` is returned as soon as the live Agent exists but Tower mode is off; state is not read in either unavailable case.

### `towerUi/snapshot`

Request: `sessionId` is the live session id; `cursor` is an opaque string previously returned as `nextCursor` (omit for the first page); `limit` is an integer page size. The default `limit` is **40**, the maximum is **100**, and the minimum is **1**. Zero, negative, non-integer, non-number, greater-than-100, non-string cursor and malformed cursor values are rejected as `invalid-argument` (never silently clamped). Extra unknown request fields are ignored.

Success shape (fields in this order, `cursorReset` only when true):

```
{
  active: true, available: true, revision: <state.revision number>,
  totals: { missions, done, open, inProgress, executing },
  missions: [{ id, title, kind, status, execution, owner,
               tasks: { total, done, open, dropped, inProgress }, updatedAt }],
  nextCursor: <opaque string | null>,
  cursorReset?: true
}
```

- `revision` is the persisted `state.revision` (a non-negative integer); a missing state file or a document without a usable revision projects revision `0`.
- `missions` contains only the live `state.missions` rows for this page, in a stable locale-independent order: `updatedAt` descending (missing timestamps last), ties by `id` ascending UTF-16 code units, then persisted order. Rows carry only the listed fields — never scope, blockers, task texts, notes, reviews, reports, artifacts or other raw mission objects.
- `owner` is the persisted roster name or `null`; `updatedAt` is epoch milliseconds or `null` when absent. `kind` and `status` are the persisted values. `execution` is derived (`'executing'` when any task has status `in_progress`, otherwise `'idle'`), never persisted.
- `tasks` uses the existing `taskCounts(tasks)` plus an explicit `inProgress` count that is removed from `open`: `total = done + open + dropped + inProgress`, and `inProgress` is never counted in `open`. States from older tasks without `in_progress` project `inProgress: 0` with their previous counts.
- `totals` is workspace-wide over every live mission, never only the current page: `missions` is the live mission count; `done` counts missions with status `completed` or `merged`; `open` counts missions with status `planned`, `active`, `blocked` or `paused` (`abandoned` is in neither); `inProgress` counts all `in_progress` tasks across live missions; `executing` counts missions whose derived `execution` is `'executing'`. A header can therefore show `done/missions` progress and the `inProgress`/`executing` indicators without reading other pages.
- `nextCursor` is opaque: clients must not construct or parse it. Internally it carries an opaque binding token for the issuing session and repository state file, the revision and the next offset. A cursor is valid only for the same session and repository; reusing it from another session or another repository is `invalid-argument`, even at the same revision, so it can never resume at a stale offset. Paging continues from the end of the previous page without gaps or duplicates and the last page has `nextCursor:null`; a same-revision cursor past the end yields an empty final page. If the next request from the same session/repository sees a different `state.revision`, the old cursor is not continued silently: the response is the first page of the new revision with `cursorReset:true` and its `nextCursor`. A cursor that is not a well-formed server cursor is `invalid-argument`.

### `towerUi/taskDetail`

Request: `sessionId` as above; `missionId` is an exact string (any value, not only `M<n>`) of at most 200 Unicode code points; an empty or whitespace-only `missionId` is rejected as `invalid-argument`; `taskIndex` is optional and, when present, must be a non-negative integer (0-based). A wrong `missionId` or `taskIndex` type/range is `invalid-argument`; `null` is not treated as omitted. Only live `state.missions` is searched; archives and history are never read, so an archived or unknown mission answers with `mission:null` and does not throw. An integer `taskIndex` past the end of an existing mission returns `task:null` together with its small mission summary.

Without `taskIndex` (mission expansion), success shape:

```
{
  active: true, available: true, revision: <number>, missionId,
  mission: { id, title, kind, status, execution, owner, updatedAt,
             scope: { total, entries: string[], truncated },
             blockers: { total, entries: string[], truncated },
             tasks: { total, done, open, dropped, inProgress } },
  tasks: [{ index, text, status, note }],
  tasksTruncated: <boolean>
}
```

- `mission:null, tasks:null, task:null` with `{active:true, available:true, revision, missionId}` is the not-found answer.
- `scope` returns at most **20** persisted entries; `total` is the full persisted count and `truncated` is `true` when more exist. `blockers` has the same bounded `{total, entries, truncated}` shape with at most **20** entries.
- `tasks` returns at most **200** task rows with their original 0-based `index`; `tasksTruncated` is `true` when the mission has more. Each row contains only `index`, `text`, persisted `status` (`open`/`in_progress`/`done`/`dropped`) and `note` (the persisted task note string, or `null` when absent).
- Every projected string (titles, owner names, scope/blocker entries, task text and notes) is clipped to at most **500 Unicode code points**; a clipped string ends with `…` (U+2026) and never splits a surrogate pair. `total`/`truncated` flags describe the persisted lists, not the clipping.
- The current state model has no per-task timestamps, evidence, checks or blocker-reason fields beyond `text`, `status` and `note`; the projection returns no `evidence`, `testRuns`, `checks`, `notes`, `reviews` or raw mission object and never fabricates such fields.

With `taskIndex` (single-task lookup), success shape:

```
{
  active: true, available: true, revision: <number>, missionId, taskIndex,
  task: { index, text, status, note } | null,
  mission: { id, title, status, execution, owner, updatedAt } | null
}
```

The task uses the same bounded fields as above. An existing mission with an out-of-range index keeps the six-field mission summary and returns `task:null`; a missing mission returns both `mission:null` and `task:null`. No `tasks` array is returned in this mode.

### Read-only guarantees, cache, cancellation and failures

- **No writes of any kind.** The service only resolves the repository (a pure computation), reads the live state through `loadState(tower, {persist:false})`, and projects it in memory. It never calls `tower_init`, reconcile, doctor mutations, `openTowerFor`, lock acquisition, `writeState`, `appendActivity`, `writeBoard`, archive writes or temp-file creation. It creates no directory, state file, workspace lock, activity line, board file or temp file, and does not modify the real Tower state or profile.
- **Missing state is empty, not initialized.** When `state.json` does not exist, the service returns `{active:true, available:true, revision:0, missions:[], nextCursor:null, totals:{...zeros}}` for snapshot and the `revision:0, mission:null, tasks:null, task:null` shapes for taskDetail. Nothing is created to represent that state.
- **Corrupt or torn reads fail explicitly.** A state load error other than missing state (for example a half-written JSON document, unsupported schema version or validation failure) rejects the call; the cached entry is dropped and an older cached document is never returned as a successful or stale answer. The UI shows its error state. A subsequent read after the file is repaired loads normally.
- **Bounded stat-grounded cache.** One service instance keeps a bounded LRU (at most **16** state files) keyed by the state file path. A cache hit requires the same stat signature (finite positive `mtimeMs` and `size`, plus `ctimeMs`/`ino` when reported); any change reloads and re-validates. On a miss the signature is taken once before and once after the read, and the result is cached only when both signatures still match (mirroring `app/read.js`), so a concurrent write can never be cached under a stale pre-read signature. When `stat` is unavailable or lacks a real identity, the service reads the loader directly on every call and does not cache. Cached state documents are deep-frozen; each response is a fresh plain copy, so caller mutation cannot alter the cache or another response. No cross-process lock is held or awaited and no global unbounded cache is introduced.
- **Cancellation-aware.** The final `signal` is checked before any work and after each await. An already-aborted or mid-flight-aborted call rejects with `TowerToolError` code `cancelled` (no timeout timer is created and no cancellation record is written). Disposing the service cancels its lifetime, clears the cache and makes further or in-flight calls reject as `cancelled`.
- **Lifecycle and graceful degradation.** The Host entry installs the service inside `ctx.effect`; HMR/unload withdraws the Cordis provision (so the Gateway discovers no `towerUi` claims) and disposes the service, and a reloaded entry can register again without conflict. A Host without `ctx.provide` skips the projection silently (no warning); only a conflicting existing `towerUi` provision is reported with a warning and skipped. Neither fails plugin apply, the Tower tools are unaffected, and no Gateway dependency is required.
- **Errors.** Invalid requests throw `TowerToolError` code `invalid-argument` with a `nextAction`; direct `ctx.typertGateway.invoke()` callers see that identity, while over `/api` the Gateway's RPC envelope is `{ok:false, error}` (a non-`RemoteError` business error is carried as `gateway/internal` with its `[tower:invalid-argument]` message, an aborted call as `gateway/cancelled`, and a non-owner refusal as `remote-access/denied` with reason `resource-invalid` from the invalid reader resources, before any policy decision). Clients treat any `ok:false` as an error state and never present it as live data.

## Failure results

Gate tools return `{ok:false, blockers:[{code, detail}]}`; the code list is in
[blockers.md](blockers.md). Thrown tool errors carry a stable `[tower:<code>]` prefix
([errors.md](errors.md)). Successful mutations emit process-local events ([events.md](events.md)),
and, with the `tower-board` component row mounted, refresh `<git-common-dir>/dsh-tower/MISSIONS.md`. The board location stays `docs.boardLocation`; the old `docs.board` switch is a component row now (#133).
