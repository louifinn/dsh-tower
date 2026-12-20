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
- **Durable coordination.** Roster, inbox, findings, reviews, and mission state are persisted under `.git/dsh-tower/`, so a restart does not lose the plan.
- **Bounded state growth.** Terminal missions whose worktree is gone move to `.git/dsh-tower/archive/` once `archive.afterDays`/`archive.maxMissions` says so, keeping their tasks, reviews, findings and completion report; mutations then rewrite only active work. `tower_inspect({view:"status", includeArchived:true})` lists compact archived summaries, and `tower_inspect({view:"doctor"})` reports archive size, count and policy.
- **Safe by default.** While Tower mode is active, `create_goal`, `update_goal(resume)`, `todo_write`, the Team task board, and `spawn_teammate` are refused; a paused goal is never resumed automatically.
- **Traceable finding lifecycle.** `tower_finding` lists, reads, and moves findings through `open → triaged → fixed` / `wontfix` (and can reopen); only the tower or a worker may change state, while reviewers can only read.
- **Repository-level config.** Any repository can override review/merge/worktree/spawn policy in `<git-common-dir>/dsh-tower/config.json`; tool arguments override the repository layer, so no profile edit is needed per repository.
- **Stable error codes.** Tool failures carry a `[tower:<code>]` prefix (for example `mission-not-found`, `preset-missing`, `config-invalid`) so callers can branch deterministically.
- **Role enforcement and control.** Workers cannot complete/abandon a mission or widen its scope directly (completion goes through the `tower_complete` evidence gate); the tower can stop a runaway agent with `tower_interrupt`, and `tower_send(interrupt:true)` interrupts a running turn.
- **Workspace exclusivity and limits.** Optional `mode.workspaceLock` allows one Tower session per repository; `spawn.maxLiveWorkers`, `send.maxPerMinute` and roster stale flags bound concurrency and message bursts.
- **2.1 verification and operations.** `tower_test` runs the worktree's `tower.testDiscovery` (TAP/json-array, admission at spawn or complete), the `tower_inspect` `doctor` view is a read-only health contract, `tower_batch` closes finite evidence batches, `tower_resource` manages advisory leases, and `tower_import` imports old snapshots and audit-maps ids. Adds `worker-stale`, test gates, plan/Tower mutual exclusion, `workspaceLockScope`, `docs.boardLocation` and delivery acknowledgements.
- **Hot reload.** In a profile with DSH HMR, `/tower reload`, `tower_reload` and `npm run dev:hmr` apply linked plugin changes without a restart; `plugin_manager` install/update already applies live.
- **Evidence gate and events.** Workers can record `checks` in `tower_complete` and `gates.requireChecks` can require them; every mutation emits `tower/*` events and refreshes `MISSIONS.md`.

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

- DeepSeek Harness `0.3.0-rc.4` (see [COMPATIBILITY.md](COMPATIBILITY.md) for the verified host builds)
- On `0.3.x` hosts the second `{ when }` argument is ignored, so exposure moves to one per-agent
  `tools.restrict({ deny })` mask (ADR 0016), capability-detected and fail-open; the real 0.3.0-rc.4
  mount smoke loads 18 of 18 tower tools, 3 skills, 4 presets, `/tower` and 1 bundle row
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

The optional Web UI ships inside the npm package at `ui-bundle/`: for an npm install the target is
`<profile>/node_modules/dsh-tower/ui-bundle`, or `ui-bundle/` in a source checkout. Install it with
`plugin_manager({action:"install_bundle", target:"<that directory>"})`, restart DSH, then refresh the page.

### Known conflicts

Do not install `dsh-plugins-tower` (third-party) alongside this package. Its loader row also uses
`name: dsh-tower`, so it resolves to this package: this package may load twice or the other package
never runs. The `tower_inspect` `doctor` view reports this as `loader-conflicts`; uninstall the conflicting package and
restart DSH.

## Quick start

Start the session in `D:\work\repo`: since 3.0.0 the session cwd is the only repository identity and there is no `repoRoot` argument (a call carrying it is refused).

```text
/tower on

tower_init                                      # records the base (current branch by default)
tower_plan      missions=[{"title":"Feature A","scope":["src/a/**"],"tasks":["implement","commit"],"kind":"build"}]
tower_spawn     missionId=M1 role=worker
# the worker implements and commits in its worktree, calls tower_complete; its final report returns here
# Optional: set review.mode:required first if you need mandatory independent review
tower_spawn     missionId=M1 role=reviewer
# the reviewer inspects read-only and calls tower_review (clean+merge, or p1-Nitems/p2-Nitems)
tower_inspect   view=preflight missionId=M1    # review optional by default (review.mode:optional); with review.mode:required expect no-review before review and ok:true after
tower_merge     missionId=M1
tower_teardown

/tower off
```

