# FAQ

**When should I use Tower instead of Agent Teams, Ralph, Workflow, or ordinary subagents?**
Use Tower when the output is an integrated change to one Git repository (enable review when you also
need an independent verdict). Use ordinary
subagents for read-only exploration or quick independent subtasks, Agent Teams for cross-cutting human
collaboration, Ralph for repeated fresh attempts at one objective, and Workflow for programmatic
high-fan-out analysis. The full decision guide, scenarios, and comparison table are in
[When to use Tower](guide/scenarios-and-philosophy.md).

**Can I combine Tower with Team/Workflow/Ralph?**
Not concurrently in the same session: Tower mode refuses their tools and clears plan mode. Compose by
phase instead—use Workflow/Team to analyze and decide, then start Tower to execute (and optionally
review) the repository change. See the [full guide](guide/scenarios-and-philosophy.md#4-how-tower-differs-from-other-dsh-workflow-patterns).

**Why did `tower.mission.preflight({ missionId })` inside `tower_script` fail with `no-review` right after the worker finished?**
That happens only when the review policy is `required` (`review.mode:required`): a completed mission
awaits an independent review. Spawn a reviewer; after a clean review the gate turns green. With the
default `review.mode:optional`, review is optional and no `no-review` blocker is produced.

**Do I need to poll the worker?**
No. The worker's final report is delivered to this session; `tower.agent.roster({})` inside `tower_script` shows live activity. Polling
wastes turns.

**`/tower` says the mode is on but `tower_mode` writes are rejected.**
`mode.allowAgentControl` is disabled. It defaults to `true`; if it was set to `false`, set it back to
`true` in the profile patch and restart DSH.

**The merge hook takes minutes and `tower.mission.merge` failed.**
Retry with a larger `timeoutMs`: `tower.mission.merge({ missionId, timeoutMs: 1800000 })`. The default is 15
minutes and merge output is buffered up to 64 MB. A hook failure returns `merge-hook-failed` and leaves
the repo clean for a retry.

**A merge commit exists but Tower says the mission is not merged.**
Call `tower.mission.merge` again. It detects the landed merge commit (`reconciled`) or recovers a failed call
whose commit exists (`recoveredFromFailure`) and records it.

**`tower.mission.rebase` returned `alreadyMerged` and changed nothing.**
Correct: the branch is already contained in the base. Call `tower.mission.merge` to record the landed merge
instead of rebasing.

**Can I require independent review?**
Yes. Set the review policy to `required` — the one tri-state control on the Plugins page, or
`review.mode:required` in the profile or repository config (the default is `optional`). When required,
mission-level `reviewPolicy:"none"` + a reason + `gates.allowReviewExemption:true` is the narrower
exemption. `tower.review.submit` works and records verdicts in `optional` mode too. The old boolean toggle is
a deprecated one-release alias; the mapping is in
[install, upgrade and migration](guide/install-upgrade-migration.md).

**Can a reviewer edit files?**
No. Reviewers use the read-only `tower-reviewer` preset (no write/edit, and no shell tool on either platform: neither `pwsh` on Windows nor `bash` on POSIX); a branch changed after the
reviewer spawned is rejected. Reviewers file findings for issues outside the mission with `tower.finding.report({ type, title, summary, details, suggestedFix })` inside `tower_script`.

**How do the `tower.finding.*` methods differ?**
`tower.finding.report({ type, title, summary, details, suggestedFix })` creates one finding (`open`);
`tower.finding.list({})` reads or filters findings, and `tower.finding.update({ id, status, note, fixCommit, resolvedBy })`
transitions `open → triaged → fixed`/`wontfix` (reopen allowed). The generated 3.0 ACL admits all five known roles to
report/list/update; only the tower merges or closes missions.

**How do I set config for one repository only?**
Create `<git-common-dir>/dsh-tower/config.json` (usually `.git/dsh-tower/config.json`) with the same
JSON groups as the profile config (`review`, `merge`, `worktrees`, `spawn`, and legacy aliases). The
repository layer wins over the profile; per-call tool arguments win over both. No restart is required
because the file is read when a Tower tool opens the repository.

**Can workers use Tower tools to merge or spawn?**
No. The worker role's generated `tower_script` bindings include mission progress methods but omit `mission.merge`, `agent.spawn` and `agent.takeover`; those methods are tower-only in the facade ACL.

**A worker is stuck or runaway. How do I stop it?**
Use `tower.agent.interrupt({to:"worker-m1",reason:"..."})`; it calls the host subagent interrupt and records the
roster entry as `interrupted`. If you already interrupted it and want a new owner, call
`tower.agent.takeover({ missionId: "M1", role: "worker" })` inside `tower_script`. A still-running worker cannot be taken over (`takeover-refused`).

**Two sessions want to drive the same repository.**
Enable `mode.workspaceLock:true`: the first Tower session to call a repo-scoped tool owns
`<git-common-dir>/dsh-tower/tower.lock`; other sessions get `[tower:workspace-busy]` until the owner
runs `/tower off` or the lock is stale (`mode.workspaceStaleMs`).

**Can I reload the plugin without restarting DSH?**
Yes, in a profile with the DSH HMR service: `/tower reload` or the `tower_reload` tool reconciles the
profile and replaces the changed linked package. Run `npm run dev:hmr` once to add the repository to the
profile's HMR watch roots (then restart DSH once); see [hot reload](guide/hot-reload.md).
`plugin_manager` install/update already applies live.

**How do I make the completion evidence mandatory?**
Workers can pass `checks` to `tower.mission.complete`; set `gates.requireChecks:true` to block merging when a
completed mission has no checks (`no-check-evidence`).

**Where does Tower store state?**
`<git-common-dir>/dsh-tower/state.json`, `activity.jsonl` and the human-readable `MISSIONS.md`; mode state
in `$DSH_HOME/tower-mode/modes.json`. Worktrees live next to the checkout in `.dsh-tower-worktrees/`.

**How do I change the review round cap or presets?**
Use `review.maxRoundsPerReviewer` and `spawn.workerPreset`/`spawn.reviewerPreset`; see
[config](reference/config.md). Restart DSH after a profile config change.

**Does Tower send data anywhere?**
No. It has no telemetry and no network service; all state is local.
