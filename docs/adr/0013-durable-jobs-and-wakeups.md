# ADR 0013: Durable jobs and wakeups for long-running tools

- Status: Accepted
- Date: 2026-12-11
- Deciders: Tower owner (accepted 2026-12-12); proposed by mission M229
- Ref: #259, #260, #262, #272
- Implementation status (2.13.0, 2026-12-18): implemented by #259 (`tower_merge` durable job and
  ledger), #260 (`tower_verify`/`tower_test`/`tower_complete` background jobs) and #262 (settlement
  wake). The `subagents.sendMessage` sketch in "Order of work" and the provider-neutral caveats in
  "Completion signalling and wake" record the pre-implementation decision; the shipped wake uses
  the installed Host's optional `ctx.get('agents')?.get(ownerId)` `followup`/`inject` seam
  documented in the [tools reference](../reference/tools.md#durable-jobs-259-adr-0013). The release
  lead's recorded installed-Host live-wake probe on real Desktop DSH `0.3.0-rc.3` for candidate
  `e2f6824` passed go/no-go for the observed idle-root, completed-merge path (M299 `job-1`
  settled `completed`, merged M299, durable notice `msg-206`, `notifiedAt` recorded, root turn 377
  auto-started with the `tower-jobs` notice and no human input). Busy-owner `inject`, failed-job
  wake, live `cancelled`/`unknown`, HMR/disposal and cold-restart paths were not exercised live;
  see the [operations runbook](../operations/runbook.md#durable-job-settlement-notice-and-owner-wake-262)
  for the recorded scope.

## Context

Three tools already run repository work for minutes inside the caller's turn.
`tower_merge` holds the repository git mutex for the whole merge: the default
window is 15 minutes and the tool accepts up to 30 (`domain/lockBudget.js:13`,
`domain/config/schema.js:183`, `app/merge.js:69`), and its declared tool deadline
is 3,960,000 ms because the waiter may also sit behind another merge
(`host/tool-deadline.js:179`, `docs/reference/tools.md:1003`). `tower_verify`
runs at most ten whitelisted checks sequentially at 600,000 ms each plus the
receipt writes, so its declared deadline is 6,660,000 ms
(`domain/contracts/tool-inputs/verify.js`, `host/tool-deadline.js:201`).
`tower_test` and the discovery step inside `tower_complete` run
`tower.testDiscovery` at `tests.timeoutMs` (default 60,000, up to 1,800,000) and
their declared deadlines are 1,920,000 and 1,980,000 ms (`tools/test.js:39`,
`tools/complete.js:50-55`, `host/tool-deadline.js:200`, `:158`). While any of these runs, the caller's turn
is held: the model cannot act, the user can only interrupt, and an interrupt
throws away the outcome the turn was waiting for.

Waiting is not the same as an answer. ADR 0012 made `tower_wait` the explicit,
bounded way to watch a mission or roster row; it did not and cannot make the
work itself progress faster. The missing half is the return path. The Host can
start a turn: `tower_send` already wakes a stopped roster agent with `wake:true`
through `ctx.subagents` (`tools/send.js:35-58`, `:137-147`). What is missing is
the same path for work that is not a tool call. The tower is refused by name
(`tools/send.js:105`, "tower reads its inbox on its next turn; wake does not
apply to the tower"), and no Tower code runs after the submitting turn has
ended — a job that settles later has no caller to deliver to unless the
submission recorded one. That is #262. #259 and #260 are the two work shapes
that need the return path; #272 is the evidence rule that says async is allowed
only after the synchronous path has been shown to be the problem.

This record was written `Proposed` and accepted after the owner grilled it on
2026-12-12; their answers are recorded under *Owner decisions* below. Acceptance
means the owner answered the questions at the end, chose to run the #272
evidence rule, and confirmed that the wake path below may be added to the
plugin. It does not by itself make #259/#260/#262 ready for an agent: the #272
gate still requires measured evidence (or a named waiver). Until an
implementation lands, the synchronous paths stay the contract and no tool
advertises an `async` option.

### What the installed Host can do (0.2.2-rc.5)

The installed desktop build packs the Host into `resources/app.asar`, and each
package ships its TypeScript sources next to the compiled `lib/`. The citations
below are paths inside that archive
(`dsh/node_modules/@deepseek-ai/<package>/src/*.ts`) and the line numbers are
those sources, unless the path is relative to this repository. The desktop
profile lists `@deepseek-ai/dsh-base` in its `dsh.profile.bundles`
(`C:\Users\32256\.dsh\profiles\desktop\package.json`), and that bundle patch
registers `jobs` → `@deepseek-ai/dsh-jobs-local`
(`@deepseek-ai/dsh-base/cordis.patch.yml:96-97`), so `ctx.jobs` is present in
the running desktop app, not only in the sources.

- **A plugin can run work outside the tool call.** Nothing in the tool contract
  forbids a promise that outlives the handler; the plugin owns the task, its
  timers and its teardown. The Host also ships a managed registry, `ctx.jobs`
  (`@deepseek-ai/dsh-jobs/src/index.ts:2`), a service definition fenced by the
  owner's session id (`:63-70`) and implemented by `@deepseek-ai/dsh-jobs-local`.
  That implementation keeps jobs in memory (`dsh-jobs-local/src/index.ts:3-5`),
  caps one owner at ten concurrent jobs (`:34`), retains 256 KiB of output
  (`:37`) and 16 KiB for a settled job (`:40`), and drops a settled record at
  the owner's disposal (`dsh-jobs/src/index.ts:70`). It is a good job *view* for
  a model-facing shell tool; it is not a durable record.
- **A plugin can deliver a message into a running turn.** `inject(input)` is on
  the agent runtime (`dsh-agent-loop/src/agent.ts:188`), under the general
  `send(message, target, wakeup)` primitive (`:171-177`).
- **A plugin can wake a live idle owner.** `followup(input)` is
  `send(input, 'next-turn', true)` (`dsh-agent-loop/src/agent.ts:180-181`), and
  the shipped job tool uses exactly that shape: `dsh-tool-jobs` defaults
  `completionDelivery` to `'wakeup'` (`dsh-tool-jobs/src/index.ts:71`) and calls
  `owner.followup(message)` when the owner is idle (`:398-400`). "A settled job
  starts the next turn of an idle owner" is a shipped Host pattern, not a
  hypothesis; the decision below copies it rather than `tower_send`'s refusal to
  wake the tower.
- **A non-live session can only be resumed through the agent registry.**
  `AgentRegistry.resume` takes a `resumeSessionId` and needs a session
  persistence backend (`dsh-agent/src/index.ts:124-129`), and
  `dsh-agent-loop/src/index.ts:33` imports `SessionPersistenceNotFoundError` for
  the no-backend case. Whether the desktop profile gives the tower root session
  such a backend, and whether a plugin may resume that session, is
  **unverified** here. Tower does not depend on `agents` today: `index.js:67`
  injects only `tools` and `systemPrompt`, and `tools/send.js:89` reaches for
  `subagents` with `ctx.get` precisely so a missing service degrades instead of
  failing composition.
- **The event port is not a completion channel.** The domain-event port
  (`ports/events.js:23` is a no-op default) is bound to the live Cordis emitter
  by `host/tool-capabilities.js:430-438`; it is in-process, not durable, and
  does not start a turn. `state.json` remains the source of truth
  (`domain/events.js:4`).
- **Not verified by this mission.** No live experiment was run against the
  desktop session: the statements above are source reads inside the shipped
  archive plus the existing `dsh-tool-jobs` path. Three gaps remain, and each
  keeps a decision conditional rather than asserted: (a) resuming a *non-live
  root* session from the plugin behind the Web UI, (b) whether `followup`'s
  message is persisted before its turn runs (the Tower inbox notice below is
  the durable record either way), and (c) whether the `agents` service is
  reachable from the Tower plugin's context without a composition change. A
  live wake of the root tower session is an acceptance check for #262, not a
  fact this record may assume.

## Decision

Long-running Tower work becomes a *job*: a durable record in `state.json` with
its own lifecycle, settled at most once, announced through a tower inbox
message, and — in the final increment — delivered by waking the owner session
through the Host agent runtime when that session is live and idle. The
synchronous path stays the default and its result bytes do not change; a caller
opts into a job with `async: true`. The representation is Tower's own; the Host
registry is not used for the record. Jobs run in this DSH process, so the
record is durable across turns but not across a DSH quit: after a restart a
`running` job reconciles to `unknown`, never to `running`, and the work is
re-run only by a new call.

### Job record

`state.json` gains an optional root `jobs` array and a `jobSeq` counter, next to
the existing ledgers. No schema bump: the root object already accepts optional
ledgers and additional properties (`domain/state/schema.js:21`, `:227-269`), and
that file's own compatibility note says a legacy document stays valid without a
migration (`domain/state/schema.js:243-246`); the #309 progress fields are the
precedent for an additive optional root addition at schema 5
(`domain/state/semantics.js:153-155`). A job row is:

```
{
  id: "job-<n>",                    // jobSeq, minted under the state lock
  kind: "merge"|"verify"|"test"|"complete",
  status: "running"|"completed"|"failed"|"cancelled"|"unknown",
  missionId, agentId, agentName,     // session id and roster address
  inputDigest,                       // sha256 of the canonical input
  requestedAt, startedAt, settledAt,
  host: { pid, boot },               // this process and this plugin instance
  result: { ok, summary, runIds?, data? } | null,  // <= 8 KiB
  error: { code, message, details? } | null,
  noticeId, notifiedAt               // the inbox row and the wake attempt
}
```

- **Idempotent acceptance.** The acceptance key is
  `(kind, missionId, inputDigest)`, where `inputDigest` covers the substantive
  tool input (mission id and the work-defining fields; not `repoRoot`, signal
  or the `async` flag). An `async: true` call that matches a `running` job
  returns that job with `deduplicated: true` and starts nothing. A matching job
  that has settled does not block a fresh call: a new id is minted, which is how
  a fixed suite is re-run after a failed verify.
- **Single-flight where it matters.** At most one `merge` job per repository
  and at most one `verify`/`test`/`complete` job per mission may be active. A
  conflicting `async: true` call for a *different* key is refused with
  `job-active` naming the holder; it is not queued in this decision. A
  synchronous call that collides with an active job is also refused with
  `job-active`, because it cannot do the work without either duplicating it or
  waiting behind it.
- **Crash reconciliation.** A `running` row is trusted only when its `host.pid`
  is provably alive and, for this process, its `boot` matches the current
  plugin instance. At the first load in a new process (or after an in-process
  plugin reload, where the pid matches but `boot` does not) a row that fails
  that test is rewritten to `unknown` under the state lock, with a notice and
  no wake. This uses the same pid-plus-process-start convention as the state
  lock (`adapters/store.js:628`, `adapters/lock.js:212-221`), so a killed DSH
  cannot leave a row that reads `running`. The residual is a live process that
  loses a task without settling it; the task's own error path must settle
  `failed`, and anything else is a bug, not a state the ledger can distinguish.
- **Recovery is the tool's existing one.** `unknown` means "this process no
  longer knows"; it is terminal for that row. A new call re-runs the work.
  `tower_merge` already records `mergeIntent` before the git child
  (`app/merge.js:401-441`) and reconciles a stale intent on the next call —
  `observeMergeIntent` (`app/merge.js:77-91`) then
  `applyMergeIntentReconcile` (`app/merge.js:270-281`) — so a merge interrupted
  by a DSH quit is recovered by the next merge, not by the
  job row. Verify and test are read-only; a complete job re-runs its admission
  and `tower.complete` re-validates before writing.
- **Bounded history.** Keep the newest 100 settled or unknown rows per
  repository; never prune `running`. `result` is a summary, not a second
  evidence shape (the rule in `tools/complete.js:56-58`): the merge record,
  `mission.testRuns` (`app/recording.js:9-35`, bounded to 50 runs / 512 KiB) and
  the completion report remain the evidence. The constants are domain
  constants, not config keys.

### Async contract

`async` is an optional boolean on `MergeInput`, `VerifyInput`, `TestInput` and
`CompleteInput`, default `false` and advertised in the input schema. When it is
absent or false, the existing handler runs to completion and returns exactly
today's result: the byte-for-byte compatibility rule is the first test of every
increment.

When it is true, the handler performs the same authorization and validation as
today, mints the row under one short state lock, starts the task, and returns:

```
{ accepted: true, job: { id, kind, status, missionId, requestedAt },
  deduplicated?: true, nextAction: "..." }
```

There is no `ok` flag on this shape: the work has not succeeded or failed yet.
The declared output of each tool becomes a union of the existing branch and this
accepted branch; the existing branch's bytes do not move. Descriptions stay
inside the 300-character budget (`domain/surface.js:39`, `:480-484`);
`tower_complete`'s is already 295 characters, so its sentence is rewritten, not
appended.

- **Errors before acceptance are the existing errors.** `not-authorized`,
  `invalid-transition`, `invalid-argument`, a mission without a worktree, and
  the `tower-tests` component refusal all happen before a row exists. A bad
  `async` value is `invalid-argument`.
- **Errors after acceptance are job outcomes.** The job settles `failed` with
  the underlying error code in `error.code` (`merge-conflict`, `tests-failed`,
  a cancelled child, and so on). The tool call itself succeeded. `unknown` is a
  status a caller may read, not a tool error.
- **The turn signal does not own the job.** `exec.signal` aborts the call only
  while the handler is validating or accepting; after acceptance the job's
  lifetime is the DSH process and its own tool budget. This is the point of the
  option, and it is also the sharpest cost question: a user interrupt no longer
  stops a merge. The recommended policy is that it does not, because the merge
  path already survives interruption by recording intent and the job's timeout
  bounds it; the alternative (cancel on turn interrupt) is listed as an owner
  question because it changes what "stop" means.
- **No job handle input.** The handle is a field on the result, not a new input
  and not a new tool. Collection after settlement is the inbox notice (below);
  for receipts, `tower_inspect` with `missionId` is already the one place
  `mission.testRuns` is visible (`domain/contracts/tool-inputs/inspect.js:18`).
  `tower_wait` is unchanged: it stays a bounded wait on mission/agent facts, and
  a caller that needs a synchronous answer keeps calling the sync path. A job
  read surface (`tower_inspect` job view, `tower_wait` job target, or a
  `tower_job` tool) is deliberately not part of these increments; the owner may
  choose one if operators need job history, and that choice is a separate
  surface decision.

### Order of work

1. **#259 — `tower_merge`.** The largest lock hold and the simplest result
   (commit, parents, blockers). Single-flight per repository. A settlement
   writes the row and the inbox message; before #262 it does **not** wake
   anyone, so the tower sees the result on its next turn. If the owner wants the
   loop closed in one release, #259 and #262 land together; the increments are
   separable but must not advertise a wake they do not have.
2. **#260 — `tower_verify`, `tower_test`, `tower_complete` discovery.** One
   repository-code job per mission across all three. `tower_verify` keeps its
   whitelist, per-check receipts and the sequential "a failing check never
   stops the next" rule (`adapters/verify.js:313-332`). `tower_test` keeps the
   `tower-tests` component switch and the "zero tests is inconclusive, never a
   pass" rule (`adapters/tests.js:687-766`). `tower_complete` keeps the order
   validate state → run discovery → `tower.complete` (`tools/complete.js:36-70`)
   at acceptance and re-validates in the settlement transaction; the discovery
   receipt is recorded before the completion attempt, and a refused completion
   leaves the receipt as evidence of what ran.
3. **#262 — the wake.** Depends on #259/#260 rows existing. Settlement
   re-reads `ctx.get('subagents')` and delivers through the seam `tower_send`
   already uses — `subagents.sendMessage(from, to, parts, { signal })`
   (`tools/send.js:35-58`, `:45`) — because that call is the one path in Tower
   that both steers a running turn and starts one for a stopped roster agent
   (`:137-147`, `:177`). The job row supplies the recipient: `agentId` is
   captured from `exec.agent` at acceptance, and the delivery body is the
   notice text. If the service is absent or the call fails, delivery is skipped
   and the inbox notice stands; the job does not fail. Waking a *roster* agent
   this way is proven in this repository; waking the tower root is the
   unverified step, and the implementation must either demonstrate it or leave
   the tower with notice-only delivery. The wake text names the job, status,
   mission and inbox message and nothing else; it is a notification, not a
   prompt with instructions. This path does not change the rule that
   `tower_send` to a recipient named `tower` is never woken.

### Completion signalling and wake

- **One lock, one transition.** Settlement is a single state transaction:
  status can move from `running` to one terminal value once, the bounded
  `result`/`error` is written, and one message is appended by the existing
  message store (`app/messages.js:15-37`, `domain/collab/messages.js:41-55`)
  from the synthetic sender `tower-jobs` to the owner's roster address (`tower`
  for the tower). The message id is stored as `noticeId`; the transition is
  first-wins, so a late producer cannot overwrite a settled row or append a
  second notice. Teardown and reconciled-`unknown` settlements do not wake.
- **The notice is the durable signal; the wake is best effort.** The message is
  visible to `tower_inbox` (`tools/inbox.js:39-43`), so an owner that was not
  live can still read it later. A wake failure (no `agents` service, an absent
  agent, a throw) does not fail the job and is not retried; `notifiedAt` records
  the attempt. The owner's unread notice blocks `tower_complete` by the existing
  inbox rule, which is desirable: a worker should not complete past a job it
  started.
- **Cost policy.** One wake per settled job, no retries, no wake for
  `unknown`/teardown. The async option is itself the opt-in, so the default is
  "wake the owner on `completed` and `failed`"; `mode.wakeOnCompletion` is not
  added in this decision. If a switch is wanted later it is the 64th config
  key and a baseline change, so it is an owner question rather than a silent
  default.
- **DSH quit mid-job.** The row stays `running` until the next load proves the
  host dead, then becomes `unknown` with a notice and no wake. No work resumes;
  the owner re-runs it. This is the honest meaning of "durable" here: a durable
  record and a defined recovery, not durable execution.
- **Who may wake whom.** Only the session that submitted the job. There is no
  broadcast wake and no cross-agent nudge; the tower is a normal owner in this
  path. The message's `from` is `tower-jobs`, so a tower-owned job does not hit
  the "message to yourself" refusal in `assertMessageRecipient`
  (`domain/collab/messages.js:25-32`).


### Owner decisions (2026-12-12)

The owner answered the questions at the end of this record; each answer is the
decision the implementation must follow.

1. **Wake cost default:** one fixed wake on `completed`/`failed`; no
   `mode.wakeOnCompletion` key in this decision.
2. **Turn interrupt:** a `merge` job survives the interrupt that submitted it
   (timeout plus recorded intent bound it); `verify` and `test` jobs are
   cancelled with the turn. `complete` follows `test` — its discovery is the
   same work.
3. **Durability:** record-only. After a DSH quit a `running` row becomes
   `unknown`; the work is re-run only by a new call. Resumable execution is a
   separate decision that needs a Host service.
4. **Merge concurrency:** single-flight per repository; no queue in this
   decision.
5. **Handle surface:** result field plus the inbox notice; no job read surface
   (`tower_inspect` view, `tower_wait` target, `tower_job`) in these
   increments.
6. **#272 evidence:** adopt the proposed thresholds (p95 > 120 s, >5% of calls
   near their declared deadline, git-mutex wait > 60 s in >10% of merges). The
   tower records the measured numbers in the implementing pull request; any
   waiver is signed by name in this record by the owner.
7. **Tower root after restart:** notice-only for the first release; a durable
   resume is a later decision.

### The #272 gate

No benchmark evidence for these three paths is recorded in this repository; a
search of docs and code for #272/#259/#260/#262 returned no results before this
record. The gate is
therefore a rule to run, not a fact to cite:

- **Evidence, measured where.** Run the real workflows with
  `diagnostics.timing: true` (`domain/config/schema.js:363`,
  `host/tool-timing.js:54-62`) in this repository over a fixed window (for
  example 20 merges and 20 verify/test/complete calls), plus one fixture
  repository with a deliberately slow suite so the upper tail is observable.
  Read: tool wall-clock p50/p95 and the share of calls that reach the declared
  deadline; git-mutex wait and `state-locked` refusals (`adapters/store.js:621`,
  `:641-655`, `:706`); wait/refusal counts; turn wall-clock from `state.turns`; and
  test-run duration from the receipts. The numbers go in the implementing PR,
  not in this record.
- **Threshold.** Proposed: async is admitted when the synchronous path's p95
  exceeds 120 s, or more than 5% of calls approach their declared deadline, or
  the git-mutex wait exceeds 60 s in more than 10% of merges. The owner sets the
  final numbers; a lower threshold means the sync path is not the problem and
  the issue is refused, not softened.
- **Condition.** #259/#260/#262 are not ready for an agent on the strength of
  this ADR alone. They become ready when the owner accepts this record **and**
  either the measured evidence crosses the threshold or the owner records a
  waiver naming the cost (turn starvation) that waiving accepts. #262 also
  needs the live-wake demonstration above; a design that wakes only subagents
  has not shown the tower path.
- **The sync path is exhausted first.** A longer tool deadline, a synchronous
  `tower_wait`-style poll, or splitting the work into smaller calls are all
  checked before async. ADR 0012 already refused caller polling for waits; a
  job is not a substitute for a bounded wait.

### Migration and surface budget

- **State version stays 5.** `jobs` and `jobSeq` are optional root keys, which
  the schema already permits. There is no migration entry and no version bump;
  a downgrade to a build without this decision ignores the keys and preserves
  them on its next write, because the state object is loaded and written whole.
  An in-flight job on a downgrade is not reconciled by the older build; drain
  jobs before downgrading, or accept that the next build after re-upgrade marks
  the row `unknown`.
- **No new tool, component, section or config key.** The four inputs gain one
  optional boolean; the four outputs gain one branch; the job ledger, the
  `tower-jobs` sender and the notice reuse the message store. Rough surface
  effect: each mounted tool grows its input schema by roughly 150–200 bytes
  (the `async` property plus its description), so every profile that mounts one
  of the four tools moves — the tower, worker, reviewer, both survey presets
  (`domain/exposure.js:258-282`) and `host:active`; `tower_complete` is mounted
  by the worker and both survey presets (`host/tool-profiles.js:57-64`) while
  the reviewer mounts `tower_verify`, so every one of them moves — and
  [`scripts/surface-baseline.json`](../../scripts/surface-baseline.json) must be
  re-pinned in the implementing change, together with
  [`docs/reference/tools.md`](../reference/tools.md),
  `docs/reference/tools.generated.md` and
  [`docs/reference/surface-budget.md`](../reference/surface-budget.md). Tool
  counts, profile tool counts, config keys, sections and components do not move.
- **Description budget.** All four descriptions stay ≤ 300 characters
  (`domain/surface.js:39`); `tower_complete` is at 295 and must be rewritten
  within the budget, not extended.
- **Docs at implementation, not here.** This ADR changes two files; the
  generated references and baseline are part of each increment's change, not of
  the proposal.

## Consequences

- A turn can submit and return; the model keeps working or ends its turn
  instead of holding it for up to 111 minutes (`tower_verify`'s declared
  deadline). The result arrives as a message, and after #262 as a wake.
- The synchronous path, its result bytes, its role gates and its error
  vocabulary are unchanged; the option is additive and defaults off.
- A new ledger and a new lifecycle exist to validate and test: `running` rows,
  `unknown` reconciliation, `job-active` conflicts, duplicate acceptance and
  the notice/wake split. The first-wins rule is the only protection against a
  late producer overwriting a settled row.
- State grows by at most 100 bounded rows; the result summary is capped at
  8 KiB and the evidence stays where it already lives, so a verify receipt is
  not copied into a second shape. State writes at acceptance/settlement are
  short, and the merge still runs inside the git mutex with no git call inside
  a state lock (`app/merge.js:4-18`, `:781`).
- Authorization is checked at acceptance and, for completion, again at
  settlement. A takeover or retirement between the two makes the completion job
  fail with the existing refusal; the notice goes to the original owner and is
  classified as a dead letter if that row is terminal
  (`domain/collab/messages.js:74`).
- A user interrupt no longer implies the work stops; the owner question below
  records the alternative. An unread notice blocks `tower_complete`, so a
  worker must see the outcome of its own job before completing.
- Implementation tests: sync results byte-identical; async accepted shape;
  duplicate acceptance returns one job; `job-active`; crash reconciliation to
  `unknown`; notice written once; wake on a live idle agent; degrade with no
  `agents` service; `unknown` never reporting `running` after restart; output
  schema unions; description budget.

## Rejected alternatives

- **Use the Host `ctx.jobs` registry as the durable record.** It is process
  local and in-memory, requires a live owner session at start, and cancels on
  owner/service disposal; those are the opposite of the crash story this
  decision needs. Its model-facing `job_output` family and its automatic
  `wakeup` delivery would also add a second, generic notification path for the
  same settlement.
- **A sidecar journal next to `state.json`.** It is a second source of truth
  with its own rotation and crash-interleaving problem; the existing state lock
  already gives one-writer serialisation, and the schema already accepts an
  optional ledger.
- **Derive jobs from the activity log.** The activity log is rotated by design
  (ADR 0007), has no result payload and no state machine, and cannot answer
  "running" versus "unknown" at load.
- **A new `tower_job` tool or a `jobId` input on each long tool.** It adds a
  tool (description, role/phase exposure, docs, baseline) and a second calling
  convention; a result field plus the inbox notice covers acceptance, and the
  job row covers recovery.
- **A separate `tower_merge_async` per operation.** Duplicates authorization,
  gate evaluation and documentation for every tool instead of one optional
  field.
- **Async by default.** The sync path is the compatibility contract; making
  merge or verify asynchronous silently would change what a turn means and
  would fire wakes for callers that did not ask.
- **Keep holding the turn with a longer deadline.** The Host deadline is
  already the ceiling (`host/tool-deadline.js:66-75`); extending it moves the
  starvation, not the answer, and still has no wake.
- **An event on the existing event port as the completion signal.** The port is
  in-process, not durable and does not open a turn; it can be a UI hint later,
  not the signal the owner acts on.
- **Inbox message only, no wake.** It is increment 1's honest state, but it
  leaves #262 open and makes the owner rediscover the result; the final design
  keeps the message as the record and adds the wake.
- **Resume or restart jobs after a DSH quit.** There is no durable task state
  in the Host (`dsh-jobs-local` is in-memory), a half-run merge is the one place
  where guessing is dangerous, and `unknown` plus the existing merge intent is
  the safe answer.
- **Poll `tower_inspect` from the caller.** ADR 0012 already rejected caller
  polling for waits; doing it for jobs only moves the same turn cost behind a
  sleep loop.

## Surface budget

One optional input property on four tools and one output branch on four tools;
no new tool, no component, no config key, no section, no event. The input-schema
bytes move on every profile that mounts one of the four tools (roughly 150–200
B each, measured at implementation), so `scripts/surface-baseline.json`, the
generated tools reference and `docs/reference/surface-budget.md` are re-pinned
in the same change as the first increment. The job ledger adds no config key;
`jobs` and `jobSeq` are optional root state keys under schema 5, and the
retention constants (100 rows, 8 KiB result summary) are domain constants. The
`tower_complete` description is rewritten inside its existing 295/300
characters.

## Open questions for the owner

1. **Wake cost default.** Fixed "one wake on completed/failed" (recommended,
   no new key), or `mode.wakeOnCompletion` as a 64th config key with a default?
   If a key, on by default is the only setting consistent with opting into
   `async`, and off means "async but you must come back yourself".
2. **Turn interrupt.** Does an interrupt cancel the jobs the turn submitted?
   Recommended: no for merge (the merge has its own timeout and records
   intent), yes for verify/test (pure waste); the alternative is "never cancel"
   for all four or "always cancel", which makes long work unreliable.
3. **Durability.** Is record-only durability with `unknown` on restart (this
   decision) acceptable, or must a job be resumable after a DSH quit? The latter
   needs a Host-durable task service that does not exist in 0.2.2-rc.5.
   **Recommended:** record-only durability; a new call re-runs the work.
4. **Merge concurrency.** Single-flight per repository (recommended) or a
   queue? A queue needs an owner, a fairness rule and a cancel path that this
   decision does not have; concurrent merges just move the contention into the
   git mutex.
5. **Handle surface.** Result field plus inbox notice only (recommended), or
   add a job read surface (`tower_inspect` job view / `tower_wait` job target /
   `tower_job`)? The first increments do not need it; operators may.
6. **#272 numbers and waiver.** Are 120 s p95 / 5% deadline proximity / 60 s
   mutex wait the right thresholds, and who signs a waiver if the evidence is
   below them? Without one of the two, #259/#260/#262 stay unready.
   **Recommended:** adopt these thresholds, have the tower record the measured
   numbers in the implementing PR, and have the owner sign any waiver by name
   in this record.
7. **Tower root after restart.** #262 wakes a live idle owner only; resuming a
   non-live root session through `ctx.agents.resume` is unverified behind the
   Web UI. Is "no wake after DSH quit, the notice waits in the inbox" the
   intended limit for the first release?
   **Recommended:** yes for the first release; resuming a non-live session is a
   separate decision that needs a Host service.
