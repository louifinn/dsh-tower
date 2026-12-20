# Quick start

Prerequisites: DSH `0.3.0-rc.4`+, Node.js 24.9+, Git. Install `dsh-tower` and restart DSH (see
[install](install-upgrade-migration.md)).

Start DSH in the repository root you want Tower to manage (the main checkout that owns
`<git-common-dir>/dsh-tower/state.json`). The session working directory is Tower's repository
identity: a subdirectory, a linked worktree used as the main session, a foreign repository or a
broken `.git` is refused with `repo-invalid` naming the required root.

## 1. Enter Tower mode

```
/tower
```

The session reports `Tower mode ON`. You are now the control tower; goal/todo/team delegation tools are
reserved for normal mode. Entering Tower mode from a non-Git directory is allowed for initialization
and carries a notice to run `tower_init` there; repo-scoped tools remain refused until that exact
directory is initialized.

## 2. Initialize and plan

```
tower_init
tower_plan missions=[{"title":"Feature A","scope":["src/a/**"],"tasks":["implement the feature","commit the change"],"kind":"build"}]
```

`tower_init` takes no repository argument and initializes only the session cwd. Since 3.0.0 an
explicit `repoRoot` is refused as an undeclared key with `invalid-argument` and a 3.0.0 migration
message (even when it equals cwd), so run it from the repository root. A non-Git cwd can be
initialized only when `init.autoGitInit` is enabled (the shipped patch enables it) and only after
you explicitly approve the Host's `userQuestions` dialog: it shows the canonical cwd and existing
file count, warns that existing files stay untracked and never appear in mission worktrees, and
lists the exact steps — `git init` at that cwd, one empty initial commit using your configured Git
identity (fallback `dsh-tower <dsh-tower@localhost>`), then `tower_init`. Choose **Initialize
anyway** to run them or **Cancel** to leave the directory untouched; `auto_git_init:false` always
refuses without asking and `auto_git_init:true` cannot override a disabled policy. Declining,
cancelling or no answer returns `approval-declined` and creates nothing (a repeat in the same turn
fails fast; a later turn may ask again); a profile without the userQuestions service fails closed
with `approval-unavailable`. If `tower_init` fails after the approved `git init`, the repository
and a pending marker survive; retrying in a new session completes without re-asking and records
the authorization in optional `state.authorization` (state schema stays v5). A broken `.git` is
never treated as plain non-Git, and an existing Git repository with an unborn or orphan HEAD is
refused with “make an initial commit first” without a prompt or an automatic commit. Every later
repo-scoped tool resolves the repository from the session cwd alone; a workspace-lock binding can
only confirm it, never select another repository, and an explicit `repoRoot` argument is not
accepted at all (#277). `tower_plan` returns
mission ids (`M1`). Each mission gets a branch and a worktree when spawned.

## 3. Run the worker

```
tower_spawn missionId=M1 role=worker
```

The call returns immediately with the child agent id. The worker works inside the mission worktree,
commits, marks tasks done, and calls `tower_complete`; its final report is delivered back to this
session. Use `tower_inspect` with `view: "roster"` to observe activity; do not poll in a loop.

## 4. Optional: review

The review policy is one tri-state control — `off`, `optional` (the default) or `required` — on the
Plugins page in the `dsh-tower` configuration section, or `review.mode` in the profile/repository
config. It is one control, not a component row and not three rows. Set it to `required` for the strict
workflow, then:

```
tower_spawn missionId=M1 role=reviewer
```

Reviewers use the read-only `tower-reviewer` preset. They inspect `tower_inspect` with `view: "diff"` and submit
`tower_review`; with `review.mode:required`, a `clean` + `merge` verdict is required to merge.
`optional` records reviews but never blocks a merge, and `off` is a supported mode that does not
register `tower_review`.

The old boolean review toggle is a one-release alias (`true` → `required`, `false` → `optional`;
unset → `optional`). Prefer `review.mode`. A profile that started with
`off` only registers `tower_review` after a restart/reload, although the merge gate changes
immediately. See [install, upgrade and migration](install-upgrade-migration.md) for the full
migration.

## 5. Gate, merge, clean up

```
tower_inspect   view=preflight missionId=M1
tower_merge     missionId=M1
tower_teardown
```

With `review.mode:required`, `tower_inspect` with `view: "preflight"` before review reports `no-review`, and after a clean
review it should be `ok:true`. With the default (`optional`), no review blocker is required.
`tower_merge` refuses while blockers remain. `tower_teardown` removes merged/abandoned worktrees and
branches.

```
/tower off
```

## If something fails

Read the blocker code and use [the blocker reference](../reference/blockers.md). The most common cases:
`stale-base` (run `tower_rebase`; a branch the base already contains is landed —
`details.landed:true` — and is recorded with `tower_merge({record})` instead), `no-review` (only with `review.mode:required`; spawn a reviewer),
`merge-hook-failed` (retry, or raise `timeoutMs`), `tip-moved` (only when the policy is `required`;
the branch changed after review, review again).

Thrown tool failures carry a `[tower:<code>]` prefix; see [error codes](../reference/errors.md)
(e.g. `preset-missing` means restart DSH after installing the bundle, `not-initialized` means run
`tower_init` first).

## Optional: per-repository config

A repository can tune review, merge, worktree and spawn policy without touching the DSH profile. Put a
JSON file at `<git-common-dir>/dsh-tower/config.json` (usually `.git/dsh-tower/config.json`):

```json
{
  "review": { "mode": "required", "maxRoundsPerReviewer": 3 },
  "merge": { "timeoutMs": 1800000 },
  "worktrees": { "root": "D:/tower-worktrees" }
}
```

The repository layer overrides the profile config; per-call tool arguments override both. See the
[config reference](../reference/config.md) for the full table and precedence.

## Optional: findings

Out-of-scope observations go to `tower_finding`. Later, list or close them without editing code:

```
tower_finding({op: "list"})
tower_finding({op: "update", id: "F1", status: "fixed", note: "fixed in M2"})
```

Statuses are `open → triaged → fixed` / `wontfix`, and `fixed`/`wontfix` can reopen to `open`. Only the
tower or a worker may change a finding; reviewers can list and read.

A complete copy-paste example: [examples/first-mission.md](../examples/first-mission.md).

## Component rows, runtime preconditions and message language

The optional component rows are the only switches in this bundle (#121, #136). Three runtime rules
follow from that, plus the language policy for everything a tool prints.

### A row is the only switch

`tests.enabled` was removed (#136). Discovery is on exactly while the `tower-tests` row is mounted:
with the row off there is no `tower_test` tool and no test receipt to gate on, so a second boolean
could only disagree with the mounted profile. A repository config that still writes
`tests.enabled` is rejected as `config-unknown-key`; delete the key and enable or disable the row
instead.

The same reasoning covers the other rows:

- `tower-leases` owns `tower_resource`. `spawn.requireLease` is satisfied through that tool, so a
  config that requires a lease while the row is off is refused by the runtime preconditions with
  `config-invalid`, naming the row and both remedies ("re-enable the tower-leases component or clear
  spawn.requireLease") instead of failing every spawn at `lease-busy` with advice to use a tool that
  is not registered (#131).
- `tower-tests` must stay mounted while `gates.requireTests` is true. Planning and mode entry refuse
  the combination; the merge gate's `tests-missing` blocker also names the disabled row as the cause
  (#140).
- `tower-hmr` ships off; `/tower reload` reports it by row name.

No runtime path may claim a repository is "not configured" when a component row is the reason.
Runtime refusals report the cause as `disabled by component <id>` and come with the fix (`enable the
<id> row in the plugin page and restart DSH`).

### Preconditions run on mode entry, not on every `/tower` input (#142)

`/tower` re-validates the runtime preconditions (presets, component/config contradictions) only when
it **enters** Tower mode:

| Input | Preconditions |
|---|---|
| `/tower`, `/tower on`, `/tower <text>` while the mode is off | validated |
| `/tower off`, `/tower off <text>` | not validated |
| `/tower <text>` while the mode is already on | not validated |
| `/tower ack`, `/tower base <branch>`, `/tower reload`, `/tower tasks` | not validated |

The reason: a row disabled after the session started (or a profile reloaded with a stricter config)
must not make `/tower off` — the command a human needs to leave the mode — or an ordinary forwarded
instruction fail. Capability guards still run where the work happens: `tower_spawn`, planning and
merge/preflight evaluate their own preconditions, so the checks cannot be bypassed by entering the
mode first.

### Language of tool output

Machine-facing output is **English only**, regardless of the request locale:

- tool errors (`[tower:<code>] ...`), `nextAction`, blocker `detail` strings, `tower_inspect` with `view: "status"` /
  `tower_inspect` with `view: "doctor"` detail lines, and completion reports;
- anything that a script, a log search or another agent is expected to pattern-match.

Localized, human-facing copy lives in `locale/*.json` (component descriptions, UI labels) and is the
only translated surface. Two rules keep the split honest:

1. New detail/error strings are written in English even when the surrounding UI is Chinese; they are
   not added to `locale/*.json`.
2. A localized label never shadows a machine-readable cause. The row id, the error code and the
   English remedy phrase stay verbatim inside the message, so a grep for
   `disabled by component tower-tests` works in every locale.

`tower_inspect` with `view: "status"` and `tower_inspect` with `view: "doctor"` follow this policy but are not textually identical: `tower_inspect` with `view: "status"`
returns the cause only — `components.disabled` is `[{id, reason}]` with `reason` set to
`disabled by component <id>` — while `tower_inspect` with `view: "doctor"` repeats that reason and adds the English remedy
(`enable the reported row in the plugin page and restart DSH` for the `components` check; a
capability-specific check names the row directly, e.g. `enable the tower-tests row and restart DSH`).
Neither interpolates a translated label.