A small change usually takes one worker mission; add one reviewer round when independent review is required. A full copy-paste example is in [docs/examples/first-mission.md](docs/examples/first-mission.md); per-tool parameters are in [docs/reference/tools.md](docs/reference/tools.md).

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
off from the Plugins page and exactly that capability goes away; the mode, the
planning tools, `tower_inspect`, and the remaining tools keep working.

Mode entry and `tower_plan` validate the required presets before work starts. The
worker preset is mandatory; the reviewer preset is required only when
`review.mode` is `required`, so the reviewer row may be off while the policy is
`off` or `optional` and is locked with an explanatory `preset-missing` error when
the policy is `required`. `tower-tests` off with `gates.requireTests:true` is
refused the same way. The `tower_inspect` `doctor` view and `tower_recover` are not components and
have no config key: they are registered for every configuration (#122).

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

- `mode.allowAgentControl` defaults to `true` in code; the bundled `cordis.patch.yml` also sets it explicitly to `true` so the model may enter/leave when the user intent or task state warrants it, always stating a reason. Set it to `false` for human-only control. The bundled patch also enables `mode.workspaceLock` (single-active tower) and `init.autoGitInit` (which only lets the Host ask the human through `userQuestions` and then run `git init` plus one empty initial commit at a non-Git session cwd after explicit approval), pins `send.interruptDefault` to `false` — a plain `tower_send` never interrupts a running agent, so pass `interrupt:true` (tower only) to stop it — and sets `spawn.staleMs` to 30s. `wake:true` wakes a stopped subagent to deliver the message when the user explicitly asks for it; an unresumable target returns `agent-not-resumable`.
- `/tower base <branch>` records a session-level init base preference; `/tower on` clears an active plan mode (`mode.planModePolicy:"refuse"` instead refuses entry), keeping plan and Tower mutually exclusive; Tower and a Ralph loop are also mutually exclusive per repository (`mode.ralphPolicy`, see [ADR 0010](docs/adr/0010-tower-ralph-mutual-exclusion.md)).
- Repository-level config: put the same JSON shape in `<git-common-dir>/dsh-tower/config.json` (usually `.git/dsh-tower/config.json`) to override `review`/`merge`/`worktrees`/`spawn`. Precedence is code defaults < profile config < repository config < tool arguments. `mode.*` is session-scoped and only the profile layer controls it.
- Every key and default is in [docs/reference/config.md](docs/reference/config.md); unknown keys are rejected (top-level and inside a group) so typos cannot silently disable security-relevant settings. The three review modes, where the plugin-page control lives, and the one-release alias migration are in [install, upgrade and migration](docs/guide/install-upgrade-migration.md). Tool error codes are in [docs/reference/errors.md](docs/reference/errors.md).

## Tools (22: 17 core + 5 optional)

up to 22 tools: 17 core + 5 optional. The default profile registers 17 of them; the five subsystem rows ship off, and the tower session mounts 14 (not `tower_complete`, `tower_review` or `tower_verify`). ADR 0025 removed `tower_wait`; automatic events replace wait surfaces.

`tower_init` · `tower_plan` · `tower_mission` · `tower_inspect` · `tower_spawn` · `tower_send` · `tower_inbox` · `tower_complete` · `tower_interrupt` · `tower_finding` · `tower_review` · `tower_verify` · `tower_merge` · `tower_rebase` · `tower_teardown` · `tower_mode` · `tower_recover` · `tower_import` · `tower_test` · `tower_batch` · `tower_resource` · `tower_reload`

The list above is the 17 core tools plus 5 component-owned optional tools (`tower_import`, `tower_test`, `tower_batch`, `tower_resource`, `tower_reload`, the last owned by the shipped-off `tower-hmr` row). `tower_mode` is the session tool: omitting `active` only reads, while passing `active` writes; set `mode.allowAgentControl:false` to disable writes. `tower_recover` is core (registered for every configuration, #122); the doctor is the read-only `tower_inspect` `view: "doctor"` view. `tower_complete` is mounted by worker/survey role sessions, `tower_review` by reviewer role sessions, and `tower_verify` (#202, #252) by the mission's owning worker and its assigned reviewer; misuse from the tower returns an actionable `not-authorized` hint naming the `tower_spawn` role entry instead of an unknown-tool error. `tower_verify` lets the owning worker or the assigned reviewer run a fixed read-only whitelist in the mission worktree (`node --test` on chosen test files, `tsc --noEmit`, one shard batch, and since #342 the `red` kind: one named test file run at the tip and in a clean temporary checkout of the mission base commit with the tip's copy of the test); each result is recorded in `testRuns` with its source (`by`, `role`, `commit`/`tip`) and returns a `runId` that the worker's own completion checks or the reviewer's checks can cite, while a receipt from a moved tip stays inadmissible. A red proof is stored as a `red-N` receipt on `mission.redProofs` only when the test really fails at the base commit and passes at the tip; `tower_complete` checks may cite it as `redProofId`, and preflight/completion warn with `red-proof-unverified` when a check merely claims red in prose and with `red-proof-inadmissible` when a cited receipt is stale or otherwise inadmissible. `tower_init({op:"adopt"})` is the former roster reconciliation, and `tower_finding({op:"report"/"list"/"update"})` and `tower_import({op:"snapshot"/"map"})` follow the same pattern (#163 Phase 4). Mission-scoped tools also accept `id` as an alias for `missionId`; snake/camel spellings such as `task_done`/`taskDone` are both accepted.

<!-- tower-surface-sync:start readme-en-role-phase -->
**Role × phase exposure (#164).** What a session sees is a step-time projection of the role contract and the host phase. A tower session with mode off advertises only `tower_mode` (846 B); mode on with no state file adds `tower_init` (2,886 B); once state exists it advertises the default host-admitted set — 14 tools, 39,273 B (the 17 mounted tools minus `tower_complete`/`tower_review`/`tower_verify`, which #163/#202 role predicates keep on worker/survey and reviewer sessions). The 22-tool / 53,262 B figure is the all-on build surface, not a session baseline. Spawned role presets are exempt from the ladder and keep their explicit allow-lists (worker 7 tower tools, reviewer 6, survey/survey-sandbox 5 each). The admitted set is resolved once per model step, so a hidden tool resolves exactly like a missing one (`UNKNOWN_TOOL`); the gate fails open and only subtracts. Per-profile byte baselines and the gate rules are in [surface budget](docs/reference/surface-budget.md), and the design record is [ADR 0009](docs/adr/0009-role-phase-exposure.md).
<!-- tower-surface-sync:end readme-en-role-phase -->

## Safety and guardrails

- **No merge without a green gate.** The read-only `tower_inspect` `view: "preflight"` reports stable blocker codes; `tower_merge` refuses when any blocker remains.
- **Review is bound to a commit when required.** With `review.mode:required`, a moved tip reports `tip-moved` and requires a fresh review; reviewers use a read-only preset, and a branch change during review is rejected. `off` is a documented mode that removes `tower_review`; `optional` records reviews but never blocks a merge.
- **Scope enforcement.** A mission may only change files matched by its declared scope globs; `out-of-scope` blocks the merge.
- **Worktree ownership.** Dirty worktrees, a running worker, or a branch owned by a closed mission block teardown/merge.
- **Goal isolation.** Entering Tower mode pauses the active goal and records it; leaving does not resume it. Use `/tower off` and resume the goal yourself.

Surface counts (live, checked by `npm run docs:check`): 22 tools, 48 tool error codes, 26 process-local events, 67 config keys, 40 stable blocker/failure codes, 13 visible components. The default profile registers 17 of those tools.

Five subsystem rows ship off; the `tower_inspect` `doctor` view lists each one as disabled plus how to enable it, and the same table lives in [docs/reference/tools.md](docs/reference/tools.md) under “Default-off subsystems”:

| Component row | Tool | Enable |
|---|---|---|
| `tower-batch` | `tower_batch` | remove `disabled: true` from the row in `cordis.patch.yml` and restart DSH |
| `tower-import` | `tower_import` | same |
| `tower-leases` | `tower_resource` | same |
| `tower-tests` | `tower_test` | same |
| `tower-hmr` | `tower_reload` | same |

Stable blocker/failure codes (including gate guards, `no-check-evidence`, `worker-stale`, test gates, and merge/rebase operation failures) — the complete list with triggers and fixes is in [docs/reference/blockers.md](docs/reference/blockers.md). Tool-level error codes are in [docs/reference/errors.md](docs/reference/errors.md); events are in [docs/reference/events.md](docs/reference/events.md).

## Data and external services

- **Local-first.** Tower runs locally inside the DSH process: there is no Tower-operated server and no telemetry; Tower makes no network requests of its own and ships no API keys, while model credentials belong to the DSH host.
- **Where it reads and writes.** Tower reads and writes the repository's `<git-common-dir>/dsh-tower/` state (missions, roster, reviews, findings, inbox, archive and repository config), Git worktrees under the configured worktree root (`worktrees.root`), and the per-session Tower mode state in `$DSH_HOME/tower-mode/modes.json`.
- **Outbound access goes through the host.** Outbound requests for model calls and web access are performed by the DSH host, not by Tower; installing the npm package downloads its dependencies from npm.

## How it works

A mission moves through `planned → active → completed → merged` (or `blocked` / `paused` / `abandoned`). State lives in `<git-common-dir>/dsh-tower/`:

| Path | Contents |
|---|---|
| `.git/dsh-tower/state.json` | missions, roster, reviews, findings, inbox |
| `.git/dsh-tower/activity.jsonl` | append-only activity log |
| `<checkout parent>/.dsh-tower-worktrees/<hash>/<missionId>` | per-mission worktree |
| `$DSH_HOME/tower-mode/modes.json` | Tower mode state per agent/session |

Workers use the bundled `tower-worker` preset (writable worktree surface); reviewers use the separate read-only `tower-reviewer` preset and can only inspect (`tower_inspect` `diff` view) and submit `tower_review`. The reviewer records the branch tip at spawn; if the branch moves, the review is rejected. Neither preset can merge or spawn.

## Project layout

| Path | Contents |
|---|---|
| `package.json`, `cordis.patch.yml` | bundle manifest and loader patch (a mandatory `tower` host group plus the optional capability rows) |
| `index.js`, `host/`, `adapters/`, `app/`, `domain/`, `ports/`, `tools/`, `worker.js`, `reviewer.js` | Host entry; `domain/` pure core; `ports/` contracts; `adapters/` the only I/O; `app/` use cases; `host/` composition root and session glue; `tools/` one handler per tool; worker and reviewer preset policies |
| `skills.js`, `skills/` | bundled agent skills (worker protocol, review checklist, recovery playbook) |
| `docs/` | guides, reference, architecture, operations, FAQ and examples |
| `locale/`, `icon.svg` | localization and icon |
| `tests/` | pure-function, protocol end-to-end, and plugin-level tests; optional isolated Web-runtime scripts |
| `ui-bundle/` | optional Client widget (Tower tool cards, persistent Tower-mode chip, mode-aware denied rows, dock summary, transient overlay strip), not installed by default |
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

`mount` asserts the throwaway profile's **loaded surface**, never the text of `cordis.patch.yml`: 18 `tower_*` tools in the shipped profile (22 `tools/*.js` tool modules plus `tower_mode`, minus the `tower_batch`/`tower_import`/`tower_resource`/`tower_test`/`tower_reload` tools of the five default-off subsystem rows; 23 with every optional capability row on), the 3 bundled skills, both the `tower-worker` and `tower-reviewer` presets, the `/tower` command, one top-level `tower` host group, and the optional top-level rows (`tower-hmr` is shipped off). It calls no model and opens no browser. Measured on the maintainer's Windows machine: about 100 seconds on a cold host (install included) and about 85 seconds with a cached host; the CI step allows 3 minutes (`timeout-minutes: 3`) inside the 5-minute `mount` job. A red run prints the resolved profile path, the host build, the loaded counts, and every unmet claim.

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
- **Merge is blocked.** Run `tower_inspect({view:"preflight", missionId})` and read the blocker codes above; `stale-base` means run `tower_rebase` first.
- **A mission branch is stale after base moved.** `tower_rebase` rebases inside the worktree; a clean conflict-free rebase waives re-review for the previous verdict.
- **A merge commit exists but `tower_merge` reported a failure.** Re-run `tower_merge`: it detects the landed merge commit (or a branch already contained in the base) and records it as reconciled instead of merging twice.
- **The repository runs a slow `pre-merge-commit` hook.** The merge timeout defaults to 15 minutes and can be raised per call with `tower_merge({ ..., timeoutMs: 900000 })`; hook output is buffered up to 64 MB. A hook failure returns `merge-hook-failed` (with `timeout: true` when it timed out) and leaves the repository clean for a retry.

## Contributing

Issues and pull requests are welcome. Please run `npm test` before opening a PR; see [CONTRIBUTING.md](CONTRIBUTING.md) for details. Security reports: please avoid opening a public issue with exploit details; open a minimal issue asking for a private channel.

## Acknowledgements

- **Kimi Code (Moonshot AI)** — the Tower mode concept, including an explicit session-level mode switch, an isolated Git worktree per mission, and the review-gated merge protocol, is inspired by the experimental Tower mode in [Kimi Code](https://www.kimi.com/code) ([source](https://github.com/MoonshotAI/kimi-code)). This project re-implements those ideas on top of DeepSeek Harness services; it contains no Kimi Code source code and is not affiliated with or endorsed by Moonshot AI.
- **DeepSeek Harness** — for the plugin, tool, session, and subagent APIs this project is built on.

## License

MIT © Loui Finn

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
