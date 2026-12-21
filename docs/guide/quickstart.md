# Quick start

Prerequisites: DSH **`0.3.0-rc.2+` with `ctx.ptcRuntime`** (verified build `0.3.0-rc.4`), Node.js 24.9+, Git. Install `dsh-tower` and restart DSH (see [install](install-upgrade-migration.md)). Missing `ctx.ptcRuntime` fails startup with `host-unsupported` and a failing `ptc-runtime` doctor row; there is no old-tool fallback.

Start DSH at the repository root (the main checkout that owns `<git-common-dir>/dsh-tower/state.json`). The session cwd is the only repository identity: a subdirectory, a linked worktree used as the main session, a foreign repository, a broken `.git`, or any `repoRoot` input is refused with `invalid-argument`/`repo-invalid`. Spawned workers/reviewers may run inside mission worktrees sharing the parent's common dir.

The entire model-facing orchestration surface is **`tower_script({ code, timeoutMs? })`** plus direct tower-only `tower_mode` and optional `tower_reload`. Inside the script, `tower` is a global object of generated async methods grouped by resource; every method takes exactly one strict camelCase object. Only printed/returned output reaches the model — intermediate payloads stay inside the isolated VM. There is no Node API, `fetch`, sleep, poll, wait or subscribe helper.

## 1. Enter Tower mode

```text
/tower
```

`/tower on` enters or stays; `/tower off` leaves; `/tower on|off <instruction>` also forwards the instruction. `/tower reload` asks DSH HMR to reload the plugin. `/tower tasks` and `/tasks` show the read-only roster panel. Direct `tower_mode` reads with no `active`, enters with `active:true`, leaves with `active:false`, and requests ownership transfer with `active:"takeover", reason, authorization` after human approval.

## 2. Initialize and plan

```js
// tower_script({ code: `...` }) — top-level await, optional return or inspect(...)
inspect(await tower.repo.init({})) // initializes only the session cwd, records the base branch
inspect(await tower.mission.plan({
  missions: [{ title: "Feature A", scope: ["src/a/**"], tasks: ["implement the feature", "commit the change"], kind: "build" }],
}))
```

`repo.init` has no repository selector. A non-Git cwd can be initialized only when `init.autoGitInit` is enabled and only after a human approves the Host `userQuestions` dialog (canonical cwd, existing file count, existing files stay untracked, then `git init`, one empty commit, and the facade `repo.init` completes). Decline/cancel/no answer returns `approval-declined` with zero side effects; a missing channel returns `approval-unavailable`. An approved answer is recorded once as a `human.answer` event; a retry folds the pending authorization without asking again. `tower.repo.adopt({})` reconciles the roster with the HOST catalog. `mission.plan` returns mission ids (`M1`); `tower.repo.doctor({})` is the read-only health report.

## 3. Run the worker

```js
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
```

The call returns after recording the activation; it does not wait. The worker has the same single `tower_script` tool, but only its role-allowed `tower.*` bindings exist (own-mission `mission.update`/`requestWiden`/`complete`, `verify.run`, `verify.record`, finding writes, `agent.send`, `inbox.list`/`ack`, operational reads). It works in its mission worktree, commits, updates tasks with `tower.mission.update({ missionId, taskDone, note? })`, reads mail with `tower.inbox.list({})`, acknowledges explicitly with `tower.inbox.ack({})`, and finishes with `tower.mission.complete({ missionId, report, checks })`. Completion defaults to a durable async job; `async:false` returns synchronously. Observe with `tower.agent.roster({})` or `tower.agent.get({ agent: "<name>" })`; never poll in a loop — settlement and state changes arrive through automatic notices.

## 4. Optional: review

Review policy is one tri-state control `review.mode`: `off`, `optional` (default), `required`. With `required`, a reviewer must submit a clean verdict bound to the branch tip before merge.

