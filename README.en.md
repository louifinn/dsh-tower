# dsh-tower

[![CI](https://github.com/louifinn/dsh-tower/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/louifinn/dsh-tower/actions/workflows/test.yml)
[![npm](https://img.shields.io/npm/v/dsh-tower.svg)](https://www.npmjs.com/package/dsh-tower)
[![Listed on dsh-plugin.org](https://dsh-plugin.org/badges/listed.svg)](https://dsh-plugin.org/plugins/louifinn/dsh-tower)
[![Listed on dshfind](https://dshfind.com/api/badge/louifinn/dsh-tower)](https://dshfind.com/en/plugins/louifinn/dsh-tower?ref=badge)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[中文说明](README.md)

**Tower** is a multi-agent orchestration plugin for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH). It turns one agent session into a small engineering team: the session acts as the *control tower*, worker agents do the implementation inside isolated Git worktrees, and changes pass scope/merge gates into the base branch; independent review can be enforced by config.

Tower mode and its mission/review workflow are inspired by the experimental **Tower mode in [Kimi Code](https://www.kimi.com/code)** by Moonshot AI. This is an independent implementation for DSH and is not affiliated with Moonshot AI; see [Acknowledgements](#acknowledgements).

The repository root **is** the DSH bundle: `package.json` declares `dsh.bundle.patch` and `cordis.patch.yml` lives at the root, as the DSH plugin specification expects.

## Features

- **Configurable Tower mode.** `/tower` toggles a session-level stance that narrows the tool surface and injects the Tower protocol. `/tower on|off <instruction>` also forwards your instruction to the model in the same step. By default the model may also enter/leave with `tower_mode({active:true/false})` and a concrete reason; set `mode.allowAgentControl:false` for human-only control.
- **Explicit ownership handoff.** Repository state is bound to the session that initialized it. After the old session is gone, a new session can take over with `/tower takeover <reason>` (a human command, available in every configuration); from Tower mode the model may request the same transfer with `tower_mode({active:"takeover", authorization:"<audit ref>"})`, but only after explicit user approval. The transfer refuses while the previous owner is live, while live roster agents exist, or while a foreign workspace lock is held. It keeps all history and unread messages, writes one `takeover` activity line, and never releases ownership automatically.
- **Missions with real isolation.** Every mission gets its own branch and Git worktree; workers never touch your checkout.
- **Three mission shapes, one registry.** Every mission is a `build`, a `survey` or an `artifact`, and the shape owns its statuses, completion evidence, provisioning, path reach and spawn contract instead of scattering `if (kind === …)` branches. Surveys are read-only: they pin a `readCommit` (by default in a detached sandbox) and complete without commits, a branch or a merge. Artifact missions provision a worktree like a build, declare concrete deliverable paths, and land only on a recorded human acceptance of the committed tip instead of a review. `npm run shape:audit` fails a second vocabulary, a per-kind conditional outside `domain/shapes/`, an evidence read outside `domain/evidence.js`, and a role check combined with a shape check.
- **Review-gated merges.** The review policy is one tri-state control on the plugin page: `off`, `optional` (the default) or `required` (`review.mode` in config). With `required`, a reviewer bound to the current branch tip must submit a `clean` / `merge` verdict before merge; the merge gate re-checks scope, staleness, task completion, review history, and worktree ownership before a `--no-ff` merge. Independent review is optional by default; use `reviewPolicy:"none"` + reason plus `gates.allowReviewExemption:true` for a single mission when the policy is required. Multi-route review is recorded per round: while a non-clean round keeps the mission `active`, a later reviewer may still submit its verdict for the same reviewed tip and it appends to that round. A completed `survey` dependency satisfies the dependency gate (a build dependency still must be merged). Upgrade note: the old boolean review toggle is a one-release alias; the mapping is in [install, upgrade and migration](docs/guide/install-upgrade-migration.md).
- **PR landing through Tower's own forge (3.0.0, ADR 0020).** Branch landing stays the default and forge-by-default is off. Set `forge.provider:"github"` + `forge.remote` (credentials come per call through the Host credential seam or the `gh` CLI's own auth — never config/state/logs) and plan a mission with `landing:"pr"` or repo `landing.default:"pr"`. The tower-only `tower.landing.open/sync/land` methods inside `tower_script` push the branch, find or create exactly one PR idempotently, and merge only through the same Tower review/acceptance gate with the configured `merge`/`squash`/`rebase` method and a head-SHA guard. External or human merges reconcile to `merged` with `landingOrigin:"pr-external"` and are never double-merged; squash/rebase record the provider landed commit; failures are explicit `unauthenticated`/`unreachable`/`stale-head`/`protected`/`method-not-allowed` blockers with remedies. `landing.status` is a pure read; only the existing four methods remain default-async. See [forge.md](docs/reference/forge.md).
- **Durable coordination.** Roster, inbox, findings, reviews, and mission state are persisted under `.git/dsh-tower/`, so a restart does not lose the plan.
- **Automatic cleanup, on by default in the next 3.0 candidate (`3.0.0-rc.4`, #406–#412).** Once the upgraded Host is attached and its first real trigger occurs (a durable state commit or the first successful authorized non-read/non-dry-run Tower operation — never a pure read), a fixed 250 ms per-repository debounced, single-flight round runs independently of the scheduler and any live mission owner. It removes only proven-eligible items: clean merged recorded main worktrees at their recorded merge tip (A), reconciles provably missing merged ones without recreating them (B), discards finished surveys' disposable sandboxes (C), merged missions' inactive disposable roster review checkouts (D), and direct-root leftover shells that are empty or hold only Tower-registered target-matching `node_modules` links (F). For A/B main worktrees, dirty/moved/unprovable/ambiguous items stay; C survey sandboxes and D review checkouts remain disposable even when dirty or detached; E unrecorded registered worktrees are advisory only and never deleted; G/H/I are out of scope. Abandoned A/B/D need explicit `includeAbandoned: true` plus liveness proof (default `false`); C is gated by `includeSandboxes` (`true`), D by `includeReviewCheckouts` (`true`), F by `includeLeftovers` (`true`), and all by master `enabled` (`true`). `state.json` is authoritative; `activity.jsonl` is bounded history; there is no retry queue, backoff or fallback scanner and the cleaner never invokes archive. `await tower.repo.cleanup({})` inside `tower_script` is a read-only preview/report that never cleans or arms; manual `tower.repo.teardown({})` and archive policy are unchanged. **Upgrade warning:** to preserve old checkouts, set `worktrees.autoCleanup.enabled: false` before first attach — see [Automatic cleanup](docs/guide/automatic-cleanup.md).
- **Bounded state growth.** Terminal missions whose worktree is gone move to `.git/dsh-tower/archive/` once `archive.afterDays`/`archive.maxMissions` says so, keeping their tasks, reviews, findings and completion report; mutations then rewrite only active work. `tower.repo.status({includeArchived:true})` lists compact archived summaries, and `tower.repo.doctor()` reports archive size, count and policy.
- **Safe by default.** While Tower mode is active, `create_goal`, `update_goal(resume)`, `todo_write`, the Team task board, and `spawn_teammate` are refused; a paused goal is never resumed automatically.
- **Traceable finding lifecycle.** `tower.finding.report/list/update` manages the reported-findings ledger through `open → triaged → fixed` / `wontfix`; mission review findings are read through `tower.mission.findings`.
- **Repository-level config.** Any repository can override review/merge/worktree/spawn policy in `<git-common-dir>/dsh-tower/config.json`; tool arguments override the repository layer, so no profile edit is needed per repository.
- **Stable error codes.** Tool failures carry a `[tower:<code>]` prefix (for example `mission-not-found`, `preset-missing`, `config-invalid`) so callers can branch deterministically.
- **Role enforcement and control.** Every role gets the same single `tower_script` tool, but only the methods its ACL row allows; the tower can stop a runaway agent with `tower.agent.interrupt`, while `tower.agent.send({preempt:true})` is tower-only and preempts a recipient's running turn without stopping the agent or writing a roster `interrupted` state.
- **Workspace exclusivity and limits.** Optional `mode.workspaceLock` allows one Tower session per repository; `spawn.maxLiveWorkers`, `send.maxPerMinute` and roster stale flags bound concurrency and message bursts.
- **Scripted facade and automatic events (3.0.0).** `tower_script` is the sole model-facing orchestration entry for all five roles (tower, worker, reviewer, survey, survey-sandbox); `tower_mode` and optional `tower_reload` remain the only direct tools. DSH `0.3.0-rc.2+` with `ctx.ptcRuntime` is a hard Host floor, checked at startup and by doctor with no legacy fallback. The isolated VM-backed runtime exposes only generated `tower.*` bindings (strict camelCase, one ACL matrix), enforces 64 calls, 60s default / 120s maximum timeout, 12,000 output characters / 500 lines and 12,000 code characters / 500 lines, and has no Node API, fetch, sleep, poll or subscribe primitive. Reads aggregate in one script; only `verify.run`, `test.run`, `mission.complete` and `mission.merge` default async through the durable job ledger (`async:false` is synchronous); `job.list`/`job.get` read jobs, `inbox.list` is pure, `inbox.ack` acknowledges explicitly, and settlement arrives as automatic notices. Batch, lease, import and test methods appear only while their component row is enabled.
- **Verification and operations.** `tower.verify.run` executes the fixed read-only whitelist in the mission worktree and records receipts; `tower.verify.record` records an outside check run only for the tower, the owning worker or the assigned reviewer. `repo.doctor` is the read-only health contract (including the `ptc-runtime` Host-floor row); `batch.*`, `lease.*`, `import.*` and `test.run` are optional methods.
- **Hot reload.** In a profile with DSH HMR, `/tower reload`, direct `tower_reload` and `npm run dev:hmr` apply linked plugin changes without a restart; `plugin_manager` install/update already applies live.
- **Evidence gate and events.** Workers can record `checks` in `tower.mission.complete` and `gates.requireChecks` can require them; every mutation emits `tower/*` events and refreshes `MISSIONS.md`.

## Screenshots

The screenshots below were captured in an isolated throwaway DSH `0.3.0-rc.2` profile with dsh-tower `2.11.2`.

![DSH Plugins page: the Tower row under installed plugins](assets/screenshots/plugins.png)

![Tower detail page: the v2.11.2 version badge](assets/screenshots/plugin-detail.png)

![Tower review policy and component rows](assets/screenshots/review-policy.png)

## When to use Tower

Tower is a **delivery protocol for changes to a Git repository**, not the default answer for every multi-agent task. It fits when:

- a feature or refactor splits into 2–8 missions with clear scopes that can be reviewed independently;
- ordering matters (migrations, dependencies, branch freshness, scope reservations);
- the repository is sensitive or release-bound, and you need an auditable merge plus test evidence (enable independent review when required);
- work spans context compaction, restarts, or multiple days and must be recoverable from local state;
- "done" means tasks + tests (and optionally an independent review), not just a confident message in chat.

It is a poor fit for one-file or one-line hotfixes, requirements still being discovered, open-ended research, many tiny independent tasks, interactive UI pairing, or cross-repository work. Rule of thumb: **if you would not open a PR for it, Tower is probably too heavy.**

How it differs (full guide: [When to use Tower](docs/guide/scenarios-and-philosophy.md)):

- **Ordinary parallel subagents**: cheap and flexible for read-only exploration or trying approaches; no worktree, review, or merge gate.
- **Agent Teams**: shared task board and peer collaboration for design, research, and cross-cutting decisions; integration is usually human, with no hard Git gate.
- **Ralph loop**: fresh agents retry one objective, good for iterative search/repair; no mission contract or merge review.
- **Workflow orchestration**: scripted high fan-out/pipelines for audits, batch analysis, and verification; no branch isolation or merge gate.
- **Tower**: a few missions + isolated writers + optional independent review + evidence + a merge gate, for "we have decided; land it safely".

Tower mode refuses Team/Workflow/Ralph/ordinary subagent tools and clears plan mode so two orchestration protocols do not drive one session. Compose by phase instead: use Workflow/Team to analyze and decide, then Tower to execute the repository change.

## Requirements

- DeepSeek Harness **`0.3.0-rc.2` or newer** — the hard 3.0.0 Host floor. The Host must compose `ctx.ptcRuntime` (the installed verified build is `0.3.0-rc.4`; see [COMPATIBILITY.md](COMPATIBILITY.md)). Startup fails with `host-unsupported` and doctor reports a failing `ptc-runtime` row with a remedy when the service is missing or unsupported; there is no fallback to old Tower tools.
- On `0.3.x` hosts the second `{ when }` argument is ignored, so exposure moves to one per-agent
  `tools.restrict({ deny })` mask (ADR 0016), capability-detected and fail-open; every declared role (tower, worker, reviewer, survey, survey-sandbox) exposes the same single `tower_script` tool, while the host tower session also gets direct `tower_mode` (always) and `tower_reload` (only while `tower-hmr` is on)
- Node.js 24.9 or newer
- Git (worktrees are created locally; no network access is required)

`scripts/support.json` is the single published support floor. `npm run support:check` fails when the
package engines, the mount-smoke host pin, the live CI matrix or the newest COMPATIBILITY row disagrees
with it.

## Install

Install the published package into a DSH profile:

```bash
dsh plugin --profile web add dsh-tower
```

Inside DSH you can use the plugin manager with the same target:

```text
plugin_manager({ action: "install_bundle", target: "dsh-tower" })
```

For development, install from GitHub or link a local checkout:

```bash
dsh plugin --profile web add github:louifinn/dsh-tower
dsh plugin --profile <profile> add <absolute path to this repository>
```

The Host plugin is loaded when the DSH process starts, so **restart DSH after installing or updating**. To uninstall, quit DSH and remove the package with the DSH CLI: `dsh plugin --profile <profile> remove dsh-tower`. The command removes the `dsh-tower` dependency, `node_modules/dsh-tower` and the `dsh.profile.bundles` selection; start DSH again afterwards. This route was exercised with `dsh-tower` 2.11.3 on the DSH 0.3.0-rc.2 CLI shipped with Desktop (see [Uninstall](docs/guide/install-upgrade-migration.md#uninstall)). Do not use `plugin_manager`'s `remove_bundle` while the plugin is loaded: it reads the live loader and refuses with `bundle-in-use` (see #304).

Since 3.0.0 (#276) the Tower Web UI is merged into the main `dsh-tower` package as one root Client entry (`client.js` plus its internal `client.*.js` chunks); there is **no separate `dsh-tower-ui` install**. Installing or enabling `dsh-tower` ships both the Host and the Web UI. The `ui.enabled` config key defaults to `true` and disables every Tower UI surface at once (tool cards, composer dock, mode-aware denied rows, mode chip, overlay status strip, native session-panel Tower section and its UI dictionary) while config validation and the plugin-page review-policy form keep working; it is profile-only and a repository config cannot set it. If an old profile still lists a separate `dsh-tower-ui`/`tower-ui` row, during the 3.0.x compatibility window the root entry skips its duplicate UI registration and doctor's `legacy-ui-bundle` check warns; remove the legacy package/row from that profile (for example `pnpm remove dsh-tower-ui`, or `dsh plugin --profile <profile> remove dsh-tower-ui`) and reload the profile. The compatibility window ends before 3.1.0. See [install, upgrade and migration](docs/guide/install-upgrade-migration.md) for the migration commands.

> **Upgrade warning — automatic cleanup is on by default in the next 3.0 pre-release candidate (`3.0.0-rc.4`, #408–#412; the next supporting candidate, not yet published or a stable release).** Once the upgraded build is started and its Host plugin is attached to a repository, the first real cleanup trigger (a durable state commit or first successful authorized non-read/non-dry-run Tower operation — never a pure read) can immediately reclaim **pre-existing** eligible records under the same rules as new work, with **no grace period, migration marker or existing-stamp requirement**: clean merged recorded main worktrees at their recorded merge tip, provably missing merged records, finished surveys' disposable sandboxes, merged missions' inactive disposable roster review checkouts, and direct-root empty or registered-link-only leftover shells. For A/B main worktrees, dirty, moved-HEAD, evidence-missing and ambiguous items stay; finished survey sandboxes remain in scope under `includeSandboxes: true`, dirty or detached review checkouts remain disposable, and abandoned A/B/D are kept under the default `includeAbandoned: false`; E orphans are advisory only and G/H/I are outside automatic scope. To preserve old checkouts, set **`worktrees.autoCleanup.enabled: false`** in profile config and/or repository config (`<git-common-dir>/dsh-tower/config.json`) **before starting and attaching** that build; only one category can be stopped with `includeSandboxes: false` (C), `includeReviewCheckouts: false` (D) or `includeLeftovers: false` (F). Already-deleted clean checkouts cannot be recovered by the cleaner. Turning automatic cleanup off does not disable explicit manual `tower.repo.teardown({})`, merges, state commits or the scheduler, and the cleaner never invokes archive. Use the read-only `await tower.repo.cleanup({})` report inside `tower_script` to inspect effective settings, state-only inventory, planned keeps/removals and recent actual events; it never cleans, writes, locks or arms cleanup. See [Automatic cleanup](docs/guide/automatic-cleanup.md) and the [3.0 upgrade guidance](docs/guide/install-upgrade-migration.md).

### Known conflicts

Do not install `dsh-plugins-tower` (third-party) alongside this package. Its loader row also uses
`name: dsh-tower`, so it resolves to this package: this package may load twice or the other package
never runs. The `doctor` (through `tower.repo.doctor()` / `tower_script`) reports this as `loader-conflicts`; uninstall the conflicting package and
restart DSH.

## Quick start

Start the session in `D:\work\repo`: since 3.0.0 the session cwd is the only repository identity and there is no `repoRoot` argument (a call carrying it is refused).

```text
/tower on

// tower_script({ code: `...` }) is the one model-facing tool. Every method is async and takes one camelCase object.
inspect(await tower.repo.init({}))                    // records the base (current branch by default)
inspect(await tower.mission.plan({ missions: [{ title: "Feature A", scope: ["src/a/**"], tasks: ["implement", "commit"], kind: "build" }] }))
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
// the worker implements and commits in its worktree, calls tower.mission.complete; its final report returns here
// Optional: set review.mode:required first if you need mandatory independent review
inspect(await tower.agent.spawn({ missionId: "M1", role: "reviewer" }))
// the reviewer inspects read-only and calls tower.review.submit({ missionId: "M1", status: "clean", merge: "merge", ... })
inspect(await tower.mission.preflight({ missionId: "M1" })) // review optional by default (review.mode:optional); with review.mode:required expect no-review before review and ok:true after
const job = await tower.mission.merge({ missionId: "M1" })   // default async: { ok: true, detached: true, fields: { jobId } }
const settled = await tower.job.get({ jobId: job.fields.jobId }) // or simply end the turn and let automatic notices wake you
inspect(await tower.repo.teardown({}))

/tower off
```

A small change usually takes one worker mission; add one reviewer round when independent review is required. A full copy-paste example is in [docs/examples/first-mission.md](docs/examples/first-mission.md); the generated method reference is [docs/reference/tower-script.generated.md](docs/reference/tower-script.generated.md), with the curated guide in [docs/reference/tools.md](docs/reference/tools.md).

## Commands

| Input | Behavior |
|---|---|
| `/tower` | Enter Tower mode (stays on if already on) |
| `/tower on` | Enter or stay |
| `/tower on <instruction>` | Enter/stay **and** forward `<instruction>` as the next user message |
| `/tower off` | Leave Tower mode |
| `/tower off <instruction>` | Leave **and** forward `<instruction>` |
| `/tower ack` | Record human acknowledgement for `mode.requireHumanAckOnFirstEntry` |
| `/tasks`, `/tower tasks` | Read-only live-roster panel (no model turn, no writes); use `/tower tasks` when the host owns the `/tasks` name |
| `/tower <instruction>` | Ensure on, then forward `<instruction>` |

Image and file attachments are forwarded together with the instruction as one complete `UserMessage`.

## Component model

The bundle ships a **mandatory host anchor plus individually switchable optional
rows** (#121): `cordis.patch.yml` inserts a top-level `tower` group that mounts
the Host plugin and the mandatory `preset-tower-worker`, then the optional
components `tower-skills`, `tower-batch`, `tower-import`, `tower-leases`,
`tower-tests`, `tower-hmr` (shipped off) and `preset-tower-reviewer`. Turn a row
off from the Plugins page and exactly that capability goes away: its `batch.*`,
`lease.*`, `import.*` or `test.run` methods disappear from the generated
`tower.*` bindings, while `tower_script` and the rest keep working.

Mode entry and `mission.plan` validate the required presets before work starts. The
worker preset is mandatory; the reviewer preset is required only when
`review.mode` is `required`, so the reviewer row may be off while the policy is
`off` or `optional` and is locked with an explanatory `preset-missing` error when
the policy is `required`. `tower-tests` off with `gates.requireTests:true` is
refused the same way. Health (`repo.doctor`), lock recovery (`lock.*`) and merge
gates are not components and have no config key: they are registered for every
configuration (#122).

[Principle 11](PRINCIPLES.md) and
[ADR 0005](docs/adr/0005-component-surface.md) say a component may exist only for
a capability whose off state leaves the rest intact; the host, health, recovery
and merge-gate capabilities are never switches. The review policy is the one
tri-state configuration control (off/optional/required), not a row. The per-key
answer is the generated [component surface](docs/reference/component-surface.md),
enforced by `npm run docs:check:components`.

## Configuration

```yaml
- id: tower-host
  name: 'dsh-tower'
  config:
    section: 'Optional legacy alias replacing the Tower-mode prompt text'
    allowAgentControl: true   # legacy alias for mode.allowAgentControl
    mode:
      allowAgentControl: true
      autoPauseGoal: true
      # denyTools defaults to every tool the foreign orchestration owners
      # register (Agent Teams, goal, todo, ralph, subagent, workflow); an
      # explicit list replaces that default and a repository may only widen it
    review:
      mode: optional            # one tri-state control: off, optional (default) or required
      maxRoundsPerReviewer: 5
    merge:
      timeoutMs: 900000
    worktrees:
      root: ''                 # empty = <checkout parent>/.dsh-tower-worktrees/<hash>
    spawn:
      workerPreset: tower-worker
      reviewerPreset: tower-reviewer
      maxDepth: 1
```

- `mode.allowAgentControl` defaults to `true` in code; the bundled `cordis.patch.yml` also sets it explicitly to `true` so the model may enter/leave when the user intent or task state warrants it, always stating a reason. Set it to `false` for human-only control. The bundled patch also enables `mode.workspaceLock` (single-active tower) and `init.autoGitInit` (which only lets the Host ask the human through `userQuestions` and then run `git init` plus one empty initial commit at a non-Git session cwd after explicit approval), pins `send.interruptDefault` to `false`, so a plain `agent.send` never preempts a running recipient; pass `preempt:true` (tower only) to make the message take effect, which never stops the agent or writes a roster `interrupted` state — and sets `spawn.staleMs` to 30s. `wake:true` wakes a stopped subagent to deliver the message when the user explicitly asks for it; an unresumable target returns `agent-not-resumable`.
- `/tower base <branch>` records a session-level init base preference; `/tower on` clears an active plan mode (`mode.planModePolicy:"refuse"` instead refuses entry), keeping plan and Tower mutually exclusive; Tower and a Ralph loop are also mutually exclusive per repository (`mode.ralphPolicy`, see [ADR 0010](docs/adr/0010-tower-ralph-mutual-exclusion.md)).
- Repository-level config: put the same JSON shape in `<git-common-dir>/dsh-tower/config.json` (usually `.git/dsh-tower/config.json`) to override `review`/`merge`/`worktrees`/`spawn`. Precedence is code defaults < profile config < repository config < tool arguments. `mode.*` is session-scoped and only the profile layer controls it. For model routing a repository may only select `spawn.defaults.{worker,reviewer,survey}` (a profile-defined `spawn.models` alias or `inherit`); `spawn.models`, `followMain`, `rule` and `agentCanEditRule` are profile-owned and a repository setting them is rejected with `config-invalid`.
- Every key and default is in [docs/reference/config.md](docs/reference/config.md); unknown keys are rejected (top-level and inside a group) so typos cannot silently disable security-relevant settings. The three review modes, where the plugin-page control lives, and the one-release alias migration are in [install, upgrade and migration](docs/guide/install-upgrade-migration.md). Tool error codes are in [docs/reference/errors.md](docs/reference/errors.md).

## Tools (3: 2 core + 1 optional)

up to 3 tools: 2 core + 1 optional. The default profile registers 2 of them; the optional `tower-hmr` row ships off and adds the direct `tower_reload` tool. All heavy orchestration is inside the single `tower_script` schema.

The 3.0.0 model-facing surface is **one** `tower_script` tool for all five roles — tower, worker, reviewer, survey and survey-sandbox — plus direct tower-only `tower_mode` and optional `tower_reload` (registered only while `tower-hmr` is on). There are no legacy `tower_*` tool aliases and no `tower_wait`. Generated SDK bindings live inside the script: `tower.<resource>.<verb>({ ...camelCase })` over the namespaces `repo`, `mission`, `agent`, `inbox`, `review`, `finding`, `verify`, `test`, `job`, `lock`, `rule`, `landing` and, while enabled, `batch`, `lease`, `import`.

- **Input and budgets.** `tower_script({ code, timeoutMs? })` is strict; there is no `repoRoot` or other repository selector. Default timeout 60 s, maximum 120 s; at most 64 `tower.*` calls; output at most 12,000 characters and 500 lines; `code` at most 12,000 characters and 500 lines. Over-limit execution is interrupted. Write top-level `await` and `return` or `inspect(...)`; the payloads stay inside the VM and only printed output reaches the model.
- **Isolation.** Tower's VM-backed PTC provider exposes only generated `tower.*` bindings — no Node API, `process`, `require`, `fetch`, filesystem or dynamic import — and no sleep, poll, wait or subscribe helper. ECMAScript, timers, `console`, `inspect` and `Image` follow Host PTC. ADR 0026 is explicit that this is not a security boundary; OS policy still comes from the Host. The Hard Host floor is DSH `0.3.0-rc.2+` with `ctx.ptcRuntime`; startup throws `host-unsupported` and doctor shows `ptc-runtime: fail` with a remedy when absent, never falling back.
- **One ACL matrix.** Each role's `tower.*` proxies and bindings expose only its allowed methods; forbidden or unknown calls fail with stable `not-authorized` / `unknown-method` before a handler. Operational reads are open to every role: `repo.status/gate/doctor/cleanup`, `mission.list/get/diff/preflight/findings`, `agent.roster/get/transcript`, `inbox.list`, `finding.list`. `job.list/job.get` are tower or the job owner; `lock.status`, `batch.status`, `lease.status` and `import.status` are tower-only. Workers get own-mission `mission.update/requestWiden/complete`, `verify.run`, finding writes, `agent.send` and `inbox.ack`; landing edits within `mission.update` are tower-only, so a worker or survey role gets `not-authorized` before any preflight or write. Reviewers get `verify.run`, `review.submit`, finding writes, `agent.send` and `inbox.ack`; survey and survey-sandbox are independent roles with identical initial permissions (own-mission `mission.update/requestWiden/complete`, finding writes, `inbox.ack`, no landing edits). `verify.record` is tower + owning worker + assigned reviewer with ownership/assignment checks. `tower` may call every method subject to ownership/state checks, and only the tower may pass `agent.send` `preempt:true`. Admin/global methods are tower-only.
- **Model routing and rule editing (ADR 0027, #359).** The profile owns a named pool `spawn.models` (`alias → {provider, model, description?, reasoningEffort?, maxTokens?, fallback?}`), per-role defaults `spawn.defaults.{worker,reviewer,survey}` (a pool alias or the reserved `inherit`), `spawn.followMain`, `spawn.rule {enabled,text,requireApproval}` and `spawn.agentCanEditRule` (default false). A repository config may only select `spawn.defaults.{worker,reviewer,survey}`; it cannot define models, rules, followMain or permissions. `agent.spawn` and `agent.takeover` accept the optional strict `spawnModel` alias (or `inherit`); no other method or planned mission item binds a model. Fallback is a direct ordered per-alias list only, deduplicated, bounded to four candidates including the primary, never recursive, and triggered only by spawn-time model resolution/route/pre-start failures; argument/ACL/domain failures never trigger it and a started child is never switched. Every spawn records requested alias, source (`default`/`override`/`fallback`), the effective child provider/model/reasoningEffort/maxTokens after the Host's parent-option merge (inherited parent maxTokens, same-route parent effort, explicit alias overrides), every attempt and failure code, and outcome on the roster row, the mission `latestAssignment`, and bounded activity; failed inherit attempts persist as valid `inherited:true` failed assignments, warm in-place resume keeps its prior assignment and adds a `modelWarning` when an explicit differing `spawnModel` is not applied, and old rows read as `{known:false,status:"unknown"}`. Host `subagentModelSelection.allowedRoutes()` is enforced at config load, repository open, doctor and spawn; a present service whose enabled selection is invalid or unreadable fails closed with `model-selection-invalid` and a doctor fail instead of becoming unrestricted, while only a valid disabled setting or genuinely absent service is unrestricted. Fallback classification is positive against installed Host codes: typed non-route capability/validation/admission/continuation/argument failures keep their own code end to end and never retry another alias. `ctx.llm` catalog membership is advisory and spawn is authoritative; the Host `defaultModel` is never used. Current aliases, descriptions, reasoning efforts and enabled literal rule text are injected as bounded volatile `tower_script` runtime context outside the stable method schema, with interpolation disabled; the heading mentions the reserved `inherit` choice only when `spawn.followMain` is true. `rule.set` stays tower-only and text-only, is gated by `spawn.agentCanEditRule`, collects human approval through `userQuestions` when `requireApproval` is true, persists only through Host settings (`spawn.rule.text` volatile), refuses with no write when approval is unavailable/policy-blocked/declined, and appends structured Tower audit activity. Doctor adds a `model-routing` row; the removed `spawn.workerModel`/`reviewerModel`/`surveyModel` keys fail load/save/spawn with an explicit migration error naming `spawn.models` + `spawn.defaults`.
- **Return contract and async.** Reads return structured objects; actions return `{ ok, output, fields, detached? }`. Operational/business refusals are `ok:false` values without throwing; parameter, schema, ACL, unknown-method and read failures throw whole-script. Only `verify.run`, `test.run`, `mission.complete` and `mission.merge` default async through the durable job layer; their accepted handle is `{ ok: true, detached: true, fields: { jobId } }`, `async:false` gives the synchronous result, and details are read with `job.list`/`job.get`. Pre-accept errors create no job; business refusals on the async path create no job; post-accept failures settle on the job and its automatic notice. Every other method is synchronous. There is no generic pending API; `mission.accept`, `rule.set`, `repo.init` when #275 authorization is needed, and direct `tower_mode` takeover are explicit synchronous human gates (missing/refused approval returns `approval-unavailable`/`approval-declined`). `inbox.list` is pure and `inbox.ack` explicitly acknowledges; unread mail still blocks completion.
- **Complete generated reference.** Every method, access class, role list, ownership rule, async/human-gate flag and strict camelCase input is generated from the ACL matrix into [docs/reference/tower-script.generated.md](docs/reference/tower-script.generated.md). The curated mapping from the former 2.16 tools is in [docs/reference/tools.md](docs/reference/tools.md), with upgrade notes in [install, upgrade and migration](docs/guide/install-upgrade-migration.md). All three extension slots (scheduler, plan review and forge) are implemented: M326 shipped the scheduler and plan-review methods, and M327 shipped Tower-owned GitHub forge landing (#266, ADR 0020) through `landing.status/open/sync/land` and PR-mode `mission.merge` (tower-only actions stay synchronous; there is no dedicated forge tool). Branch landing remains the default and forge-by-default is off (`forge.provider: "none"`); legacy `mission.land`/`mission.forgeStatus` remain reserved and unknown. Full details are in the [forge reference](docs/reference/forge.md).

<!-- tower-surface-sync:start readme-en-role-phase -->
**Role × phase exposure (#164).** What a session sees is a step-time projection of the role contract and the host phase. A tower session with mode off advertises only `tower_mode` (846 B); mode on with no state file adds `tower_script` (1,564 B); once state exists it advertises the default host-admitted set — 2 tools, 1,564 B (`tower_mode` + `tower_script`; the 3.0 facade has no per-role direct-tool subtraction). The 3-tool / 1,874 B figure is the all-on build surface, which adds the optional direct `tower_reload` from the shipped-off `tower-hmr` row; it is not a session baseline. Spawned role presets are exempt from the ladder and keep their explicit allow-lists (worker 1 tower tool, reviewer 1, survey/survey-sandbox 1 each). The admitted set is resolved once per model step, so a hidden tool resolves exactly like a missing one (`UNKNOWN_TOOL`); the gate fails open and only subtracts. Per-profile byte baselines and the gate rules are in [surface budget](docs/reference/surface-budget.md), and the design record is [ADR 0009](docs/adr/0009-role-phase-exposure.md).
<!-- tower-surface-sync:end readme-en-role-phase -->

## Safety and guardrails

- **No merge without a green gate.** The read-only `tower.mission.preflight({ missionId })` reports stable blocker codes; `tower.mission.merge` refuses when any blocker remains.
- **Review is bound to a commit when required.** With `review.mode:required`, a moved tip reports `tip-moved` and requires a fresh review; reviewers use a read-only preset, and a branch change during review is rejected. `off` is a documented mode that disables `review.submit`; `optional` records reviews but never blocks a merge.
- **Scope enforcement.** A mission may only change files matched by its declared scope globs; `out-of-scope` blocks the merge.
- **Worktree ownership.** Dirty worktrees, a running worker, or a branch owned by a closed mission block teardown/merge.
- **Goal isolation.** Entering Tower mode pauses the active goal and records it; leaving does not resume it. Use `/tower off` and resume the goal yourself.

Surface counts (live, checked by `npm run docs:check`): 3 tools, 60 tool error codes, 28 process-local events, 83 config keys, 48 stable blocker/failure codes, 12 visible components. The default tower profile registers 2 of those tools (`tower_script` and `tower_mode`); the optional `tower-hmr` row adds `tower_reload`.

Five subsystem rows ship off; `tower.repo.doctor()` lists each one as disabled plus how to enable it, and the same table lives in [docs/reference/tools.md](docs/reference/tools.md) under “Default-off subsystems”:

| Component row | Method(s) / tool | Enable |
|---|---|---|
| `tower-batch` | `batch.status/create/close/abandon` | remove `disabled: true` from the row in `cordis.patch.yml` and restart DSH |
| `tower-import` | `import.snapshot/map/status` | same |
| `tower-leases` | `lease.status/acquire/release` | same |
| `tower-tests` | `test.run` | same |
| `tower-hmr` | direct `tower_reload` | same |

Stable blocker/failure codes (including gate guards, `no-check-evidence`, `worker-stale`, test gates, and merge/rebase operation failures) — the complete list with triggers and fixes is in [docs/reference/blockers.md](docs/reference/blockers.md). Tool-level error codes are in [docs/reference/errors.md](docs/reference/errors.md); events are in [docs/reference/events.md](docs/reference/events.md).

## Data and external services

- **Local-first, with optional PR landing.** Tower runs locally inside the DSH process: there is no Tower-operated server and no telemetry, and branch landing makes no network requests. The only Tower-originated network path is the optional PR landing you configure (`forge.provider:"github"`): it pushes to your configured git remote and calls GitHub through the Host credential seam or `gh` CLI auth. Tower ships no API keys and stores no tokens; model credentials belong to the DSH host. The experimental raw forge plugin is reported by doctor and never silently disabled.
- **Where it reads and writes.** Tower reads and writes the repository's `<git-common-dir>/dsh-tower/` state (missions, roster, reviews, findings, inbox, archive and repository config), Git worktrees under the configured worktree root (`worktrees.root`), and the per-session Tower mode state in `$DSH_HOME/tower-mode/modes.json`.
- **Outbound access.** Model calls and web access are performed by the DSH host. Only when you enable optional PR landing does Tower's own GitHub adapter push to the configured git remote and call GitHub via REST or `gh api` with credentials resolved per call. Installing the npm package downloads its dependencies from npm.

## How it works

A mission moves through `planned → active → completed → merged` (or `blocked` / `paused` / `abandoned`). State lives in `<git-common-dir>/dsh-tower/`:

| Path | Contents |
|---|---|
| `.git/dsh-tower/state.json` | missions, roster, reviews, findings, inbox |
| `.git/dsh-tower/activity.jsonl` | append-only activity log |
| `<checkout parent>/.dsh-tower-worktrees/<hash>/<missionId>` | per-mission worktree |
| `$DSH_HOME/tower-mode/modes.json` | Tower mode state per agent/session |

Workers use the bundled `tower-worker` preset (writable worktree surface); reviewers use the separate read-only `tower-reviewer` preset and can only inspect (`tower.mission.diff`) and submit review verdicts with `tower.review.submit` inside `tower_script` (the generated reviewer bindings expose no mission update, merge or spawn method). The reviewer records the branch tip at spawn; if the branch moves, the review is rejected. Neither preset can merge or spawn.

## Project layout

| Path | Contents |
|---|---|
| `package.json`, `cordis.patch.yml` | bundle manifest and loader patch (a mandatory `tower` host group plus the optional capability rows) |
| `index.js`, `host/`, `adapters/`, `app/`, `domain/`, `ports/`, `tools/`, `worker.js`, `reviewer.js` | Host entry; `domain/` pure core; `ports/` contracts; `adapters/` the only I/O; `app/` use cases; `host/` composition root and session glue; `tools/` one handler per tool; worker and reviewer preset policies |
| `skills.js`, `skills/` | bundled agent skills (worker protocol, review checklist, recovery playbook) |
| `docs/` | guides, reference, architecture, operations, FAQ and examples |
| `locale/`, `icon.svg` | localization and icon |
| `tests/` | pure-function, protocol end-to-end, and plugin-level tests; optional isolated Web-runtime scripts |
| `client.js`, `client.*.js` | single root `dsh-tower` Web Client entry and its internal UI chunks (tool cards, persistent Tower-mode chip, mode-aware denied rows, dock summary, transient overlay strip, native session-panel Tower section); gated together by `ui.enabled` (default `true`), with no separate package/bundle row; `ui-bundle/README.md` remains the maintainer architecture record |
| `.github/workflows/test.yml` | CI running the offline suite on Node 22/24 (Ubuntu) and Node 22 (Windows), the release and coverage checks, and the Node 24 mount smoke and seeded fixtures (the pinned host requires Node >=24.9) |

## Development and testing

```bash
npm test        # node --test tests/*.test.mjs
```

Hot-reload development: `npm run dev:hmr` adds this checkout to the current profile's HMR watch roots
(one DSH restart); afterwards `/tower reload` or the automatic watcher applies `host/`, `adapters/`, `app/` and `domain/` edits. See
[docs/guide/hot-reload.md](docs/guide/hot-reload.md).

The offline suite needs no DSH process and creates throwaway Git repositories in the OS temp directory. `tests/README.md` documents the isolated Web-runtime checks, model-driven acceptance, and the session-diagnostic scripts used while hardening the plugin.

## What CI proves

Every push and PR runs the same set of jobs; each job backs one checkable claim instead of a README promise.

| Job | Claim | Evidence |
|---|---|---|
| `test (24.9)`, `test (25)` (Ubuntu) | the canonical supported-runtime legs: one `npm run check` per leg — the offline suite, documentation consistency, generated references, the published file list, architecture, types, the support manifest, the workflow contract, and domain purity all hold | `npm run check` |
| `test (24.9, windows)` (`windows-latest`, required) | the same canonical `npm run check` on a real Windows filesystem, so path casing, the `pwsh` shell, and the rename/unlink retries are measured instead of assumed | `npm run check` |
| `test (24.9)`'s `Coverage (Node 24.9)` step | coverage is actually measured in CI (reported only: no threshold, no badge) | `npm run test:coverage` |
| `test (24.9)`'s `Release check` step (Node 24.9) | a tag is a claim: the tag is an annotated tag object, its commit is in HEAD's history, the tree is clean, the version moved past the previous version tag, the changelog carries a section for that version, and the support manifest agrees | `npm run release:check` |
| `publish`'s `prepublishOnly` hook (local, run automatically by `npm publish`) | the same release claim before publishing, plus the support manifest, generated references and the published file list; read-only, offline, no tree writes | `npm run release:prepublish` |
| `mount` (Node 24.9) | the packed tarball, added through the plugin CLI to a throwaway profile, mounts in the real loader and registers the surface the bundle claims | `npm run smoke:mount` |
| `mount-fixtures` (Node 24.9, not required) | the mount smoke still goes red for the right seeded reasons (a renamed tool id, a removed skills section), with one cached host install shared by all runs | `node scripts/mount-smoke/fixtures.mjs --host-dir <cached host>` |
| `live (<pinned host build>)` (nightly/manual, not required) | the browser live suite still drives a real Web runtime on the pinned host-version matrix; push/PR runs only the browserless environment and resolution check | nightly runs `node tests/live/run.cjs --script nightly`; push runs `node tests/live/run.cjs --check` |

The three canonical legs pin each leg's context string through `matrix.label`: `test (24.9)`,
`test (25)` and `test (24.9, windows)`, and they keep their exact names; adding an `os` matrix key
without an explicit label would rename them to `test (24.9, ubuntu-latest)`, and protected `main`
would wait for a context that never reports. Under `strict` branch protection, `main` requires four
contexts: `mount`, `test (24.9)`, `test (25)` and `test (24.9, windows)`. The two-step cutover is
complete: the three legacy `test (22)`-style contexts are gone and the frozen legacy job is deleted.
The Windows leg runs the full `npm run check` (no browser, no live suite, no release/coverage) in
parallel with the Ubuntu legs, so it does not extend the critical path. The cutover, its verification
command and its rollback are documented in [docs/operations/ci.md](docs/operations/ci.md).

The live suite downloads a browser and boots a real host, so it is out of push/PR: it runs on a nightly `schedule` (also `workflow_dispatch`) on a pinned host-version matrix, and its first output line prints the resolved `DSH_HOME` and host version. Push keeps only `--check` (environment + Playwright resolution, no browser). Playwright is pinned by `tests/live/package-lock.json`; the root `npm ci` downloads no browsers.

`tests/platform.test.mjs` injects `platform`/`rename`/`unlink` so both the win32 and POSIX branches are asserted on any OS; the only case that needs a real Windows filesystem (renaming over an open destination) is counted as `# SKIP` on Linux (`tests 11`, `skipped 1`), never silently absent. There is no macOS runner: macOS follows the same POSIX branch as Linux, which is a #86 non-goal.

`mount` asserts the throwaway profile's **loaded surface**, never the text of `cordis.patch.yml`: the shipped default profile loads exactly 2 direct tower tools — `tower_script` (the sole orchestration facade) and direct `tower_mode`. Optional direct `tower_reload` belongs to the `tower-hmr` row and ships off, so the all-rows-on build surface is 3 tools; legacy `tools/*.js` modules are internal facade handlers and are never loaded as tools. The smoke also asserts the 3 bundled skills, the four bundled presets (`tower-worker`, `tower-reviewer`, `tower-survey`, `tower-survey-sandbox`) and their distinct labels, the `/tower` command, one top-level `tower` host group, and the optional top-level rows (`tower-hmr` ships off). It calls no model and opens no browser. Measured on the maintainer's Windows machine: about 100 seconds on a cold host (install included) and about 85 seconds with a cached host; the CI step allows 3 minutes (`timeout-minutes: 3`) inside the 5-minute `mount` job. A red run prints the resolved profile path, the host build, the loaded counts, and every unmet claim.

The host build is pinned in `scripts/mount-smoke/host.json`; `scripts/support.json` records the published floor, and `npm run support:check` keeps the package engines, the host pin, the live matrix and the newest `COMPATIBILITY.md` row in agreement, while a unit test keeps that row equal to the pin, so a release never retypes it. `npm run smoke:fixtures` proves the smoke still fails for the right seeded reasons (a renamed tool id, a removed skills section). CI runs it as the non-required `mount-fixtures` job, where the control and both seeds share one cached host install through `--host-dir` (about 2 minutes warm here).

## Documentation

- [docs/README.md](docs/README.md) — documentation index (new user / operator / maintainer paths)
- [Chinese docs](docs/zh/README.md) · [Quick start](docs/guide/quickstart.md) · [When to use Tower](docs/guide/scenarios-and-philosophy.md) · [Install, upgrade and migration](docs/guide/install-upgrade-migration.md)
- [Tools reference](docs/reference/tools.md) · [Config reference](docs/reference/config.md) · [Blockers and failure codes](docs/reference/blockers.md) · [Error codes](docs/reference/errors.md) · [Events](docs/reference/events.md) · [Testing](docs/reference/testing.md) · [Batches/leases/legacy](docs/reference/operations.md) · [Doctor](docs/reference/doctor.md) · [Hot reload](docs/guide/hot-reload.md)
- [DSH Go native surfaces (read-only)](docs/reference/dsh-go.md) — manifest, optional `dshGo` bridge and read-only strip/overview panel (live DSH Go rendering pending)
- [Architecture and state machine](docs/architecture/overview.md) · [Operations runbook](docs/operations/runbook.md) · [Security model](docs/operations/security.md)
- [FAQ](docs/faq.md) · [Examples](docs/examples/first-mission.md)

## Troubleshooting

- **The plugin does not appear after install/update.** Host plugins load at DSH startup; restart DSH. Confirm the entry point targets this repository root (the folder with `package.json` and `cordis.patch.yml`), not a subdirectory.
- **`tower_mode` writes are unavailable.** The config sets `allowAgentControl:false`; set it back to `true` and restart (reads still work).
- **Merge is blocked.** Run `tower.mission.preflight({ missionId })` (inside `tower_script`) and read the blocker codes above; `stale-base` means run `tower.mission.rebase` first.
- **A mission branch is stale after base moved.** `tower.mission.rebase` rebases inside the worktree; a clean conflict-free rebase waives re-review for the previous verdict.
- **A merge commit exists but `tower.mission.merge` reported a failure.** Re-run `tower.mission.merge`: it detects the landed merge commit (or a branch already contained in the base) and records it as reconciled instead of merging twice.
- **The repository runs a slow `pre-merge-commit` hook.** The merge timeout defaults to 15 minutes and can be raised per call with `tower.mission.merge({ missionId, timeoutMs: 900000, async:false })`; hook output is buffered up to 64 MB. A hook failure returns `merge-hook-failed` (with `timeout: true` when it timed out) and leaves the repository clean for a retry.

## Contributing

Issues and pull requests are welcome. Please run `npm test` before opening a PR; see [CONTRIBUTING.md](CONTRIBUTING.md) for details. Security reports: please avoid opening a public issue with exploit details; open a minimal issue asking for a private channel.

## Acknowledgements

- **Kimi Code (Moonshot AI)** — the Tower mode concept, including an explicit session-level mode switch, an isolated Git worktree per mission, and the review-gated merge protocol, is inspired by the experimental Tower mode in [Kimi Code](https://www.kimi.com/code) ([source](https://github.com/MoonshotAI/kimi-code)). This project re-implements those ideas on top of DeepSeek Harness services; it contains no Kimi Code source code and is not affiliated with or endorsed by Moonshot AI.
- **DeepSeek Harness** — for the plugin, tool, session, and subagent APIs this project is built on.

## License

MIT © Loui Finn

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
