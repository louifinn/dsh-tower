# Operations runbook

## Daily checks

- `tower.repo.status({})` inside `tower_script` — counts, open tasks, roster, unread messages, recent activity.
- `tower.agent.roster({})` inside `tower_script` — live activity; retired agents are recorded but never resumed.
- `tower.mission.preflight({ missionId })` inside `tower_script` before every merge.

## Recover from a failed merge

1. Read the blocker: `merge-hook-failed` (retryable) vs `merge-conflict` (mission blocked) vs
   `merge-shape` (inspect manually).
2. For a slow `pre-merge-commit` hook, retry with a larger timeout:
   `tower.mission.merge({ missionId, timeoutMs: 1800000 })`.
3. If a merge commit landed but the call failed, re-run `tower.mission.merge`; it records the commit
   (`recoveredFromFailure`) or reconciles an already-landed merge (`reconciled`) without a second merge.
4. Never reset or rewrite the base branch by hand while Tower state exists; use Tower tools so state and
   Git stay aligned.

## Recover when the recorded base ref was deleted

`state.base` is the human-facing name of the base branch, not the only copy of it. `tower.repo.init` also
records `state.baseCommit` (the commit the name pointed at, 40-hex) and, when the base has an annotated
tag of the same name, `state.baseTag`. Release cleanup that deletes `release/<version>` after tagging
therefore does not break the gate, merge, provision, rebase, diff, landed-record, completion or
legacy-survey reads: they resolve the base tip in one place, in this order:

1. `refs/heads/<base>` — while the branch exists it is authoritative (the base moves as merges land).
2. `state.baseCommit` — the anchor recorded by init/reanchor; the deleted-branch case.
3. `refs/tags/<state.baseTag>` — the annotated tag recorded alongside the anchor.
4. `refs/remotes/origin/<base>` — a fresh clone may only have the branch on origin.

Only `tower.repo.init` writes the anchor. A merge, preflight, rebase, diff, landed-record, completion or
survey-freshness read keeps working from whatever the anchor already records and never moves it. A base
that moved after the last init and was then deleted therefore resolves to the older recorded tip, not the
tip it had at deletion. Reanchor at the landing while the branch still exists
(`tower.repo.init({ base: "<branch>", reanchor: true })`) so the final tip is captured; a reanchor is refused
while non-terminal missions exist, exactly as before.

Planning is the exception: the public `tower.mission.plan` refuses before it reaches the resolver when `HEAD` is
not the base branch (app/tower.js:499-507 → app/mission.js:150-161 `assertBaseCheckout`), so planning
from a deleted base can fail as a base mismatch. That guard is tracked separately as F130 and is not
changed here; reanchor while the branch exists, or check the base branch out at the anchor before
planning.

The first step that answers is reported as `baseSource` on gate, merge, rebase, diff, landed-record and
completion results (and inside the completion footprint), with a `(base from <source>)` suffix on the
rebase and provision activity lines and on a `survey-stale` warning that needed a fallback, so a fallback
is visible rather than silent. Resolving a base is a read: it never writes the anchor, and a legacy state
without one still resolves through step 1. Backfill (or move) the anchor with
`tower.repo.init({ base: "<branch>", reanchor: true })`; a same-name reanchor is enough to record a missing
anchor. `tower.repo.init` always requires `refs/heads/<base>` to exist — it will not accept the recorded commit
or tag name alone.

If every step fails, the error names the base name, `baseCommit`, `baseTag` and the origin ref, then
prints only commands that can recreate the branch. Run one of the first three, then the reanchor:

```text
  - from a clone that still has the recorded commit <sha>: git branch <base> <sha>
  - from a clone that still has the recorded tag <tag>: git branch <base> refs/tags/<tag>
  - from origin: git fetch origin +<base>:refs/remotes/origin/<base> && git branch <base> refs/remotes/origin/<base>
  - then re-record the base: tower.repo.init({ base: "<base>", reanchor: true })
```

`git fetch origin <base>` on its own does not create `refs/remotes/origin/<base>`; the explicit refspec in
the origin line does. There is no bare `ambiguous argument ... unknown revision` failure for this path.

## Recover from a stale branch

`tower.mission.rebase` first. If the branch is already contained in the base it returns `alreadyMerged` and
leaves the branch untouched — then call `tower.mission.merge` to record it. A conflict marks the mission
`blocked`; resolve in the worktree, then `tower.mission.update({ missionId: "M1", clearBlockers: true })` resumes it to `active`, retry.

## Interrupt, stale roster and takeover

A runaway agent: `tower.agent.interrupt({to:"worker-m1",reason:"..."})` interrupts the host subagent turn and
records `state:"interrupted"`. `tower.agent.roster({})` inside `tower_script` shows `stale:true` when an active entry has no catalog
activity beyond `spawn.staleMs`; `tower.repo.adopt({})` retires such entries (`retireMissing: false` marks them
`missing` instead). After the old owner is interrupted/failed/missing, spawn a replacement with
`tower.agent.takeover({ missionId, role: "worker" })`; a still-running owner returns `takeover-refused`.

Adopt judges a row only when its parent's catalog is authoritative: the call must return at least one
descendant. An **empty answer or a failing catalog is not evidence that a child stopped** — a just-spawned
child or a catalog race can answer `[]`, and a throw only says the catalog could not answer (F83). Those
rows are reported in `unjudged` (`{name, missionId, agentId, reason}`) and their observation counters are
left untouched; `parentStatus` carries the per-parent status (`empty: …` / `unavailable: …`) and
`skippedUnknownParents` names the parents that could not judge. Retirement (or `missing` with
`retireMissing: false`) needs **two observations against an authoritative catalog** in which the row is
positively absent. If adopt keeps reporting `empty:` for a session that still has live workers, retry once
the catalog settles; do not force the rows to `retired` by hand.

## A spawn that appears hung

A `tower.agent.spawn` call used to be able to hang before it wrote anything: the queue for the repository
or one of its pre-flight reads (the descendant catalog, the roster, the preset list, provisioning)
could never settle, so no roster row, worktree or `reserve` entry appeared and the mission stayed
`planned` with no trace of why. The pre-flight is now bounded by `spawn.preflightTimeoutMs`
(default 180000), so the same situation ends the call instead of holding it. The same bound also
stops the pre-flight *between* its writes, so an expiry is a clean stop rather than a race the caller
loses to steps that keep going.

