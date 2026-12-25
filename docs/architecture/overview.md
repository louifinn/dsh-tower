# Architecture and state machine

## Components

Since #121 the bundle ships a mandatory host anchor plus individually switchable
optional rows: `cordis.patch.yml` declares top-level `tower` (a `cordis:group`
that mounts the Host plugin and the mandatory worker preset), then
`tower-skills`, `tower-batch`, `tower-import`, `tower-leases`, `tower-tests`,
`tower-hmr` (shipped off) and `preset-tower-reviewer`. Turning one optional row
off removes exactly that capability; the host, the diagnostics and the recovery
escape keep working.

Surface counts (live, checked by `npm run docs:check`): 3 tools, 60 tool error codes, 28 process-local events, 83 config keys, 48 stable blocker/failure codes, 12 visible components. The default profile mounts 2 (`tower_script`, `tower_mode`); the optional `tower-hmr` row adds direct `tower_reload`. A host session does not advertise all mounted tools at once: since #164 the role × phase gate (ADR 0009) projects them onto the session phase — mode off exposes only `tower_mode`, mode on without state adds `tower_script`, and state existence exposes the same default set — while spawned role presets keep their explicit allow-lists (all allow `tower_script`). The 3-tool figure is the all-on build surface, not a session baseline (ADR 0025 removed the old polling wait tool; ADR 0026 replaced the former large tool list with the script facade).

