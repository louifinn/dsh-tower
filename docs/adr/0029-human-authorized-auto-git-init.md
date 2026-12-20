# 0029 — Human-authorized git initialization at the session cwd

- Date: 2026-12-21
- Status: Accepted
- Deciders: Tower owner (3.0.0 baseline, #275)

## Context

`init.autoGitInit` let `tower_init` run `git init` and create an empty initial commit at
the session cwd when it was not a repository. Before the 3.0.0 baseline it resolved any
explicit `repoRoot`, and a call-level `auto_git_init:true` overrode the profile policy
`init.autoGitInit:false`; neither path asked a human or recorded who authorized repository
creation (#235, #275). ADR 0028 already scoped the operation to the canonical session cwd
and refused subdirectories, linked worktrees, broken `.git` metadata and an unborn HEAD.
What remained was the authorization itself: a model-supplied boolean or environment detail
can never be proof that a human agreed to create a repository in their working directory.

## Decision

1. **Only the canonical session cwd, only after a human answer.** `tower_init` is the sole
   path that may initialize a repository. `init.autoGitInit` remains the policy master
   switch: disabled refuses with `repo-invalid` (enable the config or start in a repository)
   and shows no dialog; `auto_git_init:false` always narrows/refuses; `auto_git_init:true`
   can only confirm an already-enabled policy and never overrides `init.autoGitInit:false`.
   No model argument, string, environment variable or config value authorizes the work.
2. **Host `userQuestions` dialog before any lock or side effect.** With the policy enabled
   and the cwd not a Git repository, the Tower host asks one blocking English question
   through the DSH `userQuestions` service, the same approval channel as artifact acceptance
   and ownership takeover. The dialog runs before any workspace lock, state lock, git mutex,
   directory creation or `git init`. It names the canonical cwd, states that the directory
   is not a Git repository, reports the existing-file count when non-empty, warns that
   existing files stay untracked and never appear in mission worktrees, and lists the exact
   steps: `git init` at that path, one empty initial commit, then `tower_init`. The buttons
   are `Initialize anyway` and `Cancel` with stable option ids `initialize` and `cancel`;
   only a single `initialize` selection without custom text approves. There is no new
   timeout or config key.
3. **Decision table.** A Git root with commits runs normal `tower_init` with no dialog. A
   subdirectory, linked worktree used as the main session, foreign repository/state or a call
   carrying `repoRoot` is refused per #274 before any prompt or initialization. (Amended by #277:
   the explicit `repoRoot` parameter is removed from every tool; any call carrying it is refused as
   an undeclared key with the 3.0.0 migration message before prompting — see ADR 0028.) A broken or unreadable `.git` is refused with a
   diagnostic and never treated as a non-Git directory. A Git root whose current HEAD is
   unborn (including an orphan branch) is refused with “make an initial commit first” and
   never receives an automatic commit or prompt. Non-Git cwds follow the policy rows above.
4. **Authorized outcome.** On approval, the host runs plain `git init` at the cwd (no extra
   flags, so the user's `init.defaultBranch` is respected), creates exactly one empty initial
   commit with the user's configured `user.name`/`user.email` (per-field fallback to
   `dsh-tower <dsh-tower@localhost>`), and then performs normal `tower_init`. Existing files
   are never staged or committed. The dialog is one-shot per canonical cwd.
5. **Declines and unavailable channels are zero-side-effect refusals.** Declined, cancelled,
   aborted, timed-out or unanswered responses throw `approval-declined` and create no
   `.git`, Tower state, marker or directory change. A missing `userQuestions` service, or a
   service failure before an answer, fails closed with `approval-unavailable`. A same-turn
   repeat fails fast with `approval-declined` without re-opening the dialog; a later turn
   may ask again. The turn is identified by the caller turn signal (or explicit `turnId`);
   without either, the fallback is fail-closed and repeats count as the same turn.
6. **Pending marker and state record.** Immediately after the authorized initial commit,
   the host atomically writes `<git-common-dir>/dsh-tower/init-authorization.json` with mode
   `0600`: a synced temp file in the same directory, renamed over the destination; a failure
   before rename removes the temp file and leaves any previous marker intact. The marker
   holds exactly the structured metadata `{at, method:"userQuestions", channel:"userQuestions",
   cwd, gitInit:true, answer:"initialize", sessionId, actorId, headCommit}`. If `tower_init`
   fails after `git init`, the repository is kept, no Tower state is created, the marker
   remains, and the underlying failure is reported. A retry sees the Git root with commits
   and the matching marker and completes `tower_init` without asking again, folding the
   metadata into the optional top-level `state.authorization` object. If the state already
   exists, the fold is one revision bump and one init activity entry; identical metadata is
   a no-op. On success the marker is deleted. The marker is never tracked, never trusted
   when its cwd is not canonically the session cwd, and never accepted from a malformed
   record. It is a local recovery record, not workspace ownership.
7. **State schema remains v5.** `state.authorization` is an optional, strictly validated
   object (`at`, `method`, `channel`, `cwd`, `gitInit`, `answer`, `sessionId`, `actorId`,
   `headCommit`); old states load unchanged and old builds ignore the additive key. The
   record is written only on a successful `tower_init`. It is structured metadata only: no
   prompt/answer prose or free-form notes.
8. **Audit and doctor.** The existing `tower/init` event result and the single init activity
   entry carry the authorization summary (`authorized git init via userQuestions by
   <actorId> at <cwd> (answer initialize, head <sha12>)`); no event name, tool or config key
   is added. Doctor adds no check for a missing authorization record: legacy repositories
   created before this mechanism are not flagged, and the #274 `workspace-identity` check is
   unchanged.
9. **Errors and docs.** `approval-declined` is added to the error catalog (retryable in a
   later turn); `approval-unavailable` now also covers git-init authorization. Tools,
   quickstart, upgrade/migration guides, error docs, generated references, CHANGELOG and
   this ADR record the breaking 3.0.0 migration: start the session at the repository root
   for normal use, or initialize a new directory with `tower_init` and an explicit human
   `Initialize anyway` approval.

## Consequences

- A model can no longer create a Git repository or Tower state in a user's plain directory
  without the user seeing the path, existing-file warning and exact steps and answering
  `Initialize anyway` through the Host approval channel. A profile without `userQuestions`
  cannot use automatic initialization; the user first creates the repository at the desired
  root and starts the session there.
- A failed `tower_init` after the authorized commit leaves a recoverable initialized
  repository: retrying in a new session completes without re-prompting and records the
  original authorizing session/actor and initial commit hash in state and activity.
- The first authorized dialog adds user-visible latency; it blocks only while the human
  decides and holds no Tower lock. Non-Git refusals (disabled policy, broken `.git`, unborn
  HEAD, wrong path) still fail fast without a dialog.
- The additive state field and tool result keep schema version 5 and the existing event
  surface. The `tower_init` input-schema and description copy grows the advertised surface
  by 115 schema bytes in the tower profile and 134 bytes on the host idle/active/build rows;
  this is recorded as a dated budget decision under ADR 0004.

## Rejected alternatives

- **Trust `auto_git_init:true` or a model-supplied authorization string/flag** — the model
  would author its own permission; the host must collect the human answer itself.
- **Add an allowlist/skip-approval config or environment variable** — any such bypass is
  spoofable or becomes a silent default; a profile without the channel fails closed with
  `approval-unavailable`.
- **Ask after acquiring the workspace lock** — a human deciding (or never answering) would
  hold a repository lock; the dialog runs before any lock.
- **Initialize on approval without a pending marker, recording authorization only in state**
  — a failed `tower_init` would lose the audit record and a retry would either re-prompt or
  complete unaudited; the marker survives the failure and is folded on success.
- **Write the marker inside the tracked worktree or with default permissions** — it could be
  committed or world-readable; it lives under the Git common dir with atomic `0600` write.
- **Trust any marker in the common dir without comparing cwd** — a marker copied from another
  directory could authorize a different path; cwd must match canonically and malformed
  records are ignored. Markers for another cwd are left untouched and never folded.
- **Add a new event, tool, config key or schema version** — the existing `tower/init` event,
  `init.autoGitInit`, and state v5 already carry the fact additively.
- **Add a doctor check for missing authorization or auto-initialize on unborn HEAD** —
  legacy repositories would be nagged for a record that predates the mechanism, and an
  automatic commit on an existing repository would mutate user history without consent.
