# Automatic cleanup (`worktrees.autoCleanup`)

> **Upgrade warning — automatic cleanup is on by default and acts without a grace period.**
> The next supporting 3.0 pre-release candidate, `3.0.0-rc.4`, contains #408–#412. Once that build is started and its Host plugin is attached to a repository, the first real cleanup trigger (a durable Tower state commit or the first successful authorized mutating, non-dry-run Tower operation — not a pure read) can immediately reclaim **pre-existing** merged worktrees and other records that satisfy the same evidence rules below. There is no migration marker, no grace period, and no existing stamp is required. To preserve old checkouts, set `worktrees.autoCleanup.enabled: false` in profile config and/or the repository config **before starting and attaching that build**. Clean checkouts already deleted by cleanup cannot be recovered by Tower. For A/B main worktrees, dirty, moved, unprovable and unknown items stay. `includeAbandoned: false` excludes only abandoned A/B/D; completed or abandoned survey sandboxes remain in scope under `includeSandboxes: true`, and dirty or detached review checkouts remain disposable. Use the read-only `tower.repo.cleanup({})` report to inspect settings, inventory, decisions and recent events; it never cleans, writes or arms cleanup.
>
> `3.0.0-rc.4` is the next candidate described by this page. This is not a claim that it is published, tagged, CI-green, or that 3.0.0 is stable.

