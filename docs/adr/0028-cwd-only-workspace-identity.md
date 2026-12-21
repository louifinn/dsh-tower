# 0028 — Strict cwd-only Tower workspace identity

- Date: 2026-12-20
- Status: Accepted
- Deciders: Tower owner (3.0.0 baseline, #274 and #277)

## Context

Tower previously resolved a repository for each tool call in a lenient order: the repository
bound to the session by a workspace lock, then the session working directory (mapping a linked
worktree to the main checkout), then an explicit `repoRoot`. `tower_init` could initialize an
arbitrary absolute path, and with `init.autoGitInit` it could run `git init` and create an empty
commit in that unrelated directory. A main session whose cwd was a different Git repository, a
subdirectory, a linked worktree, or a non-Git directory could therefore control state that did not
belong to its cwd, while spawned children inherited a cwd that resolved elsewhere (#235).

The 3.0.0 program deliberately narrows the supported surface. #274 is the breaking baseline for
workspace identity; #275 adds the explicit human authorization dialog for `autoGitInit`; #277
completes the baseline by removing the explicit `repoRoot` parameter from the tool contract.
This record was amended on 2026-12-21 by #277 to remove that parameter.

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
3. A workspace-lock binding may only confirm the cwd repository. It never selects another
   repository. A lock whose common dir disagrees with the cwd/state is `repo-invalid`, never
   `workspace-busy`. The explicit `repoRoot` parameter is removed from every tool (#277): no tool
   input schema advertises it, no runtime code reads it from caller arguments, and a call carrying
   `repoRoot` is refused through the existing undeclared-key path with `invalid-argument` and a
   3.0.0 migration message naming the removal and the cwd-only replacement. This holds even when
   the value equals cwd or is `undefined`; there is no alternative repository-selection parameter.
   `tower_reload` keeps its documented no-repository escape hatch (it takes no repository argument
   at all), and `tower_mode` entering a plain non-Git cwd remains allowed with a notice to run
   `tower_init` there; repo-scoped tools remain exposed in that cwd and return actionable
   `repo-invalid` refusals naming `tower_init`.
4. `tower_init` initializes only the session cwd and takes no repository argument. A call carrying
   `repoRoot` is refused before repository resolution with the same undeclared-key migration
   refusal: it never prompts, never runs `git init` and never creates state at a supplied path.
   The existing `autoGitInit` path remains scoped strictly to that cwd; #275 replaced its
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
  linked worktree) and removing every explicit `repoRoot` argument: since 3.0.0 the parameter is
  refused with a migration message even when it equals cwd. Headless and embedded callers must run
  with the calling agent's session cwd (or `agent.cwd`) at the repository root; they cannot name
  another repository. Generated tool references, `InitInput`, the published `DefineTool` type and
  the EN/ZH tools, quickstart and upgrade guides record the removal.
- Non-Git directories remain diagnosable: mode entry carries the `tower_init` notice and every
  repo-scoped tool stays exposed so the model receives an actionable `repo-invalid` refusal rather
  than `unknown-tool`. `phaseOfFacts` is unchanged.
- Workspace locks stay advisory single-owner controls, but no longer act as repository selectors.
  Switching a session to another repository requires `/tower off` and a new session at the new root.
- A child session that drifts outside its parent repository common dir is refused before any tool
  executes; the legitimate mission-worktree configuration works without extra arguments.
- State remains schema v5 with an additive optional roster field; legacy rows stay valid.
  `repoRoot` survives only as the stored `state.repoRoot` identity field and as the `tower/*` event
  payload field, never as a tool input. The tool/config surface counts are unchanged; removing the
  `InitInput.repoRoot` field and wording contracts the advertised surface as recorded in the dated
  budget decisions under ADR 0004. The removal is pinned by `tests/repo-root-removal.test.mjs`
  (schema absence, runtime source guard, every-tool refusal with zero side effects, cwd-only init
  and the #275 approval path) and the `tests/repo-root-removal-red.test.mjs` red proof.
- Tests supply a session cwd and never pass `repoRoot` to the real contract; the legacy
  `withRepoRootCwd` fixture helper only translates old test arguments into that cwd. The matrix
  covers canonical symlink/case variants, broken `.git`, unborn HEAD, foreign state/locks, child
  mismatch, doctor states, no-write refusals and the removed `repoRoot` key.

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
