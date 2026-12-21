# Tool error codes

Tool failures are thrown errors, not `{ok:false}` results (gate outcomes are the exception: see
[blockers.md](blockers.md)). Every thrown error carries a stable code as a message prefix. This
release defines 60 tool error codes.

Every `TowerToolError` carries `retryable` (boolean), `nextAction` (string or `null`) and `details`
(structured context or `null`) for programmatic callers. The model-visible surface is the message:
when the catalog supplies a recovery step, exactly one trailing ` — next: …` segment is rendered;
when the code is also retryable, that same segment ends with ` (retryable)`. Codes without a
`nextAction` keep the historical `[tower:<code>] <message>` form byte-for-byte, and a message that
already contains its action is not suffixed twice. The table below is generated from
`domain/errors.js`, the same catalog the runtime uses.

```
[tower:mission-not-found] unknown mission "M9" — next: list missions with tower.mission.list({}) inside tower_script
```

Callers can match the prefix instead of the prose. Codes are reserved for the conditions below; a
plain `Error` without a structured code is reported as `tool-internal`.

<!-- generated:error-table:start -->
| Code | Meaning | Retryable | Next action | Typical trigger |
|---|---|---|---|---|
| `invalid-argument` | A tool argument is missing, malformed, or not allowed. | no | — | `missionId`/`id` omitted; unknown status; empty report; bad scope glob; `timeoutMs < 1000`; `status: "all"` on an update; an undeclared top-level input key, including the removed `repoRoot` (#230/#277). |
| `repo-invalid` | The session working directory is not the canonical Tower repository root, or a spawned child does not resolve to its parent repository common dir. | no | start the session whose cwd is the Tower repository root (or run tower.repo.init({}) inside tower_script in that exact cwd); a spawned child must stay inside the parent repository common dir | a repo-scoped tool called from a subdirectory, linked worktree, non-Git directory, broken repository, foreign repository/state, mismatched workspace lock, or child checkout outside the parent common dir |
| `not-initialized` | Tower is not initialized for this repository; run tower.repo.init({}) inside tower_script. | no | run tower.repo.init({}) inside tower_script for this repository | a read tool before `tower.repo.init({})` |
| `mission-not-found` | No mission with that id exists. | no | list missions with tower.mission.list({}) inside tower_script | a stale or mistyped `M9` |
| `finding-not-found` | No finding with that id exists. | no | list findings with tower.finding.list({}) inside tower_script | `tower.finding.list({ id: "F99" })` |
| `invalid-transition` | The requested state transition is not allowed. | no | — | a blocked→merged attempt; a finding transition not in the graph; a reviewer mutating findings; completing a mission with open tasks, blockers, no commits, or unread inbox messages. |
| `stale-base` | The repository state changed while the operation was being prepared; retry. | yes | retry the tool; if it keeps failing, run tower.mission.preflight({ missionId }) and tower.repo.status({}) inside tower_script | two-phase mutation revalidation |
| `base-mismatch` | The checked-out branch differs from the recorded state.base, so planning and spawning would split the repository. | no | check out the recorded base branch; if this checkout is the intended base, run tower.repo.init({ base: "<branch>", reanchor: true }) inside tower_script when no mission is in flight | `tower.mission.plan` or `tower.agent.spawn` while HEAD is on another branch (or detached) instead of `state.base` |
| `state-locked` | Another Tower writer holds the state lock. | yes | wait for the other Tower writer to finish, then retry | concurrent mutation after the lock timeout |
| `state-corrupt` | The Tower state file is unreadable or invalid. | no | restore state.json from a backup, or re-initialize after filing the corruption | hand-edited `state.json`; invalid JSON; no usable `schemaVersion` |
| `state-version-unsupported` | The Tower state file uses a schema version this build cannot read or downgrade. | no | upgrade dsh-tower to a release that supports this state schemaVersion | opening a repository written by a newer plugin; an unknown older version; this build refuses to downgrade |
| `state-migration-failed` | A Tower state migration failed; the original state file was not modified. | no | restore the pre-migration backup state.json.v<N>.bak and report the migration bug | a bug in a migration step; see the pre-migration `state.json.v<N>.bak` |
| `config-invalid` | Tower configuration is invalid. | no | fix the repository config file, then retry | malformed repo `config.json`, a value that violates the schema |
| `config-unknown-key` | Tower configuration has an unknown top-level key. | no | remove the unknown key from the repository config file, then retry | a typo such as `allowAgentToggle` |
| `git-failed` | A git command failed. | no | — | a rejected merge command, invalid ref |
| `git-timeout` | A git command timed out or exceeded its output buffer. | yes | retry; if it persists, raise git.timeoutMs or merge.timeoutMs | slow pre-merge hook, huge diff |
| `worktree-dirty` | The mission worktree has uncommitted changes and cannot complete. | no | commit or remove the worktree changes, then retry tower.mission.complete inside tower_script | staged, modified, or untracked files left behind before `tower.mission.complete` |
| `spawn-unavailable` | The subagents service is unavailable. | no | enable the DSH subagents service, then retry | a Host without `subagents` |
| `provider-missing` | No subagent provider is registered. | no | register a subagent provider in the DSH profile, then retry | an empty provider list |
| `provider-cooldown` | The provider is throttled; spawn is in a short cooldown. | yes | wait for the cooldown to expire, then retry | repeated retryable provider failures; wait for `blockedUntil` |
| `model-alias-unknown` | A model pool alias selection or direct fallback reference names an alias that is not defined under spawn.models in the Tower profile. | no | define the alias under spawn.models in the Tower profile, or select a defined alias or "inherit"; a repository config may only select a profile-defined alias | spawn.defaults (profile or repository), spawn.models.<alias>.fallback, or per-spawn spawnModel on agent.spawn/agent.takeover names an undefined alias |
| `model-route-not-allowed` | A model pool route lies outside the Host subagent model selection allowed routes while that setting is enabled with a non-empty allowed list. | no | add the provider/model route to the Host subagent model selection allowed models, or change the Tower profile spawn.models route/default to an allowed one; per-spawn, pass an allowed alias or "inherit" as spawnModel | a spawn.models alias (or the default/override that selects it) has a provider/model pair the live Host subagentModelSelection.allowedRoutes() does not allow; Tower never substitutes the Host defaultModel |
| `model-route-unavailable` | The selected model alias could not be resolved or started by the Host at spawn time and no direct fallback candidate started. | yes | retry when the provider is available, or define a bounded direct fallback list under spawn.models.<alias>.fallback naming other configured aliases (at most 4 candidates including the primary) | startActivation rejects a new child before it is registered with a model/provider/route/pre-start error, or a pre-start Host allowed-route check denies the only candidate |
| `model-fallback-exhausted` | Every candidate in the primary alias and its bounded direct fallback list failed before a child started; the final error lists every attempt and failure code. | no | inspect the recorded attempts on the roster/mission modelAssignment and in activity, retry when a provider is available, or adjust spawn.models.<alias>.fallback to direct aliases that can serve this route (max 4 candidates including the primary) | two or more spawn-time model resolution/route/pre-start attempts failed for one spawn; argument, ACL, domain and post-start failures never advance the fallback list, and a started child is never switched |
| `model-selection-invalid` | The mounted Host subagent model selection setting is enabled but invalid or unreadable, so Tower fails closed and refuses explicit model routes instead of treating the restriction as unrestricted. | no | fix the Host subagentModelSelection setting: provide a non-empty list of valid unique provider/model entries in allowedModels so allowedRoutes() returns them, or disable enabled model selection; Tower accepts no explicit model route while the selection configuration is invalid | the live Host `subagentModelSelection.allowedRoutes()` throws `INVALID_MODEL_SELECTION_SETTINGS` for an enabled empty/malformed/duplicate `allowedModels` setting (installed DSH 0.3.0-rc.4), or a present service exposes a malformed/empty/duplicate route list; checked at config load, repository open, spawn and doctor |
| `preset-missing` | The agent preset this Tower profile needs is not registered. | no | switch the required preset back on in the plugin page, then restart DSH | the required preset is not registered after a configuration change or an upgrade, or DSH was not restarted after installing it |
| `reviewer-prerequisite` | The reviewer spawn prerequisite is not met. | no | complete the mission first, then spawn the reviewer | reviewer spawned before the mission is `completed`, or before a worktree exists |
| `review-disabled` | Review before merging is turned off in this project's plugin configuration, so no reviewer, verdict, or review blocker exists. | no | turn review before merging back on in the plugin page, or start an agent without requiring review | a reviewer is started, or a review is recorded, while review before merging is turned off |
| `not-authorized` | The calling agent role may not perform this action. | no | call the tool as the tower, or as the worker/reviewer it is assigned to | a worker calling a tower-only tool or changing mission status/scope; a reviewer mutating findings |
| `unknown-method` | The named resource.verb method is not part of the tower_script ACL matrix or belongs to an optional component that is disabled in this composition. | no | call only methods listed by the generated tower_script reference for this role; enable the owning component row before calling its methods | a script calls tower.mission.planDag or another reserved/unknown method, or a batch.*, lease.*, import.* or test.run method while its component row is off |
| `host-unsupported` | The DSH Host does not expose a usable ctx.ptcRuntime service, so the 3.0.0 tower_script facade cannot start. | yes | upgrade DSH to 0.3.0-rc.2 or newer with ctx.ptcRuntime composed, reload the plugin, and run doctor again; there is no legacy tool fallback | dsh-tower 3.0 starts or doctor runs on a Host older than DSH 0.3.0-rc.2 or a composition without the PTC runtime service |
| `workspace-busy` | Another Tower session owns this repository workspace lock. | yes | run /tower off in the other session or wait for its lock to become stale | `mode.workspaceLock:true` and a second session calls a repo-scoped tool |
| `mode-store-corrupt` | The persisted Tower mode store is unreadable or corrupt, so the owner's mode cannot be determined. | no | repair or move aside the mode store file, then re-enter Tower mode in the owning session and retry | a takeover or mode read while `modes.json` is truncated, invalid JSON, or not a `{version,modes}` document |
| `mode-persist-failed` | A Tower mode change could not be saved to the mode store; for `/tower off` the change is rolled back so the session keeps the mode the disk records. | yes | fix the mode store path/permissions or remove the stale mode-store lock, then retry the mode change | `/tower on\|off`, `tower_mode` writes, or workspace-lock persistence cannot write the mode store (corrupt bytes, unwritable path, or a held mode-store lock) |
| `owner-live` | The current Tower owner is still active, so ownership cannot be transferred. | yes | run /tower off in the owning session, wait for its workspace lock to go stale, then retry the takeover | takeover while the previous owner still has Tower mode on and a live workspace lock |
| `owner-busy` | Another live Tower participant or a foreign workspace lock blocks ownership transfer. | yes | stop live workers, release the foreign workspace lock, then retry the takeover | takeover while live roster agents exist or another session holds the workspace lock |
| `approval-unavailable` | The human approval channel is unavailable or policy-refuses approval for an ownership transfer, an artifact acceptance, a git-init authorization or a tower rule.set operating-rule edit. | no | use a profile with the user-questions approval channel and an approving policy (or the human /tower takeover <reason> command, an existing Git repository, or a profile-operator rule edit); ownership transfer, artifact acceptance, git init and rule.set are never auto-approved, and a refused rule.set changes no config or audit | `tower_mode({ active: "takeover" })`, `tower.mission.accept({ missionId })`, `tower.repo.init({})` on a non-Git cwd with `init.autoGitInit:true`, or `rule.set({ text })` with `spawn.rule.requireApproval:true` when the profile lacks the userQuestions service, approval is policy-blocked, or the answerer is unavailable |
| `approval-declined` | The human declined or cancelled an approval, or did not answer the git-init authorization; nothing was changed (for rule.set the rule text, config and audit are untouched; for git init no .git, Tower state or marker was created). | yes | retry the request in a later turn if the human changes their mind; for rule.set the previous operating-rule text remains in force, and for git init start the session in an existing Git repository root | `rule.set({ text })` with requireApproval when the human selects Keep current rule, closes the dialog or gives no answer; artifact acceptance or `tower.repo.init({})` git-init authorization declined, cancelled, timed out or unanswered; a repeated same-turn git-init call fails fast without asking again |
| `acceptance-human-only` | An artifact mission merges on a human acceptance of the committed tip; an agent cannot accept. | no | only the tower may ask the human through the approval channel; the recorded acceptance always says by:"human" | a worker calls tower.mission.accept for an artifact mission |
| `worker-limit` | The repository reached spawn.maxLiveWorkers live workers. | no | wait for a live worker to finish or raise spawn.maxLiveWorkers | spawning a fifth worker with the default limit |
| `rate-limited` | The tower.agent.send per-minute rate limit was reached. | yes | wait for the next per-minute window or raise send.maxPerMinute | `send.maxPerMinute` exceeded |
| `agent-not-resumable` | A wake:true target cannot be resumed, so its persisted message cannot start a turn. | no | choose a running agent or a resumable direct child (tower.agent.roster({}) inside tower_script); the message stays in the target's inbox until that agent runs again | `tower.agent.send({ wake: true })` to a stopped agent with no continuation state |
| `takeover-refused` | The mission already has a live worker that was not stopped first. | no | run tower.agent.interrupt({ ... }) inside tower_script for the live worker, then retry tower.agent.takeover({ ... }) | `tower.agent.takeover({ ... })` before `tower.agent.interrupt({ ... })` |
| `reload-unavailable` | The DSH HMR service is not available in this profile. | no | restart DSH instead of reloading | `tower_reload` / `/tower reload` on a profile without HMR |
| `reload-failed` | The HMR reload failed; check the DSH log and restart if needed. | no | check the DSH log and restart DSH | `reconcileProfile` threw |
| `tests-failed` | Declared test discovery failed or did not meet its admission requirements. | no | fix the failing tests, then retry tower.mission.complete inside tower_script | nonzero command, malformed output, minCount/required shortfall |
| `tests-timeout` | Test discovery exceeded its time or output budget. | no | raise tests.timeoutMs or tests.maxBytes (or speed up the suite), then retry | `tests.timeoutMs`, or stdout over `tests.maxBytes` |
| `lease-busy` | Another holder owns the requested advisory lease. | no | release the lease or wait for it to expire, then retry | `tower.lease.acquire` inside tower_script while `heavy-ci` is held |
| `lease-token` | The lease release token does not match the current holder. | no | use the token returned when the lease was acquired | releasing with another session's token |
| `batch-invalid` | The batch request or its close evidence is invalid. | no | fix the batch request or the receipt hashes, then retry | unknown member, duplicate id, unsafe receipt path, missing receipt hash |
| `legacy-invalid` | The legacy snapshot or mapping is invalid. | no | check the legacy snapshot path, schema and mapping, then retry | unknown schema, source inside the Tower state dir, mapping rewrite |
| `state-io-failed` | A Tower state, activity, lock, commit-mutex or mode document could not be read or written because the host filesystem refused the operation; the previous document is left in place. | no | free space on the volume named in the message (or close the open file handles), confirm the directory is writable, remove any lock record named in the message, then retry the same tool call | ENOSPC/EMFILE/ENFILE/EIO while writing state.json, the activity log, a lock record, the state commit mutex, the merge record or the mode store |
| `cancelled` | The call was cancelled by the Host before it finished; it stopped at the named phase and details reports the phase, the tool and anything it had already written. | yes | retry the same call from a live turn; if details.rollback or details.agent is present, inspect what the cancelled call left behind first | the Host aborted the call signal while the tool waited in a blocking phase (catalog read, spawn queue, state or git lock, discovery, verify, wait) or while a git child ran (the merge or its pre-merge hook) |
| `job-active` | Another durable background job already holds the single-flight slot for this repository or mission, so this call was refused instead of queued. | yes | wait for the active job to settle and read its durable inbox notice with tower.inbox.list({}) inside tower_script, or repeat the same async call to deduplicate onto the running job, then retry | tower.mission.merge({ missionId, async: true }) while a different merge job is running for this repository; a synchronous tower.mission.merge while any merge job is active; a conflicting verify/test/complete job for the same mission |
| `plan-revision-conflict` | The plan revision changed before this hot edit committed, so the compare-and-set expectedRevision did not match and nothing was written. | yes | re-read the current plan revision with mission.planDag inside tower_script, then retry the hot edit with the fresh expectedRevision | mission.hotEdit or a human revise with an expectedRevision older than the current plan.revision (concurrent edit or an earlier write bumped it) |
| `plan-edit-refused` | One atomic plan hot-edit transaction was refused without changing the plan revision or any mission; the message and details name the conflicting neighbours, dependants, cycle or editability rule. | no | fix the named conflict or editability rule and retry the whole hot edit with the same expectedRevision | hotEdit add/remove/rewire/retitle/retask/pause/resume/defer touching an in-progress, completed or terminal mission illegally; a cyclic or scope-overlapping result; an unknown dependency; removing a node with dependants; exceeding plan bounds |
| `plan-review-blocked` | The current plan revision has no valid plan auto-review pass, so spawning or merging under it is refused (fail closed). | no | read mission.planDag for the review state; wait for the reviewer round, or use mission.revisePlan to pass/revise/reject a needs-human plan explicitly | plan.autoReview is enabled and the revision is pending, running, needs-human, exhausted, rejected or stale relative to its pass |
| `scheduler-paused` | The repository scheduler workflow is paused, so the requested automatic advancement is held until it is explicitly resumed. | yes | finish the pending human decision, then call mission.resumeScheduler inside tower_script to continue automatic advancement | mission.resumeScheduler is needed after mission.pauseScheduler (or the workflow was paused for a human decision) |
| `forge-unavailable` | PR landing was requested but the forge provider, remote, credential, review gate or recorded PR identity is missing or inconsistent. | no | configure forge.provider/forge.remote and a credential through the DSH credential seam (or gh auth login), keep Tower review enabled, or explicitly plan with landing "branch"; Tower never falls back automatically | planning a mission with landing "pr" (or editing landing to "pr") while forge.provider is none, the remote is not a GitHub repository, no credential/gh auth is available, review.mode is off, or landing is edited once the mission is in progress |
| `tool-internal` | An unexpected failure; read the message and the activity log. | no | — | a bug; read the message and the activity log |
<!-- generated:error-table:end -->

A git-mutex timeout is a `state-locked` error that names the holder. Its `details` is
`{ holderPid, holderPhase, heldMs, waitedMs }`, and the message renders the same facts as
`held by pid 1234 (merge) for 92 s; waited 60 s`. `holderPhase` is the operation that holds the lock
(`merge`, `rebase`, `init`, `teardown`, `provision`); `tower.repo.status({})` and `tower.repo.doctor({})` inside `tower_script` expose the same
holder as `gitLock: { held, pid, phase, heldMs }` while it is held.

A `state-io-failed` error carries `details: { code, path, phase }`: the raw errno, the exact file
whose write was refused, and the durable-write seam that failed. `phase` is one of

| Phase | The write that was refused |
|---|---|
| `state-write` | replacing `state.json` itself |
| `state-read` | reading `state.json` (an unreadable document is the mirror case) |
| `state-backup` | writing the pre-migration `state.json.v<N>.bak` |
| `activity-append` | appending a line to the activity log |
| `lock-create` | creating the state writer lock (`state.lock`) |
| `lock-release` | moving the state writer lock aside after a successful mutation |
| `state-commit-lock` | creating the short-lived state commit mutex (`state.commit.lock`), or moving it aside afterwards |
| `<phase>-lock` | creating the git mutation lock for the named operation (`merge-lock`, `rebase-lock`, `init-lock`, `teardown-lock`, `provision-lock`) |
| `<phase>-release` | moving the git mutation lock aside after that operation finished |
| `config-write` | writing the mode store |

When the failure happens *after* git already created a merge commit, the message says so: the
commit exists in Git, Tower could not record it, and the merge therefore did not land in the mission
state. When only the activity line fails after the state record landed, the message says the merge
landed and only its activity line is missing. A failure to release the commit mutex after a
successful state write adds `details.released: false` and warns that the next writer reports
`state-commit-busy` until the named lock path is removed.

## Why thrown?

Returned `{ok:false}` shapes are reserved for expected policy outcomes that the tower decides on
(`tower.mission.merge` / `tower.mission.rebase` gate blockers and `tower.mission.preflight` inside `tower_script`). Anything that prevents the tool
from producing a decision is thrown so the model does not mistake it for a normal negative result.

## Death causes are not error codes

A child ending is a durable fact, not a tool failure, so it does not add a code to the table above.
The cause is stored on the attempt ledger (`state.attempts`) and on the roster row's
`failureReason`, and the closed vocabulary is: `report`, `crash`, `quota`, `timeout`, `cancelled`,
`interrupted`, `provider`, `unknown` (`DEATH_CAUSES` in `domain/vocabulary.js`).

Only `tower.agent.interrupt` inside `tower_script` writes `interrupted`; a refusal before activation returns writes `cancelled`,
while a refusal after activation leaves the child started and the attempt open as `unknown`; a reaped stalled
reservation writes `timeout`; a provider or quota failure writes `provider`/`quota`; a disappearance the
catalog confirms — a retired, missing, stale or absent row — writes `crash`, because the row vanished
without a report; a process that exited on its own without a report writes `crash`; a child that
reported writes `report`.
`unknown` is the one non-terminal member: it records that the cause could not be observed yet,
leaves the attempt `started`, and must be resolved by the next authoritative observation. An
attempt ending is written once. An abnormal ending — any cause other than `report`, or a `report`
that leaves the roster row non-`inactive` (or with no row) — also writes exactly one `agent-died`
tower message; an ordinary `report` ending on a healthy terminal (`inactive`) row writes none
(#333). Reporting the same `attemptId` again is a deduplicated no-op, never a second message or
activity line. See
[tools.md](tools.md#the-attempt-ledger-every-death-has-a-cause).