```js
inspect(await tower.agent.spawn({ missionId: "M1", role: "reviewer" }))
```

A reviewer's bindings include `tower.mission.diff({ missionId })`, `tower.verify.run({ missionId, checks })`, `tower.review.submit({...})`, `tower.finding.*`, `tower.agent.send({...})`, `tower.inbox.*` and operational reads. Submit one verdict:

```js
inspect(await tower.review.submit({
  missionId: "M1",
  status: "clean",              // or "p1-Nitems" / "p2-Nitems"
  merge: "merge",               // or "fix-then-merge" / "hold"
  findings: [],                 // structured [{ severity, file?, line?, requirement, note? }] when not clean
  checks: ["tests pass", "diff reviewed"],
  decision: "Why the verdict follows from the diff.",
}))
```

`review.submit` accepts optional `request:{ scope, reason, allowMissingScope? }` atomically with the verdict. Non-blocking observations go in `notes` (≤10, each ≤400 chars); the tower later folds them with `tower.mission.foldNotes({ missionId })`. Out-of-scope issues go to the reported-findings ledger: `tower.finding.report({ type, title, summary, details, suggestedFix })`.

## 5. Gate, merge and clean up

```js
inspect(await tower.mission.preflight({ missionId: "M1" })) // read-only gate digest + ordered blocker plan
const job = await tower.mission.merge({ missionId: "M1" })    // { ok:true, detached:true, fields:{jobId} }
const record = await tower.job.get({ jobId: job.fields.jobId }) // or end the turn and let automatic notices wake you
inspect(await tower.repo.teardown({}))                         // eligible merged/abandoned worktrees only
```

Only `verify.run`, `test.run`, `mission.complete` and `mission.merge` default async; pass `async:false` for the synchronous result. Other methods are synchronous and reject `async`. `job.list({ status?, kind?, missionId?, limit?, offset? })` pages bounded summaries; `job.get({ jobId })` returns the bounded record. Business/gate refusals return `{ ok:false, output, fields }`; parameter/schema/ACL/unknown-method errors throw whole-script. `tower.lock.status({})` and `tower.repo.doctor({})` are the tower-only diagnostics; `tower.lock.clearStale({ confirm: "CLEAR_STALE_LOCK" })` / `tower.lock.clearWorkspace({ confirm: "CLEAR_WORKSPACE_LOCK" })` are explicit recovery actions.

## If something fails

- **Merge blocked:** read the blocker codes from `tower.mission.preflight({ missionId })`; `stale-base` means run `tower.mission.rebase({ missionId })` first.
- **Async job failed or refused:** `tower.job.get({ jobId })` shows the settled error; a business refusal on submission returns `ok:false` and creates no job. Post-accept failures never return into the script that already got `detached:true`.
- **Output or timeout interrupted:** the script stops at 64 `tower.*` calls, 60 s default / 120 s max timeout, 12,000 output chars / 500 lines, or oversized `code`; keep scripts small and print only the distilled result.
- **Calling a tower-only method from a worker/reviewer/survey:** whole-script `not-authorized`; forbidden methods are absent from that role's bindings. Unknown or component-disabled method names are `unknown-method`.
- **Agent stuck:** `tower.agent.interrupt({ agentId?, to?, reason? })` is the tower-only lifecycle stop. `tower.agent.send({ to, subject, body, preempt:true })` is tower-only delivery preemption; it never stops the agent or writes roster `interrupted`. `wake:true` resumes a stopped recipient when needed.
- **Missing Host PTC runtime:** upgrade DSH to `0.3.0-rc.2+` with `ctx.ptcRuntime`, restart, then check `tower.repo.doctor({ compact:true })` for the `ptc-runtime` row. Do not delete Tower state as a diagnostic shortcut.

## Optional: per-repository config

