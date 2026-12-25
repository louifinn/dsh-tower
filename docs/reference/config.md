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
the installed Host registry's roster and composition inventory (Host 0.3.0-rc.4 publishes no
tool/read-only metadata for arbitrary presets). `reviewerModel` must name a profile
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

## Automatic cleanup policy and runtime (`worktrees.autoCleanup`, #406/#407/#408/#409/#410/#411)

`worktrees.autoCleanup` is a nested `optional-config` object under the existing `worktrees` section (not a new section or component row; see [Component surface](component-surface.md)). It carries five independent booleans, all counted config keys:

- `enabled` defaults `true`: the automatic-cleanup master switch. `false` disables automatic cleanup only; explicit teardown, state commits, merges and the scheduler are unchanged.
- `includeAbandoned` defaults `false`: explicit opt-in extension for abandoned build/artifact missions (#412). Only with effective `enabled:true` and this key `true` may an abandoned mission enter cleanup, and only after the existing liveness rules prove every non-terminal roster row is `gone` (terminal rows are irrelevant; no such rows is no obstacle): a clean, proven-owned, root-contained, Git-registered main worktree A is removed (no HEAD-equals-merged-tip or merge evidence required; dirty is never forced), a truly `lstat`-missing main worktree B is reconciled without reconstructing any directory, and a roster-recorded review checkout D is discarded only when its entry is non-active/non-reserved, the mission is uniquely abandoned and `includeReviewCheckouts` is also `true` (dirty/detached are disposable). A/B only attempt safe `git branch -d`; success stamps `worktreeRemovedAt` or clears only the owning roster `reviewCheckout`. Normalized `live`/`quiet`/`unknown` with an authoritative catalog keeps `live-owner`; missing/unreadable/non-authoritative/unknown catalog keeps `liveness-unavailable`, never gone. With this key `false` (the default), an otherwise-eligible abandoned row keeps `status-not-merged` (master `enabled:false` keeps `auto-cleanup-disabled`); disabled/opt-out reasons never mask safety or liveness reasons, and pure keeps write no state/activity. It is never required for survey sandboxes or leftovers: category C survey sandboxes (completed or abandoned) are governed by `includeSandboxes` alone and F by `includeLeftovers` alone.
- `includeSandboxes`, `includeReviewCheckouts` and `includeLeftovers` each default `true`: independent category switches for finished surveys' disposable sandboxes (C), roster-recorded disposable review checkouts of merged missions (D), and direct-root leftover shells (F). `includeReviewCheckouts` gates only D and `includeLeftovers` gates only F; neither affects A/B/C/D or the other category. F (#411), with `enabled` and `includeLeftovers` true, considers only direct real child directories of the effective worktree root that are truly empty or hold only Tower-registered `node_modules` directory links whose resolved canonical target identity matches the baseline target recorded by Tower on a mission worktree `nodeModulesLink`. Directories claimed by live state, reserved for an in-flight provision or Git-registered, root regular files/symlinks, outside paths and any real/mixed/unknown content are kept with stable reasons. Unrecorded registered worktrees stay advisory only, appear as kept F rows with reason `registered-worktree`, and are never removed as leftovers. F never reads `includeAbandoned`; categories C and F stay independent of the abandoned opt-in.

A missing `autoCleanup` section, a missing `worktrees` section or `{}` yields all five defaults. A partial object inherits only the keys it omits, and an explicit `false` is preserved: code defaults are overlaid by profile config, then repository config, with no implicit coupling between the five keys. Each raw layer is validated strictly before resolution: a non-plain-object `autoCleanup` (including `null`, array, string, number or boolean) or any non-boolean value for a known key (`null`, `"true"`, `0`, `1`, arrays or objects) fails with `config-invalid`; an unknown nested key fails with `config-unknown-key`. There is no type coercion or silent drop, and this release adds no environment or CLI override and no numeric threshold. Existing validation and profile-only restrictions are unchanged.

The #406 slice added configuration plus a read-only baseline; #407 extended the same read-only facade method with a pure merged main-worktree A/B preview plan; #408 added the default-on Host automatic cleanup runtime for that merged A/B slice; #409 extends the same pure plan, read-only report and single runtime to finished surveys' disposable detached sandboxes (category C); #410 extends them to still-recorded disposable review checkouts of merged missions (category D); #411 extends them to direct-root empty or Tower-registered-link-only leftover shells (category F; parent spec #403). Inside `tower_script`, all five roles can call `tower.repo.cleanup({})` (the internal `cleanup` inspect view) to read the five effective values, state-derived residual inventory (including remaining sandboxes and review checkouts by mission status), the category-E advisory, per-item read-only worktree A/B, survey-sandbox C, review-checkout D and leftover-shell F decisions with by-category/action/reason aggregates, and the bounded recent actual cleanup activity window with explicit truncation plus per-category outcome counts (see [Tools reference](tools.md)); the view itself performs no automatic cleanup, deletion, scheduling, lock or write.

The #408 runtime is owned per plugin instance and disposed with HMR/effect teardown. Any committed Tower state write only arms a fixed 250 ms per-repository debounce (keyed by resolved Git common dir). Production `openTower` attaches the runtime in passive mode only (installing the commit hook, never arming a timer), so pure reads such as `repo.cleanup`/`repo.status`/`tower_inspect cleanup`, dryRun calls and refused or unauthorized calls never arm or trigger cleanup. The one initial round per repository/runtime is armed after the first successful authorized genuinely non-read/non-dryRun operation, or by a durable state commit; this is independent of the mission scheduler and of any live owner agent. The explicit `runtime.attach(tower)` API retains arm-on-attach semantics for explicit embedders/tests only. Effective `worktrees.autoCleanup` settings are snapshotted once at round start; a config change during the debounce window or an in-flight round takes effect on the next normal round. Coalesced notifications run at most one round per repo at a time, with one bounded queued rerun after commits that arrive during a round. The runtime handles merged recorded main worktrees (A/B), since #409 finished-survey disposable detached sandboxes (category C), since #410 roster-recorded disposable review checkouts of merged missions (category D) and since #411 direct-root empty or Tower-registered-link-only leftover shells (category F). A proven live clean A worktree at its recorded merge tip is removed and stamped `worktreeRemovedAt`, with only safe `git branch -d` attempted for its branch; a proven missing merged B record is stamped `worktreeRemovedAt` as `reconciled` and the same safe branch deletion is attempted. Category C applies only when `includeSandboxes` is true (and `enabled` true), the mission is a survey with terminal status `completed` or `abandoned`, still records `sandbox` with no `sandboxRemovedAt`, its absolute recorded path is owned and inside the canonical worktree root, it is the actual Git-registered checkout (for live directories; a proven missing directory needs no per-record registration), and existing liveness rules prove no live owner (`live` or `quiet` keeps `live-owner`; a missing/unreadable/unknown catalog keeps `liveness-unavailable`). It never requires `merged`, a clean checkout, HEAD/merge-tip evidence or `includeAbandoned`. A live sandbox is removed under the repository Git right through the #405 lock-free caller-held-lock helper (bounded retry/force, no lock reacquisition, no state/activity write); after releasing Git authority the runtime takes the short state-write lock, rechecks record ownership/reservations against fresh persisted state (`cleanupSandboxRecordOwnership`), stamps `sandboxRemovedAt`, clears `sandbox` and stale `sandboxCleanupError`, updates `updatedAt`/revision and commits, then appends one best-effort `category:"sandbox"` activity row (`removed`). A proven-missing directory is reconciled without physical deletion and appends `reconciled`. A physical refusal/failure or already-gone race writes no state field at all (no `sandboxCleanupError`), appends only one truthful `failed` sandbox activity row with stable reason and bounded error, never starts a self-retry timer and never blocks other candidates; a later normal attach/state commit may retry it. A crash after deletion before accounting converges on the next normal trigger from the missing directory as `reconciled` without double deletion. Dirty, moved-HEAD, missing-evidence, outside-root, unregistered, non-terminal-survey, live/unreadable-liveness or ownership-ambiguous records are kept without state or activity writes; a failed physical attempt appends only a `failed` cleanup activity row and never writes state or starts a self-retry. Revalidation under the repository Git operation right and a fresh ownership check under the state lock protect concurrent provision/teardown/new owners. Merged category D applies only when `enabled` and `includeReviewCheckouts` are true and the roster entry still records `reviewCheckout` on a row belonging to a `merged` mission whose state is a known inactive state (never `active`, which keeps `review-checkout-active`; never a `reserved` in-flight row or provision reservation claiming the path, which keeps `active-reservation`), with canonical path ownership/root valid and no other state claim or canonical target collision (`ownership-unclear`/existing unavailable reasons). Merged D ignores `includeAbandoned`, never requires a clean tree, attached HEAD/branch or liveness, and allows dirty/detached disposable review checkouts; abandoned D follows the #412 opt-in rules described below. Live deletion uses the #405 lock-free `removeDisposableReviewCheckout` helper under the caller-held Git right with only the validated canonical real checkout target from fresh evidence; dirty files never block and no branch is deleted. After releasing Git authority the short state lock reopens fresh state and clears only that owning roster entry's `reviewCheckout` once when `cleanupReviewCheckoutRecordOwnership` still proves the same merged mission, unique roster name/mission id/path, inactive unreserved state and no new claim/reservation; claim and reservation path spellings are expanded across the configured lexical root and canonical real root (F342-1), and the runtime normalizes fresh claim paths through their nearest existing canonical ancestor so alias-spelled worktree/sandbox/review claimants (including unsupported third aliases) cannot evade the recheck. `reviewCommit` and every other field stay intact and state revision/updatedAt bump once. One best-effort `category:"review-checkout"` activity row is appended only after the commit: `removed` for real deletion (or an actually removed empty residual shell), `reconciled` for a proven-missing directory compensated without double deletion; no branch note is emitted. A physical refusal/failure, injected low-level failure or `already-gone` race writes no state field and appends only one truthful `failed` review-checkout row with stable reason/bounded error, never self-triggers and never blocks sibling A/B/C/D candidates; a later ordinary trigger may retry or reconcile. A new owner/reservation before deletion keeps the checkout; one appearing after deletion before the state lock is never cleared or overwritten. Category F (#411) applies only when `enabled` and `includeLeftovers` are true. It considers only direct real child directories of the effective worktree root, never the root itself, regular root files, symlinks at root, outside paths or nested content. Under the repository Git right the runtime re-reads fresh persisted state and filesystem facts, re-asks the same pure plan for the exact configured direct-child path, then revalidates again immediately before any destructive call: root canonical identity and direct-child membership, every current entry's Tower link registration and target identity against the recorded baseline target, each link with lstat plus canonical target identity just before its own `unlink`, and zero remaining directory entries before non-recursive `rmdir`. A truly empty shell is removed with non-recursive rmdir only; a link-only shell unlinking removes validated links, never follows them, and removes only the now-empty directory without touching the target. State-referenced, reserved or Git-registered directories (including advisory-only E orphans) and mixed/real/unregistered/dangling/retargeted/unverifiable/unknown content are kept with stable F reasons. A successful F removal writes no mission/roster state and appends exactly one best-effort `category:"leftover"`, `outcome:"removed"` activity row with no mission id or branch note; a real failed/partial attempt writes no state and appends exactly one truthful `failed` row (`reason:"removal-failed"` plus bounded error) and never self-triggers a timer or retry. A partially unlinked shell that is now empty is reclassified by a later ordinary trigger and removed once; pure keeps and already-gone races append nothing. `enabled:false` returns before any lock/write/activity/liveness observation; `includeSandboxes:false` only turns otherwise eligible C decisions into `category-disabled` keeps, `includeReviewCheckouts:false` only does so for otherwise eligible D decisions, and `includeLeftovers:false` only does so for otherwise eligible F decisions (no deletion/write/activity for the disabled category) while the other categories keep their own switches. Abandoned opt-in for A/B/D (#412) uses this same single debounced runtime, state-write lock discipline, #405 lock-free physical helpers and accounting; it adds no second cleaner/timer and no config key beyond the five. When `enabled` is true and `includeAbandoned` is true, abandoned A/B/D rows that pass every safety check and the existing liveness gate can be shortlisted (`remove` for a clean proven-owned registered A or D directory, `reconcile` for truly-missing B or D). Under the repository Git right the runtime reloads fresh persisted state, re-gathers fresh location/cleanliness/registration facts and the shared read-only liveness observation (the same Host capability as C), and requires the same pure-plan `eligible` decision. Normalized `live`/`quiet`/`unknown` with an authoritative catalog keeps `live-owner`; a missing/unreadable/non-authoritative/unknown catalog keeps `liveness-unavailable`; dirty A keeps `dirty` and is never forced; no HEAD/merged-tip proof is required for abandoned A. After Git authority is released, the short state-write lock reopens fresh state: `cleanupWorktreeRecordOwnership` (A/B) and `cleanupReviewCheckoutRecordOwnership` (D) require the same still-abandoned mission and opt-in (`allowAbandoned`), compare fresh non-terminal roster-row keys with those proven gone under Git authority (a new row keeps `live-owner`), and recheck recorded/canonical ownership and reservations including configured/canonical alias expansion and runtime-canonicalized `extraClaimKeys`; a new owner, reservation or alias-spelled claim is never overwritten. A/B success stamps `worktreeRemovedAt`, updates `updatedAt`/revision and records only the safe `git branch -d` outcome as `branchDeleteError` when retained; `-D` is never used. D success clears only the owning roster entry's `reviewCheckout`, preserving `reviewCommit` and every other field, and never deletes a branch or writes a mission stamp. Exactly one truthful `type:"cleanup"` activity row is appended best-effort after the state commit (`category:"worktree"` `removed`/`reconciled` with branch note for A/B; `category:"review-checkout"` `removed`/`reconciled` for D; abandoned text names the abandoned worktree/mission). A physical refusal/failure writes no state success and appends only one `failed` activity row with stable reason and bounded error, never self-triggers a timer/retry and never blocks siblings; a later normal state commit or authorized trigger may retry. Crash after physical deletion before accounting leaves no stamp/success event; the next normal trigger reconciles vanished abandoned A as B or D as a missing directory without double deletion or duplicate success. With `includeAbandoned:false` these rows are pure keeps: otherwise-eligible abandoned A/B/D reports `status-not-merged`, dangerous or unavailable facts keep their honest reason, and the runtime takes no lock/deletes/writes nothing for them. D additionally requires `includeReviewCheckouts:true`; with it false an otherwise-eligible abandoned D row reports `category-disabled` and is untouched. Master `enabled:false` outranks both opt-in/opt-out and `category-disabled` for otherwise-eligible abandoned rows (`auto-cleanup-disabled`) and returns before any lock/state write/liveness observation/activity. Completed and abandoned survey sandboxes C remain governed solely by `includeSandboxes` and leftovers F solely by `includeLeftovers`; neither requires `includeAbandoned`. Explicit manual `tower_teardown` and manual review cleanup are unchanged.

With the default `enabled: true`, `includeSandboxes: true`, `includeReviewCheckouts: true` and `includeLeftovers: true`, upgrading applies this predicate to existing merged records, existing finished-survey sandbox records, existing merged-mission roster review-checkout records and existing direct-root empty or registered-link-only leftover shells without a new merge: old clean merged worktrees, terminal surveys' disposable sandboxes, inactive merged-mission roster-recorded disposable review checkouts and eligible leftover shells can be reclaimed on the first actual trigger — a durable state commit or the first successful authorized non-read/non-dryRun operation — and never merely because a pure read, dryRun or refused/unauthorized call opened a Tower. Dirty/unprovable worktrees, non-terminal/live/unreadable-liveness surveys, active/reserved/unclear review checkouts, mixed/real/unregistered/changed/dangling/unknown leftover content and disabled categories stay untouched. To keep old trees, sandboxes, review checkouts or leftover shells, set `worktrees.autoCleanup.enabled: false`, or set `includeSandboxes: false` to stop only category C, `includeReviewCheckouts: false` to stop only category D or `includeLeftovers: false` to stop only category F while keeping default A/B cleanup (profile or repository config) before starting and attaching a version that supports automatic cleanup; there is no migration marker or grace period. `enabled: false` stops all automatic cleanup work (no locks, writes or activity) but never changes explicit manual `tower_teardown`, manual review cleanup or scheduler behaviour; `includeSandboxes: false` reports `category-disabled` for otherwise eligible C items, `includeReviewCheckouts: false` does the same only for otherwise eligible D items and `includeLeftovers: false` does the same only for otherwise eligible F items, performing no action/write/activity for that disabled category while A/B and the other category semantics are unchanged. All five keys are classified in [surface-budget.md](surface-budget.md) and [component-surface.json](../../scripts/component-surface.json).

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
`kept` and the checkout it did create is disposed of by path. A caller that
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
  the dual CI gate enforces. The committed baseline is
  [`scripts/perf-baseline.json`](../../scripts/perf-baseline.json), recaptured by #406/R446 for the 3.0 facade
  with the real harness defaults `--reps 15 --warmup 2` from clean
  `15a23d2fbb27fae64b3738b53c64aa0e3383eada` on a shared Windows host: **84 call-SLO rows** — 14 real
  `tower_script` rows per fixture across six fixtures, including the measured read-only `repo.cleanup`
  cleanup baseline. Its worst measured row is an `injected-slow-disk` doctor row at p99 **220 ms**. The
  default 30,000 ms is about **136×** that worst row. It is a coarse catastrophic-regression bound only,
  intentionally not the 1000 ms SLO target and not the 300 ms Phase-1 hot-tool goal; the gate does not
  enforce 300 ms. The previous M323 recapture (78 rows from `c3ef7d5`, worst p99 389 ms) and the #349-era
  90-row `dad096a` baseline (worst `injected-slow-disk/tower_script operational read[doctor]` 252 ms,
  measured removed direct tools) and #348-era 72-row `8d5eed3` baseline (11,150 ms) are history only,
  retained in the [#349 performance report](../operations/perf-349.md).
- `perf.baselineRegressionTolerancePct` (natural, `0..1000`, default `200`): the **relative
  regression tolerance** against the committed baseline. For a positive tolerance a row is a
  baseline regression only on a **sustained** slowdown: its measured p99 **and** its measured
  median p50 must each exceed the allowance computed from the matching baseline statistic,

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
  `[tail-spike]` note, so the gate never hides what it skipped. `0` keeps its strict meaning: any
  p99 increase fails, the noise floor is inactive and no median bound applies. A zero baseline with
  any positive measured p99 is an unbounded regression. The default relative allowance is up to a
  tripling because five-sample p99 jitter can double under shared-runner noise (#312); that headroom
  keeps the gate from becoming a load flake while a real drift still fails. The noise floor was
  added by the #349 rework (lead finding F197) after an independent clean-tip run measured 18 ms
  against a 4 ms baseline row; neither guard widens the relative allowance of a large baseline.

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
   above) against the committed baseline (`perf.baselineRegressionTolerancePct`). The committed
   baseline was measured on a shared Windows host with the harness defaults `--reps 15 --warmup 2`
   on clean `15a23d2` (#406/R446 recapture of 84 rows including `repo.cleanup`), not in a quiet lab;
   the #347 harness is the measurement oracle. Precise SLO
   tracking belongs to the benchmark report and a noise-controlled or scheduled precision bench,
   never to a single noisy shared-runner p99. `perf:gate` checks only the coarse ceiling and the
   baseline regression rule and does **not** enforce the 300 ms Phase-1 target or the 1000 ms sync
   target.
3. **Async admission** stays ADR 0013's gate, unchanged: synchronous p95 > 120 s, or more than 5%
   of calls approaching their declared deadline, or git-mutex wait > 60 s in more than 10% of
   merges, and only after the optimization dossier, residual lower-bound argument and independent
   `fully-optimized` verdict. Those numbers are policy thresholds of that gate, not `perf` knobs,
   and meeting a `perf` SLO never admits a tool to async.

### Dual gate, baseline and waivers

`node scripts/perf-gate.mjs --report <report.json>` compares a full harness report with the committed
baseline `scripts/perf-baseline.json` (schema `dsh-tower.bench-tools.baseline` v1, generated by
`node scripts/bench-tools.mjs --reps 15 --warmup 2 --baseline scripts/perf-baseline.json`). It resolves
this `perf` section from the schema defaults overlaid by the repository layer at
`<git-common-dir>/dsh-tower/config.json` when that file exists (`resolveTowerConfig`), the same way
Tower resolves repository tuning; with no repository file the schema defaults apply, and an
invalid repository layer (including an explicit `null` threshold) is an explicit error instead of
silently falling back to defaults. It exits `0` on a pass
and `1` on a fail or invalid input, printing concise `perf gate:` lines; `--json` emits the
machine-readable result. A row breaches on **absolute ceiling** when measured p99 >
`perf.ciCoarseCeilingMs`, and on **baseline regression** when its measured p99 exceeds the
allowed p99 described above (both the relative allowance `perf.baselineRegressionTolerancePct`
and, for a positive tolerance, the 50 ms noise floor; strict any-increase at tolerance `0`); the
failure names the tool, view (when any), fixture, variant, measured and baseline p99, tolerance,
computed regression, the noise floor in force and the allowed p99. Both classes are evaluated
independently, so a row can carry both. A missing or malformed report, baseline, waiver file or row set, a schema or
version mismatch, duplicate or missing rows and a measurement configuration that differs from the
baseline are explicit errors, never a silent pass.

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
an honest advisory `warn` that says so, never a pass. See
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