- **What the caller sees.** The tool returns `[tower:spawn-unavailable]` with
  `details: {phase, elapsedMs, rollback}`. `phase` names the step that stalled — `queue` for a wait
  behind another spawn, `observe`/`roster`/`ownership`/`services` for the catalog and roster reads,
  `provision` for the worktree, `discovery` for test admission, `reserve`/`activate`/`record` for the
  writes. An expiry in `observe` names the phase, the elapsed time and the parent catalog read
  (`subagents.listDescendants`) as the slow part, and tells you to retry or raise
  `spawn.preflightTimeoutMs` — it never suggests enabling a subagents service that answered. `rollback`
  is absent for the phases before the first write, because nothing had been
  written yet. A cancelled caller stops the same way but reports the catalogued `cancelled` code
  instead of `spawn-unavailable`, and names the tool and phase it stopped in (see
  [A call that was cancelled](#a-call-that-was-cancelled-245)). While the call is
  in flight the tower's activity log narrates it, so a hung spawn is legible from the log alone: each
  phase transition appends `pre-flight <phase> after <n>ms`, and a call that had to wait behind
  another appends `pre-flight queued <n>ms behind <n> other spawn(s)` when it starts running. Since
  #239 a fresh spawn reads no catalog at all; only a takeover observes one parent, and it reuses that
  observation instead of reading the same parent twice.
- **What `tower.repo.status({})` shows.** `spawn.depth` is how many spawns hold or wait for
  the repository's spawn slot and `spawn.oldestWaitMs` is the oldest wait; both are read-only
  snapshots, so a wedged queue is visible from another session while the first call is still stuck.
  `spawn.budget` and `spawn.blockedUntil` still carry the provider-cooldown state.
- **What was released, and what may be left.** Before a Host activation has been requested, the
  refusal releases every write the pre-flight had already made — the roster reservation it wrote,
  the worktree it created, a detached sandbox — and reports each one in `details.rollback` as
  `released`, `removed` or `none`; when a step could not be undone it is reported as `kept` with the
  path and the reason. That report is bounded: the refusal waits up to two seconds for the in-flight
  step to observe the abort, so `details.rollback` may instead be `{status: "pending", note}` — the
  unwind was still running when the caller was told, and the activity log records what it released.
  A `pending` rollback is a reason to read the log, never a reason to assume the writes survived. A
  worktree the mission already owned before the call is never removed, because it is not this call's
  to delete. Once a Host activation request has been durably recorded without a child id, the refusal
  releases only the roster reservation: it keeps the worktree, detached sandbox and reviewer checkout,
  reports each as `kept at <path>: Host activation was requested and the child may exist` (the
  reviewer's checkout is `rollback.reviewCheckout`), leaves the attempt started with its plan
  ownership active, and points `nextAction` at the preserved attempt instead of a roster row the
  rollback removed. Before activation, a kept reservation is reaped by the next spawn's pre-check
  after `STALLED_RESERVATION_GRACE_MS` (60s), so waiting that long and retrying is one option;
  removing the checkout with `tower.repo.teardown` is the other. A kept worktree is also handled by
  `tower.repo.teardown`, which prunes the branch. For a preserved attempt, do **not** retry the same
  name: inspect it with `tower.mission.get({ missionId })` and resolve its unknown outcome
  explicitly. A refused **reviewer** spawn reports `rollback.worktree` as `kept` by design: it borrows
  the reviewed mission's completed branch worktree and creates only the detached review checkout.
  Before Host activation intent, the call disposes of that checkout itself; after intent, the checkout
  is kept too and reported in `rollback.reviewCheckout`. If a completed mission's `worktree` record
  ever disappears after a refused reviewer spawn, that is a bug, not a cleanup step — record it rather
  than re-provisioning the checkout.
- **When retrying is safe.** A timeout is not a provider cooldown: it does not count toward
  `spawn.backoff`, so one retry after the service settles is the intended recovery. Raise
  `spawn.preflightTimeoutMs` only when the slow part is legitimately expensive — one parent catalog
  read on a very large session log (what the `observe` phase measures), or a slow provisioning step.
  Raising it does not make a catalog that never answers succeed; a fresh spawn no longer reads one
  (#239).

## A wake that does not answer

A `tower.agent.send` delivery to one target is bounded by `SEND_DELIVERY_DEADLINE_MS` (20000 ms, a module
constant, not a config key) and by the call's cancellation signal. The message is persisted before
any delivery is attempted, so a target whose host never answers ends the wait for that target instead
of holding the call: the rest of a broadcast is still delivered, and the target gets a receipt rather
than a wake claim. The roster row is left exactly as it was.

1. **Read the roster before doing anything else.** `tower.agent.get({ agent: "worker-m1", tail: 20 })`
   returns the row, its `liveness` (`catalog`, `verdict`, `lastObservedAgoMs`, `attemptId`) and the
   newest activity. A `timedOut` receipt with `delivered:false` is unconfirmed, not disproved: the
   host may still deliver the persisted message after the call returned, so spawning a replacement on
   the strength of the timeout alone can leave two agents working the same mission. Do not spawn
   before this read answers.
2. **Retry the send when the row is live or quiet; replace it only when liveness says gone.** The
   message already sits in the target's inbox, so a retry adds a second copy and never loses the
   first. A live or `quiet` row gets a retry (or `tower.agent.interrupt` when its turn is wedged). Only when
   the same read reports the row `gone`/`retired` and the mission still needs a worker, use
   `tower.agent.spawn` (or `tower.agent.takeover({ missionId, role: "worker" })` when the old owner must be replaced); the ordinary spawn
   pre-flight still applies, including the takeover checks.
3. **What the caller sees.** The timed-out target's receipt is
   `{target, pushed:false, interrupted:false, woke:false, delivered:false, timedOut:true, reason,
   details:{deadlineMs, waitedMs, phase:"deliver"}}`. Other targets of a broadcast report as usual.
   One `type:"send"`, `phase:"deliver"`, `outcome:"timeout"` activity line names the target, message
   and wait, so the next turn sees the fact without polling the child.
4. **A cancelled call.** When the caller's signal aborts during delivery, the call returns
   `[tower:cancelled]` with `details.phase:"deliver"` and writes one `outcome:"cancelled"` activity
   line; the message stays persisted and no delivery receipt is recorded. Retry from a live turn — see
   [A call that was cancelled](#a-call-that-was-cancelled-245).

## A call that was cancelled (#245)

When the Host ends the turn that started a Tower call, it aborts the call's `exec.signal`. Tower
stops in the blocking phase that is waiting — the spawn queue, the catalog read, a state or
git-mutex wait, test discovery or a verify child, or a running git child (the `tower.mission.merge` merge
command and its `pre-merge` hook, killed by process tree) — and
fails with `[tower:cancelled]`. `details:{cancelled:true, tool, phase, elapsedMs}` says which one;
the message names the same facts. The call writes nothing after that phase, so retrying it from a
live turn is safe.

- **A cancelled spawn.** `details.phase` says where it stopped. Before `activate` nothing was
  written and nothing was started. After activation the message says the worker WAS started, and
  `details.agent:{name, agentId}` names the roster entry and child; do **not** retry the same name.
  `tower.repo.status({})` shows the roster row, and `tower.agent.interrupt` stops the child.
  If a Host activation request was durably recorded but no child id was returned, the refusal says
  the child may exist and names `details.attemptId`; it releases the reservation but keeps the
  worktree, sandbox and reviewer checkout (`details.rollback`), leaves the attempt open, and points
  `nextAction` at the preserved attempt. Do not retry the same name; inspect the attempt and resolve
  its unknown outcome. The rollback runs with cancellation suppressed for the rest of the call, so
  it still releases the reservation it wrote; `details.rollback` reports what the cancellation
  released.
- **A cancelled merge.** The merge child is killed, but the commit may already exist. The refusal
  carries `details.mergeLanded` (with `newTip`, `branchTip`, `baseTip`): `false` means the intent
  was retained and nothing landed, so re-running `tower.mission.merge` is the recovery; `true` means the
  merge commit exists and the record was not written — run `tower.mission.merge` again so it reconciles
  and records the commit, **not** as a retry that merges twice. A cancelled merge is never a
  `merge-failed` or `hook-failed` diagnosis.
- **A cancelled lock wait.** The lock was never taken, so no `state-locked` recovery is needed.
  Check `tower.repo.doctor({})` only if a `kept` rollback is reported.
- **A cancelled discovery or verify.** Cancellation prevents new commands and new receipt or
  red-proof writes from starting; a cancelled job itself never claims a passing outcome. A
  receipt or red proof already durably committed — including a write that was in flight and
  landed while the abort raced it — stays in `mission.testRuns`/`mission.redProofs` as real
  evidence and is not rolled back; check those ledgers and the job's cancelled error before
  re-running. A partially written diagnostics directory is harmless and the next run rewrites
  it. One discovery run shares `tests.timeoutMs` across its commands: commands that were never
  started say the run budget was spent, and raising the key gives the whole run more time, not
  just each command.

Separately, each tool declares an outer `ToolDefinition.timeoutMs` above the internal budget it
wraps (#246). Because the declaration is fixed at registration while the repo config and the
per-call argument are not, the declared value is a ceiling over every accepted config and
per-call value — the merge window is clamped to its 1800000 ms ceiling, and the spawn/test
budgets are clamped to their schema maxima. The budget counts every state-lock and git-mutex wait
the path can enter — including a merge holder's own in-window lock waits, each separate git-mutex
section (`tower.repo.init`'s act and restore, `tower.review.submit`'s two checkout sections, `tower.repo.teardown`'s
two removal sections), and the per-run discovery budget — so a call that waits on several locks
cannot exhaust its declaration while still healthy.
A Host that mounts a timeout policy stops a call past that bound with the Host's `TOOL_TIMEOUT`,
which is a platform failure rather than a `[tower:*]` code; the Tower support bundles in this
repository do not mount that policy, so the declared values exist for the Host build that does.
The per-tool values are listed in
[tools.md](../reference/tools.md#cancellation-and-declared-budgets-245-246).

## Durable job settlement notice and owner wake (#262)

`tower.mission.merge`, `tower.verify.run`, `tower.test.run` and `tower.mission.complete` called with
`async:true` settle through one first-wins state transaction that writes the
terminal row, one `job.settled` automatic event and one durable `tower-jobs`
inbox notice. Only after that commit and the Tower state-lock release does the
running runtime make at most one best-effort wake attempt, for every actual
terminal outcome: `completed`, `failed`, `cancelled` or the reconciled
`unknown`. An idle live owner receives `followup`; a busy live owner receives
`steer` (ADR 0025). A duplicate or late settlement makes no new attempt; an
absent/cold owner or missing agents service is notice-only, and a runtime
disposed before settlement or a teardown suppresses the attempt. The full
contract is in [tools.md](../reference/tools.md#durable-jobs-259-adr-0013).

- **Where the wake goes.** Acceptance captures the submitting owner's Host
  Agent/Session id as `job.agentId` and its roster address as `job.agentName`
  (`tower` for the root). Settlement re-resolves that exact id through the
  installed Host's optional `ctx.get('agents')?.get(ownerId)` registry, never
  through `subagents.sendMessage`, a broadcast or a cold session resume. A live
  `idle` owner receives `followup` (starts a new turn); any other live status is
  busy and receives `steer` (the notice enters the current turn and opens no
  second concurrent turn). There is no `inject` path. Absent or cold
  context/service/registry/owner is a skipped, notice-only lookup with no
  marker. A throw reading status or invoking `followup`/`steer` is contained
  and recorded once as `{attempted:true, delivery:"skipped", reason:"wake-threw"}`;
  there is no retry, no job failure and no rollback.
- **What a successful idle wake looks like.** The submitting root turn has
  ended and the root session is idle but still registered. After job
  settlement the root status goes `running` with a new turn and a durable
  `user/message` whose `source.kind` is `tower-jobs`, `source.form` is `notice`,
  and whose summary/text name the job id, status, mission id and notice id. The
  model replies without a human prompt, then returns to idle.
- **`notifiedAt` is only an attempt timestamp.** The terminal transaction writes
  `notifiedAt:null`. After `followup` (idle) or `steer` (busy) was actually
  invoked — `attempted:true`, including a throwing call recorded as skipped —
  one short best-effort second transaction sets it on that same terminal row
  (`completed`, `failed`, `cancelled` or `unknown`; first timestamp wins, no
  second notice, status/result/error/`noticeId` unchanged). A skipped lookup,
  a disposed runtime or teardown leaves it `null`; a marker-write failure
  likewise leaves the committed event notice and row authoritative with the
  marker absent, and is not retried. A wake attempt can be recorded even when
  a model turn never starts or a busy owner receives `steer` in its current
  turn.
- **When no new turn appears.** Read the durable notice with `tower.inbox.list` or
  the state row; it is the signal that remains. Check whether the job actually
  settled (any terminal status) in this live plugin instance and whether the
  captured owner was still live in the Host registry. A child worker/reviewer
  settled normally is usually disposed while idle and removed from the registry,
  so it gets the inbox notice and no wake; Tower must not wake the root as a
  proxy. After a DSH quit, HMR reload, closed session or natural child disposal
  the notice waits for the next turn. There is no manual wake toggle, retry
  queue or new config key; re-running the work is a new call and a new job.
- **Live-owner limit.** Only the captured live owner can be woken. The root
  `tower` session is the flagship target because it stays registered while idle.
  A cold session is never resumed and no sender is forged for an absent child.

### Installed-Host live-wake go/no-go probe (release lead)

**Recorded result for M299 (release lead, 2026-12-18): GO — live-verified for the observed
idle-root, completed-merge path only.** On the real installed Desktop Host `0.3.0-rc.3` with the
recorded candidate `e2f6824` installed, the root submitted `tower.mission.merge({missionId:"M299",
async:true})` and received the accepted `job-1` handle (`running`, no `ok`). Root turn 376 ended
normally at `2026-12-18T02:51:32.964Z`; the job settled `completed` at `02:52:13.485Z`, merged
M299 at `62cb05c15c9d1b40fd570baaf3fa0cae5ba6cf6b`, wrote durable `tower-jobs` inbox notice
`msg-206` and recorded `notifiedAt` on the best-effort wake. With no human input the root then
auto-started turn 377 at `02:52:13.591Z` carrying `user/message` at `02:52:13.727Z` with source
`{kind:"tower-jobs", form:"notice", summary:"job job-1 completed (merge) for mission M299;
notice msg-206"}`. The busy-owner path (legacy `inject` in that build; `steer` under current ADR 0025),
a failed-job wake, live `cancelled`/`unknown` or reconciliation paths, live HMR/disposal and the
notice-only cold/restart path were **not**
exercised by that live probe; they rest on fake-Host unit tests, real async-tool integration
tests or reason-verified static coverage. **M299 worker status before the lead probe: static GO
with fake-Host unit/integration tests; live probe not run by the worker — live-unverified.** The
release lead's recorded probe above is the go/no-go for the release; the protocol below remains
its acceptance record.

1. **Install the candidate build.** Use the lead-owned desktop profile install
   for the candidate commit (not the main 2.12.0 profile entry). Confirm the
   Desktop Host reports `0.3.0-rc.3` and the loaded plugin is the candidate.
   Keep all probe repositories outside the Tower production checkout.
2. **Prepare a disposable live fixture.** In a temporary repository, initialize
   Tower and prepare one reviewed clean completed mission whose worktree branch
   is ready for a real `tower.mission.merge`; add a real `.git/hooks/pre-merge-commit`
   that sleeps long enough — for example `#!/bin/sh` plus `sleep 45` — so the
   root can finish its submitting turn while the merge job still runs. Use the
   real fixture shape in `tests/job-wake-integration.test.mjs` as a guide. This
   is only a slow real hook; no Tower code or job behavior is stubbed.
3. **Submit as the live Tower root and yield the turn.** In a fresh Desktop
   session opened as the Tower root on that repository, call
   `tower.mission.merge({ missionId: "M1", async: true })`. Confirm the reply is the
   accepted handle (no `ok` flag) and record its `job.id`. End the root turn
   normally without interrupting, wait for the UI/session to show the root
   **idle while the job is still running**, then wait for the real hook and job
   settlement. If the job settles while the root is still `running`, that only
   exercises busy `steer` (the current ADR 0025 path; the historical 2.13 probe
   used the legacy `inject` call); lengthen the hook and repeat on a fresh
   fixture/job to observe idle `followup`.
4. **Observe the idle-root auto-resume.** Do not send any prompt or click into
   the session. Capture from the real installed Host: (a) the root
   `agent/status` going `running` after settlement; (b) the durable root session
   log gaining `turn/start` with `lastTurn` incremented by one; (c) the durable
   `user/message` with `source.kind === "tower-jobs"`, `source.form === "notice"`
   and summary/text naming job id, status, mission and notice id; (d) a model
   `assistant/message` reply without human input; (e) a later return to `idle`.
   Record the exact event ids/sequence/timestamps and prior/next `lastTurn`.
   Cross-check `state.json`: the job row is `completed`, has the recorded
   `noticeId`, and has a numeric `notifiedAt` at or after `settledAt`; there is
   one `tower-jobs` message to `tower` (the notice id), visible in `tower.inbox.list`;
   exactly one wake/new turn occurs, with no duplicate notice or wake.
5. **Exercise the failure and degradation paths.** (a) **Failed job:** move the
   base after review on a fresh fixture so the real async merge settles
   `failed` (`stale-base`) while the root is idle; repeat step 4 and confirm the
   new root turn's `tower-jobs` notice names the failed outcome and there is
   one wake. (b) **Busy owner:** settle while the root is still in its running
   turn (a fast merge, or a longer in-flight tool/model step); the current
   ADR 0025 path must choose `steer`, add no new `turn/start` and open no second
   concurrent turn, and deliver the `tower-jobs` notice into that current turn;
   do not accept busy `steer` as a substitute for the idle `followup` proof in
   step 4. (c) **No stale wake:** close/archive the target session (or
   settle a worker-owned cancelled/unknown job) and confirm the row/notice is
   durable with no new turn and `notifiedAt` null where no live owner existed.
   Static tests cover missing service/owner, `wake-threw`, notice-unavailable,
   duplicate/late settle, HMR/disposal, cancelled and reconciled unknown; live
   coverage of a missing `agents` service is not expected on this composed
   desktop host and must not be faked by editing shipped code.
6. **Go/no-go record.** A live **GO** requires step 4's automatic new root turn
   plus model reply from a real idle root job settlement, the notice/wake facts
   above, and no contradiction in step 5. Attach the observed event ids,
   timestamps, lastTurn values, notice id and `notifiedAt`. If the idle root is
   not actually resumed, or only notice-only or a busy-path input appears with
   no new root turn, record **NO-GO** naming the observed gap and stop release
   of #262. The verdict and
   candidate commit are recorded by the lead; worker tests alone are labelled
   static GO / live-unverified.

## One read path, one copy of each fact (#240)

A read call used to pay for the same fact several times: `tower.repo.status({})` resolved the
repository twice (authorization opened one Tower, the handler opened another), parsed the state document
six times (the status view's diagnostics load, the dashboard load, the ownership snapshot, the roster, the
dashboard page and the status projection itself), and spawned a git process per needs instead of per call. The
call now resolves the repository once, parses the document once, and spawns only the git reads the payload
needs. The split is counted in [`tests/perf-latency.test.mjs`](../../tests/perf-latency.test.mjs); the
before/after table lives in the issue (#240), not here, so a future change cannot cite a stale number.

What that means when you operate a repository:

- **One Tower instance per call.** The call frame carries both the repository memo (keyed by the resolved
  path) and the opened Tower, so authorization, the workspace lock, the handler and every view in that
  call share one instance. This is per call, not process-wide: the next call resolves again, and a failed
  resolution is never memoised (`tower.repo.init`'s `autoGitInit` retry must see the real failure).
- **The state memo is a stat signature, never a timer.** Repeated `tower.load()` calls on the same Tower
  reuse the parse only while the state file's `mtimeMs` and size are unchanged before and after the read.
  A write from another Tower (a second session or the watchdog tick) changes that
  signature, so the next load reads the file again and the roster watchdog keeps observing
  writes. The instance's own `writeState` drops the memo eagerly, and `load({persist:true})` always goes
  through the loader because the migrated document must be written, not reused. **Only pure read methods such as `tower.repo.status({})` enable the memo** (its contract forbids writes); every mutation call keeps one fresh document per
  load, because a two-phase write prepares against a revision and would no longer notice a same-instance
  writer if a shared object were mutated in place under it.
- **One HEAD read and one `for-each-ref` for the visible page.** The dashboard and the per-mission status
  both report HEAD; the instance reads it once. The branch tips the page needs (one per reviewed mission
  with an existing worktree) come from a single tolerant `for-each-ref`; a missing ref falls back to the
  mission's own `rev-parse`, so same errors and same `tipMoved` results as before.
- **The diff range reads overlap.** After `merge-base`, the name-status list, the commit list and the
  patch are independent, and are awaited together. Each child keeps its configured `git.timeoutMs` and
  the same buffer bound; the payload is byte-identical to the serial version.
- **No new config key.** The bounds are the existing git timeout and the per-tool budgets; there is no
  read-path knob to raise, because the counts are facts about the call graph, not a budget. If a future
  payload genuinely needs more git work, it must say which read and why in the same change.

The counters assert counts, never wall clock, and one test disables the state memo's stat signature to
show the old six parses returning — a regression in either memo makes that file fail instead of quietly
costing time on a large repository. The `#271` `diagnostics.timing` envelope is enabled beside those
counters when you need the per-call split, and it stays opt-in.

## A worker died mid-mission

A worker that exits without calling `tower.mission.complete` leaves an attempt whose ending the sweep must
classify first. Read the verdict before touching the mission: the roster row and the mission status
alone cannot distinguish a quiet child from a dead one (#287).

1. **Read the evidence, not just the row.** `tower.agent.get({ agent: "worker-m1", tail: 20 })`
   returns the row with its `liveness` object (`catalog`, `verdict`, `lastObservedAgoMs`, `attemptId`).
   The sweep records the ending on the attempt: only an unexpected death (`crash`, `timeout`, `quota`,
   `provider`) with no replacement and no mission movement marks the mission `blocked` with a
   `worker-died` blocker naming the cause, the attempt and the remedies; an ordinary `report` ending
   does not block, because a reported child may still call `tower.mission.complete`; `quiet` and `unknown` are
   never proof of death, so they keep the row and its checkout. The same sweep records what the worker
   left behind — `{at, filesChanged, branch, tip, dirty, cause?}` — so you never have to reconstruct
   the death with `git status` and a hunk-by-hunk read of the diff. That record is counts and shas
   only, never file contents; the same numbers are in `activity.jsonl`
   (`residue worker-m1: 3 file(s) changed on tower/m1-… at 4f2a…`), and the mission carries it as
   `predecessorResidue` so the next worker's briefing opens with it. Only the most recent worker death
   is carried: a later clean death erases the record, and an accepted completion clears it.
2. **Spawn a replacement** with `tower.agent.spawn({ missionId: "M1", role: "worker" })` — pass `tower.agent.takeover({ missionId, role: "worker" })`
   once the dead child is no longer running (a `quiet` predecessor requires that explicit takeover).
   The spawn inherits the residue sentence, re-runs the gates against the tip, and calls
   `tower.mission.complete` itself, so its report is the handoff you would have written by hand. Recording the
   replacement clears the `worker-died` blocker in the same state write and writes one activity line
   naming it; the mission returns to `active` without a status assignment.
3. **Clear the blocker by hand only when there is no replacement.**
   `tower.mission.update({ missionId: "M1", clearBlockers: true })` clears it for a mission you are abandoning or one
   whose work is genuinely finished; it is the manual remedy, not a substitute for a report.

Never set `status:"completed"` yourself. The refusal itself
(`a stopped worker cannot report completion`) carries a `nextAction` naming the bookkeeping-worker route,
because the status is not a label — it is the record. A hand-set completion writes no `completionReport`,
no `checks`, and no `by` attribution, so the mission looks finished while the evidence that justifies
completion (which commit, which gates, who vouches for it) is missing. And a stale row that reports its own
completion is a lie the roster cannot detect: the watchdog marks rows `stale` because the catalog stopped
answering, and `tower.mission.complete` is the one call that proves a worker is alive by producing work. A tower
that accepts a hand-set status loses the only signal that distinguishes "finished" from "abandoned".

If a worker says it finished and the tower cannot tie the claim to a turn — a completion whose commit is
not the branch tip, or resumed rework whose author you cannot name — read the turn ledger before trusting
or re-running anything: `tower.mission.get({ missionId: "M1" })` projects the mission's last three
turns (`reason`, `openedAt`, `closedAt`, `outcome`, `tip`, `promptedBy`). The newest `completed` turn names
the commit its turn ended on and, for a resumed worker, the wake message that started it; a `died` turn with
no later turn explains why a resumed worker's report does not cover the earlier work; a turn still open
means its ending was never recorded, and an unconfirmed interrupt intentionally leaves it open while the
child may still be running (#287). The ledger is an audit record, not a gate: it never blocks completion or
review, and only closed turns are evicted when the 500-record cap is reached.

## Resume or recreate a stopped worker from a checkpoint (#264 Phase 1)

When a worker stops on quota, provider error, crash or an interrupt, recovery is one explicit
`tower.agent.spawn` call rather than an implicit retry. First inspect the row and its attempt with
`tower.mission.get({ missionId: "M1" })` / `tower.agent.get({ agent: "worker-m1", tail: 20 })`.
The attempt carries `cause`, `resumable`, `remedy`, `startTip`/`lastTip`, and the mission detail
shows the bounded `checkpoints` list (`ckpt-M1-<seq>`, tip, task snapshot, note, source).

1. **Anchor progress with a checkpoint.** While the branch has a retrievable committed tip,
   record `tower.mission.update({ missionId: "M1", checkpoint: { note: "what is done" } })` (tower-only, single-mission
   form). `taskDone` also records an automatic checkpoint at the branch tip; when no branch tip
   exists the task still completes and an activity line says the checkpoint was skipped. A
   checkpoint is a commit tip plus compact task snapshot, never uncommitted work: commit before
   relying on it. At most 24 entries / 32,768 UTF-8 bytes are kept per mission; oldest entries
   are pruned first.
2. **Call `tower.agent.spawn` with a worker context and a fresh idempotency token.**
   `tower.agent.spawn({ missionId: "M1", context: "worker:worker-m1", attemptId: "recover-1" })`. With the
   default `environment:"auto"`, Tower first proves the recorded checkout is still owned by this
   mission, on the recorded branch, with HEAD descended from the attempt's recorded tip (dirty
   or untracked work is fine). If so it resumes that exact stopped child in place through one
   guarded `sendMessage` (the same message-driven host path as `tower.agent.send(wake:true)`), keeping
   the roster row/agentId and recording a new attempt, turn and generation. If the checkout is
   missing, stale, foreign or unverifiable, it never wakes the old child: it retires the old row
   with `previousOutcome` preserved and starts a fresh worker in a **new** branch/worktree
   (`...-r2`) cut from the newest valid checkpoint, whose tip is an ancestor of the prior
   attempt's recorded tip. A worker created that way gets the normal briefing plus a bounded
   checkpoint briefing (≤6000 chars: checkpoint id/tip, tasks, last report/residue, diff stat)
   and honestly no transcript copy; uncommitted changes from the old checkout are not carried
   over. Pass `environment:"reuse"` to require in-place resume and refuse an invalid environment
   (no fallback), or `environment:"recreate"` to force a fresh worker from the checkpoint even
   when the old checkout is valid. If no valid checkpoint exists, recreation refuses with
   `no-valid-checkpoint` and a remedy to record a checkpoint or use `context:"fresh"`; it never
   silently falls back.
3. **Retry safely; never reuse tokens.** If the first call succeeded, retrying the same
   `attemptId` is refused deterministically (`duplicate-attempt-token`, naming the existing
   attempt) and never sends or activates twice. Consumed tokens are mirrored into the durable
   `state.attemptTokens` index, which is never pruned with the 500-record ordinary attempt
   ledger, so an old token stays refused even after its owning attempt row is pruned. Calls
   refused before the first attempt write (validation and pre-write environment/stop refusals)
   consume no token; a prepared-but-late checkpoint capture never rewinds a newer `lastTip`.
   A `retired` row is superseded and refused by worker context: use the mission's current owner
   worker row or `context:"fresh"`. If `sendMessage` was
   not delivered, the row is left `failed` (not active), the new attempt is closed with the
   classified cause and a `resumable`/`remedy` hint, and recovery is again one explicit call
   with a **new** token — for example `environment:"recreate"` to use the recorded checkpoint.
4. **Respect the live host limits.** On installed DSH 0.3.0-rc.4 the only warm resume path is
   message-driven `sendMessage` for the named stopped child; there is no stock managed
   fork/resume API. `context:"tower"` does not need one: it starts a NEW worker with a bounded
   Tower-authored summary supplied in `instructions` (required, non-blank, at most 8,000
   characters), rendered once in a dedicated Tower-authored context section labelled not an old
   transcript. It never reads or forks the Tower conversation or wakes an old child, and
   `environment` is refused with it; fresh and `worker:<name>` semantics are unchanged.
   In-place resume returns on delivery (`resumed:true`) and never waits for the child's
   completion; the automatic attempt-ended event reports how it settled. Completion/watchdog,
   interrupt and death writers close the new attempt. A
   checkpoint records committed tips only; uncommitted or untracked work survives only when the
   same checkout is resumed in place. The old checkout/branch on a recreate is left untouched
   and is never adopted or overwritten.

## Workspace lock

With `mode.workspaceLock:true`, `<git-common-dir>/dsh-tower/tower.lock` names the owning session. A second
Tower session gets `[tower:workspace-busy]`; the message names the lock path, its byte size and mtime.
Heartbeats refresh the lock every `mode.heartbeatMs`. Let the owner run `/tower off`; if the owner is gone,
wait `mode.workspaceStaleMs` (default 5 min) for the stale takeover, or move the record aside with
`tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace` (below) rather than deleting it by hand.

A torn record — a session killed between the exclusive create and its write — used to wedge every tool,
`tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace` included. It no longer does:

- `tower.lock.status({})` reports `workspaceLock` with `path`, `bytes`, `mtime`, `held`, `self`,
  `stale`, `corrupt`, `unreadable`, `torn`, `aged`, `reclaimable` and the record owner (`pid`, `sessionId`).
- A torn record (zero bytes, whitespace only, or not a lock object) is **reclaimed automatically** once its
  mtime is older than the 30s torn grace window: the next repository tool renames it to
  `tower.lock.recovered-<ts>` and takes the lock. A fresh torn file is not stolen from a writer that may
  still be finishing its write, and a parseable record is never treated as torn.
- `tower.lock.clearWorkspace({ confirm: "CLEAR_WORKSPACE_LOCK" })` is the manual path.
  Without `force` it moves only a torn record older than the grace window or a record whose PID is provably
  dead; a live holder, an unprovable PID, a fresh torn file and an unreadable file are refused with the lock
  path, size, mtime and an executable next step. `force:true` overrides after you confirm no Tower session is
  writing. The record is always renamed to `tower.lock.recovered-<ts>`, never deleted.
- `tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace` runs before the workspace gate, so it stays callable while every other repository tool
  reports `[tower:workspace-busy]`; recovery is still ownership-bound to the Tower session.

## Hot reload

`/tower reload` or `tower_reload` asks DSH HMR to reconcile the profile and reload the Host plugin; the
reload is scheduled after the tool result (`dev.reloadDelayMs`). It fails with `reload-unavailable` on a
profile without HMR. Run `npm run dev:hmr` once to add this checkout to the profile's HMR watch roots
(one DSH restart after the profile patch change); see [hot reload](../guide/hot-reload.md). If a reload
fails, the previous plugin code no longer runs: restart DSH and check the HMR log.

## Post-release profile upgrade

The plugin manager cannot move a profile to a new release in place. While the Host plugin is loaded,
`remove_bundle dsh-tower` answers `bundle-in-use` from the live loader (the `tower-host` row it means is
neither in `list_plugins` nor addressable), and `install_bundle` then refuses the target version as
`already-installed`. To uninstall rather than upgrade, quit DSH and remove the package through the CLI
with `dsh plugin --profile <profile> remove dsh-tower` (the CLI removal was verified live for #304; see
[Uninstall](../guide/install-upgrade-migration.md#uninstall)). To upgrade in place, use
`scripts/upgrade-profile.mjs` from a checkout of the release being installed: the direct-node entry point
`node scripts/upgrade-profile.mjs --profile <dir> --version <version>` works in PowerShell, cmd and bash:

```bash
node scripts/upgrade-profile.mjs --profile <profile-dir> --version <version>          # dry run
node scripts/upgrade-profile.mjs --profile <profile-dir> --version <version> --apply
```

`--profile` is the directory holding the profile's `package.json` (`<DSH_HOME>/profiles/<name>`; the
desktop profile is `<DSH_HOME>/profiles/desktop`). The dry run prints the five steps, the exact dependency
and exclusion edits, and the command it would run; it writes nothing and does not call pnpm. `--apply`:

1. copies `package.json` to `package.json.bak-<version>` and `pnpm-workspace.yaml` to
   `pnpm-workspace.yaml.bak-<version>` (an existing backup is kept, never overwritten);
2. sets the `dsh-tower` dependency (in `dependencies`, `devDependencies` or `optionalDependencies`) to
   `<version>`;
3. appends `|| <version>` to the single `dsh-tower@…` item under `minimumReleaseAgeExclude`. The item is
   parsed as one YAML value: a plain multi-line (folded) item is joined for analysis and the version is
   appended to its last continuation line, so the earlier lines and the rest of the file keep their bytes.
   Quoted single-line items and trailing comments keep working; multi-line quoted values, comments or blank
   lines inside a multi-line value, nested lists and other shapes the script cannot edit exactly are refused
   before any write. After building the edit the script re-reads it and fails closed unless `<version>` is a
   complete new alternative and every earlier alternative and other entry is unchanged;
4. runs `pnpm install --prefer-offline` in the profile (argv only, `shell: false`). One bounded
   recovery retry is automatic for three known install states: a broken lockfile
   (`ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`, #308) keeps its existing retry with `--fix-lockfile`
   alone in the inherited pnpm environment, while a stale/outdated
   lockfile (`ERR_PNPM_OUTDATED_LOCKFILE`, for example a lockfile that still pins the previous
   `dsh-tower` prerelease) and a non-TTY modules purge refusal
   (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`) retry with `--no-frozen-lockfile` explicitly. Those
   two #416 retries run with `CI=true` in the pnpm child environment and drop any inherited
   `npm_config_frozen_lockfile` override, so a normal non-TTY Windows terminal can recreate
   `node_modules` and refresh the lockfile without exporting environment variables by hand. There
   is never a third attempt; a release-age/resolution policy refusal is never treated as
   recoverable and is never retried;
5. reads `node_modules/dsh-tower/package.json` and prints the installed version plus the
   `tower_mode.pluginVersion` the operator should see after the reload. After a successful install it polls
   that manifest for up to about 3 seconds so a delayed write is not reported as a false verification
   failure; a genuinely missing or wrong version still fails.

Refusals happen before any write: a missing `--profile`/`--version`, a directory without `package.json`,
no `dsh-tower` dependency, no `dsh-tower` exclusion entry, an exclusion entry shape the script cannot edit
exactly, or no `pnpm` on `PATH`. A target that is already pinned, excluded (including on a continuation
line) and installed is a no-op with exit 0. If anything fails after the edits were written — pnpm exits
non-zero, pnpm refuses the install on its release-age policy, an edit fails, or the installed version is
still missing or wrong after the bounded wait — the script restores the pre-run bytes of `package.json`,
`pnpm-workspace.yaml` and `pnpm-lock.yaml` (the lockfile is restored, or removed if pnpm created it).
This byte-for-byte rollback also applies when a policy refusal follows the one bounded recovery
retry (any lockfile rewrite or exclusion attempted by the retry is undone). The output lists what was
restored, what was not verified, and the manual step that remains; the `.bak-<version>` backups stay in
the profile. On success the script reports the `pnpm install` flags it actually ran, plus the child
`CI=true` environment only when the retry set it (the #308 broken-lockfile retry keeps the inherited
environment unchanged); on failure the header and policy report name those same actual flags and
environment. If the single bounded retry also fails and the failure is not a policy refusal, the script
does not print the identical script invocation as the only next step: it reports that automatic
recovery is exhausted, names the condition to fix (for example remove or move aside `node_modules` or
run pnpm in an interactive terminal after a non-TTY purge refusal; update pnpm, clear
`npm_config_frozen_lockfile` and/or regenerate the lockfile after a still-outdated lockfile), and prints
the PowerShell and bash manual `pnpm install --prefer-offline` commands with exactly the flags and
environment the retry actually used: `CI=true` only when the retry set it, and no extra
`--no-frozen-lockfile` for the #308 broken-lockfile retry. A policy refusal never leaves an exclude written: the output
names each offending `package@version`, prints the exact `minimumReleaseAgeExclude` line for a foreign
dependency as manual advice, and for `dsh-tower` itself prints the full explicit-decision line but never
leaves a `dsh-tower` exclude added by the run. Add the printed line(s) under `minimumReleaseAgeExclude` by
hand only if the profile policy allows them, then re-run the script. The operation never reloads the
profile and never starts a server; restart DSH (or use `/tower reload` when HMR is on) afterwards.

Verification: after the reload, `tower_mode` reports `pluginVersion: "<version>"`; the script's read-back
of `node_modules/dsh-tower/package.json` is the pre-reload half of the same check.

Rollback: failed and refused `--apply` runs restore the profile themselves. To undo a completed upgrade, or
if the script reports that automatic restoration was incomplete, stop DSH, restore both backups in the
profile, and reinstall:

```bash
cp package.json.bak-<version> package.json
cp pnpm-workspace.yaml.bak-<version> pnpm-workspace.yaml
pnpm install --prefer-offline
```

Start DSH and confirm `tower_mode.pluginVersion` reports the previous version. (PowerShell: `Copy-Item`
instead of `cp`.)

## State lock

`tower state is locked by another writer` means an operation holds `state.lock`. Wait and retry: a
live holder rewrites the record's `at` heartbeat every second, so it is never stolen while it runs.
A stale heartbeat is diagnostic, not a death certificate: a live PID whose heartbeat is silent is
**never reclaimed automatically**, because a slow holder must not lose its update to a clock. Only a
record whose PID is provably dead (ESRCH) is reclaimed, atomically and after byte verification, by
the next mutation.

If a lock never clears, `tower.lock.status({})` reports the owner's `pid`, `startedAt`,
`ageMs` and `heartbeatAgeMs`, and `tower.repo.doctor({})` inside `tower_script` reports the same. `tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace
clear-stale-lock` with `confirm:"CLEAR_STALE_LOCK"` moves a provably dead lock to
`state.lock.recovered-<ts>`; add `force: true` to clear a live-but-silent PID (the recycled-PID case)
after confirming no writer is active. The repair always renames, never deletes, so the bytes stay
auditable. Never delete `state.lock` by hand while an agent may still be running.

## Worktrees and teardown

`tower.repo.teardown` removes worktrees only for `merged`/`abandoned` missions; a running agent is always
kept, and a dirty worktree requires `force: true`. Use `tower.repo.teardown({ dryRun: true })` to preview decisions. A missing
worktree can be re-added from its branch with `git worktree add`, but do not do this while the mission
is active without updating the roster.

Removal candidates are computed up front, but the removals themselves run through a bounded pool of four
lanes (`TEARDOWN_CONCURRENCY` in `app/teardown-pool.js`) — never an unbounded `Promise.all` — and the
decisions keep mission order. One candidate failing (a dirty checkout, a failed revalidation, a failed
`git worktree remove`) keeps only that candidate and the batch continues. Every successful removal is
recorded in a single commit under one short state lock: the revision is revalidated before the write, so
N removals bump `state.json` once. If the revision moved while the batch ran, the call fails closed with
`stale-base` and names the mission ids whose checkouts it already removed; rerun `tower.repo.teardown` to
record them rather than hand-editing state to claim a checkout is gone.

Teardown can only conclude that a worker stopped from evidence it actually has. The activity map alone
is not proof: when the subagent catalog could not be read (it threw, the read was cancelled, or it
answered with no rows), a roster row still in a live state (`reserved`/`active`) keeps its worktree and
the decision reason names the catalog failure — inspect that row, retry once the catalog answers, or
use `tower.agent.interrupt`/`tower.agent.send` to settle it first. An authoritative catalog read that shows no
running row still allows removal, and a direct `tower.teardown({activity})` call that passes no catalog
maps keeps the old activity-only meaning. The landed check resolves the recorded base through
`refs/heads/<base>`, then the recorded `baseCommit` anchor, then `baseTag`, then
`refs/remotes/origin/<base>`: if the base branch name was deleted but an anchor survives, a completed
mission whose branch content is already in that anchor is reported `record it first` rather than as a
missing branch; only a base that none of those refs resolves raises `git-failed` with the recovery
steps.

Orphan cleanup is opt-in: `tower.repo.teardown({ orphans: true })` also removes clean checkouts that git
registers but no mission or roster row owns, and leftover directories directly under the worktree
root that are empty **or hold nothing but dependency links**. Those shells are usually the remains of a
review checkout whose contents were removed (the `git worktree remove` step unregistered it while the
directory survived, often because a Windows handle was still open), for example
`M12-review-reviewer-a`, or a mission directory whose only remaining entry is a `node_modules`
junction into the checkout. A link is unlinked without being followed, the directory is re-proved
empty, and only then removed, so the target itself is never touched. Doctor's `worktrees-orphans` check
names them and points here. The sweep never touches the main checkout, a state-referenced path, a path
outside the root, a directory holding a real file (it names the file that stopped it), a link pointing
outside the repository or the worktree root, or a registered checkout, and `dryRun: true` previews
every decision. A checkout another tool registered outside the worktree root is foreign to Tower:
doctor names it on a passing row and the sweep keeps it, so reclaim it with the tool that created it. If the
configured store does not expose directory enumeration (the optional `readdir`/`rmdir` capabilities),
neither doctor nor the sweep can see empty shells: doctor warns that the capability is unavailable and
the teardown report carries `leftoversUnavailable` plus a warning, so remove those directories
manually.

## Ownership handoff

State is bound to the session that initialized it (`state.towerAgentId`). When that session is gone,
the new session runs `/tower takeover <reason>`; the human command is always available, even with
`mode.allowAgentControl:false`. A model can request the same transfer through
`tower_mode({active:"takeover", authorization:"<audit ref>"})`, but only from Tower mode and only after an explicit human
approval dialog. Both paths refuse while the previous owner still has Tower mode on with a live
workspace lock ([tower:owner-live]), while live roster agents or a foreign workspace lock exist
([tower:owner-busy]). The transfer keeps all missions, reviews, findings and unread messages, writes
one `takeover` activity line, and releases an orphaned previous-owner lock. There is no automatic
release of ownership. See `tower.repo.doctor({})` inside `tower_script`'s `tower-owner` check for the current facts.

## Plan ownership audit and doctor discrepancies

Plan execution ownership is authoritative in the durable `plan.attemptLog[]`
ledger, not in roster rows, activity or scheduler projections. A Tower operator
inspects the complete chain inside `tower_script` with
`tower.mission.planDag({ auditOffset: 0, auditLimit: 10 })` (or one attempt
with `{ attemptId, actionOffset, actionLimit }`): `ownershipAudit` entries show
the frozen plan revision/input digest, current/previous owners, ordered
acquire/transfer/fence/confirmed-stop/release/return/terminal actions with
actor/role/time/ref/bounded reason, confirmed-stop source/time/freshness,
quarantine records, first terminal receipts and the current
`requiredOperatorAction` (for example `agent.confirmStop`, an explicit
`agent.returnForRetry`/`releaseWithoutRetry`/`releaseOwnership` failure choice,
an explicit replacement, or `agent.resolveLegacy`). Workers and reviewers see
only their own attempt identity, frozen input digest and minimal state; they
never receive the operator audit, other actors' reasons/refs or withdrawn plan
revisions. Credentials/raw prompts/model output never enter ledgers or built
views; existing raw completion/session stores keep their access controls.

When `tower.repo.doctor({})` reports the advisory `plan-ownership` row as
`warn`, treat it as a read-only disagreement to investigate: the detail names
the exact attempt/derived row facts (for example a roster row still `active`
for a terminal/fenced attempt, an unknown stamped attempt id, or an active
attempt whose live observation is stale/unconfirmed). Doctor never repairs,
reconciles, reassigns or fabricates ownership and never changes `ok`; read the
authoritative chain with `mission.planDag`, fix the derived projection or let
an authorised operator perform the explicit action. A legacy plan without an
attempt ledger is reported `legacy / unknown-provenance`, never as healthy or
dead.

### Ownership states, unavailable facts and recovery actions

Plan execution is fail-closed around unavailable or unknown facts; the durable
ledger, not roster/activity/Host presence, decides what may happen next.

- **`terminating/draining` with `terminating-unconfirmed`:** the attempt is
  durably `fenced` and its mutation rights are revoked; a timeout, Host
  cancellation callback/error, missing roster row, unreadable/empty catalog or
  restart is **not** proof of stop. Do not start a replacement manually or via
  warm resume. Re-observe the Host and run `tower.agent.confirmStop({ attemptId })`
  only after a fresh authoritative catalog read bound to that attempt reports
  its child inactive. `planStopGates`/`ownershipAudit` name the awaited fact and
  the exact allowed action.
- **`confirmed-stopped`:** catalog-inactivity evidence was appended once to the
  fenced attempt; it is not completion and never unfences or terminalizes the
  attempt. Only an explicit authorised replacement (`agent.spawn` or
  `agent.takeover` with a new attempt id, current revision snapshot and fresh
  runtime identity) starts new work; old-attempt late output stays quarantined
  and cannot modify the replacement or its Git worktree.
- **`manual-attempt-held` after failed/interrupted/cancelled manual work:** the
  node is parked, never auto-retried. An authorised Tower operator must choose
  `agent.returnForRetry({ attemptId, reason })` (normal scheduler policy then
  decides a fresh attempt under existing gates) or
  `agent.releaseWithoutRetry`/`agent.releaseOwnership` (no automatic retry).
  A plain release never implies retry.
- **Unknown liveness / unreadable or unavailable catalog:** the durable owner
  and frozen attempt remain unchanged, no duplicate launch/retry occurs, and
  attention/blocked is surfaced. For scheduler-owned active attempts the node
  blocks with `liveness-unknown`; for manual-owned active attempts the owner is
  preserved. Wait for a fresh readable observation or let an authorised operator
  issue an explicit supported action; never treat unknown as dead. `doctor` and
  `mission.planDag({ auditOffset, auditLimit })` show the discrepancy and
  `requiredOperatorAction` without repairing state.
- **`legacy-active-unowned` / legacy completed records:** rc.4 records are
  labelled `legacy / unknown-provenance` without rewriting them or inventing an
  attempt, owner, timestamp or confirmed stop. Content edits and implicit
  adoption are refused; an authorised operator resolves an unresolved active
  node only with `agent.resolveLegacy({ missionId, outcome: "stopped" | "abandoned", reason, callRef? })`,
  which records the attestation and uses the existing paused/abandoned
  lifecycle. It is never confirmed-stop evidence and starts nothing.
- **Closed archived plan cycle:** `plan.cycle.status === "closed"` means the
  complete revision/attempt/evidence/ownership/fence/confirmed-stop/quarantine
  authority lives in the verified `archive/plan-cycles/plan-cycle-<seq>.json`
  file; closed ticks are no-ops. Reading rehydrates it. Continuing with new work
  requires a legal extension (`mission.hotEdit` or `mission.plan` reloads and
  reopens the archived authority before appending) and the old archive remains
  immutable. Missing/corrupt/mismatched archive fails closed; restore from a
  backup rather than fabricating or trimming history.
- **Audit/privacy boundary:** operator/Tower/doctor views expose the complete
  redacted chain, while workers/reviewers see only their own attempt identity,
  frozen input/digest and necessary state. Neither durable ledgers nor derived
  views/activity/doctor copy credentials, raw prompts, tool outputs,
  transcripts or reasoning; raw completion/session payloads stay in their
  existing access-controlled stores.

## Stale or corrupt state

If `state.json` is unreadable, stop all agents first. The plugin reports corruption instead of guessing.
For a live repository whose owner session is merely gone, prefer the ownership handoff above; it keeps
history. Restore from a backup if you have one. Removing `<git-common-dir>/dsh-tower/` and re-running
`tower.repo.init` is the last resort: it loses mission history but not Git branches/worktrees.

## Full recovery of a repo's Tower data

Only when no mission is in flight and you accept losing history:

1. Stop all tower agents.
2. Remove merged/abandoned worktrees (`tower.repo.teardown` first when the state is readable).
3. Remove `<git-common-dir>/dsh-tower/`.
4. `tower.repo.init` again; re-plan any work still needed.

## Mode state

Tower mode is stored in `$DSH_HOME/tower-mode/modes.json` (atomic writes, capped entries). If a mode is
stuck, `/tower off`; if the session is gone, remove its entry with the file unlocked and restart DSH.