[Principle 11](../../PRINCIPLES.md) and
[ADR 0005](../adr/0005-component-surface.md) say a component may exist only for
a capability whose off state leaves the rest intact, and that the host, the
health contract, the recovery escape and the merge gates are never switches.
The review policy is not one of them: `review.mode` is a single tri-state
control (`off`, `optional` or `required`) on the plugin-page configuration
form, not a component row and never one row per mode, and only the review gate
it turns on in `required` mode — the clean, tip-bound evidence and the
exemption path — is non-disableable. Which keys are allowed to be switches is a
table lookup in
[component-surface.md](../reference/component-surface.md), generated from
`scripts/component-surface.json`; the component count is baselined and checked by
`npm run docs:check:components`. That gate also refuses a `tools.expose*` route
to a tool that is not on the recorded allowlist (empty since #122) and any
`cordis.patch.yml` row that defaults a forbidden key off.

### Row display metadata (#121)

The Plugins page renders a row as `row.meta.title ?? row.moduleName`
plus `row.meta.description`. The Host fills `row.meta` by resolving
`<specifier>/locale/en.json` and then every sibling `<lang>.json` in that
directory, reading `meta.title` / `meta.description`; title falls back to the full
module specifier and description to empty when no resource resolves. That is why
the mandatory `tower` card explains itself (the package root ships
`locale/*.json`) while a bare subpath row would show only `dsh-tower/batch`.

Each optional capability row therefore ships its own resolvable subpath resource:
`dsh-tower/skills/locale/{en,zh}.json` and the same for `batch`, `import`,
`leases`, `tests` and `hmr`. `package.json` `exports` maps every
`./<capability>/locale/*.json` to `./locale/<capability>/*.json`, and
`files: ["locale/"]` ships the nested tree, so the lookup matches the installed
package. The root `./locale/*.json` export stays so the Tower group keeps its own
`meta`.

The two preset-declaring rows need the same treatment but cannot share a module.
DSH labels a row from its own `moduleName`, so while both rows mounted
`@deepseek-ai/dsh-agent-preset` they resolved one locale resource and rendered the
same title: the mandatory worker dependency and the conditional reviewer switch
were indistinguishable. That package is also supplied by the DSH profile, not by
this bundle, so Tower cannot add per-row locale files beside its label. Tower
therefore owns one tiny declaration module per preset row:
`host/preset-worker.js` (row specifier `dsh-tower/preset-worker`) and
`host/preset-reviewer.js` (`dsh-tower/preset-reviewer`). Each is a plain object
plugin with `inject: ['agentPresets']` whose async `apply` returns
`ctx.agentPresets.register(config)`; Cordis collects the resolved function as the
plugin's disposer, so disabling the row or an HMR unload unregisters the preset.
The registry still owns preset semantics — it mounts the definition's `plugins`
list itself — and the modules import nothing, so they are renderer-free and do
not depend on `@deepseek-ai/dsh-agent-preset`. In `cordis.patch.yml` only the two
`name:` lines changed; the id/name/description/order/plugins config blocks are
unchanged.

The row label files are generated, never hand-written. `npm run
docs:generate:locale` renders every row label — capability and preset — from the
`components` block of `locale/en.json` and `locale/zh.json` (the same source
`docs:check:components` audits): `meta.title` is the component `title`, and
`meta.description` joins the component `summary` (what the row provides) with its
`disables` text (what turning it off removes) behind a per-language "When off /
关闭后" label. The mandatory worker preset has no off state, so its description
uses a "Mandatory dependency, not a switch / 强制依赖，不是开关" label instead; the
conditional reviewer keeps the off-effect wording. The row is therefore decidable
from the page alone. `npm run docs:check:generated:locale` fails on drift, runs in
`npm run check`, and is its own step in the `test` CI job
(`.github/workflows/test.yml`). `npm run docs:check:components` also covers the
generated rows: a label whose `components` entry is missing, or whose `mandatory`
flag disagrees with the component scope, is refused there. The real
`npm run smoke:mount` calls the same host `readPluginMeta` the Plugins page uses
and fails unless the two preset rows resolve distinct title/description maps, so
the shared-label defect cannot return unnoticed.

To label a new row:

1. Classify it in `scripts/component-surface.json`, ship it in
   `cordis.patch.yml`, and add `title` / `summary` / `disables` to the
   `components` block of both `locale/en.json` and `locale/zh.json`.
2. Add `{ specifier, component }` to `CAPABILITY_LOCALES` — or to
   `PRESET_LOCALES` with `mandatory` matching the component scope for a
   preset-declaring row — in `scripts/generate-capability-locale.mjs`, the
   matching `./<specifier>/locale/*.json` export in `package.json`, and the row
   to the coverage map in `tests/capability-locales.test.mjs`.
3. Run `npm run docs:generate:locale`, then regenerate
   `scripts/pack-manifest.txt` with `node scripts/check-pack.mjs --write`.

The generated row files never touch the root locale `meta`.

```
Host plugin (index.js — Cordis apply/effect glue)
 ├─ /tower command + Tower mode (guard, prompt section, tower_mode)
 ├─ host/mode-state.js -> mode entries/transitions + workspace hook
 ├─ host/mode-command.js -> /tower command registration
 ├─ host/session-tools.js -> tower_mode handler bodies
 ├─ host/tool-registry.js -> stable registry facade (re-exports the modules below)
 ├─ host/tool-runtime.js -> runtime state, define(), openTower(), shared guards
 ├─ host/tool-capabilities.js -> facade registration aggregators
 │                    (+ tower_mode registered by the Host entry; 2 default,
 │                     3 total once the optional tower-hmr row is on)
 │                    (+ 2 define()-registered tools: tower_script and tower_reload)
 │                    (the 65 resource.verb methods are internal handlers behind tower_script)
 ├─ host/facade-runtime.js -> tower_script dispatcher, role generation, result contract
 ├─ host/ptc-floor.js -> hard DSH 0.3.0-rc.2+ ctx.ptcRuntime startup/doctor floor
 ├─ domain/facade/acl.js -> the one method ACL matrix (enforcement + generated docs)
 ├─ adapters/ptc-vm.js -> Tower-owned isolated VM PTC provider with explicit budgets
 ├─ host/tool-observers.js -> roster/activity/evidence observers shared by tools
 ├─ host/capability-*.js -> optional capability entry points (batch/import/leases/tests/hmr)
 ├─ tools/index.js  -> thin public wiring (re-exports the registry + briefings)
 └─ app/tower.js   -> orchestration facade; delegates to use-case modules
       ├─ app/tower-paths.js, git-locks.js, merge-support.js
       ├─ app/init.js, provision.js, merge.js, rebase.js, teardown.js
       ├─ app/review.js, findings.js, batch.js, messages.js, roster.js
       ├─ app/plan.js, mission.js, checkCompletion.js, spawn.js, recording.js
       ├─ app/spawn-prechecks.js, spawn-support.js, briefing.js
       └─ app/archive.js, gate.js, read.js, board.js, missionContext.js, enrichedMissions.js
 host (composition root + process/session glue; the only layer that may hold ambient state):
       host/tool-registry.js   stable registry facade over the three modules below
       host/tool-runtime.js    runtime state, define(), actor guards, openTower
       host/tool-capabilities.js  per-capability registration aggregators
       host/tool-observers.js  roster/activity/evidence observers
       host/mode-state.js      Tower mode entries, transitions, workspace hook
       host/mode-command.js    /tower command registration
       host/session-tools.js   tower_mode handler body
       host/config.js          profile/repo config layers over the pure schema
       host/doctor.js          read-only environment contract and health checks
       host/capability-registry.js  mounted-component report for status/doctor
       host/hmr.js             optional DSH HMR bridge (tower_reload / /tower reload)
       host/modeStore.js       per-agent Tower mode persistence
       host/modeState.js       owned in-memory mode state
       host/presets.js         cross-field preset validation before work starts
       host/preset-worker.js   mandatory worker preset declaration (dsh-tower/preset-worker)
       host/preset-reviewer.js conditional reviewer preset declaration (dsh-tower/preset-reviewer)
       host/compatibility.js   COMPATIBILITY.md provenance
       host/tower.js           default-deps Tower binding for tests/embedders
       host/tower-ui-service.js #269 read-only towerUi Cordis service + Gateway SRC binding
       host/dsh-go-native.js #360 optional dshGo bridge registration + bounded read-only feeds
 ports (explicit runtime contracts, no implementation):
       ports/contract.js      definePort/assertPort runtime contract primitives
       ports/{store,vcs,clock,ids,config,state,ownership,caseSensitivity,archive}.js
       ports/index.js         PORTS table + assertPorts(deps) injection check
 adapters (the only I/O; they implement the ports):
       adapters/store-fs.js   the only module importing node:fs; createStorePort()
       adapters/vcs-git.js    the only module importing node:child_process; createVcsPort()
       adapters/git.js        bounded git commands + timeout classification
       adapters/store.js      repo-scoped lock + atomic JSON + activity.jsonl
       adapters/commitLock.js  the state commit mutex (create/release, #228)
       adapters/persistence.js  shared atomic write / lock / heartbeat primitives
       adapters/archive.js    terminal-mission archive files
       adapters/leases.js     repo-scoped advisory lease ledger
       adapters/workspaceLock.js  optional one-Tower-session-per-repository lock
       adapters/worktreeOwnership.js  worktree identity verification
       adapters/stateFile.js  state-file load/migrate/persist
       adapters/caseSensitivity.js  filesystem case-folding probe
       adapters/legacy.js     read-only legacy snapshot validation + storage
       adapters/tests.js      test discovery execution + TAP/JSON parsing
       adapters/default.js    createDefaultDeps(): the one default port implementation set
 pure domain modules (no fs/git):
       domain/errors.js     stable, structural tool error catalog
       domain/batch.js      batch admission create/close/summary validation
       domain/config/schema.js  Schemastery config schema, defaults, validation
       domain/contracts/outputs.js  tool output-schema catalog
       domain/contracts/tool-inputs/  per-area TypeBox input schemas + ToolInputs map
       domain/vocabulary.js  canonical status/type/action enums + predicates
       domain/mission.js    statuses, transitions, pause causes
       domain/gate.js       completion and merge-gate snapshot decisions
       domain/scope.js      glob/scope validation and overlap
       domain/summary.js    mission/finding summaries
       domain/tower-ui-projection.js #269 pure bounded snapshot/taskDetail projection
       domain/dsh-go-native.js #360 pure read-only DSH Go overview/strip models
       domain/planning.js   mission numbering, dependency DAG, auto-deps
       domain/state.js      load-time state validation
       domain/report.js     board rendering
       domain/roster.js     roster predicates
 tools layer:
       tools/index.js           thin public wiring (re-exports only)
       tools/*.js               one module per tool, handler + imported input schema
       tools/views/*.js         internal implementations behind tower_script operational read/tower.repo.init/
                                 tower.finding.*/tower.import.* (they register nothing)
 Subagents
 ├─ tower-worker   (dsh-tower/worker)   read/write/edit + bash (POSIX) or pwsh (Windows) + mission tools + tower.mission.complete + findings
 └─ tower-reviewer (dsh-tower/reviewer) read/glob/grep + tower_script operational read view diff + tower.verify.run/tower.review.submit/finding
                                        (read-only; no shell on either platform; the fixed verification whitelist runs in the mission worktree)

 Role contract (#163 Phase 5, #202): the tower profile does not mount tower.mission.complete,
 tower.review.submit or tower.verify.run; those tools are registered with a role predicate and belong to
 the worker/survey and reviewer presets. The tower prompt and the role-denial hint point at
 tower.agent.spawn({ role: "worker" }) / tower.agent.spawn({ role: "reviewer" }).
```

The writable `tower-worker` and `tower-survey-sandbox` presets carry exactly the host platform's shell —
`bash` on POSIX and `pwsh` on Windows (#393). Their `cordis.patch.yml` rows mount `@deepseek-ai/dsh-tool-bash`
and `@deepseek-ai/dsh-tool-pwsh` behind the same `!!js process.platform` conditions the DSH web presets use.
The read-only `tower-reviewer` and shared `tower-survey` presets mount no shell tool on either platform.


The main checkout is the control-tower repo; each mission has a branch `tower/<id>-<slug>` and a
worktree in `.dsh-tower-worktrees/<hash>/<missionId>`. The plugin never operates on the main checkout's
working tree except merge and the read-only diff.

## Ports and the composition root (#69)

The seam is real, not documented-only. `ports/` exports **runtime contracts**: each module defines a
frozen `{ name, methods }` descriptor plus an `assert*Port` helper, and `ports/index.js` exposes the
`PORTS` table and `assertPorts(deps)`.

`app/**` imports only app siblings, `domain/**`, `ports/**` and `node:path`. Every effectful call goes
through the `deps` object:

| deps member | contract | default implementation |
|---|---|---|
| `store` | StorePort: `pathsFor/exists/ensureDir/readJson/writeJsonAtomic/appendJsonl/withLock/withGitLock/readActivityTail` plus the raw-file and lock primitives `readText/writeText/appendText/rename/renameWithRetry/stat/unlink/readGitLock/gitLockView` | `adapters/store-fs.js` `createStorePort()` |
| `vcs` | VcsPort: `git/tryGit/revParse/isClean/isAncestor/resolveRepo/currentBranch/countCommits/listWorktrees`, plus optional structured readers `worktreeChanges/diffChanges` returning `{status, path, origPath}` entries | `adapters/vcs-git.js` `createVcsPort()` |
| `clock`, `ids` | ClockPort / IdsPort | `adapters/default.js` |
| `config` | ConfigPort: `runtimeConfig/resolveRepoConfig` | `host/config.js` |
| `state` | StatePort: `loadStateFile` | `adapters/stateFile.js` |
| `archive` | ArchivePort: `readIndex/readEntry/writeEntries` | `adapters/archive.js` |
| `ownership` | OwnershipPort: `assertOwnership/canonicalPath` | `adapters/worktreeOwnership.js` |
| `caseSensitivity` | CaseSensitivityPort: `detect` | `adapters/caseSensitivity.js` |

`index.js` is the composition root: it calls `createDefaultDeps()` once and passes the object to
`registerCoreTowerTools` (re-exported by the `host/tool-registry.js` facade from `host/tool-runtime.js`
and `host/tool-capabilities.js`). The tool runtime adopts and validates that object (`assertPorts`)
instead of building its own adapter set, hands every tool an `openTower(root)` factory bound to
those ports (the root is resolved from the calling session cwd only; since 3.0.0 there is no
`repoRoot` tool input), and
`Tower.open(root, deps)` / `new Tower(repo, config, deps)` validates the object again before use.
`app/tower.js` itself imports no adapter and no `host/` module. The one piece of lock policy the app and
the store share (the git-mutex budget, #93) is pure and lives in `domain/lockBudget.js`;
`adapters/store.js` re-exports it for the infrastructure callers.

`store.rename` and `store.renameWithRetry` are both declared because they are not interchangeable: the
retrying helper has temp-file semantics and removes its source when the rename finally fails, which is
right for a disposable temp file but would destroy the lock bytes `tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace` must keep auditable.
The audit rename therefore uses the plain `rename`. `worktreeChanges` and `diffChanges` are optional
VcsPort capabilities, declared in `VCS_OPTIONAL_METHODS` rather than required: a scripted or in-memory
vcs need not observe a checkout, and the gate feature-detects them before falling back to name-only Git
output. The contract test scans `app/**` **and** `tools/**` for every `deps.<port>.<method>` and
`deps?.<port>?.<method>` read and fails if the named port does not declare it, so an undeclared
capability cannot slip past `assertPorts` — and an optional-only method must be read through optional
chaining, because a hard read would throw for every adapter that omits it.

`lib/` no longer exists (#70): every module was `git mv`-ed into the layer that owns it. The I/O
implementations now sit in `adapters/` (`store`, `persistence`, `git`, `archive`, `stateFile`,
`leases`, `workspaceLock`, `worktreeOwnership`, `caseSensitivity`, `legacy`, `tests`), the
composition root and process/session glue in `host/`, and spawn policy in `app/`. `host/**` is the
only source root, besides `adapters/**` itself, allowed to import an adapter; `app/**` and `domain/**`
may not import `lib/**` (rule `no-lib-from-core`) and may not hold ambient module state
(`host-scope`). Tools receive effectful helpers from the registry instead of importing an adapter.

A full mission lifecycle (init → plan → provision → spawn → complete → review → gate → merge →
teardown) runs through the real app use cases on an in-memory store and a scripted vcs:
`tests/ports-lifecycle.test.mjs`. The default adapter set and the in-memory doubles are both asserted
against the same port contracts in `tests/memory-adapters.contract.test.mjs`.

## Mission state machine

```
planned ──spawn worker──▶ active ──tower.mission.complete──▶ completed ──tower.mission.merge──▶ merged
   │                        │  ▲                         │
   │                        │  └──── review round not clean ────┐
   └── abandon ──▶ abandoned│                                   │
                            ├── blocker ──▶ blocked ──clear_blockers──▶ active
                            └── pause ─────▶ paused ──active──▶ ...
```

`merged` and `abandoned` are terminal. `blocked` is derived: it holds exactly while the mission has an open
blocker, `clear_blockers` resumes it to `active`, and `tower.mission.update` refuses to set `status: "blocked"` directly.
`paused` is a deliberate stop (`pause_cause`); a blocker supersedes a pause. `merged` is only set by
`tower.mission.merge`/reconciliation.

## Gate pipeline (`tower.mission.preflight({ missionId })` inside `tower_script`)

1. Mission status must be `completed`; tasks and blockers are checked.
2. The worktree exists; the base tip is an ancestor of the branch tip; changed files are computed
   against the merge base.
3. Survey missions must not change files; build and artifact missions must stay inside `scope`, and an
   artifact mission must have every declared deliverable committed at the tip.
4. The main checkout must be clean for the files this merge would overwrite and on the base branch.
5. Dependency missions must be merged/abandoned, except a completed survey dependency which is its terminal success state (#107).
6. If the review policy is `required` (`review.mode:required`; the default is `optional`), a review
   must exist, belong to this mission, be clean, approve merge, and be bound to the tip (unless a clean
   rebase waived it). With `off`, review is intentionally unavailable and the gate ignores it. Artifact
   missions are accepted instead of reviewed: the gate requires a `by:"human"` acceptance record bound
   to the branch tip (`acceptance-missing` / `acceptance-stale`), and a review is refused for that shape.
   No worker may be running.

## Merge

`tower.mission.merge` runs `git merge --no-ff` with a configurable timeout (default 15 min) and 64 MB buffer.
After the command, regardless of exit status, it inspects `HEAD`:

- merge commit with parents `[baseTip, branchTip]` → record merged (including `recoveredFromFailure`);
- otherwise classify the failure: unmerged index → `merge-conflict` (mission blocked); no unmerged
  entries → `merge-hook-failed` (mission retryable), with abort/reset cleanup.
- If the branch or its reviewed commit is already contained in the base, reconcile instead of merging.

## Automatic cleanup (#406–#412)

Automatic cleanup is default-on in the next supporting 3.0 candidate (`3.0.0-rc.4`; not a published, tagged or stable-release claim). The Host creates one cleanup runtime per plugin instance in `host/cleanup-runtime.js` beside the scheduler runtime and disposes it with the plugin; it is not a model tool and never starts the scheduler. Production `openTower` attaches it passively, installing the state-commit hook but arming no timer. A repository's initial round is armed by a real durable state commit through that hook (`app/merge-write.js` `writeStateWithClosures`) or at most once per repository/runtime by the first successful authorized genuinely non-read/non-dry-run facade operation; pure reads, dryRun previews and refused/unauthorized calls arm nothing. The explicit `runtime.attach(tower)` API keeps arm-directly-on-attach semantics for embedders/tests only, and background job/approved-takeover Towers use the same passive hook.

The runtime is keyed by resolved Git common directory and executes from the main-checkout-rooted Tower, so repositories are independent while each repository is serial. The debounce is a fixed 250 ms from the first real notification; later notifications coalesce without resetting or extending the window. One round runs at a time per repo; notifications during it set one queued-rerun flag and one bounded rerun drains afterward against fresh persisted state. Effective `worktrees.autoCleanup` settings are snapshotted at round start. A successful cleanup state write passes through the ordinary commit hook and may schedule one final convergence round that finds nothing to do. Kept-only or candidate-free rounds write no state/activity and do not bump `revision`. The runtime is independent of scheduler paused/enabled state and of mission owner liveness; the attached Host must be running, disposal cancels future timers, and the next normal trigger after restart/HMR recomputes from committed state.

One round (`app/autoCleanup.js`) and the read-only `cleanup` report (`tools/views/cleanup.js`, exposed as `tower.repo.cleanup({})`) use the same pure decision rules in `domain/integration/cleanup-plan.js` with fresh normalized facts from `app/cleanupFacts.js`. The classes are A merged recorded live main worktree (proven clean, owned, root-contained, Git-registered and at its recorded merge tip), B recorded merged main worktree proven absent (reconciled without reconstruction), C finished survey disposable sandbox with no live owner, D roster-recorded inactive unreserved review checkout, and F direct-root leftover shell that is empty or holds only Tower-registered target-matching `node_modules` links. Abandoned A/B/D are eligible only under explicit `includeAbandoned: true` plus the existing liveness proof; C is gated solely by `includeSandboxes` and F solely by `includeLeftovers`. E unrecorded registered worktrees are advisory only; G/H/I (root non-worktree content, outside-root worktrees and branches without an eligible worktree) are outside automatic scope. There is no per-repository count cap or quantity-based blocking.

For each candidate the runtime takes only the repository Git operation right, reloads persisted state, re-reads Git/filesystem/liveness facts and requires the pure plan to still authorize `remove`/`reconcile`; A/B/C use the #405 lock-free physical helper, D its review-checkout helper and F its leftover helper. After releasing Git authority it takes the short state-write lock, rechecks original record ownership and absence of a new owner/reservation, then writes only existing fields (`worktreeRemovedAt`, `sandboxRemovedAt` plus clearing `sandbox`/`sandboxCleanupError`, or clearing only the owning roster `reviewCheckout`) with the normal revision/updatedAt bump; F writes no state. The cleaner never force-removes dirty/unknown main worktrees, never runs `git branch -D` (A/B attempt only safe `-d`), and never invokes archive. `state.json` is authoritative inventory; success appends a best-effort `type:"cleanup"` row to bounded, rotated `activity.jsonl`, and real physical failure/refusal appends one truthful `failed` row with stable reason and no state success. Keeps are report-only, with no state/activity. There is no retry queue, backoff or fallback scan: a later normal trigger may retry, and a crash or state-commit failure after physical deletion is reconciled by the next normal trigger from the absent directory without deleting again. No cleanup-specific state field, counter, schema change or migration marker is added (schema remains v5). Explicit manual `tower.repo.teardown({})` is unchanged and independent of the automatic master switch; archive eligibility is still decided only by archive's existing policy (cleanup stamps may satisfy it). See the [Automatic cleanup guide](../guide/automatic-cleanup.md), [Config reference](../reference/config.md) and [Tools reference](../reference/tools.md).

## State files

| Path | Contents |
|---|---|
| `<git-common-dir>/dsh-tower/state.json` | active missions, roster, reviews, findings, messages, reviews sequence |
| `<git-common-dir>/dsh-tower/archive/index.json` | compact terminal-mission index (ids, status, branch, timestamps, survey `readCommit` and bounded `result`) |
| `<git-common-dir>/dsh-tower/archive/<year>.json` | full archived missions plus their linked reviews/findings |
| `<git-common-dir>/dsh-tower/activity.jsonl` | append-only activity |
| `<git-common-dir>/dsh-tower/state.lock` | single-writer state lock (only a record whose PID is provably dead is reclaimed; a stale heartbeat is diagnostic) |
| `<git-common-dir>/dsh-tower/git.lock` | repo-scoped serialization for git mutations outside the state lock |
| `<git-common-dir>/dsh-tower/lock-holds.jsonl` | state/git lock-hold telemetry |
| `<checkout parent>/.dsh-tower-worktrees/<hash>/<missionId>` | mission worktree |
| `$DSH_HOME/tower-mode/modes.json` | Tower mode per agent/session |
| `$DSH_HOME/tower-mode/modes.lock` | mode-store single-writer lock |

`state.json` and `modes.json` both use an atomic write (temp + rename), token-checked lock release,
dead-PID reclamation (a stale heartbeat is diagnostic only: a live PID, silent or not, is never
reclaimed automatically; only a record whose PID is provably dead — ESRCH — is reclaimed by the next
mutation), and bounded lock waits. Recovering a live-but-silent holder is explicit: `tower.lock.status / tower.lock.clearStale / tower.lock.clearWorkspace
clear-stale-lock` with `confirm:"CLEAR_STALE_LOCK"` and `force:true` renames the record to a
`.recovered-<ts>` backup instead of deleting it. `state.json` is the mission persistence contract;
`modes.json` is the per-agent mode contract; neither is written without its own lock.

## Layering rules

`npm run architecture:check` (also in CI) enforces the rules as **errors**:

- `domain/**` must not import I/O or adapters (`domain-pure`).
- Only `adapters/vcs-git.js` may import `node:child_process`, and only
  `adapters/store-fs.js` may import `node:fs` (`child-process-surface`, `fs-surface`).
  The rule is enforced over the source roots — `host/`, `app/`, `domain/`, `tools/`,
  `adapters/`, `ports/` — and does not cover `scripts/**`, which holds maintenance
  entry points (release check, mount smoke, docs generators) that may spawn git or npm.
  The Web client tier is the root `client.js` entry plus its internal
  `client.*.js` chunks (moved out of the retired separate `ui-bundle` package
  in 3.0.0 #276) with its own rules.
- `tools/**` must stay thin and free of status/type literals (`tools-thin`, `tools-vocabulary`);
  `tools/index.js` is the thin public wiring module (it imports `host/tool-registry.js`, not a
  `node:` module), while registration/shared machinery lives behind that facade in
  `host/tool-runtime.js` and `host/tool-capabilities.js`.
  Tools receive effectful helpers (repository resolution, leases, recovery, legacy import) from
  the registry instead of importing an adapter.
- Aggregate files have size ceilings; top-level mutable state is limited to `host/**`
  (`aggregate-size`, `host-scope`). The per-tool ceiling is 200 lines; `tools/index.js`
  currently sits inside the 40-200 range, so the tools allow-list is empty rather than silently
  exempting the wiring module.
- `app/**` may import only app siblings, `domain/**`, `ports/**` and `node:path` (`app-ports-only`);
  an app module that reaches an adapter, a `host/` module or `lib/` fails the gate.
- `app/**` and `domain/**` may not import the retired `lib/` layer (`no-lib-from-core`); with the
  layer gone this keeps it from creeping back.
- `host/**` is the only source root that may hold ambient module state (`host-scope`);
  `app/**` and `domain/**` must stay stateless at module scope. Only `host/**` and `adapters/**`
  may import an adapter (`composition-root`); `app/`, `tools/`, `domain/` and `ports/` never may.
- Every `ports/**` module must export a runtime contract (`const`/`function`/`class`) and must not
  import an implementation (`port-shape`); a typedef plus `export {}` is no longer accepted.
- The Web client tier — root `client.js` and its internal `client.*.js` chunks
  since #276 (3.0.0), with the historical `ui-bundle/**` path kept covered for
  fixtures — is a browser tier, not host code (#71): no `node:*` import
  (`client-no-node` — DOM globals are fine; host capabilities must come through the
  plugin's registration surface), every client file stays at or below 800 lines
  (`client-size`), and module-level mutable state is banned exactly as it is for
  `app/**` (`client-ambient`); the split surfaces keep their state inside the
  `create*` closure the entry composes. That client tier is also excluded from
  `aggregate-size`, which it would otherwise duplicate, and its logic-line
  budget (ADR 0011) sums root `client.js` plus the nine internal logic chunks.

### Exemptions are justified data

The gate's only exemptions live in `scripts/architecture-waivers.json`; `scripts/architecture.mjs`
keeps no allow-lists of its own. Since #70 the file has exactly two entries, both I/O adapter
boundaries (`adapters/vcs-git.js` for `node:child_process` and `adapters/store-fs.js` for
`node:fs`). Each entry names the `rule` and `path` and must carry a non-empty `reason` plus an
`owner` or `ref`. An entry missing any of those is itself a blocking `waiver-contract` violation
that names the rule and the path, so a bare path cannot turn the gate green. The waiver file is a
two-key path in `CONTRIBUTING.md`; there is no `reviewBy`/expiry field in this release, so the
reason and the owner are the reviewed decision.

`host-scope` replaces the old `ambient-state` waivers (#70). It scans `app/**` and `domain/**` and
records every module-level `let`; `host/**` owns the process/session state and needs no waiver. The
scan is statement-aware rather than line-based: it walks the module's token stream and records every
binding of every top-level `let` declaration. A second declarator (`let a = 1, b = 2`), a second
statement on one line (`let a = 1; let b = 2`), and any new top-level `let` in `app/` or `domain/`
are each their own violation. Strings, comments, template literals and regex literals are skipped,
and `let` inside a function, block, class or `for (…)` header is not module-level state.

`domain-pure`, `host-scope`, `no-lib-from-core`, and anything under `domain/**` are load-bearing: no
waiver may target them, even a justified one. A `waiver-contract` violation rejects that entry and
the underlying rule still fails.

A green run prints `architecture: ok (waivers: N)`; N is the number of entries that actually
suppressed a violation, so a stale waiver is visible in the output and in the tests. The fixture
suite seeds an unjustified waiver (it fails), a justified one (it passes), a `host-scope` fixture
that puts ambient state in `host/` (allowed) and in `app/`/`domain/` (rejected), a `no-lib-from-core`
import from `app/` (rejected), a same-line second binding (rejected), and a new violation inside
each rule. A separate fixture seeds one violation per rule, so a rule that cannot fail is itself a
test failure.

## Mount smoke and host internals

`npm run smoke:mount` (#95) boots a real profile through the pinned host instead of mocking the loader.
`scripts/mount-smoke/probe.mjs` is the one file that imports the host's internals — `runProfile` from
`dsh/lib/profile-boot.js` and the layered env from `dsh-app-boot` — because those are the entry points
`dsh` itself calls to compose a profile; the probe uses them to boot without a model, browser, or
session. `scripts/mount-smoke/host.json` is the single host/pnpm pin (a unit test keeps its `dsh` field
equal to the newest `COMPATIBILITY.md` row), so a host bump can move those entry points and may require
probe adjustments in the same change. The probe also captures `agentPresets.compositionInventory()` for
the four Tower presets so the smoke asserts the enabled shell module per platform (#393): exactly
`@deepseek-ai/dsh-tool-pwsh` on Windows or `@deepseek-ai/dsh-tool-bash` on POSIX for the two writable
presets, and none for the read-only reviewer and survey; a host without `compositionInventory` is
reported unavailable rather than failing the boot.

## #56 definition of done

All epic DoD items now have an executable gate:

- Pure domain share: **39.5%** (7,475 / 18,936 host source lines), enforced by
  `npm run domain:check` (threshold 35%). `npm run domain:metrics` also prints a
  separate client-tier line (root `client.js`, its internal `client.*.js` chunks
  and the historical `ui-bundle` path), so Web-client growth is visible in CI
  output while the share itself still measures the Host architecture.
- `domain/**` imports no fs, child_process, adapters, app, tools, or host infrastructure;
  `domain-pure` is a blocking architecture rule.
- Inside the source roots, only `adapters/vcs-git.js` imports `node:child_process`; only
  `adapters/store-fs.js` imports `node:fs`; both are blocking rules whose files are the only
  `child-process-surface`/`fs-surface` entries in `scripts/architecture-waivers.json`.
- `host`, `app`, and `domain` files stay <= 800 lines; the same ceiling applies to
  root `client.js` and its internal `client.*.js` chunks (`client-size`, the
  merged 3.0 Web client tier); every `tools/**` file stays
  40-200 lines (one handler module per tool; `tools/index.js` is 40-line wiring).
- No `withLock` scope starts a process; the two-phase tests instrument every git call.
- `tools/**` has no status/type/enum literal; vocabulary is owned by
  `domain/vocabulary.js`; the `tools-vocabulary` rule is blocking.
- `validateState` has a four-line body over `domain/state/schema.js` and
  `domain/state/semantics.js`.
- `state.json` and `modes.json` share `adapters/persistence.js` atomic write, token-owned
  lock, dead-PID quarantine, and bounded-wait primitives.
- The in-memory lifecycle runs the real app use cases (init → plan → provision → spawn → complete →
  review → gate → merge → teardown) on an in-memory store and scripted vcs supplied through the
  composition root, with no disk, no git and no `defaultDeps` (#69).
- The eleven host fitness rules are errors, each with a seeded failing fixture; the
  three `client-*` rules form the Web-client tier with one fixture each, and the
  `waiver-contract` rule makes an unjustified exemption blocking as well.

## Non-goals

This layer map is not a dependency-injection container, a service locator, or a
place to register classes by reflection. Ports stay runtime contracts and the
composition root stays the only place that assembles implementations.

Enforced by: `scripts/architecture.mjs` and `ports/index.js`; tests in
`tests/architecture.test.mjs`; gate: `npm run architecture:check`.