Put JSON overrides for `review`/`merge`/`worktrees`/`spawn` in `<git-common-dir>/dsh-tower/config.json`; precedence is defaults < profile < repository < per-call arguments. `mode.*` is profile/session scoped. Every key is documented in [config.generated.md](../reference/config.generated.md) and [config.md](../reference/config.md).

**Model pool and per-spawn choice (ADR 0027).** The profile owns `spawn.models`: alias → `{ provider, model, description?, reasoningEffort?, maxTokens?, fallback?: [alias...] }`, plus `spawn.defaults.{worker,reviewer,survey}` (a defined alias or the reserved `inherit`), `spawn.followMain` (default false) and `spawn.rule`/`spawn.agentCanEditRule`. Omitted worker/survey defaults inherit the parent session; the reviewer default inherits the tower/current model. A repository config may only select `spawn.defaults.{worker,reviewer,survey}`; it cannot define models, rules, followMain or permissions. Pass the optional camelCase `spawnModel` (alias or `inherit`) to `tower.agent.spawn({ missionId, spawnModel })` or `tower.agent.takeover({ ... })` only; no other method or planned mission takes it. Fallback is a direct ordered list per alias, deduplicated and at most four candidates including the primary, never recursive, and advances only when a model/route/pre-start failure occurs before the child starts; a started child is never switched. The final error names every attempt (`model-fallback-exhausted` for multiple attempts). Roster/mission `modelAssignment`/`latestAssignment` and activity record the requested alias, source, the effective child route/reasoningEffort/maxTokens after Host parent merging, attempts and outcome; failed inherit attempts persist as valid inherited failed assignments, and legacy rows read as unknown. When Host subagent model selection is enabled with a non-empty allowed list every pool route must be inside `allowedRoutes()`; an enabled-but-invalid setting (rc.4 throws `INVALID_MODEL_SELECTION_SETTINGS` for empty/malformed/duplicate `allowedModels`) fails closed with `model-selection-invalid` at load/open/spawn and doctor. The `ctx.llm` catalog is advisory and the Host `defaultModel` is never used. Typed Host capability/validation/admission failures such as `UNSUPPORTED_CAPABILITY` keep their own code, never advance fallback and are never rewritten as model-route failures. In-place resume never switches models; an explicitly differing `spawnModel` returns a `modelWarning` receipt and keeps the prior assignment. Doctor's `model-routing` row reports invalid pools, removed 2.x keys (`spawn.workerModel`/`spawn.reviewerModel`/`spawn.surveyModel`, which fail load/save/spawn with an explicit `spawn.models` + `spawn.defaults` migration error), allowed-route violations and invalid Host selection as fail.

**Operating rule.** `spawn.rule { enabled, text, requireApproval }` with `spawn.agentCanEditRule` (default false) is profile-owned: when enabled its text is injected literally into `tower_script` runtime context (bounded, interpolation disabled, next request sees volatile changes). Only the tower may call `tower.rule.set({ text })` when `agentCanEditRule:true`; only `text` is editable, approval is required by default through `userQuestions`, unavailable/blocked approval refuses without writes, persistence goes through Host settings, and Tower records audit activity.

## Optional: findings

`tower.finding.report({ type, title, summary, details, suggestedFix, missionId?, severity?, location? })` files a reported finding; `tower.finding.list({ id?, status?, type?, severity?, missionId?, resolvedBy?, open?, limit?, compact?, full? })` lists/reads; `tower.finding.update({ id, status?, note?, fixCommit?, resolvedBy? })` moves it through `open → triaged → fixed`/`wontfix`. Review findings recorded on a mission's review rounds are read with `tower.mission.findings({ missionId })`.

## Component rows, runtime preconditions and message language

Optional rows are the only capability switches: `tower-batch` owns `batch.status/create/close/abandon`; `tower-leases` owns `lease.status/acquire/release`; `tower-import` owns `import.snapshot/map/status`; `tower-tests` owns `test.run`; `tower-hmr` owns the direct `tower_reload` tool. Turn a row off and those methods disappear from every role's generated bindings (calls become `unknown-method`); `tower_script` and the rest keep working. The mandatory Host plugin, `tower_mode`, health (`repo.doctor`), lock recovery and merge gates are never switches.

