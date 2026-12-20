# 0028 — Strict cwd-only Tower workspace identity

- Date: 2026-12-20
- Status: Accepted
- Deciders: Tower owner (3.0.0 baseline, #274)

## Context

Tower previously resolved a repository for each tool call in a lenient order: the repository
bound to the session by a workspace lock, then the session working directory (mapping a linked
worktree to the main checkout), then an explicit `repoRoot`. `tower_init` could initialize an
arbitrary absolute path, and with `init.autoGitInit` it could run `git init` and create an empty
commit in that unrelated directory. A main session whose cwd was a different Git repository, a
subdirectory, a linked worktree, or a non-Git directory could therefore control state that did not
belong to its cwd, while spawned children inherited a cwd that resolved elsewhere (#235).

The 3.0.0 program deliberately narrows the supported surface. #274 is the breaking baseline for
workspace identity; #275 adds the explicit human authorization dialog for `autoGitInit`; #277 later
removes the explicit `repoRoot` parameter from the schemas.

## Decision

1. Repository identity for every repo-scoped tool and for `tower_mode` entry/takeover is the
   calling session's cwd, canonicalized by realpath with trailing separators stripped and
   case-insensitive comparison on Windows (the checkout's detected case mode is honored where
   recorded). Symlink/junction spellings that resolve to the same directory are the same identity;
   different directories are never folded together.
2. The cwd's Git common dir must equal the Tower state's `commonDir`, its root must equal the
   state's `repoRoot`, and the cwd itself must canonically equal that main checkout root. A
   subdirectory, a linked worktree used as the main session, a foreign repository, a broken or
   invalid `.git`, and any state/lock mismatch are refused with `repo-invalid` naming the current
   and required canonical paths. The error code is reused; no new identity error code is added.
3. An explicit `repoRoot` and a workspace-lock binding may only confirm the cwd repository. They
   never select another repository. A lock whose common dir disagrees with the cwd/state is
   `repo-invalid`, never `workspace-busy`. `tower_reload` keeps its documented no-repository escape
   hatch, and `tower_mode` entering a plain non-Git cwd remains allowed with a notice to run
   `tower_init` there; repo-scoped tools remain exposed in that cwd and return actionable
   `repo-invalid` refusals naming `tower_init`.
4. `tower_init` initializes only the session cwd. An explicit `repoRoot` is accepted only when
   canonically identical to the cwd, otherwise `invalid-argument` naming both paths. The existing
   `autoGitInit` path remains for now but is scoped strictly to that cwd; #275 replaces its
   authorization with a host `userQuestions` approval. A broken `.git` is refused and never handed
   to `git init`; an existing Git repository with an unborn HEAD is refused with “make an initial
   commit first”, without a prompt or automatic commit. State is never created for another path.
5. A spawned worker/reviewer is the deliberate exception to the main-session root rule: its cwd
   is its mission worktree/sandbox, and its resolved Git common dir must equal the parent
   repository's common dir. The expected common dir is recorded on the roster row as the additive
   optional `expectedCommonDir` field (state schema stays v5; legacy rows without it fall back to
   the state's `commonDir`). The child-side check runs before any tool handler executes and refuses
   a mismatched child with `repo-invalid` naming the parent and child repositories. Default root
   + mission worktree keep working because both resolve to the same common dir.
6. Doctor gains a read-only `workspace-identity` row comparing the session cwd, state
   `repoRoot`/`commonDir` and any active workspace-lock binding. Disagreement is `fail` with both
   paths and a remedy; an unavailable session cwd (direct embedder) is `warn`, never a fabricated
   pass. There is no check for a legacy authorization record; #275 owns that contract.
7. Repository resolution and refusal happen before authorization, workspace-lock acquisition or
   any state/activity write. Refused calls write no state, activity, mode-store entry or roster
   row.

## Consequences

- Tower is usable only from a session started at the canonical root of the repository that owns
  the state. Migrating means starting the session at that main checkout (not a subdirectory or a
  linked worktree) and removing any explicit `repoRoot` that names a different path.
- Non-Git directories remain diagnosable: mode entry carries the `tower_init` notice and every
  repo-scoped tool stays exposed so the model receives an actionable `repo-invalid` refusal rather
  than `unknown-tool`. `phaseOfFacts` is unchanged.
- Workspace locks stay advisory single-owner controls, but no longer act as repository selectors.
  Switching a session to another repository requires `/tower off` and a new session at the new root.
- A child session that drifts outside its parent repository common dir is refused before any tool
  executes; the legitimate mission-worktree configuration works without extra arguments.
- State remains schema v5 with an additive optional roster field; legacy rows stay valid. The
  tool/config surface counts are unchanged. `repoRoot` remains accepted for confirmation until
  #277 removes it.
- Tests must supply a session cwd; old fixtures that relied on explicit-only resolution were
  updated. The matrix covers canonical symlink/case variants, broken `.git`, unborn HEAD, foreign
  state/locks, child mismatch, doctor states and no-write refusals.

## Rejected alternatives

- **Keep binding → cwd → explicit fallback** — this is the unsafe middle ground that lets a session
  in repository B act on repository A or on a non-Git directory; it silently disables the contract
  whenever a binding exists.
- **Map linked worktrees to the main checkout for the main session** — convenient for workers, but
  as a main session it violates strict equality with the state root and hides the #235 failure.
  Workers remain supported through the separate child common-dir rule.
- **Treat broken `.git` as a plain non-Git directory** — would allow `tower_init`/`autoGitInit` to
  run `git init` over corrupt metadata, destroying or masking repository state; refused instead.
- **Auto-create an initial commit on an unborn Git HEAD** — silently changes user repository history;
  the user must make the initial commit first.
- **Return a new error code or a new "no-repo" exposure phase** — would turn actionable refusals
  into unknown tools or widen the error surface; `repo-invalid` already carries the remedy and
  `phaseOfFacts` stays untouched.
- **Let a child inherit its parent identity implicitly without a recorded expectation** — a future
  host change could silently re-enable cross-repository resolution; the roster row is the durable
  parent expectation and the child-side check is defense in depth.
