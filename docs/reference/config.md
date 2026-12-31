# Config reference

Every key is optional; defaults reproduce the shipped behavior. Unknown top-level keys are rejected.
`section` and `allowAgentControl` are legacy aliases for `mode.promptSection` and
`mode.allowAgentControl`. A legacy alias only fills a gap: when both forms are set, the canonical
`mode.*` key wins.

Two component-shaped switches left the config form (#133/#135): `docs.board` is now the `tower-board`
component row and `archive.enabled` is now the `tower-archive` component row. A config that still sets
either one fails with `config-unknown-key` and an upgrade note naming the replacing row; the tuning
keys (`docs.boardLocation`, `archive.afterDays`, `archive.maxMissions`) stay here.

## Layers and precedence

Lowest precedence first:

1. code defaults (the generated [Config reference](config.generated.md)),
2. profile config (the Cordis patch that mounts `dsh-tower` passes it to `apply()`),
3. repository config at `<git-common-dir>/dsh-tower/config.json` (usually `.git/dsh-tower/config.json`),
4. per-call tool arguments such as `worktreeRoot` and `timeoutMs`.

The repository layer is read every time a Tower tool opens a repository, so a repository can tune
review, merge, worktree and spawn policy without editing the profile. It uses the same JSON shape as
the profile config (the same groups and the legacy aliases) and is merged group by group: repo keys
win, profile keys survive when the repo does not set them. `tower.repo.status({})` inside `tower_script` reports
`config.path` and `config.repoConfigPresent`.

```json
{
  "review": { "mode": "required", "maxRoundsPerReviewer": 3 },
  "merge": { "timeoutMs": 1800000 },
  "worktrees": { "root": "D:/tower-worktrees" },
  "spawn": { "reviewerPreset": "tower-reviewer", "maxDepth": 2 }
}
```

`review.mode` is the review policy: `off`, `optional` or `required`. The 2.6-era boolean alias
`review.requireReview` was physically removed in 2.8.0: a profile or repository config that still sets
it is rejected with `config-unknown-key`, and the error names `review.mode` plus the mapping (`true` →
`required`, `false` → `optional`) as the upgrade remedy. There is no second review key to keep
consistent any more. A repository layer is resolved on its own: it may relax review, but a profile
with `review.mode:off` never registered `tower.review.submit`, so a repository cannot raise its own mode.

The Plugins-page control shows the policy exactly as the runtime resolves it: `review.mode` decides,
and an unset mode displays Optional (the default). Saving a choice writes only `review.mode` in the
same profile patch, so there is no deprecated alias to normalize.

The same three choices are available on the Plugins page, in the `dsh-tower` configuration
section: **Off**, **Optional** (the default) and **Required**, each with a one-line description of
its effect. That control writes the profile config through the Host settings form, so the accepted
value is reflected on the page without a manual file edit.

One live change cannot rebuild the mounted tool surface: a profile that started with review off did
not register `tower.review.submit`. Switching to Optional or Required through the page immediately changes
the merge gate, but the review tool itself appears only after a restart (or a profile reload); the
control states that after such a save.

The `mode.*` group is session-scoped, not repository-scoped: it is accepted in the repository file
for schema compatibility but only the profile config controls the Tower-mode prompt and the
model-controlled toggle. A malformed file, a non-object value, unknown top-level keys, or a value that
violates the declared schema (for example `merge.timeoutMs` below 1000) fail with the stable
`config-invalid` / `config-unknown-key` tool error codes.

## Web UI switch (`ui.enabled`, #276)

3.0.0 merges the Tower Web UI into the main `dsh-tower` package as one root Client entry
(`client.js` and its internal `client.*.js` chunks); the separate `tower-ui` component row and the
private `dsh-tower-ui` package identity/version are retired. `ui.enabled` is a strict boolean
(default `true`) and the single profile-level switch for every rendered Tower UI surface: tool
cards, composer dock, mode-aware denied-tool rows, mode chip, overlay status strip, the read-only
native session-panel Tower section and the UI dictionary under the root `dsh-tower` locale
namespace. When it is `false` none of those surfaces or UI dictionary entries register, while the
review-policy settings form, config validation and every Host tool, mission, gate and state path
keep working. `null`, strings, numbers and other non-boolean values fail with `config-invalid`
instead of coercing or falling back to the default. The key is profile-only: a repository config
containing `ui` is rejected with `config-invalid` (one browser page serves every repository), and
the profile value is synced to the Client so a live change disables or re-enables the surfaces
without remounting the Host plugin. A legacy profile that still lists the old separate UI bundle
is warned by doctor's `legacy-ui-bundle` row for one minor compatibility window (3.0.x; remove
before 3.1.0); while that legacy module is registered the root entry skips its duplicate UI
registration so surfaces can never double-register.

## Model pool, defaults and the operating rule (ADR 0027, #359)

Model routing is profile-owned tuning. The profile defines a named pool and the defaults that select it:

```yaml
spawn:
  models:
    cheap:
      provider: deepseek-account
      model: deepseek-flash
      description: Routine implementation and surveys.
      reasoningEffort: low
      fallback: [strong]
    strong:
      provider: deepseek-account
      model: deepseek-pro
      description: Hard implementation and review.
      maxTokens: 8192
  defaults:
    worker: cheap        # pool alias or inherit; omitted inherits the parent session
    reviewer: inherit    # omitted inherits the tower/current model
    survey: cheap
  followMain: false      # true adds the reserved inherit choice to runtime context
  rule:
    enabled: false
    text: ''
    requireApproval: true
  agentCanEditRule: false
```

- Each `spawn.models.<alias>` requires non-empty `provider` and `model`; `description`, `reasoningEffort`, `maxTokens` (positive integer) and `fallback` are optional and any other route key is rejected. `inherit` is reserved and cannot be an alias.
- `spawn.defaults.{worker,reviewer,survey}` each name a defined pool alias or `inherit`. A repository config may only select those three values; `spawn.models`, `spawn.followMain`, `spawn.rule` and `spawn.agentCanEditRule` are profile-owned and rejected with `config-invalid` in a repository file. A repository selection must reference a profile-defined alias, and the live Host allowed-route set still applies.
- `fallback` is a direct ordered list of pool aliases only: candidates are deduplicated with the primary, at most four candidates including the primary are allowed, later candidates' own fallback lists are never expanded, and `inherit` is never a fallback candidate. Every candidate must exist in the pool and satisfy the Host allowed routes.
- Per-spawn selection is the optional strict `spawnModel` on `tower.agent.spawn` and `tower.agent.takeover` only: a pool alias or `inherit`; omit it for the role default. `mission.plan` and every other method never accept or bind a model. The resolved alias is `override` when `spawnModel` was supplied, otherwise the default selection (`default`); if a later direct fallback candidate starts, the recorded source is `fallback`.
- The removed 2.x keys `spawn.workerModel`, `spawn.reviewerModel` and `spawn.surveyModel` are never read or silently mapped. A profile or repository config containing one fails load/save/spawn with `config-unknown-key` and a dated migration note naming `spawn.models` and `spawn.defaults.<worker|reviewer|survey>`; define named routes under `spawn.models` and select them under `spawn.defaults` instead. A repository still cannot define the pool.