Mode entry and `mission.plan` validate presets up front: the worker preset is mandatory; the reviewer preset is required only when `review.mode:required`; `tower-tests` off with `gates.requireTests:true` is refused with an actionable code. `tower.repo.doctor({ compact:true })` lists every disabled row and the exact enable step.

Tool results and errors use stable `[tower:<code>]` prefixes; script bindings reject with an Error carrying `.code` (for example `not-authorized`, `unknown-method`, `invalid-argument`). Messages are written in the user's profile language where localized; codes and JSON field names stay stable English.

## Optional: land through a pull request (ADR 0020)

Branch landing stays the default. PR landing is off until configured; it is never chosen automatically.

1. Add a GitHub remote (`git remote add origin https://github.com/<owner>/<repo>.git` or an SSH URL) and configure `forge.provider:"github"`, `forge.remote:"origin"` plus `landing.mergeMethod` (`merge`/`squash`/`rebase`) and optionally `landing.default:"pr"` in the profile or the repository `dsh-tower/config.json`. **Never put a token in Tower config.** On every call the adapter first tries `resolve('GITHUB_TOKEN')` through the optional Host `credentials` service (`ctx.get('credentials')`); if that service's `resolve` throws, the call fails closed as `unauthenticated` with no fallback. If no non-empty token value is returned (or the service is absent/unreadable), it reads `process.env.GITHUB_TOKEN` from the Host process; if still empty, it uses the `gh` CLI's own authenticated session (`gh auth status`/`gh api`).
2. Plan with `landing:"pr"` (or rely on repo `landing.default:"pr"`). A pure-forge planning refusal throws `forge-unavailable` when the provider, remote, credential/auth, adapter or Tower review gate is missing — no mission is created and branch mode is not substituted. If the plan also has non-forge problems the aggregate error stays `invalid-argument`, with the forge problem row and its class preserved in `details.problems`. Change `landing` only through the tower (workers/surveys get `not-authorized` before preflight), only while a mission is `planned`, `paused` or `blocked` and before any PR/intent exists. PR mode always requires the Tower review gate for build missions even when `review.mode:optional`; artifacts use their head-bound acceptance.
3. In `tower_script`:

```js
const open = await tower.landing.open({ missionId: "M1" })     // pushes branch, finds/creates exactly one PR
inspect(open.fields.pr)                                        // {provider,repo,number,url,headSha,baseRef}
inspect(await tower.landing.status({ missionId: "M1" }))       // pure read: head/checks/stale/origin/intent
const land = await tower.landing.land({ missionId: "M1" })     // shared gate + head-SHA-guarded provider merge (sync)
// or: const handle = await tower.mission.merge({ missionId: "M1" })  // PR mode reuses the durable merge job (default async)
inspect(await tower.landing.sync({ missionId: "M1" }))         // refresh checks/head; reconcile external merge/closed/stale
```

`landing.open`, `landing.sync` and `landing.land` are tower-only synchronous actions; `landing.status` is readable by every role. Blockers use five explicit classes with remedies: `unauthenticated`, `unreachable`, `stale-head` (names accepted and landed SHAs), `protected` (branch protection/required checks) and `method-not-allowed`; `pr-closed` records a PR closed without merge without fabricating a merged mission. A PR merged externally or by a human is reconciled to `merged` with `landingOrigin:"pr-external"` and the provider commit, never double-merged. Squash/rebase do not reshape local history: Tower records the provider landed commit as `mergedCommit`. Details, state fields, events (`tower.mission.pr-opened`/`pr-merged`/`pr-stale`/`pr-closed`), doctor facts and boundaries are in [forge.md](../reference/forge.md).
