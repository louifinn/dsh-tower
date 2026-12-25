# Tools reference

The 3.0.0 contract (ADR 0026, #358) exposes **up to 3 tools: 2 core + 1 optional** — the single
`tower_script` orchestration entry for every role, the direct tower-only `tower_mode`, and the
optional direct tower-only `tower_reload` (registered only while the `tower-hmr` component row is on).
No other `tower_*` tool is registered or accepted; there are no compatibility aliases and no
`tower_wait`, poll or subscribe surface.

Repository identity is the calling session's cwd only (#274/#277, ADR 0028): canonicalized with
realpath, trailing separators stripped, case-insensitive on Windows. A main session must sit at the
main checkout root that owns `<git-common-dir>/dsh-tower/state.json`; a spawned child stays inside
its parent's common dir. There is no `repoRoot` tool or method input — a call carrying it is refused
with the #277 migration message.

## Host floor and startup

DSH **`0.3.0-rc.2` or newer** with `ctx.ptcRuntime` is a hard Host floor. The installed verified
provider is `@deepseek-ai/dsh-ptc-runtime-node` `0.3.0-rc.4` (package `dsh-ptc-runtime` defines the
service seam: `language`, `isolation`, `programFormat`, `timeout`, `executionInstructions`,
`resolve(request)`, `run(spec)`, `release(owner)`). Tower checks that seam at plugin startup and in
`tower.repo.doctor()`; a missing or unsupported service fails with `host-unsupported` and a failing
`ptc-runtime` doctor row carrying an upgrade remedy. Tower never falls back to old tools.

Tower owns the isolated runtime in `adapters/ptc-vm.js`: a fresh `node:vm` context per script with
`codeGeneration: { strings: false, wasm: false }`, no module loader, and only the generated
role-filtered `tower.*` bindings plus ECMAScript, standard timers, `console`, `inspect` and `Image`.
No Node API, `process`, `require`, `module`, `Buffer`, `fetch` or filesystem API is present. ADR 0026
is explicit that this is not a security boundary; file/network policy remains the Host's.

## `tower_script({ code, timeoutMs? })`

Strict input: only `code` (async JavaScript body with top-level `await`, optional `return` or
`inspect(...values)`) and optional integer `timeoutMs`. Budgets: at most **64** `tower.*` calls;
default timeout **60,000 ms**, maximum **120,000 ms**; output at most **12,000 characters and 500
lines**; `code` at most **12,000 characters and 500 lines**. Over-limit execution is interrupted.
There is no sleep, poll, wait or subscription helper.

One global `tower` object exposes namespaces `repo`, `mission`, `agent`, `inbox`, `review`,
`finding`, `verify`, `test`, `job`, `lock`, `rule` and optional `batch`, `lease`, `import`. Every
method is async, takes exactly one plain object argument with strict camelCase keys (unknown keys,
snake_case leftovers and old `op`/`ids` multiplexers are refused), and returns:

- **reads**: the structured object;
- **actions**: `{ ok, output, fields, detached? }`;
- **operational/business refusals**: `{ ok: false, output, fields }` without throwing;
- **parameter, schema, ACL, unknown-method and read failures**: thrown whole-script (`[tower:<code>]`).

Only `verify.run`, `test.run`, `mission.complete` and `mission.merge` default async through the
existing durable job layer. Their accepted handle is `{ ok: true, detached: true, fields: { jobId } }`;
`async: false` returns the synchronous result; read details with `job.list`/`job.get`. Pre-accept
errors and async-path business refusals create no job; failures after acceptance settle on the job
and automatic event/notice, never thrown back into the returned script. All other methods are
synchronous and reject an `async` input.

Human-confirmed gates stay synchronous: `mission.accept` (artifact acceptance), `rule.set` (text-only
operating-rule edit with optional approval), `repo.init` when `autoGitInit` needs #275 authorization,
and direct `tower_mode` takeover. Missing approval channel or refused policy returns
`approval-unavailable` (or `approval-declined`); nothing is auto-accepted. Approved real answers are
recorded once as `human.answer` events with stable ids. `inbox.list` is pure; `inbox.ack`
acknowledges explicitly and unread mail still blocks completion. `agent.send` uses the tower-only
`preempt` flag (replacing the old `interrupt` flag): it preempts the recipient's running turn so the
message takes effect, never stops the agent and never writes a roster `interrupted` state; `wake`
stays and `agent.interrupt` remains the lifecycle stop.

**Model routing and `rule.set` (ADR 0027).** The profile owns `spawn.models` (named route aliases),
`spawn.defaults.{worker,reviewer,survey}` (alias or reserved `inherit`), `spawn.followMain` and the
operating rule `spawn.rule { enabled, text, requireApproval }` with `spawn.agentCanEditRule` (default
false); a repository may only select `spawn.defaults` and cannot define models, rules or permissions.
`agent.spawn` and `agent.takeover` accept optional strict `spawnModel` (a pool alias or `inherit`);
no other method takes it and `mission.plan` never binds a model. Fallback is a direct ordered alias
list only, deduplicated, at most four candidates including the primary and never recursive; it advances
only on spawn-time model resolution/route/pre-start failures, never on argument/ACL/domain/cancellation
or post-start failures, and a started child is never switched. Every spawn records requested alias,
source (`default|override|fallback`), the effective child route/effort/maxTokens after Host parent
merging, attempts/errors and outcome on the roster (`modelAssignment`), mission (`latestAssignment`)
and activity; failed inherit selections are recorded as valid `inherited:true` failed assignments,
and old rows read as unknown. Warm in-place resume keeps the prior assignment and adds a
`modelWarning` receipt when an explicitly differing `spawnModel` was not applied. The live Host
`subagentModelSelection.allowedRoutes()` set is enforced at load/save, doctor and spawn; a present
service whose enabled selection is invalid or unreadable fails closed with `model-selection-invalid`
at config load, repository open, spawn and as a doctor fail (only a genuinely absent service or valid
disabled setting is unrestricted). The `ctx.llm` catalog is advisory and spawn is authoritative; the
Host `defaultModel` is never used. Host error classification is positive: capability, validation,
admission, continuation and argument failures keep their own code end to end, never advance fallback
and are never rewritten as model-route failures. Current aliases,
descriptions, reasoning efforts and enabled literal rule text are injected as bounded volatile runtime
context outside the stable `tower_script` schema with interpolation disabled. `rule.set` is tower-only,
text-only, requires `agentCanEditRule:true`, defaults to human approval through `userQuestions`
(missing/policy-blocked/unavailable channel returns `approval-unavailable`, declined returns
`approval-declined`, never a config/audit write), persists via Host settings and records structured
audit activity. Stable routing error codes: `model-alias-unknown`, `model-route-not-allowed`,
`model-route-unavailable`, `model-fallback-exhausted`, `model-selection-invalid`. Doctor's read-only
`model-routing` row reports invalid pool/defaults/fallback/rule configuration, removed 2.x
`spawn.workerModel`/`reviewerModel`/`surveyModel` keys, allowed-route violations and an invalid
present Host model selection setting as fail, and advisory catalog gaps as warn.

The complete generated ACL matrix, per-role method lists, ownership rules and each method's inputs
are in [tower-script.generated.md](tower-script.generated.md). Do not duplicate that table by hand.

## Direct tools

| Tool | Input | Contract |
|---|---|---|
| `tower_mode` | `active?` (`true`/`false`/`"takeover"`), `reason?`, `authorization?` | Omitting `active` reads the session stance. Writes require `mode.allowAgentControl`; takeover is human-gated through `userQuestions` and records a `human.answer`. |
| `tower_reload` | none | Dev-only direct tool, registered only while the optional `tower-hmr` row is on (shipped off). Asks DSH HMR to reload Tower; fails `reload-unavailable` without HMR. |

### Read-only cleanup baseline (`tower.repo.cleanup({})`, #406)

Inside `tower_script`, `await tower.repo.cleanup({})` is the production read-only facade method for the cleanup baseline (#406, parent spec #403). It is available to all five roles with ACL access `read`, ownership `all roles`, no default async and no human gate; it needs no write capability and adds no new model-facing tool, CLI or UI card/badge to the three-tool surface. The method maps to the internal `tower_inspect` projection view `cleanup` (the seventh registered read concern) through the single facade ACL/dispatcher, so it shares that handler's `readOnly` metadata and generated bindings. Its strict input is the empty object `{}` (or no argument): `enabled`, `view` or any other key is refused with `invalid-argument` before the handler, so the baseline is never overridden per call. Calling it never writes state or activity, increments revision, alters Git or files, arms timers or invokes a cleaner; the output stays the open `{ view }` object below.

The method returns `{ view: "cleanup", settings, inventory, advisory }`:

- `settings` — the five effective resolved `worktrees.autoCleanup` booleans: `enabled` (code default `true`), `includeAbandoned` (`false`), `includeSandboxes` (`true`), `includeReviewCheckouts` (`true`) and `includeLeftovers` (`true`), after code default < profile < repository layering. An effective `false` set by profile or repository config is reported as `false`, never replaced with the code default.
- `inventory` — state-only residual counts independent of every switch: `worktrees` (missions with a truthy `worktree` and no `worktreeRemovedAt`), `sandboxes` (missions with a recorded non-empty `sandbox` and no `sandboxRemovedAt`) and `reviewCheckouts` (roster rows with a non-empty `reviewCheckout` attributed through `missionId`). Each group is `{ count, byStatus }`: every mission status starts at zero, a roster checkout with no matching current mission lands in the explicit `unlinked` bucket, and `count` always equals the sum of `byStatus` values. Empty state yields zero counts.
- `advisory` — category E advisory evidence `{ category: "E", available, reason, root, count, items }` for Git-registered worktrees strictly inside the effective worktree root that current state neither records nor reserves. `root` is the effective worktree root. When evidence is available, `reason` is `null`, `count` is `items.length`, and each item is `{ name, path, branch, head, reason: "unrecorded-worktree" }` (`name` is the reported branch or, for a detached checkout, the directory basename; `branch` and `head` are `null` when Git did not report them). Rows are factual advisory identity only: there is no action, executable/removable flag or candidate decision. The main checkout, outside-root checkouts, state-referenced checkouts (live mission worktree/sandbox records and roster `reviewCheckout` paths) and paths reserved for an in-flight provision are not E; unregistered directories are not E, and unrecorded registered worktrees are never F leftovers.

Inventory and the E advisory remain present when `enabled` or any category key is `false`; this slice emits no `auto-cleanup-disabled` candidate decision, removable plan, decision aggregate, activity tail or `cleanup` activity type (later tickets #407+). If Git or the worktree catalog cannot be observed — missing adapter or Git binary, failed `git worktree list`, timeout, cancellation or malformed catalog — the call still succeeds read-only with `advisory: { category: "E", available: false, reason, root, count: null, items: [] }`. Stable unavailable reasons: `git-unavailable` (no adapter/list reader or Git missing), `git-timeout`, `cancelled`, and `worktree-list-failed` (other read or parse failures). Raw error text and absolute paths from errors are not copied into the output; state-derived `settings` and `inventory` stay exact and visible, and an unavailable advisory never claims an empty confirmed E list.

## Method groups

| Namespace | Methods |
|---|---|
| `repo` | `init`, `adopt`, `status`, `gate`, `doctor`, `cleanup`, `teardown` |
| `mission` | `plan`, `list`, `get`, `update`, `updateMany`, `accept`, `complete`, `diff`, `preflight`, `findings`, `requestWiden`, `resolveWiden`, `foldNotes`, `merge`, `rebase`, `planDag`, `schedulerStatus`, `hotEdit`, `pauseScheduler`, `resumeScheduler`, `requestPlanReview`, `revisePlan` |
| `landing` | `status` (read, all roles); `open`, `sync`, `land` (tower-only synchronous PR landing actions, #266 / ADR 0020; no dedicated forge tool) |
| `agent` | `spawn`, `takeover`, `roster`, `get`, `transcript`, `send`, `interrupt` |
| `inbox` | `list`, `ack` |
| `review` | `submit` |
| `finding` | `report`, `list`, `update` |
| `verify` / `test` | `verify.run`, `verify.record`; `test.run` (component `tower-tests`) |
| `job` | `list`, `get` |
| `lock` | `status`, `clearStale`, `clearWorkspace` |
| `rule` | `set` |
| optional | `batch.status/create/close/abandon` (`tower-batch`); `lease.status/acquire/release` (`tower-leases`); `import.snapshot/map/status` (`tower-import`) |

`mission.update` is single-target; `mission.updateMany` is its atomic multi-target form. Requesting
or resolving a widen through `mission.requestWiden`/`mission.resolveWiden`, folding notes through
`mission.foldNotes`, and recording an outside check through `verify.record` each have their own
strict input. `review.submit` keeps optional `request` atomic with the verdict. `mission.findings`
returns review findings; `finding.*` is the reported-findings ledger. `agent.transcript` is a bounded
view of one agent's Tower activity log, never a model conversation log. `verify.record` is limited to
the tower, the mission's owning worker and its assigned reviewer.

## Role ACL summary

All five roles (tower, worker, reviewer, survey, survey-sandbox) see the same single `tower_script`
tool. Each gets a generated `tower.*` surface containing only its allowed methods; `Object.keys`
and `in` omit forbidden methods, while calling one raises stable `not-authorized` before any handler.
Unknown names raise `unknown-method`. Operational reads are open to all five roles as listed in the
generated reference; `job.list`/`job.get` are tower or the job owner. `tower` may call every
available method subject to ownership/state checks. Workers get own-mission
`mission.update/requestWiden/complete`, `verify.run`, finding writes, `agent.send` and `inbox.ack`;
**landing edits inside `mission.update` are tower-only**, and a worker (or any non-tower role) attempting one is refused `not-authorized` before any preflight or write.
Reviewers get `verify.run`, `review.submit`, finding writes, `agent.send` and `inbox.ack`. Survey and
survey-sandbox have identical initial permissions: own-mission
`mission.update/requestWiden/complete`, finding writes and `inbox.ack`; landing edits are likewise tower-only for them. Admin/global methods
(`repo.init/adopt/teardown`, `mission.plan/updateMany/accept/foldNotes/resolveWiden/merge/rebase`,
`agent.spawn/takeover/interrupt`, `test.run`, `lock.*`, batch/lease writes, `import.snapshot/map`,
`rule.set`) are tower-only; `lock.status`, `batch.status`, `lease.status` and `import.status` are
also tower-only reads. `preempt` is tower-only.

**Forge / PR landing (#266, ADR 0020).** `landing.status({ missionId })` is a pure persisted-state read (PR identity, head, checks, stale record, landing origin, merged commit, pending intent) open to every role. `landing.open({ missionId, title?, body? })`, `landing.sync({ missionId })` and `landing.land({ missionId })` are tower-only synchronous actions: they never accept `async` and are not default-async. They are the only model-facing forge surface; there is no dedicated forge/landing tool. `landing.open` is idempotent for the PR identity (never recreates the PR or re-emits `pr-opened`) and also safely refreshes an already-open PR: a non-force fast-forward push only when the local tip descends from the remote head, then provider observation reconciled into state; merged/closed PRs are never pushed; remote-ahead/diverged or rejected non-fast-forward pushes return retryable `stale-head` naming both SHAs with state/remote untouched, while an open PR whose remote head ref is missing returns retryable `stale-head` with `details.remoteSha: null`, the local tip, no ancestor probe/push/post-push refresh and unchanged state/activity/remote. `mission.plan` mission items, the `tower_plan`/`tower_mission` public TypeBox schemas (single form and bulk `missions[]`) accept optional `landing:"branch"|"pr"`; `mission.update`/`mission.updateMany` accept it only while the mission is `planned`, `paused` or `blocked` and before any PR/intent exists, with the same up-front provider/credential/review refusal in single, bulk and `tower_script` paths. Landing edits are tower-only: workers/surveys/reviewers get `not-authorized` before any preflight or write. Pure-forge PR planning refusal throws the documented `forge-unavailable` (with aggregated `details.problems`, per-problem forge class/code and `nextAction`, plus `details.class`); a plan mixing non-forge problems stays aggregated `invalid-argument` with the forge row still present. Planning without `landing` applies the repository `landing.default`. `mission.merge` for a PR-mode mission runs inside the existing durable merge job (default async) and shares the Tower review/acceptance gate, configured `landing.mergeMethod` and head-SHA guard; external/human merges reconcile to `merged` with `landingOrigin:"pr-external"` and are never double-merged. See [forge.md](forge.md) for blockers, events, state fields and boundaries.

Component rows own method groups: disabling `tower-batch`, `tower-leases`, `tower-import` or
`tower-tests` removes the corresponding methods from every role's bindings (calling one is
`unknown-method`); disabling `tower-hmr` removes direct `tower_reload`. `tower.repo.doctor()` names
each disabled row and its enable step.

## Default-off subsystems

| Component row | Methods / direct tool | Enable |
|---|---|---|
| `tower-batch` | `batch.status`, `batch.create`, `batch.close`, `batch.abandon` | remove `disabled: true` from the row in `cordis.patch.yml` and restart DSH |
| `tower-import` | `import.snapshot`, `import.map`, `import.status` | same |
| `tower-leases` | `lease.status`, `lease.acquire`, `lease.release` | same |
| `tower-tests` | `test.run` | same |
| `tower-hmr` | direct `tower_reload` | same |

## 2.16 → 3.0.0 mapping

| Former tool (removed as a model-facing tool) | 3.0.0 method / replacement |
|---|---|
| `tower_init` | `repo.init`; `repo.adopt` for the old adopt operation |
| `tower_plan` | `mission.plan` (`dryRun` camelCase) |
| `tower_mission` | `mission.update` / `mission.updateMany` / `mission.accept` / `mission.requestWiden` / `mission.resolveWiden` / `mission.foldNotes`; `verify.record` for the old outside-check recording |
| `tower_inspect` | `repo.status`, `repo.gate` (status with gate digests), `repo.doctor`, `repo.cleanup`, `mission.list`, `mission.get`, `mission.diff`, `mission.preflight`, `mission.findings`, `agent.roster`, `agent.get`, `agent.transcript` |
| `tower_spawn` | `agent.spawn`; `agent.takeover` for the old takeover operation |
| `tower_send` | `agent.send`; `interrupt` renamed `preempt` (tower-only, delivery preemption only) |
| `tower_inbox` | `inbox.list` (pure) and `inbox.ack` (explicit acknowledgement); `minWaitMs` removed |
| `tower_complete` | `mission.complete` (default async, `async:false` sync) |
| `tower_interrupt` | `agent.interrupt` |
| `tower_finding` | `finding.report`, `finding.list`, `finding.update`; `suggestedFix` is camelCase |
| `tower_review` | `review.submit` |
| `tower_verify` | `verify.run` (default async) and `verify.record` |
| `tower_merge` | `mission.merge` (default async) |
| `tower_rebase` | `mission.rebase` |
| `tower_teardown` | `repo.teardown` |
| `tower_recover` | `lock.status`, `lock.clearStale`, `lock.clearWorkspace` |
| `tower_test` | `test.run` (default async; still gated by the `tower-tests` component row) |
| `tower_batch` | `batch.status`, `batch.create`, `batch.close`, `batch.abandon` |
| `tower_resource` | `lease.status`, `lease.acquire`, `lease.release` |
| `tower_import` | `import.snapshot`, `import.map`, `import.status` |
| `tower_wait` | removed; automatic events, notices and the durable job ledger replace waits |
| `tower_mode` | unchanged direct tower-only tool |
| `tower_reload` | unchanged direct tower-only tool, only while `tower-hmr` is on |

All parameters are strict camelCase: old spellings such as `task_done`, `dry_run`, `include_read`,
`auto_git_init`, `fixCommit` variants or `suggested_fix` are refused. `inherit` is the reserved
model-routing selection: accepted only in `spawn.defaults.{worker,reviewer,survey}` or as optional
`spawnModel` on `agent.spawn`/`agent.takeover`, and never a real pool alias, method, tool or argument
alias.

## Shared scheduler, plan-review and forge boundary (implemented M326/M327)

`tower_script` is the sole model-facing entry for DAG plan/scheduler and plan-review methods
(M326) and Tower-owned forge PR landing (M327). All three extension slots are implemented in the
ACL matrix above: `mission.planDag`/`hotEdit`/`schedulerStatus`/`pauseScheduler`/`resumeScheduler`/
`requestPlanReview`/`revisePlan` and `landing.status`/`open`/`sync`/`land`. There is no dedicated
scheduler, plan-review or forge tool; the retired/wait names remain absent, so `tower.mission.land`
and `tower.mission.forgeStatus` still return `unknown-method`, and `landing.status` is the pure PR
read while the three landing actions are tower-only and synchronous (not default-async).

The internal domain/job/event service interface and the extension slot declarations are exported
from `domain/facade/boundary.js`. The scheduler engine (M326 / #263) and the forge merge path
(M327 / #266) call internal services directly and never loop through `tower_script`; both share
state revision/CAS, gates, ACL and automatic events. For forge specifics see [forge.md](forge.md).