**Host validation and fallback.** When Host `subagentModelSelection.enabled` is true with a non-empty allowed list, `allowedRoutes()` must contain every pool alias's provider/model; violations fail config load/save with `model-route-not-allowed`, doctor's `model-routing` row reports them, and spawn rejects them (a repository default selecting a newly disallowed alias reports the repository path). Catalog membership from `ctx.llm` is best-effort and advisory: doctor warns for unlisted models or an unavailable catalog, the Host adapter may still accept them, and the actual spawn is authoritative. Tower never reads or uses the Host `defaultModel`/`defaultRoute()`. Unknown aliases report `model-alias-unknown`; a single failed/denied primary reports `model-route-unavailable` or `model-route-not-allowed`; two or more failed direct attempts report `model-fallback-exhausted`. Fallback advances only when an attempt fails before a child is started (model resolution/route/pre-start errors such as an unavailable provider or quota at activation); argument, ACL, domain, cancellation and post-start failures never advance it, and a started child is never switched. Classification is positive against installed Host error codes: route/model/provider/quota/availability codes are eligible, while typed non-route failures such as `UNSUPPORTED_CAPABILITY`, `CONTINUATION_UNAVAILABLE`, `UNAUTHORIZED`, `INVALID_REQUEST`, `MODEL_SELECTION_DISABLED` or `INVALID_MODEL_SELECTION_SETTINGS` never retry another alias, retain their own code end to end (with the original Host error as cause) and are never rewritten to `model-route-unavailable`, `model-fallback-exhausted` or `tool-internal`. A present Host selection service whose live `allowedRoutes()` throws — rc.4 throws `INVALID_MODEL_SELECTION_SETTINGS` for enabled empty/malformed/duplicate `allowedModels` — or returns a malformed/empty/duplicate list fails closed with `model-selection-invalid` at config load, repository open, real spawn before any candidate activation, and doctor as a `fail`; only a valid disabled setting or a genuinely absent service is unrestricted.

**Provenance.** Every spawn records the requested alias, source, actual provider/model/reasoningEffort/maxTokens, every attempt and failure code (with bounded, secret-sanitized error text) and outcome `started|failed`. The same object is stored as the optional roster `modelAssignment` and mission `latestAssignment` and summarized in bounded activity. Inspection (`agent.roster`/`agent.get`/`mission.get`) projects new rows as `{known:true,status:"recorded",...}` and legacy rows without the additive fields as `{known:false,status:"unknown"}`; state remains schema v5 because the fields are optional and strictly validated when present. Started assignments record the effective child options after the Host's parent merge, not only fields named by the alias: parent `maxTokens` from `agent.options` is inherited even when the route changes unless the alias sets `maxTokens`; parent `reasoningEffort` is kept only when the resolved provider/model equals the parent's route (from `model.current()`) and the alias names no effort; explicit alias `reasoningEffort`/`maxTokens` override both. An `inherit` spawn records `inherited:true`, the parent route/reasoningEffort/maxTokens when the live Agent exposes them (otherwise null provider/model and known maxTokens), and sends no explicit `agentOptions`. A failed `inherit` candidate still persists a valid `inherited:true` failed assignment with null route and its attempt/failure code. In-place `context:"worker:<name>"` resume sends no new route and keeps the prior truthful assignment; if the caller explicitly passes a differing `spawnModel`, the receipt keeps the prior assignment and adds a `modelWarning` explaining that the already-started child was not switched and a fresh spawn is needed.

**Runtime context and `rule.set`.** On each request the Host receives a bounded `tower:model-routing` runtime-context contribution outside the stable `tower_script` schema: current pool alias names, descriptions and reasoning efforts (pool section at most 3,500 characters; both the heading's mention of the reserved choice and the `- inherit` entry appear only when `spawn.followMain:true`, so with false the rendered context never mentions `inherit`), plus enabled `spawn.rule.text` verbatim (at most 12,000 characters); total at most 16,384 characters, `interpolate:false`. The provider re-reads the live resolved config, so a volatile `spawn.rule.text` edit takes effect on the next request without remounting or changing the method schema. `rule.set` is synchronous, tower-only and requires `spawn.agentCanEditRule:true`; its strict input contains only `text` (never `enabled`, permissions or other config). With `spawn.rule.requireApproval` true (the default) the tower collects approval through Host `userQuestions`; a missing channel, policy-blocked approval or unavailable answerer returns `approval-unavailable`, a declining/custom answer returns `approval-declined`, and no refusal writes config or audit. Approval is persisted only through the Host settings API (`ctx.settings.mutate('tower-host', [{op:'set', path:['spawn','rule','text'], value}], expectedRevision)`), and Tower appends a structured `type:"rule"` audit activity row with actor, source, old/new SHA-256 hashes and lengths, time and approval state. Direct profile YAML edits are never performed by Tower.

Doctor adds the read-only `model-routing` row: it fails for invalid pool/defaults/fallback/rule shape, removed 2.x keys, or pool routes outside the live Host allowed set; it warns for advisory catalog gaps and passes with a summary of pool aliases, defaults, followMain, rule state, `agentCanEditRule` and allowed-route policy.

## Scheduler and plan auto-review (`scheduler`, `plan.autoReview`, #263/#267, ADR 0018/0021)

The autonomous mission-DAG scheduler is **default enabled** (`scheduler.enabled: true`) and shares
`spawn.maxLiveWorkers` as its only concurrency budget. `scheduler.autoMerge` defaults **false**: a
gate-clear completed mission is surfaced as awaiting an explicit merge; setting it true only lets the
scheduler call the same existing merge gate, never bypass it. `scheduler.fallbackIntervalMs`
(default `30000`, 1000–3600000 ms) is the Host-internal bounded fallback tick timer; it is not a
model-facing wait surface. Note that `scheduler.autoMerge` does not force work through review,
acceptance, blockers, tests or base checks.

`plan.autoReview.enabled` defaults **false**: when off no plan-review gate, round or verdict event is
created and plan/spawn behaviour is unchanged. When on, `plan.autoReview` carries `reviewerPreset`
(default `tower-reviewer`), `reviewerModel` (default `""`; **required when enabled**), `maxRounds`
(default 3, 1–10), `timeoutMs` (default 120000) and `onReviewerError: "needs-human"`. Every reviewer
error, timeout, malformed output, non-independent identity, unverified preset or ambiguous route
fails closed to needs-human; the reviewer can only return `pass` or `needs-human` and a pass is bound
to one plan revision **and claimed digest** (same-revision legacy drift discards the verdict).
`reviewerPreset` accepts only the built-in read-only `tower-reviewer` composition verified through
the installed Host registry's roster and composition inventory (Host 0.4.0-rc.1 publishes no
tool/read-only metadata for arbitrary presets). On DSH 0.4 the reviewer returns its verdict as
one raw JSON object in the final assistant text (no structured output schema is sent); Tower
reads the text ContentBlocks safely and fails closed on a non-`completed` `stopReason` or
malformed output. `reviewerModel` must name a profile
`spawn.models` alias explicitly; empty/`inherit` no longer falls back to `spawn.defaults.reviewer`,
and the configured provider/model and the actual child's resolved route must both differ from the
live tower/planner route. The actual resolved route is recorded on the review/state/event. The
fallback timer is armed on attach and rearmed after every firing. A needs-human/exhausted commit
lets the Host runtime open one detached `tower-plan-review` question (pass/revise/reject) against
the live owner session when `userQuestions` is available; a revise selection records opinion only
and waits for explicit `mission.revisePlan` edits. See [scheduler.md](scheduler.md) for the full
contracts and release-environment smoke caveats.