Automatic cleanup is the default-on 3.0 behavior of the Host runtime (#408–#412, parent spec #403). It reclaims only bounded, evidence-backed kinds of leftover worktree data. `state.json` is the authoritative record of what remains; `activity.jsonl` is bounded, best-effort history. The cleaned checkouts and branches are not backed up or archived first.

## What it cleans — and what it never touches

The letters A–F are the specification's category names; the report uses machine category names `worktree` (A/B), `sandbox` (C), `review-checkout` (D) and `leftover` (F).

| Class | Item | What automatic cleanup may do |
|---|---|---|
| **A** | A recorded, still-existing main worktree of a `merged` mission | Remove it only when it is proven clean, owned, inside the effective worktree root and the actual Git-registered checkout at its recorded merge tip. The record is stamped `worktreeRemovedAt`; only safe `git branch -d` is attempted. |
| **B** | A recorded main worktree of a `merged` mission whose directory is already gone | Reconcile the record by stamping `worktreeRemovedAt` as `reconciled`; try only safe `git branch -d`. The directory is never recreated. |
| **C** | A finished survey's disposable sandbox | For a `completed` or `abandoned` survey that still records `sandbox`, with no live owner and valid ownership/root placement, discard the sandbox (or reconcile a proven-missing directory for it). Dirty state is allowed. |
| **D** | A review checkout still recorded on a roster entry | For a `merged` mission (or an explicitly opted-in abandoned mission) with a known inactive, unreserved roster entry and valid ownership/root placement, discard the checkout or reconcile a proven-missing directory. Dirty or detached checkouts are allowed. |
| **E** | A Git-registered worktree inside the root that Tower state neither records nor reserves | **Advisory only** in the report as `unrecorded-worktree`. It is never a removal candidate and has no opt-in switch. The report's F rows also keep registered worktrees as `registered-worktree`. |
| **F** | A direct real child directory of the effective worktree root that is a leftover shell | Remove it only when it is truly empty, or contains only Tower-registered `node_modules` directory links whose resolved target identity matches the recorded baseline target. |

The following are **never automatically deleted**:

- **E** — unrecorded registered worktrees (advisory only; no opt-in key exists).
- **G** — regular files and symbolic links directly under the root, and other non-worktree content that does not have the F shell shape.
- **H** — Git worktrees outside the effective worktree root.
- **I** — branches that have no eligible recorded worktree. A branch is considered only as the recorded branch of an A/B removal or reconciliation, and only through safe `git branch -d`.

Tower has **no per-repository worktree count cap**, does not evict down to a target count, and does not block provisioning or scheduling because inventory is large. Counts in the report are diagnostic only.

## When automatic cleanup runs

The Host creates one cleanup runtime per plugin instance; it is not a model-callable tool and never starts the mission scheduler. Its work is keyed by each repository's resolved Git common directory, so different repositories have independent timers and in-flight state while one repository is strictly serial.

**Production attachment is passive.** Opening Tower for a repository installs the state-commit hook but arms no timer. Pure reads such as `tower.repo.cleanup({})`, `tower.repo.status({})`, doctor, roster or gate views, dry-run previews and refused or unauthorized calls do not arm or run cleanup.

A repository's first automatic round is armed by either of these real triggers:

- a **durable Tower state commit**, through the installed commit hook (any committed state write, not only a merge or a cleanup success);
- the **first successful, authorized, genuinely non-read and non-dry-run Tower facade operation** (normally a mutating `tower_script` call, never a pure read or dry-run), which arms at most one initial round per repository/runtime.

Background job and approved-takeover Towers also attach passively, so their durable commits reach the same hook. The explicit embedder/test API `runtime.attach(tower)` keeps arm-on-attach semantics for explicit callers only; production `openTower` never calls it.

Consequences:

- **No new merge is needed for existing records.** After the upgraded build attaches and the first real trigger above occurs, the initial round evaluates pre-existing state under the same rules. There is no grace period, no migration marker and no existing stamp requirement.
- **The first round is debounced by a fixed 250 ms window** measured from the first real notification for that repository. Later notifications in the window coalesce into that round and never reset or extend the window.
- **At most one round runs per repository at a time.** A commit arriving during a round does not start a concurrent round; it sets one queued-rerun flag (a boolean, never a growing queue). After a round that observed the flag, the runtime drains one bounded rerun against fresh persisted state. A notification arriving during that rerun can request one more convergence round; the drain stops when a round finishes without a new request.
- **Success converges.** A state-changing cleanup success (A/B/C/D) writes ordinary state through the normal commit hook, which can schedule one final convergence round. That round finds the stamped or cleared record and writes nothing. F writes no state so it schedules no hook; a round with no candidates, or with only kept/disabled candidates, writes no state, does not bump `revision`, appends no cleanup event and does not self-perpetuate.
- **The runtime is independent of the mission scheduler.** Pausing or disabling the scheduler, or having no live mission owner agent, does not stop cleanup. The attached Host process must be running; there is no daemon or cross-process worker.
- **Effective settings are snapshotted at round start.** A config change during the 250 ms window or an in-flight round takes effect on the next normal round, not mid-round.
- **Stopping, HMR reload or restart cancels future timers.** Disposal drops future notifications and cooperatively aborts in-flight work before its late checkpoints; work already past its last checkpoint may still finish a committed success state write and best-effort event. After a restart a new runtime attaches passively and waits for the next durable commit or successful authorized mutation, then recomputes from persisted state and fresh Git/filesystem facts. There is no in-memory pending journal across a restart.

## Configuration

`worktrees.autoCleanup` is a nested object under the existing `worktrees` section. It is allowed in both profile config and repository config (`<git-common-dir>/dsh-tower/config.json`, usually `.git/dsh-tower/config.json`). The five keys are independent strict booleans:

| Key | Default | Effective role |
|---|---|---|
| `enabled` | `true` | Master switch for all automatic cleanup. `false` disables automatic cleanup only: no automatic locks, state/activity writes or deletions. Explicit manual teardown, merges, state commits and the scheduler keep working. |
| `includeAbandoned` | `false` | Explicit opt-in for abandoned missions' A/B main worktrees and D review checkouts. It never gates C or F, and merged D ignores it. |
| `includeSandboxes` | `true` | Gates only C, finished surveys' disposable sandboxes. C never reads `includeAbandoned`. |
| `includeReviewCheckouts` | `true` | Gates only D. For an opted-in abandoned mission, D requires both `includeAbandoned: true` and `includeReviewCheckouts: true`. |
| `includeLeftovers` | `true` | Gates only F, direct-root leftover shells. It does not enable or disable A/B/C/D. |

Effective gating by category:

- **A/B merged:** `enabled: true`.
- **A/B abandoned:** `enabled: true` and `includeAbandoned: true`, plus proof under the liveness rules.
- **C:** `enabled: true` and `includeSandboxes: true` (both `completed` and `abandoned` surveys).
- **D merged:** `enabled: true` and `includeReviewCheckouts: true`.
- **D abandoned:** `enabled: true`, `includeAbandoned: true`, `includeReviewCheckouts: true` and proof under the liveness rules.
- **F:** `enabled: true` and `includeLeftovers: true`.

Switches never mask danger. A disabled switch replaces only an otherwise-eligible action: the master off reports `auto-cleanup-disabled`; a category off reports `category-disabled`; an abandoned row not opted in reports `status-not-merged`. A safety keep such as `dirty`, `head-moved`, `merge-evidence-missing`, `live-owner`, `liveness-unavailable`, `review-checkout-active`, `active-reservation`, `registered-worktree`, `state-referenced` or a `leftover-*` reason remains visible even when switches are off.

### Layering and partial objects

Resolution order is **code defaults < profile config < repository config**. Each key is resolved independently:

- a missing `worktrees`, a missing `autoCleanup`, or `{}` yields all five defaults above;
- a partial object inherits only the keys it omits;
- an explicit `false` is preserved at the layer that sets it;
- a repository layer wins over the profile layer for the keys it explicitly sets. A profile `enabled: false` does **not** prevent a repository from explicitly setting `enabled: true`. The authoritative answer is the effective `settings` object in the report.

To keep old checkouts, make the **effective** master switch `false`. Setting `enabled: false` in the repository config is sufficient for that repository even when the profile leaves it at the default; setting it in the profile covers repositories that do not override it. Setting it in both is the conservative choice for a fleet.

Profile example (under the `tower-host` / `dsh-tower` plugin config):

```yaml
worktrees:
  autoCleanup:
    enabled: false
```

Repository example (`<git-common-dir>/dsh-tower/config.json`):

```json
{
  "worktrees": {
    "autoCleanup": {
      "enabled": false
    }
  }
}
```

### Strict validation, no environment or CLI override

Every raw layer is validated strictly before resolution:

- a non-plain-object `autoCleanup` — `null`, an array, a string, a number or a boolean — fails with `config-invalid`;
- any of the five known keys given a non-boolean value — including explicit `null`, `"true"`, `0`, `1`, an array or an object — fails with `config-invalid`; values are never coerced to booleans or silently replaced by defaults;
- any unknown nested key fails with `config-unknown-key`; typos are never silently ignored.

There is **no environment-variable, CLI or per-call override** for these keys, and no numeric threshold key. The report's input is strict empty `{}` (or no argument); passing keys such as `enabled` or `view` is refused with `invalid-argument` instead of overriding cleanup per call. Existing profile-only restrictions on unrelated keys (for example `ui.enabled`) are unchanged. Full generated key/default rows are in the [Config reference](../reference/config.md) and [generated config reference](../reference/config.generated.md); the machine contract is in the [Tools reference](../reference/tools.md).

## Evidence, cleanliness and safety by class

All classes use the same pure decision rules for the read-only preview and the executing runtime. The runtime revalidates persisted state and fresh Git/filesystem/liveness facts under the repository Git operation right immediately before mutating each candidate, then releases that right before taking the short state-write lock. Under the state lock it rechecks that the original record still owns the path and that no new claim, owner or reservation appeared; a new owner is never overwritten. Paths are compared as canonical real targets, not string prefixes or basenames.

### A — live merged recorded main worktree

The mission status must be exactly `merged`, with a live recorded `worktree` and no `worktreeRemovedAt`. It is removed only when all of these hold:

- the record is well formed and owns its path, with no other state claim, duplicate canonical target or active provision reservation;
- the canonical real path is strictly inside the canonical effective worktree root, not a symlink/junction redirect, and is the actual Git worktree registered at that target on the recorded branch;
- the worktree is confirmed clean (uncommitted or untracked changes are never forced);
- the expected merge tip is trustworthy durable state evidence: for a Tower PR landing, the recorded forge merge observation has `landing: "pr"`, a valid `landingOrigin`, `pr.state: "merged"`, no stale marker, full-SHA `pr.headSha` and `pr.mergedCommit` matching `mission.mergedCommit`; the expected tip is `pr.headSha`. For a local branch merge, the recorded `mergedCommit` must have exactly two real parents and the recorded baseline must be proven to lie on the first parent's lineage; the expected tip is the second parent. Missing, malformed, stale or inconsistent evidence is `merge-evidence-missing`; Tower does not guess from remote heads or general ancestry;
- the readable full 40-hex worktree HEAD equals the expected tip. A readable different HEAD is `head-moved`; unreadable HEAD is `merge-evidence-missing`.

On success the checkout is removed, `worktreeRemovedAt` and `updatedAt` are stamped, `revision` advances and the branch deletion is attempted with safe `git branch -d` only. A refusal or failure leaves the branch in place with `branchDeleteError`; the top-level outcome is still `removed`, and the event carries `branch: { name, outcome: "retained", error }` rather than a second failure event. Successful branch deletion clears a stale `branchDeleteError`.

### B — recorded merged main worktree whose directory is gone

A missing directory qualifies only when `lstat` proves it absent (not merely unreadable), the record is well formed and owns its path, the expected canonical location is strictly inside the canonical root, there is no competing claim/reservation, and the Git catalog observation is available. It needs no per-record registration match, cleanliness or HEAD probe. An existing directory that is unregistered is not B; it stays under the A rules as `not-registered`.

Success only stamps `worktreeRemovedAt` and `updatedAt`, advances `revision`, reports `reconciled`, and attempts safe `git branch -d`. It does not recreate the directory or modify Git registration.

### C — finished survey disposable sandbox

Only a `survey` mission with status `completed` or `abandoned` that still records a non-empty absolute `sandbox` and no `sandboxRemovedAt` is considered. Its conditions are:

- valid record and ownership: no other state claim, duplicate real target, live-worktree collision, active reservation or missing canonical root; target strictly inside the canonical root;
- no live owner under the existing liveness rules: absence of non-inactive roster rows is `gone`; an authoritative `live` or `quiet` reading keeps `live-owner`; a missing, unreadable, non-authoritative or unknown catalog keeps `liveness-unavailable`, never gone;
- when the directory exists, it must be the actual Git-registered checkout at the canonical target (detached or otherwise; no branch or cleanliness requirement) and the Git catalog must be readable; a proven-missing directory is reconciled only when the catalog is readable.

C does not require `merged`, a clean checkout, merge-tip evidence or `includeAbandoned`. Dirty state does not block it because a survey sandbox is disposable. On success `sandboxRemovedAt` is set, `sandbox` and any stale `sandboxCleanupError` are cleared, `updatedAt`/`revision` advance, and one `category: "sandbox"` event is appended with `removed` or `reconciled`. On a physical failure no state field is written — in particular not `sandboxCleanupError` or `revision` — and only a truthful `failed` event is appended.

### D — recorded roster review checkout

Only a roster entry that still records a non-empty `reviewCheckout` is considered. For a `merged` mission (which ignores `includeAbandoned` and liveness):

- the entry must belong to exactly one current `merged` mission and be in a known inactive roster state — never `active` (`review-checkout-active`), never `reserved` (`active-reservation`), and never an unknown/missing state (`ownership-unclear`);
- no active provision reservation or other state claim may claim the recorded path or canonical target; canonical placement must be strictly inside the effective root;
- an existing checkout must be the single Git-registered worktree at its canonical target; an unavailable or malformed catalog keeps the row; zero matches is `not-registered` and duplicate matches are `ownership-unclear`; a proven-missing checkout directory is reconciled only when the catalog is readable as well;
- dirty files and a detached HEAD never block D, and D never deletes a branch.

On success only that owning roster entry's `reviewCheckout` is cleared; `reviewCommit` and all other row and mission fields are preserved, state `revision` and top-level `updatedAt` advance once, and one `category: "review-checkout"` `removed` or `reconciled` event is appended. A physical refusal/failure writes no state field and appends only one truthful `failed` event. Abandoned D follows the opt-in section below.

### F — direct-root leftover shells

F has no mission dependency: it never requires `merged`, any mission status, cleanliness, HEAD or liveness, and it ignores `includeAbandoned`.

- Only direct real child directories of the effective (canonical) worktree root are candidates. The root itself, regular files, symbolic links at the root, nested directories and outside paths are never candidates.
- A candidate claimed by live state (a live worktree, recorded sandbox or roster review checkout, including configured-root/canonical-root alias spellings) is kept as `state-referenced`. A provision reservation keeps it as `active-reservation`.
- Any Git-registered worktree at the candidate path is kept as `registered-worktree`, even when it is an unrecorded E orphan. Git registration is never F authorization.
- A truly empty directory is removed with non-recursive `rmdir`.
- A non-empty shell is eligible only when every immediate entry is a symbolic link/junction at `<shell>/node_modules` registered by exactly one Tower `worktree.nodeModulesLink` record that belongs to that exact worktree shell, names an absolute recorded baseline target, and resolves to an existing directory whose canonical target identity equals the recorded baseline target. Tower-registered links are unlinked without following their targets, each rechecked immediately before unlinking; only after a fresh directory read proves the shell empty does `rmdir` run.
- Any other content keeps the whole shell, with a stable reason such as `leftover-file`, `leftover-directory`, `leftover-unregistered-link`, `ownership-unclear`, `leftover-link-not-directory`, `leftover-link-unresolvable`, `leftover-link-unverifiable`, `leftover-link-mismatch` or `leftover-unknown-entry`. Unknown or partially unreadable content is never assumed empty.

Success writes no mission or roster state, does not fire the state hook and appends one `category: "leftover"` `removed` event. A failed or partial attempt appends one truthful `failed` `leftover` event with reason `removal-failed`; pure keeps and already-gone races append nothing. A shell left behind after a partial unlink can be classified again by a later normal trigger.

## Abandoned missions: explicit opt-in only

`includeAbandoned` defaults to **`false`**. With the default, otherwise safety- and liveness-eligible abandoned A/B/D rows stay `status-not-merged`; no abandoned action is taken and no state or activity is written for them. `enabled: false` takes precedence and reports `auto-cleanup-disabled`.

Setting `includeAbandoned: true` is an explicit decision that abandoned missions' recoverable worktree checkouts may be reclaimed. It acts only together with `enabled: true`, and D additionally requires `includeReviewCheckouts: true`:

```yaml
worktrees:
  autoCleanup:
    enabled: true
    includeAbandoned: true
    # includeReviewCheckouts: true is required for abandoned D review checkouts
```

What the opt-in permits:

- **Abandoned A (build/artifact main worktree):** the recorded main worktree must be a real, clean, proven-owned, root-contained, Git-registered checkout on the recorded branch. No HEAD-equals-merged-tip or merge-evidence proof is required. Dirty is still `dirty` and is never force-removed. Success removes it, stamps `worktreeRemovedAt`/`updatedAt`, advances revision and attempts only safe `git branch -d`.
- **Abandoned B (missing main worktree):** `lstat` must prove the recorded directory absent, with valid ownership/root placement and a readable Git catalog. The record is stamped `worktreeRemovedAt` as `reconciled`; nothing is reconstructed; only safe `git branch -d` is attempted.
- **Abandoned D (recorded review checkout):** the mission must be uniquely abandoned; the roster entry must still record `reviewCheckout`, be known inactive (not `active`/`reserved`/unknown), be unreserved, have clear canonical ownership/root placement, and pass the liveness gate. Dirty or detached checkouts are disposable. Success clears only that owning roster entry's `reviewCheckout`, keeping `reviewCommit` and other fields; no branch is deleted.

**Liveness gate for abandoned A/B/D.** Every non-terminal roster row for that mission must be proven `gone`. Terminal roster rows are irrelevant and no non-terminal row is no obstacle. With an authoritative catalog, normalized `live`, `quiet` or `unknown` keeps the item as `live-owner`; a missing, unreadable, non-authoritative or otherwise unavailable catalog keeps it as `liveness-unavailable`. Unknown is never treated as gone. Under the state lock the runtime also compares fresh non-terminal roster-row keys against those proven gone under Git authority; a newly appeared row keeps the item.

**C and F do not depend on this opt-in.** Both `completed` and `abandoned` surveys' sandboxes are governed solely by `includeSandboxes`; leftover shells are governed solely by `includeLeftovers`. The default `includeAbandoned: false` therefore neither protects nor blocks abandoned survey sandboxes: C still removes or reconciles them when `includeSandboxes: true` and its safety/liveness conditions hold. That default keeps only otherwise-eligible abandoned A/B/D.

## Failures, retry behavior and crash recovery

Only real outcomes create cleanup history. A true deletion appends `removed`; compensation for a proven-missing directory appends `reconciled`; an actual failed physical attempt appends `failed`. Kept candidates, disabled rounds and pure previews append nothing and write nothing.

- **Physical refusal/failure.** If a removal is refused, fails, or loses an `already-gone` race, C/A/B/D write no state success (no stamp, no field clearing, no `sandboxCleanupError` or other legacy error field, no revision bump) and append one best-effort `failed` event with stable `reason` (`removal-refused`, `removal-failed` or `removal-already-gone`) and bounded raw `error`. F writes no state and appends one `failed` leftover event with `removal-failed`; if some validated links were already unlinked before the failure, the event text records that partial work and the remaining shell can be reclassified later.
- **One failure does not stop siblings.** Other independent candidates in the same round continue.
- **Other failures are not fake outcomes.** A failure before any destructive attempt — for example a lock/Git-authority error, a disposal abort, or unavailable observation evidence — is kept or logged and creates no success or failed state/activity row. Unavailable Git/location/cleanliness/liveness facts are stable keep reasons in the report and are never reported as eligible.
- **No retry queue, backoff or fallback scan.** A failed candidate is not immediately requeued and no retry timer, maximum-attempt policy, background daemon or periodic low-frequency fallback is created for it. The existing low-level disposable-checkout helper retains its bounded transient retry budget inside that one physical attempt; that is not a retry strategy for failed cleanup candidates. A later normal trigger — a durable state commit or a successful authorized non-read/non-dry-run operation — re-evaluates the candidate from fresh evidence and may try again. Within the same drain, the only way a failed candidate is revisited is the ordinary one bounded queued rerun caused by a successful sibling's state commit.
- **Deletion succeeded, accounting did not.** If physical deletion succeeded but the state commit failed, or the process stopped before the success state or roster field was written, there is no removal stamp and no success event. The next normal trigger recomputes from committed state and Git/filesystem facts: a vanished A is considered as B and reconciled as `reconciled` when eligible (while the opt-in still holds for abandoned A); a vanished C sandbox or D checkout is reconciled as `reconciled`; an F shell left empty or link-only is reclassified and removed. Nothing is deleted twice. No in-memory outbox, pending journal or write-ahead marker carries this across triggers.
- **Activity is best-effort after the physical outcome.** For A/B/C/D the state commit lands first and the cleanup event is appended afterward. If that append fails, or the process stops between the two, the committed state remains authoritative and the history event may be missing. F has no state commit; after physical removal it appends its one `removed` event best-effort, so a crash before that append can omit the event while the shell is already gone. State and activity are not one cross-file transaction.
- **A state-changing cleanup success may schedule convergence, not perpetual work.** The ordinary state write of A/B/C/D passes through the commit hook and may schedule the single queued rerun; the next round sees the already stamped/cleared record and writes nothing. F writes no state and does not trigger a rerun. A failure writes no state and therefore cannot self-trigger a retry.
- **No recovery by Tower.** The cleaner creates no backup, snapshot, trash or automatic archive. Once a clean checkout is deleted by cleanup, Tower cannot restore it; the branch may or may not still exist depending on the safe `git branch -d` result.

## State, activity and the read-only report

**State is authoritative.** `state.json` records what remains through the existing fields: `worktreeRemovedAt` (A/B), `sandboxRemovedAt`, clearing `sandbox`/`sandboxCleanupError` (C), clearing only the owning roster `reviewCheckout` (D), plus ordinary revision/timestamps and A/B `branchDeleteError`. F writes no state. No new cleanup counters, `lastCleanup`, `pending`/outbox, failure field or migration marker is added to state; schema stays v5. Merely keeping an item writes no state.

**Activity is bounded history, not inventory.** Real cleanup outcomes append rows with `type: "cleanup"` to the existing append-only `activity.jsonl`, subject to the existing rotation policy (`activity.maxBytes`/`activity.retention`). Categories are `worktree`, `sandbox`, `review-checkout` and `leftover`; outcomes are `removed`, `reconciled` and `failed`. A/B successes may carry a `branch` note; branch retention never changes the top-level outcome from `removed`/`reconciled` to `failed`. Do not reconstruct current inventory from the activity log.

**The read-only report is `await tower.repo.cleanup({})`** inside `tower_script` (all roles; strict empty input; no async/human gate). It returns:

- `settings` — the five effective booleans after layering;
- `inventory` — state-only residual counts of still-recorded main worktrees, sandboxes and roster review checkouts, grouped by mission status (with `unlinked` for a roster checkout whose mission is absent); shown even when switches are off;
- `advisory` — category E's registered-but-unrecorded/unreserved worktrees inside the root, or `available: false` with a stable reason;
- `plan` — a pure read-only preview `{ category: "cleanup", readOnly: true, decisions, aggregates }` computed from fresh facts under the current settings. Each decision has `category`, `missionId`, `path`, `action` (`remove`, `reconcile` or `keep`), stable machine `reason` and separate `advisories`. Disabled/safety keeps are explained; the report never executes `remove`/`reconcile`;
- `activity` — a bounded window over the newest activity rows (any type, `tailLimit: 200`), containing only actual `cleanup` events with explicit `truncated` (`true`, `false`, or `null` when unavailable), `inspected` and window-only totals by outcome/category/branch. It is not a lifetime ledger; hidden history is neither success nor failure.

```js
const report = await tower.repo.cleanup({})
inspect({
  settings: report.settings,
  inventory: report.inventory,
  decisions: report.plan.decisions.filter((row) => row.action !== 'keep'),
  recentCleanupEvents: report.activity.events,
})
```

The call never triggers cleanup: it does not invoke the runtime, arm a timer, acquire a lock, write state/activity, delete or modify Git/files. Even unavailable evidence returns a truthful kept/unavailable result instead of falling into the cleaner. Full schemas, every stable reason and per-class precedence are in the [Tools reference](../reference/tools.md); generated input/output/ACL rows are in [the generated tower_script reference](../reference/tower-script.generated.md).

## Manual teardown and archive are separate

- **Manual operations remain available and unchanged.** Explicit `tower.repo.teardown({})` (including its existing explicit options and semantics) is still available whether automatic cleanup is on or off. Turning `worktrees.autoCleanup.enabled` to `false` does not disable manual teardown, and automatic cleanup does not replace, proxy or alter it. Merges, state commits and the mission scheduler are likewise unaffected by the master off switch.
- **Archive policy is unchanged.** The automatic cleaner never invokes archive and never bypasses archive's own configuration or eligibility. A successful cleanup writes existing stamps/fields (for example `worktreeRemovedAt` or clearing fields); those ordinary state changes can satisfy archive's existing eligibility, after which archive decides on its normal path according to its own policy. The cleaner does not archive mission records, create backups or add a second archive rule.

## 3.0 upgrade and preservation checklist

1. **Decide before starting the upgraded build.** If any existing clean merged checkout, finished survey sandbox, merged-mission review checkout or leftover shell should be preserved, set the effective config before starting and attaching a build containing #408–#412.
2. **Disable on the effective layer.** Set `worktrees.autoCleanup.enabled: false` in repository config for that repository, or in profile config for all repositories that do not override it (set both if a repository might contain a contrary override). To stop only one category while keeping A/B cleanup, set `includeSandboxes: false`, `includeReviewCheckouts: false` or `includeLeftovers: false` respectively; abandoned A/B/D are already off under default `includeAbandoned: false`.
3. **Restart DSH after updating.** Config is read from profile/repository layers only; there is no environment or CLI safety override.
4. **Inspect read-only if desired.** `await tower.repo.cleanup({})` reports effective `settings`, `inventory`, `advisory`, `plan` and `activity` without cleaning or arming a timer. With the master off it still shows inventory and honest safety keeps, marking otherwise-eligible actions `auto-cleanup-disabled`. After the first real trigger, the report's recent events show actual outcomes; before it, nothing has been cleaned.
5. **If you want automatic reclamation**, remove the disabling override and perform a normal Tower mutation or state commit. The first round can reclaim prior eligible records without a new merge; For A/B main worktrees, dirty, moved, unprovable and ambiguous items stay; `includeAbandoned: false` leaves only abandoned A/B/D out, while finished survey sandboxes remain eligible under `includeSandboxes: true` and dirty or detached review checkouts remain disposable.
6. **Do not treat cleanup as backup.** Deleted clean worktrees cannot be recovered by the cleaner.

For the complete upgrade text see [Install, upgrade and migration](install-upgrade-migration.md); for every key/default row see the [Config reference](../reference/config.md); for the exact machine contract see the [Tools reference](../reference/tools.md).
