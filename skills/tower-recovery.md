# Tower recovery playbook

In 3.0.0 every model-facing Tower action goes through `tower_script({ code, timeoutMs? })`; the only direct tools are `tower_mode` and optional `tower_reload`. Read the merge gate before changing anything: `await tower.mission.preflight({ missionId })` (and `tower.mission.get({ missionId })` for the last failure).

## Merge hook failed or timed out (`merge-hook-failed`)

The merge commit was not created; the repository was restored. Re-run `await tower.mission.merge({ missionId })`. For slow `pre-merge-commit` hooks pass a larger `timeoutMs` (default 15 minutes). The four default-async methods return `{ ok: true, detached: true, fields: { jobId } }`; read `tower.job.get({ jobId })` or wait for the automatic settlement notice, and pass `async: false` when you need the synchronous result.

## Merge commit landed but the call failed (`recoveredFromFailure`)

The mission is already recorded as merged. Do not merge again; run `await tower.repo.teardown({})` or `tower.repo.teardown({ missionIds? })` equivalent by calling with `exclude` for worktrees to keep.

## Merge already landed earlier (`reconciled` / `alreadyMerged`)

`tower.mission.merge` detects the existing merge commit or a branch contained in the base and records it. Only a clean/merge review qualifies; otherwise ask for a fresh review through `tower.agent.spawn({ missionId, role: "reviewer" })`.

## Merge blocked with `stale-base`

Run `await tower.mission.rebase({ missionId })` (its worktree is the mission checkout), then `tower.mission.preflight({ missionId })` and `tower.mission.merge({ missionId })`. If the branch was already contained in the base, rebase returns `alreadyMerged` and leaves it untouched — call `tower.mission.merge` to record it.

## `state.lock` reports another writer

Wait and retry; a live writer must never be interrupted. If the holder is provably dead, use the tower-only `tower.lock.status({})` diagnostics, then `tower.lock.clearStale({ confirm: "CLEAR_STALE_LOCK", force? })` or `tower.lock.clearWorkspace({ confirm: "CLEAR_WORKSPACE_LOCK", force? })`. These move the record to a `.recovered-<ts>` backup after verifying the PID; **do not delete `state.lock` or the state directory from this playbook.**

## Worktree missing or dirty

`tower.mission.get({ missionId })` shows the expected path and branch. Re-add a missing worktree only from Git if the branch still exists; do not delete a branch you have not reviewed. Dirty worktrees require an explicit `tower.repo.teardown({ force: true })` decision.

## A new session is not the Tower owner

Tower methods reject a session that is not `state.towerAgentId` with `not-authorized` (repository owner is named in the message). When the previous session has finished, run `/tower takeover <reason>` in the new session. It is the human path and works even with `mode.allowAgentControl:false`. If the previous owner is still live, or live roster agents or a foreign workspace lock remain, the takeover refuses with `owner-live` / `owner-busy`; stop the live work first. A model may request the same transfer with `tower_mode({ active: "takeover", authorization: "<audit ref>" })` after the human approves the dialog; the approved answer is recorded once as a `human.answer` event. Do not delete the state directory to change owners.

## Reset a repository's Tower state

**Do not delete `<git-common-dir>/dsh-tower/` from this playbook.** That directory contains mission, review, roster, finding and activity history; deleting it can lose unrecoverable work. Stop and ask the human to inspect doctor via `tower.repo.doctor({})` (or check `ptc-runtime` when the Host lacks `ctx.ptcRuntime`), take a backup, and decide on a controlled repair. Worktrees and branches must be cleaned only after that decision.