These keys are tuning/settings, not component rows: `scheduler.enabled`, `scheduler.autoMerge`,
`scheduler.fallbackIntervalMs` and `plan.autoReview` are classified in
`docs/reference/surface-budget.md` and `scripts/component-surface.json`. Full behaviour, the
editability matrix, admission policy and human loop are documented in
[scheduler.md](scheduler.md).

## Automatic cleanup (`worktrees.autoCleanup`, #406–#412)

Automatic cleanup is **on by default** in the next supporting 3.0 pre-release candidate, `3.0.0-rc.4`
(#408–#412, parent spec #403). This section is the configuration contract. The task-oriented
explanation of triggers, categories, evidence, opt-in consequences, failures, recovery and upgrade
preservation is in the [Automatic cleanup guide](../guide/automatic-cleanup.md); every report field,
stable reason and per-class precedence is in the [Tools reference](tools.md).

### Keys and defaults

`worktrees.autoCleanup` is a nested `optional-config` object under the existing `worktrees` section,
not a new section, component row or model-facing tool (see [Component surface](component-surface.md)).
It is allowed in both profile config and repository config. All five leaves are counted config keys
and independent strict booleans:

| Key | Default | What it controls |
|---|---|---|
| `worktrees.autoCleanup.enabled` | `true` | Master switch for all automatic cleanup. `false` stops only automatic work: no automatic locks, state/activity writes or deletions. Explicit manual teardown, merges, state commits and the scheduler keep their existing behavior. |
| `worktrees.autoCleanup.includeAbandoned` | `false` | Explicit opt-in for abandoned-mission A/B main worktrees and D review checkouts. It requires effective `enabled: true` plus the existing liveness proof described below; D also requires `includeReviewCheckouts: true`. It is never required for C survey sandboxes or F leftover shells and is ignored for merged D. |
| `worktrees.autoCleanup.includeSandboxes` | `true` | Gates only category C: finished (`completed` or `abandoned`) surveys' disposable detached sandboxes. C never reads `includeAbandoned`. |
| `worktrees.autoCleanup.includeReviewCheckouts` | `true` | Gates only category D: roster-recorded review checkouts. Merged D ignores `includeAbandoned`; opted-in abandoned D requires both this key and `includeAbandoned: true`. |
| `worktrees.autoCleanup.includeLeftovers` | `true` | Gates only category F: direct real child directories of the effective worktree root that are truly empty or hold only Tower-registered target-identity-matching `node_modules` links. It never enables or disables A/B/C/D. |

The generated per-key rows, types and defaults are in the
[generated Config reference](config.generated.md). The effective combination decides the action:

| Class | Item | Automatic action and its gates |
|---|---|---|
| **A** | Recorded merged live main worktree | With `enabled: true`, `remove` only a proven-owned, clean, root-contained, Git-registered checkout whose readable full HEAD equals the recorded merge tip; then attempt safe `git branch -d` only and stamp `worktreeRemovedAt` in the state commit after both (a branch refusal or failure is retained as `branchDeleteError`). A readable different HEAD is `head-moved`; absent, stale, inconsistent or unreadable merge-tip/HEAD evidence is `merge-evidence-missing`; dirty is never forced. |
| **B** | Recorded merged main worktree whose directory is gone | With `enabled: true` and a readable Git catalog, `reconcile` a valid, owned, root-contained record proven absent by `lstat`; attempt safe `git branch -d` only, then stamp `worktreeRemovedAt` in the state commit (a branch refusal or failure is retained as `branchDeleteError`); never reconstruct the directory. No per-record registration, cleanliness or HEAD proof is required. |
| **C** | Finished survey sandbox | With `enabled` and `includeSandboxes` true: for `completed` or `abandoned` surveys still recording an absolute `sandbox` and no `sandboxRemovedAt`, proven ownership/root placement and no live owner under the existing liveness rules, discard a live Git-registered sandbox (`remove`) or compensate a proven-missing directory (`reconcile`). Dirty/HEAD are irrelevant; `merged` and `includeAbandoned` are not required. Success sets `sandboxRemovedAt`, clears `sandbox` and stale `sandboxCleanupError`. |
| **D** | Roster-recorded review checkout | With `enabled` and `includeReviewCheckouts` true: for a unique `merged` mission's known inactive, unreserved roster entry with proven canonical ownership/root and a readable Git catalog (for both live registration and missing-directory reconciliation), `remove` a live checkout (dirty/detached allowed) or `reconcile` a proven-missing one. Success clears only that entry's `reviewCheckout`; `reviewCommit` and other fields stay, no branch is deleted. Abandoned D additionally requires `includeAbandoned: true` and the liveness proof. |
| **E** | Git-registered worktree inside the root that state neither records nor reserves | Advisory only as `unrecorded-worktree`; never an executable candidate and has no opt-in key. F keeps registered worktrees as `registered-worktree`, including E orphans. |
| **F** | Direct-root leftover shell | With `enabled` and `includeLeftovers` true: `remove` a real direct child directory of the canonical root that is truly empty, or whose only immediate entries are Tower-registered `node_modules` symbolic links/junctions belonging to that shell and resolving to the recorded baseline directory target. No state claim, provision reservation or Git registration may match. Success unlinks validated links without following targets, then uses non-recursive `rmdir`; it writes no mission/roster state and appends one `leftover` `removed` activity. |
| **G / H / I** | Root regular files/symlinks or non-worktree content; worktrees outside the root; branches without an eligible recorded worktree | Never automatically deleted. F only considers direct real child directories of the effective root; H outside-root worktrees and I standalone branches have no cleanup path. |

There is no per-repository worktree count cap, no target count, no quantity-based blocking of
provisioning or scheduling, and no numeric cleanup threshold. Inventory counts are diagnostic only.

### Layering, partial objects and strict validation

A missing `worktrees` section, a missing `autoCleanup` section or `{}` resolves all five defaults. A
partial object inherits only the keys it omits, and an explicit `false` is preserved. Each key is
resolved independently in this order: **code defaults < profile config < repository config**.
Both layers may tune these keys; a repository's explicit value wins over the profile's value for
that key. In particular, a profile `enabled: false` does not prevent a repository from explicitly
setting `enabled: true`. The authoritative result is the effective `settings` in the read-only
report. To keep old checkouts, make the effective master switch `false` before starting and
attaching the upgraded build: set it in repository config for that repository, in profile config for
every repository that does not override it, or in both.

Every raw layer is validated strictly before resolution and defaults are not used to repair invalid
input:

- a non-plain-object `autoCleanup` — `null`, an array, a string, a number or a boolean — fails with
  `config-invalid`;
- any of the five known keys given a non-boolean value — including explicit `null`, `"true"`, `0`,
  `1`, an array or an object — fails with `config-invalid`; there is no coercion or silent fallback;
- any unknown nested key fails with `config-unknown-key`; a typo is never silently ignored.

There is **no environment-variable, CLI or per-call override** for any cleanup setting. The report
input is strict empty `{}` (or no argument): passing `enabled`, `view` or any other key is refused
with `invalid-argument` before the handler. Existing profile-only restrictions on unrelated keys
(for example `ui.enabled`) are unchanged.

### Runtime, timing and upgrade behavior

One cleanup runtime is owned per Host plugin instance and disposed with HMR/effect teardown. It is
independent of the mission scheduler and of any live mission owner; it never starts the scheduler.
Work is per repository, keyed by resolved Git common dir and executed from the repository's
main-checkout-rooted Tower, so different repositories have independent windows and in-flight state
while one repository is strictly serial. The attached Host process must be running; there is no
daemon, fallback scanner or cross-process worker.

Production attachment is **passive**: `openTower` installs the state-commit hook without arming a
timer. Pure reads such as `repo.cleanup`, `repo.status`, doctor, gate and roster views,
dryRun previews and refused or unauthorized calls never arm or run cleanup. A repository's
initial automatic round is armed by the first durable Tower state commit through that hook, or at
most once per repository/runtime by the first successful, authorized, genuinely non-read and
non-dry-run `tower_script` facade operation. The explicit public `runtime.attach(tower)` API keeps arm-on-attach
semantics for explicit embedders/tests only and is idempotent for the same Tower; production
`openTower` never calls it. Background job Towers and approved-takeover Towers also attach only
passively; their durable commits reach the same hook.

The round uses a fixed **250 ms** debounce window from the first real notification for that repo.
Later notifications during the window coalesce into that same round and never reset or extend it.
At most one round runs per repository at a time; notifications while it is running only set one
queued-rerun flag (a boolean, never a growing queue). After a round that observed the flag, one
bounded rerun drains against fresh persisted state; a notification arriving during that rerun can
request another convergence round, and the drain stops when a round finishes with no new request. Effective settings are snapshotted once at round start; a config change during the window or
an in-flight round takes effect on the next normal round. A state-changing cleanup success (A/B/C/D) writes ordinary state
through the normal commit hook and may therefore schedule one final convergence round, which finds
the already stamped/cleared record and writes nothing. F writes no state and triggers no rerun. No candidates or kept-only candidates write
no state, append no cleanup activity, do not bump revision and never self-perpetuate. Disposal
cancels future timers, drops future notifications and cooperatively aborts in-flight work; after a
restart or HMR reload a new runtime attaches passively and recomputes from persisted state on the
next normal trigger.

**Upgrade note.** With the defaults, the first real trigger after the upgraded build attaches can
immediately reclaim pre-existing eligible records: clean merged recorded main worktrees at their
recorded merge tip, provably missing merged records, finished surveys' disposable sandboxes, merged
missions' inactive disposable roster review checkouts, and direct-root empty or registered-link-only
leftover shells. No new merge is required. There is no migration marker, grace period, new state
field or requirement for an existing stamp. To preserve old trees, sandboxes, review checkouts or
leftover shells, set effective `worktrees.autoCleanup.enabled: false` before starting and attaching
`3.0.0-rc.4`; category alternatives are `includeSandboxes: false` (C only),
`includeReviewCheckouts: false` (D only) and `includeLeftovers: false` (F only), while abandoned
A/B/D are already excluded by default `includeAbandoned: false`. For A/B main worktrees, dirtiness or a
moved HEAD keeps the worktree, and missing or inconsistent merge evidence blocks removal; other
safety keeps such as ownership-unclear, unregistered, outside-root, unknown and disabled apply where
relevant with their honest stable reasons. Finished survey sandboxes remain in scope under
`includeSandboxes: true`, dirty or detached D review checkouts remain disposable, and
`includeAbandoned: false` excludes only abandoned A/B/D. Deleted clean checkouts cannot be recovered by the cleaner.

### Failures, recovery, state and manual/archive separation

Only real outcomes are recorded. A real deletion appends a `cleanup` activity row with outcome
`removed`; compensation for a proven-missing directory appends `reconciled`; an actual failed
physical attempt appends `failed` with a stable `reason` (`removal-refused`, `removal-failed` or
`removal-already-gone`) and bounded raw `error`. A physical failure writes no state success stamp,
field clearing, revision bump or legacy error field (C/D do not write `sandboxCleanupError` or a new
error field); F may have partially unlinked validated links before an unlink/rmdir failure and still
writes no state, logging one truthful `failed` `leftover` row with reason `removal-failed`. Failures
before any destructive attempt (lock/Git-authority error, disposal, unavailable observation) are
kept or logged and create no state/activity outcome. Pure keeps, disabled rounds and already-gone F
races append no cleanup event; a failure for one candidate does not stop other candidates.

There is **no active retry queue, backoff timer, maximum-attempt policy or low-frequency fallback
scan**. The existing low-level disposable-removal helper keeps its bounded transient retry budget
inside one physical attempt; that is not a retry strategy for failed cleanup candidates. A later
normal trigger — a durable state commit or a successful authorized non-read/non-dry-run operation —
re-evaluates fresh evidence and may retry. A failure writes no state and cannot self-trigger. If
physical deletion succeeds but the state commit fails or the process stops before accounting, no
stamp or success event exists; the next normal trigger observes the absent directory and reconciles
it as B / a missing C sandbox or D checkout, or reclassifies the F shell, without deleting twice
and without an outbox or pending journal. For A/B/C/D success, the state commit lands first and the
activity row is appended best-effort afterward; a crash between them may omit the history event while
the committed state remains authoritative. F has no state commit and appends its `removed` event
best-effort after physical removal, so a crash before that append can omit the event while the shell
is already gone.

`state.json` is authoritative for what remains; cleanup adds no new state field, counter,
`lastCleanup`, outbox or migration marker, and the state schema stays v5. `activity.jsonl` is
best-effort bounded history subject to the existing `activity.maxBytes`/`activity.retention`
rotation, never an inventory or lifetime counter. Cleanup never invokes archive and archive policy
is unchanged; existing stamps written by cleanup (for example `worktreeRemovedAt` or cleared
sandbox/review fields) may satisfy archive's existing eligibility, after which archive decides on
its normal path under its own policy. Turning automatic cleanup off does not disable manual
`tower.repo.teardown({})`, manual review cleanup, merges, state commits or the scheduler; automatic
cleanup never replaces or proxies those operations. No backup, snapshot or restore is created.

### Read-only report: `tower.repo.cleanup({})`

Inside `tower_script`, all five roles can call `await tower.repo.cleanup({})` (the internal
`cleanup` read concern). It is read-only with strict empty input, no default async and no
human gate. It returns `{ view: "cleanup", settings, inventory, advisory, plan, activity }`:

- `settings` — the five effective booleans after layering, including explicit profile/repository
  `false` values;
- `inventory` — state-only residual counts of still-recorded main worktrees, sandboxes and roster
  review checkouts, grouped by mission status (with `unlinked` for a roster checkout whose mission
  is absent). Inventory stays visible for every switch value;
- `advisory` — category E: Git-registered, state-unrecorded/unreserved worktrees strictly inside
  the effective root, or `available: false` with a stable reason and no inferred items;
- `plan` — the pure read-only preview `{ category: "cleanup", readOnly: true, decisions, aggregates }`
  from fresh facts under current settings: A/B `worktree`, C `sandbox`, D `review-checkout` and
  F `leftover` rows, each with `category`, `missionId`, `path`, `action` (`remove`, `reconcile` or
  `keep`), stable machine `reason` and separate `advisories`, plus counts by category/action/reason
  and advisory. `eligible` accompanies a presently allowed `remove`/`reconcile`. A safety keep
  (`dirty`, `head-moved`, `merge-evidence-missing`, `survey-not-finished`, `live-owner`,
  `liveness-unavailable`, `review-checkout-active`, `active-reservation`, `state-referenced`,
  `registered-worktree`, the `leftover-*` reasons, `not-registered`, `path-outside-root`,
  `ownership-unclear` or explicit unavailable reasons) always stays honest. Disabled reasons replace
  only otherwise-eligible actions: master off gives `auto-cleanup-disabled` (even over category or
  abandoned opt-out), category off gives `category-disabled` for C/D/F, and default
  `includeAbandoned: false` gives `status-not-merged` for otherwise-eligible abandoned A/B/D while
  C and F still ignore that key. The report never executes a `remove`/`reconcile` decision;
- `activity` — bounded recent actual cleanup window from the newest activity rows (fixed
  `tailLimit: 200`, any activity type), projected to real `type: "cleanup"` `events` with
  `removed`, `reconciled` or `failed` outcome, category, mission/path when applicable, failed
  `reason`/`error`, and A/B `branch: { name, outcome: "deleted" | "retained", error? }`. It carries
  `truncated` (`true` older rows exist before the window, `false` whole readable tail visible,
  `null` unavailable), `inspected`, window-only `totals`, `branches`, and zero-initialized
  per-category `byCategory` counts. Unreadable tail returns `available: false`,
  `reason: "activity-tail-unavailable"` and infers no events. It is never a lifetime ledger.

The call never cleans, deletes, modifies Git/files, appends activity, bumps revision, acquires a
lock, arms a timer, invokes the runtime or schedules work; it is diagnostic only. Full output
shapes, stable reason vocabulary, aggregates and per-class predicates are in the
[Tools reference](tools.md#read-only-cleanup-report-towerrepocleanup-406407408409410411412);
the generated method/ACL entry is in the
[generated tower_script reference](tower-script.generated.md).

## Forge and PR landing (`forge`, `landing`, #266, ADR 0020)

Four keys in two sections were added by M327; both default to the pre-existing branch-only behaviour. They are classified `optional-config` in `scripts/component-surface.json` and are not component rows. **No token, credential or secret key exists in the schema**: unknown keys such as `forge.token` or `landing.tokens` are refused with `config-unknown-key`.

- `forge.provider`: `none` (default) or `github`. `none` keeps branch-only landing and forge-by-default off; `github` enables Tower's built-in adapter (REST with a resolved token, else `gh api` with the CLI's own auth). A pure-forge PR planning refusal (missing provider, remote, adapter/credential capability or unusable review gate) throws `forge-unavailable` and retains the aggregated problems/nextAction plus the forge class in `details`; a plan that also has non-forge problems stays aggregated `invalid-argument` with the forge row preserved. There is no automatic fallback.
- `forge.remote`: git remote name (default `origin`, validated as a safe remote name). Its configured URL must identify a credential-free GitHub `owner/repo` (`https`/`ssh`/SCP or `ssh://git@github.com/...`). Local paths, other hosts, query/hash fragments and URLs with userinfo are refused. The raw URL is never echoed in errors or state.
- `landing.default`: `branch` (default) or `pr`. Applied to newly planned missions that omit `landing`; `pr` is stored on the mission, while omitted `branch` leaves the legacy mission shape unchanged. Existing missions are never switched by a later config change. Planning/updating to `pr` also requires the Tower review gate to be usable (`review.mode` not `off`, and no `reviewPolicy:"none"` exemption for build missions) and is refused up front otherwise. Changing `landing` through `mission.update` is tower-only: workers and other non-tower roles get `not-authorized` before any preflight or write.
- `landing.mergeMethod`: `merge` (default), `squash` or `rebase`. Passed to the provider merge together with the accepted head SHA. If the repository's merge settings do not support the method, `landing.land`/`mission.merge` reports `method-not-allowed` with the supported list and merges nothing.

Credentials resolve per call with the fixed internal `GITHUB_TOKEN` reference: first through `resolve('GITHUB_TOKEN')` on the optional Host Cordis `credentials` service obtained with `ctx.get('credentials')`; a throwing `resolve` fails closed as `unauthenticated` with no fallback. If the service is absent/unreadable, has no `resolve`, or returns no non-empty string, the adapter uses the Host process `process.env.GITHUB_TOKEN`; if still empty it falls back to the `gh` CLI's own credential store through `gh auth status`/`gh api`. There is no config key for tokens or environment-variable names. A repository `dsh-tower/config.json` may set `forge.*`/`landing.*` like profile config; secret keys are rejected in every layer. See [forge.md](forge.md) for the full lifecycle, state fields, events, blockers and boundaries.

## All keys and defaults

The key list, each resolved default and the one-line meaning are generated from
`domain/config/schema.js` into [Config reference (generated)](config.generated.md). That page is the
single source for this information: add or change a key and its `.description()` in the schema, then
regenerate with `npm run docs:generate:config`. `npm run docs:check:generated:config` fails when the
generated page drifts, when a key or default is missing from it, or when this page grows a per-key
default table again.

The shipped `cordis.patch.yml` overrides two code defaults: `init.autoGitInit` and
`mode.workspaceLock` are `true` in the bundled patch. Even when enabled, `init.autoGitInit` only
lets the Host ask the human through `userQuestions` and then run `git init` plus one empty initial
commit at a non-Git session cwd after an explicit `initialize` answer (#275). It also pins `send.interruptDefault` to
`false`, so a plain `tower.agent.send` never stops a running agent; pass `interrupt:true` explicitly to
interrupt. Every other value in the generated page is what the resolver returns before repository
config.

`spawn.nodeModules` controls dependency visibility in a provisioned worktree (#218). It defaults to
`none`: the worktree has no `node_modules`, so dependency-installing or dependency-checking commands
cannot run there. `link` makes `tower.agent.spawn` create `<worktree>/node_modules` as a junction to the
baseline checkout's installed `node_modules` before the roster reservation commits, and records
`{target, path, createdAt}` on `mission.worktree.nodeModulesLink` and the roster row. The target must
already exist: a missing target refuses the spawn with `invalid-argument` and a remedy, and an
existing unrecorded path is refused rather than overwritten. Teardown unlinks the recorded link only
while its canonical resolved target still matches the recorded `target` (never its target or any
directory); a link whose resolved target differs or cannot be verified is treated as unrecorded and
kept. If top-level inspection is unavailable or unreadable (missing or throwing `readdir`/`lstat`, or
an entry `lstat` failure other than `ENOENT`/`ENOTDIR`), teardown fails closed and keeps the checkout
with the uninspectable entry or path named. `tower.repo.doctor({})` reports a dangling,
missing, replaced, retargeted, unverifiable
or unrecorded link under the `worktree-links` check. Because the link resolves to
the baseline install, the worktree sees the same dependency versions without a second install; a
worker that must install its own dependencies should keep `none`.

`spawn.preflightTimeoutMs` bounds the whole `tower.agent.spawn` pre-flight with one deadline (#237): the
queue for the repository plus every read and write the spawn performs up to the roster reservation
committing — the descendant catalog, the roster, the ownership check, the preset list, provisioning
and test admission. It is not a per-await timeout, so a hundred fast reads share the same budget as
one slow one; the default is 180000 and both a floor (`1000`) and a ceiling (`600000`) refuse a bound
that cannot protect a call. The default is sized for the one catalog read a pre-flight can still
make: since #239 the observe phase reads only the parents of the mission's own non-terminal roster
rows, so a fresh spawn reads no catalog at all, while a takeover reads the one parent session
catalog it must, and the Host validates that read against the parent's whole session log — measured
at tens of seconds for a 42.85 MB log, with a two-parent pre-flight here not finishing inside 30 s
and completing at 180 s. When the deadline expires the call fails with
`[tower:spawn-unavailable]` and `details: {phase, elapsedMs, rollback}`, where `phase` is one of the
frozen names in `SPAWN_PREFLIGHT_PHASES` (`queue`, `open`, `resolve`, `observe`, `roster`,
`ownership`, `services`, `provision`, `discovery`, `reserve`, `activate`, `record`). An expiry in
`observe` says so explicitly: it names the phase, the elapsed time and the catalog read as the slow
part, and tells the caller to retry or raise this key — it does not suggest enabling a subagents
service that answered. The deadline
stops the pre-flight rather than just returning early: the writes it had already made are released
before the failure is returned — the roster reservation it wrote, the worktree it created, a detached
sandbox — and `details.rollback` reports each as released, removed, `none` or, when a step could not
be undone, `kept` with the path and the reason. A worktree the mission already owned before the call
is never removed; a child that was already started is never reported as unstarted. Since #245 the
same pre-flight also stops when the caller aborts the call signal: the failure is the catalogued
`cancelled` code (not `spawn-unavailable`) and the message says whether a worker was started, with
`details.agent:{name, agentId}` when one was. The declared outer `ToolDefinition.timeoutMs` for
`tower.agent.spawn` is the ceiling over this key plus 60000 ms of activation slack — 660000 ms, because
the declaration is fixed at registration while the effective config can be any accepted value
(#246) — so a Host timeout policy and the internal budget agree for every legal key; the other
budgets derive their bound the same way from their documented maxima (see
[tools.md](tools.md#cancellation-and-declared-budgets-245-246)). A reviewer is the
case that reads oddly but is correct: it borrows the reviewed mission's completed branch worktree for
its briefing and creates only the detached review checkout, so `details.rollback.worktree` says
`kept`. Before Host activation has been requested, the checkout it created is disposed of by path.
After the durable Host activation request has been recorded without a child id, rollback keeps that
checkout too and reports `details.rollback.reviewCheckout` as
`kept at <path>: Host activation was requested and the child may exist`. A caller that
cancels its own signal gets the same error with a `cancelled` message instead of waiting for the
deadline. The same key bounds how long a spawn may wait behind another spawn for the same
repository; that failure reports `phase: "queue"` with `{waitedMs, depth}`, and
`tower.repo.status({})` exposes the live queue as `spawn.depth` and `spawn.oldestWaitMs`.

The release itself is bounded: the refusal waits up to two seconds for an in-flight phase to observe
the abort, and reports the release as it stands at that moment. When the unwind is still running,
`details.rollback` is `{status: "pending", note}` rather than a per-artifact report — the activity
log records what was released once it finishes, so a `pending` rollback is a reason to read the log,
not a reason to assume the writes survived. Phases before the first write (`pending`, `queue`,
`open`, `resolve`, `observe`, `roster`, `ownership`, `services`) carry no `rollback` key at all,
because nothing had been written yet.

`lockHolds.maxBytes` and `lockHolds.retention` bound the lock-hold telemetry log at
`<git-common-dir>/dsh-tower/lock-holds.jsonl` exactly like the `activity.*` pair bounds `activity.jsonl`
(#224): a 4 MiB cap and 5 kept segments by default, `0` disables rotation and leaves the single
unbounded file. Both logs share the `<file>.<index>` segment naming, so one reader covers them.
Rotation happens at the next lock release, inside the telemetry append that already runs after the lock
is released: a rotation failure never blocks or fails the release, it is reported once to
`activity.jsonl`, and every later release retries it. `tower.repo.doctor({})` samples one bounded
window (at most 64 KiB in total: the live file's tail first, then the newest rotated segments) instead of
reading the whole log, names that sample window beside the total size, and warns once the live file is
past twice the cap — that is what a failing rotation looks like.

`diagnostics.timing` (boolean, default `false`) is the opt-in per-call timing envelope
(#271). When it is on, every Tower tool result carries exactly
`{requestedAt, completedAt, durationMs}` in epoch milliseconds, and a refused Tower call
carries the same object on the thrown error while its message and `[tower:<code>]` prefix
stay unchanged. The two mode guards can only return their reason string, so an enabled
denial appends ` [timing: {"requestedAt":…,"completedAt":…,"durationMs":…}]` after the
otherwise unchanged reason. The three values are measured around the handler, so
`completedAt` is never before `requestedAt` and `durationMs` is the exact difference; the
envelope is added after the tool's own value, so `ctx.emit` and the board refresh still
see the untimed result. Nothing is persisted: no state field, no activity line, no
review or evidence row. With the key off (the default) the same call returns the same
bytes as before, with no `timing` key at all. A tool result that already has its own
`timing` field is a contract bug, not something to overwrite, so the wrapper raises a
`TypeError` naming #271 instead of replacing it.

## Performance thresholds (`perf`, #348)

`perf` holds the tunable latency thresholds read by the tool-latency benchmark report from #347, the
advisory `perf-latency` doctor row and the dual CI performance gate. Every key is a bounded natural
number with a schema description; an out-of-range, fractional or wrongly typed value fails with
`config-invalid`, an unknown key under `perf` fails with `config-unknown-key`, and
`resolveTowerConfig` returns the resolved section with all four defaults filled in. The exact
type/default/bound column is owned by [Config reference (generated)](config.generated.md); the
four keys are classified `optional-config` (tuning, not a capability row; no new tool).

- `perf.syncP99TargetMs` (natural, `1..600000`, default `1000`): the **advisory synchronous SLO
  target** for each call-SLO row's measured p99. The p99 is the nearest-rank quantile over the raw
  `durationMs` samples the #347 harness measured on the real registered handlers; nothing is
  estimated. The benchmark report records the measured p99; the advisory doctor `perf-latency` row
  compares the recorded rows against this key. The
  Phase-1 hot-tool goal of p99 ≤ 300 ms for the listed tools (#349) is an optimization target, not
  a separate config knob. The CI gate never asserts this key as a hard shared-runner target.
- `perf.asyncAcceptanceP99TargetMs` (natural, `1..600000`, default `200`): the **acceptance SLO
  target** for an asynchronous tool call's p99. The #347 benchmark harness records only synchronous
  call-SLO rows and measures no async admission latency, even though 2.13.0 adds opt-in async
  tools, so the doctor row validates this key and reports it as `not applicable (no async tool
  measured)`. No code compares a row against it and it is not an async-admission switch; async
  execution is governed by [ADR 0013](../adr/0013-durable-jobs-and-wakeups.md).
- `perf.ciCoarseCeilingMs` (natural, `1..600000`, default `30000`): the **coarse absolute ceiling**
  the dual CI gate enforces on the report's own runner class. The committed baseline is
  [`scripts/perf-baseline.json`](../../scripts/perf-baseline.json), baseline v2 (#417): each capture is
  one coherent measurement environment, every row is tagged with its `runnerClass`, and mixed-host
  rows cannot be committed. The primary capture is the complete **84 call-SLO rows** measured by the
  real harness defaults `--reps 15 --warmup 2` on GitHub-hosted `ubuntu-latest`
  (`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`, runner image `ubuntu-26.04` version
  `20261214.36.1`, linux/x64, Node v24.9.0, clean source `7e321da12787474b661bfe645cb2c3aab4c04579`):
  14 real `tower_script` rows per fixture across six fixtures, including the measured read-only
  `repo.cleanup` cleanup rows. Its worst row is `many-worktree/tower_script[cleanup]` at p99 **276 ms**; the default 30,000 ms is about **108×** that worst row. A separate complete local
  Windows capture (`local:local:windows-10:windows-x64:node24`, clean source commit recorded in its
  own provenance, CPU/load context recorded, per-row reference samples) is kept in
  `additionalCaptures` as its own class and is never compared with the Linux rows or spliced into
  them. Cross-class reports are explicit gate errors. The ceiling is a coarse catastrophic-regression
  bound only, intentionally not the 1000 ms SLO target and not the 300 ms Phase-1 hot-tool goal; the
  gate does not enforce 300 ms and never scales this absolute ceiling by runner load. The earlier
  mixed-host 84-row baseline (Windows `15a23d2` plus separately recaptured Linux cleanup rows), the
  M323 recapture (78 rows from `c3ef7d5`, worst p99 389 ms), the #349-era 90-row `dad096a` baseline
  (worst `injected-slow-disk/tower_script operational read[doctor]` 252 ms, measured removed direct
  tools) and the #348-era 72-row `8d5eed3` baseline (11,150 ms) are history only, retained in the
  [#349 performance report](../operations/perf-349.md).
- `perf.baselineRegressionTolerancePct` (natural, `0..1000`, default `200`): the **relative
  regression tolerance** against the committed baseline of the **same runner class**. For a positive
  tolerance a row is a baseline regression only on a **sustained** slowdown: its measured p99 **and**
  its measured median p50 must each exceed the allowance computed from the matching baseline
  statistic,

  `allowed = baseline + max(baseline × tolerancePct / 100, 50 ms)`

  so the fixed **50 ms absolute noise floor** keeps a single-digit-millisecond shared-runner
  scheduling hiccup (for example 4 ms → 18 ms at the default 200%, or 4 ms → 54 ms on the exact
  boundary) from failing the gate, while a genuine jump beyond the floor (4 ms → 55 ms) still
  breaches. The relative branch is cross-multiplied so an exact percentage boundary is not a
  float-rounding breach. The median bound was added for lead finding F199: a p99 drawn from five
  measured samples is the row maximum, so the very first `perf` CI run failed two rows that
  sampled `[5, 5, 362, 5, 5]` and `[7, 7, 8, 229, 7]` against 28 ms and 46 ms baselines — single
  hiccups reported as 1192.86% and 397.83% regressions while every other row measured three to
  four times faster than the Windows baseline. Such a row now passes and is named in an ignored
  `[tail-spike]` note, so the gate never hides what it skipped. **In-job reference sample (#417):**
  the harness measures a code-independent 10 ms timer workload immediately before and after every row
  (`referenceMs`; baseline captures that predate it use the nominal healthy 10 ms fallback). For a
  positive tolerance, when the measured reference reaches at least 1.25× the baseline reference for
  the same class, the gate scales the baseline p99/p50 by the measured ratio (capped at 8×) before
  applying the relative allowance and floor. This is never silent: every affected row enters JSON
  `loadAdjustments` and is printed as a `[runner-load]` note with both reference values and the
  effective baselines, and breach text carries the factor. A code regression does not slow the timer
  reference, so a sustained regression still fails at normal load; the absolute ceiling is never
  scaled. `0` keeps its strict meaning: any p99 increase fails, the noise floor is inactive, no
  median bound applies and no load scaling is applied. A zero baseline with any positive measured
  p99 is an unbounded regression. The default relative allowance is up to a tripling because
  five-sample p99 jitter can double under shared-runner noise (#312); that headroom keeps the gate
  from becoming a load flake while a real drift still fails. The noise floor was added by the #349
  rework (lead finding F197) after an independent clean-tip run measured 18 ms against a 4 ms
  baseline row; neither guard widens the relative allowance of a large baseline.

### Two (in fact three) threshold sets stay separate

1. **Target SLOs** describe how fast a tool should be: synchronous call p99 ≤ 1000 ms (Phase-1 hot
   tools p99 ≤ 300 ms) and, for async tools, acceptance p99 ≤ 200 ms plus per-kind job SLOs. The
   #347 harness records measured p99 for synchronous rows only; 2.13.0 ships opt-in async tools
   (`#259`, `#260`, `#262`), but no async admission latency is measured here, so the doctor row
   compares the latest report against the sync target and reports the async target as not
   applicable. No gate compares measured rows against these targets; admission of sync paths is
   governed by ADR 0013's separate thresholds.
2. **The CI dual gate** describes when a shared runner fails the build: the coarse absolute
   ceiling (`perf.ciCoarseCeilingMs`) plus the relative comparison (with the 50 ms noise floor
   and explicit in-job reference load scaling above) against the committed baseline capture of the
   **same runner class** (`perf.baselineRegressionTolerancePct`). The primary capture is the
   coherent Linux CI measurement with harness defaults `--reps 15 --warmup 2` on
   `github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24` from clean `7e321da` (84 rows); the
   separate local Windows capture is another explicit class, never spliced rows, and both are
   maintained artifacts rather than a quiet-lab measurement; the #347 harness is the measurement
   oracle. Precise SLO tracking belongs to the benchmark report and a noise-controlled or scheduled
   precision bench, never to a single noisy shared-runner p99. `perf:gate` checks only the coarse
   ceiling and baseline regression rule on the matching class and does **not** enforce the 300 ms
   Phase-1 target or the 1000 ms sync target.
3. **Async admission** stays ADR 0013's gate, unchanged: synchronous p95 > 120 s, or more than 5%
   of calls approaching their declared deadline, or git-mutex wait > 60 s in more than 10% of
   merges, and only after the optimization dossier, residual lower-bound argument and independent
   `fully-optimized` verdict. Those numbers are policy thresholds of that gate, not `perf` knobs,
   and meeting a `perf` SLO never admits a tool to async.

### Dual gate, baseline and waivers

`node scripts/perf-gate.mjs --report <report.json>` compares a full harness report with the baseline
capture of the same runner class from `scripts/perf-baseline.json` (schema
`dsh-tower.bench-tools.baseline` v2, generated by `node scripts/bench-tools.mjs --reps 15 --warmup 2
--baseline scripts/perf-baseline.json` on that class; additional classes are stored explicitly in
`additionalCaptures`). It resolves this `perf` section from the schema defaults overlaid by the
repository layer at `<git-common-dir>/dsh-tower/config.json` when that file exists
(`resolveTowerConfig`), the same way Tower resolves repository tuning; with no repository file the
schema defaults apply, and an invalid repository layer (including an explicit `null` threshold) is
an explicit error instead of silently falling back to defaults. It exits `0` on a pass and `1` on a
fail or invalid input, printing concise `perf gate:` lines including a provenance line naming both
sides' runner class, label, image and recorded CPU/load context; `--json` emits the machine-readable
result with `reportRunner`, `baselineRunner`, `baselineRunnerClasses`, `loadAdjustments` and
`sameRunnerClass`. A row breaches on **absolute ceiling** when measured p99 > `perf.ciCoarseCeilingMs`,
and on **baseline regression** when its measured p99 exceeds the allowed p99 described above (both
the relative allowance `perf.baselineRegressionTolerancePct` and, for a positive tolerance, the
50 ms noise floor and explicit runner-load scaling; strict any-increase at tolerance `0`); the
failure names the tool, view (when any), fixture, variant, measured and baseline p99, tolerance,
computed regression, the noise floor in force, the allowed p99 and, when scaled, the reference
values/factor/effective baselines. Both classes are evaluated independently, so a row can carry
both. Every primary or additional baseline capture must carry its own valid complete `measurement`
block (R467); report parameters are checked against the matched capture. A missing or malformed
report, baseline, waiver file, row set or capture measurement, a schema or version mismatch,
duplicate or missing rows, missing runner provenance, mixed-host rows, a cross-class report (no
baseline capture matches the report runner class) and a measurement configuration that differs from
the matched capture are explicit errors, never a silent pass or a foreign-host comparison.
`node scripts/perf-gate.mjs --reports <run1>,<run2>,...` (repeat `--reports` or comma-separate)
evaluates real report files from independent measurements through the same production gate and
publishes a `stable-pass`/`stable-fail`/`flipped` determinism summary; a verdict flip is a nonzero
failure.

A breach fails unless the caller **explicitly references** a dated, named waiver record with
`--waiver <id>` (repeatable or comma-separated) against `scripts/perf-waivers.json` or
`--waivers <path>`. Each record names its owner, `date` (grant) and `expires` (last valid day,
inclusive), a non-empty `reason`, and an exact `scope` of `tool`, `view` (`null` for a tool
without a view), `fixture`, `variant` and `breach` (`absolute-ceiling` or `baseline-regression`).
It suppresses only that exact row and breach class: the other class on the same row and every
other row still fail. Wildcards (`*`, `?`), empty or blanket scopes, missing owners or reasons,
malformed dates and expiry before grant are rejected as malformed; unknown, expired, malformed or
unreferenced waiver records never suppress anything, and referencing an unknown, malformed or
expired id is itself an error. There is no auto-waive, no "ignore all" and no blanket waiver. The
record schema and an example are in
[testing.md](testing.md#dual-performance-gate-348); the release process is in
[release.md](../guide/release.md#performance-gate-and-waivers-348).

The doctor `perf-latency` row reads the latest recorded report at
`<git-common-dir>/dsh-tower/perf-latest.json` (the per-repository Tower state directory, beside
`state.json`). Record it locally or in the CI perf job with
`node scripts/perf-gate.mjs --report <report.json> --record-latest`; with no recorded report the row is
an honest advisory `warn` that says so, never a pass. When the recorded report carries #417 runner
provenance the advisory row also names its runner class (label, OS, image when recorded). See
[doctor.md](doctor.md#doctor) for the row details.

## Example

```yaml
- id: tower-host
  name: 'dsh-tower'
  config:
    mode:
      allowAgentControl: true
      sectionAppend: 'Team conventions: tests are mandatory.'
      workspaceLock: true
    review:
      maxRoundsPerReviewer: 3
    merge:
      timeoutMs: 1800000
    spawn:
      models:
        strong:
          provider: deepseek-account
          model: deepseek-pro
          description: Hard implementation and review.
          reasoningEffort: high
      defaults:
        worker: strong
        reviewer: inherit
```

The optional capabilities (`tower-skills`, `tower-batch`, `tower-import`,
`tower-leases`, `tower-tests`, `tower-hmr`, `preset-tower-reviewer`) are switched
from the plugin page, not from a config key. The keys that used to switch them
(`tools.expose*`, `dev.hotReload`) were removed in 2.4.0 and are rejected as
unknown keys.

## Looking up the effective schema

`cordis_inspect_query` with `Config.listConfigs({ name: "dsh-tower" })` returns the projected JSON
Schema once the plugin declares `Config` (this release does).
