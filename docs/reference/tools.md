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

### Read-only cleanup report (`tower.repo.cleanup({})`, #406/#407/#408/#409)

Inside `tower_script`, `await tower.repo.cleanup({})` is the production read-only facade method for the cleanup report (#406 baseline, #407 merged-worktree A/B plan, #408 bounded actual-activity window and #409 finished-survey sandbox C plan/activity, parent spec #403). It is available to all five roles with ACL access `read`, ownership `all roles`, no default async and no human gate; it needs no write capability and adds no new model-facing tool, CLI, config key or UI card/badge to the three-tool surface. The method maps to the internal `tower_inspect` projection view `cleanup` (the seventh registered read concern) through the single facade ACL/dispatcher, so it shares that handler's `readOnly` metadata and generated bindings. Its strict input is the empty object `{}` (or no argument): `enabled`, `view` or any other key is refused with `invalid-argument` before the handler, so reading the report is never overridden per call. The view handler never writes state or activity, increments revision, alters Git or files, arms timers, acquires a lock, invokes a cleaner or calls the automatic runtime; `git status` for cleanliness uses `--no-optional-locks` so it cannot refresh the index, and the activity window uses one bounded read-only `readActivityTail`. `plan.readOnly: true` and the absence of any executable/removable flag make clear that the report only previews decisions and reports actual outcomes already appended by the separate default-on Host runtime.

The method returns `{ view: "cleanup", settings, inventory, advisory, plan, activity }`:

- `settings` — the five effective resolved `worktrees.autoCleanup` booleans: `enabled` (code default `true`), `includeAbandoned` (`false`), `includeSandboxes` (`true`), `includeReviewCheckouts` (`true`) and `includeLeftovers` (`true`), after code default < profile < repository layering. An effective `false` set by profile or repository config is reported as `false`, never replaced with the code default.
- `inventory` — state-only residual counts independent of every switch: `worktrees` (missions with a truthy `worktree` and no `worktreeRemovedAt`), `sandboxes` (missions with a recorded non-empty `sandbox` and no `sandboxRemovedAt`) and `reviewCheckouts` (roster rows with a non-empty `reviewCheckout` attributed through `missionId`). Each group is `{ count, byStatus }`: every mission status starts at zero, a roster checkout with no matching current mission lands in the explicit `unlinked` bucket, and `count` always equals the sum of `byStatus` values. Empty state yields zero counts.
- `advisory` — category E advisory evidence `{ category: "E", available, reason, root, count, items }` for Git-registered worktrees strictly inside the effective worktree root that current state neither records nor reserves. `root` is the effective worktree root. When evidence is available, `reason` is `null`, `count` is `items.length`, and each item is `{ name, path, branch, head, reason: "unrecorded-worktree" }` (`name` is the reported branch or, for a detached checkout, the directory basename; `branch` and `head` are `null` when Git did not report them). Rows are factual advisory identity only: there is no action, executable/removable flag or candidate decision. The main checkout, outside-root checkouts, state-referenced checkouts (live mission worktree/sandbox records and roster `reviewCheckout` paths) and paths reserved for an in-flight provision are not E; unregistered directories are not E, and unrecorded registered worktrees are never F leftovers.
- `plan` — the pure #407/#409 read-only decision model for recorded live main worktrees (A/B) and still-recorded finished-survey sandboxes (C): `{ category: "cleanup", readOnly: true, decisions, aggregates }`. It is the same pure rule the automatic runtime uses before a mutation; the plan itself only previews. `decisions` carries `category: "worktree"` A/B rows and `category: "sandbox"` C rows; D–F and abandoned opt-in remain later tickets (#410–#412). The view never executes the plan's `remove`/`reconcile` actions. Category C observes liveness through a read-only capability if the Host provides one and performs no writes or lock for it.
- `activity` — #408/#409 bounded recent actual cleanup window `{ available, reason, tailLimit, inspected, truncated, events, totals, branches, byCategory }`. `tailLimit` is the fixed window (`200` activity rows) and `inspected` is how many rows were read from the bounded tail (at most `tailLimit + 1`, so one extra row proves older history exists); `truncated` is `true` when older rows were omitted before the window and `false` when the entire readable tail fit, and `null` when the tail could not be read. `events` are only actual `type:"cleanup"` rows in chronological window order, projected to `{ at, type:"cleanup", text, category, missionId?, path?, outcome, reason?, error?, branch? }` where `category` is `"worktree"` for A/B rows or `"sandbox"` for C rows, `outcome` is `removed` (real A worktree or C sandbox deletion), `reconciled` (proven-missing B or C record compensated without deleting) or `failed` (physical attempt removed nothing and wrote no state), `reason` is a stable failure code such as `removal-refused`, `removal-failed` or `removal-already-gone`, `error` is bounded raw diagnostic text, and `branch` is `{ name, outcome: "deleted" | "retained", error? }` on real worktree successes only (never on sandbox or failed rows). `totals` counts `{ removed, reconciled, failed }`, `branches` counts `{ deleted, retained }` and `byCategory` zero-initializes `{ worktree, sandbox, "review-checkout", leftover }` each with `{ removed, reconciled, failed }` over the visible window only; they are never lifetime guarantees. Old events before the window are not inferred as recent success or failure. Kept-only candidates, disabled rounds and pure refusals append no activity row and therefore never appear here. When the tail is unavailable, `available:false`, `reason:"activity-tail-unavailable"`, `truncated:null` and empty events/totals are returned without inferring history or mutating anything.

#### Per-item decisions

`plan.decisions` has one row per applicable mission record in state order: a `category: "worktree"` row for each mission that still records a truthy `worktree` without `worktreeRemovedAt` (stamped-removed records and missions without a worktree record are excluded), and a `category: "sandbox"` row for each `kind:"survey"` mission that still records a non-empty truthy `sandbox` without `sandboxRemovedAt` (including malformed non-string values as a kept row with `path:null`). Each row is `{ category, missionId, path, action, reason, advisories }`: `path` is the normalized recorded path (`null` only for a malformed record without a usable path string) and is identity, not proof of canonical placement; `action` is `remove` (a proven live A worktree or C sandbox), `reconcile` (a proven missing B or C record) or `keep`; `reason` is one stable machine value; `advisories` is an array that is separate from action/reason. A row never carries an `executable` or `removable` flag. For `worktree` rows only `mission.status === "merged"` records enter the merged A/B rules below; every non-merged live record (`planned`, `active`, `completed`, `blocked`, `paused`, `abandoned`) is `keep` with reason `status-not-merged` and can never be `remove`/`reconcile` in the A/B slice. `abandoned` is not authorized for A/B here even with `includeAbandoned:true` (that opt-in belongs to #412). A survey mission never enters A/B authorization even if malformed state gives it a worktree/merged status; D–F rules never apply to a C mission.

Merged records are evaluated in this stable precedence order:

1. **Record and ownership.** A malformed record (non-object, missing/relative/non-absolute `path`, missing/blank `branch`, invalid non-empty `realPath`) is `keep ownership-unclear`. The normalized recorded path is claimed by state for every live worktree, every non-empty recorded sandbox and every roster `reviewCheckout`; if any *other* claim (another mission's live worktree by normalized path or canonical real location, another mission's sandbox, a roster checkout, or the candidate's own other claim) and/or any path reserved by `reservedCheckoutPaths` for an in-flight provision matches the recorded path or its canonical real location, the row is `keep ownership-unclear`. A symlink/junction at the recorded path, duplicate registration entries for the real target, or a recorded `realPath` that disagrees with the canonical target/expected canonical location is also `keep ownership-unclear`. Unrecorded registered worktrees are only category E advisory rows, never candidates.
2. **Root and placement.** Placement compares normalized real locations against the canonical `realpath` of the effective worktree root, not string prefixes, basenames or lexical `..` normalization. If the root cannot be canonicalized as a directory, the row is `keep root-unavailable`. An existing directory whose canonical real target is not strictly inside the canonical root (including a symlink escape or prefix-sharing sibling) is `keep path-outside-root`; a missing target whose expected canonical location resolved from its existing ancestor is outside the canonical root is also `keep path-outside-root`. Unreadable directory/canonicalization facts (permission or other non-ENOENT failure, unavailable capability) are `keep directory-unavailable`; an existing non-directory path is `keep not-registered`.
3. **Category B (missing directory).** Only a proven `lstat` ENOENT absence qualifies. With a valid record, canonical root, in-root expected canonical location, clear ownership and an available Git catalog observation, the row is a preview `reconcile` with reason `eligible` when effective `enabled` is true, or `keep` with reason `auto-cleanup-disabled` when false. B requires no per-record registration match, cleanliness or HEAD probe; however, when the single Git catalog observation itself is unavailable (`git-unavailable`, `git-timeout`, `worktree-list-failed` or `cancelled`), the whole merged slice — including B — is kept with that explicit unavailable reason so no `remove`/`reconcile` is reported as fact. Existing unregistered directories are never treated as missing B.
4. **Category A registration.** The existing directory must be the actual Git worktree registered for this record: one fresh `git worktree list` entry whose canonical (or, for stale entries, normalized) path equals the candidate's canonical real target and whose attached branch equals the recorded `branch`. A missing/unavailable catalog is `keep` with `git-unavailable`, `git-timeout`, `cancelled` or `worktree-list-failed`; no matching entry, a different branch or a detached registration is `keep not-registered`.
5. **Category A cleanliness.** Only a confirmed clean live worktree can be removed. A dirty worktree is `keep dirty`. An unreadable cleanliness/Git probe is `keep cleanliness-unavailable` (or the stable probe reason `git-timeout`, `git-unavailable` or `cancelled`), never eligible.
6. **Category A expected merge tip.** The expected tip comes only from trustworthy durable recorded evidence:
   - *Forge/PR landing* — any record with `landing:"pr"`, a `pr` record or a non-null `landingOrigin` must be a complete consistent merge observation: `landingOrigin` is `pr-tower` or `pr-external`, `landing` is `"pr"`, `pr.state` is `"merged"`, `pr.stale` is absent/null, `pr.headSha` and `pr.mergedCommit` are complete lowercase 40-hex commits, and `mission.mergedCommit` equals `pr.mergedCommit`. The expected worktree tip is exactly the recorded observation's `pr.headSha`. Tower never queries the current remote head or an unrelated ref, and a malformed, stale, open or missing PR/origin record never falls through to local merge guessing: it is `keep merge-evidence-missing`.
   - *Local branch merge* — only a record with no PR claim (`landing` absent or `"branch"`, no `pr`, no `landingOrigin`) may derive the branch tip from Git: the recorded `mission.mergedCommit` must be a full 40-hex commit whose read commit parents are exactly two distinct full 40-hex SHAs, with the recorded `worktree.baseCommit` proven to lie on the first parent's baseline lineage (exact first parent or ancestor via read-only `merge-base --is-ancestor`). The expected tip is the second parent. Squash, rebase, cherry-pick, fast-forward/linear or root single-parent history, ordinary descendant/ancestor topology without a two-parent merge, unreadable parent/baseline facts, identical parents or a baseline mismatch all keep `merge-evidence-missing`; ancestry is never used to authorize.
7. **Category A actual HEAD.** Actual worktree HEAD must be readable as a full 40-hex commit. Missing/unreadable/malformed HEAD keeps `merge-evidence-missing`; a readable HEAD unequal to the expected tip keeps `head-moved`. Equal HEAD plus all prior safety facts yields the preview action `remove` with reason `eligible` when effective `enabled` is true, or `keep` with reason `auto-cleanup-disabled` when false.

**Category C (finished survey sandbox).** A `sandbox` row is considered only for `mission.kind === "survey"` with a recorded `sandbox` and no `sandboxRemovedAt`; it is never merged-only and never requires a clean checkout, HEAD evidence, merged-tip proof, or `includeAbandoned`. Its stable precedence is:

1. **Cancelled observation.** A cancelled read keeps every C row `keep cancelled` with no advisories.
2. **Finished survey.** Only `completed` or `abandoned` status proceeds. Any still-usable survey (`planned`, `active`, `blocked`, `paused`) is `keep survey-not-finished`, even when switches are disabled (the status is not a disabled placeholder).
3. **Record and ownership.** A malformed/relative/non-string `sandbox` is `keep ownership-unclear` (`path:null` when unusable). Any other state claim (another mission's live worktree, another mission's sandbox, a roster `reviewCheckout`) or an in-flight provision reservation on the recorded path, or a missing canonical root (`root-unavailable`), keeps ownership-unclear/root-unavailable.
4. **Fresh location and real ownership.** A missing/unreadable location is `directory-unavailable`; a symlink/junction or existing non-directory is `ownership-unclear`. The canonical real target (or the expected canonical location derived from the nearest existing ancestor when the directory is proven ENOENT) must be strictly inside the canonical worktree root or is `path-outside-root`. A reservation or other state claim on the canonical real target, a duplicate real target shared by two sandboxes, or a live worktree canonical target collision is `ownership-unclear`.
5. **Existing liveness.** Effective liveness is read through the existing Host rules and normalized to `gone`, `live`/`quiet`, or `unavailable`. No live owner authorizes C: `live` or `quiet` (including an unresolved/disposable attempt with an authoritative catalog reading) is `keep live-owner`; a missing, unreadable or unknown liveness catalog is `keep liveness-unavailable`, even when the row was recently written. Absence of non-inactive roster rows is `gone`. This is a safety keep and stays honest when switches are off.
6. **Registration and switch precedence.** A proven-missing directory needs no per-record registration and an unavailable Git catalog keeps it with the explicit catalog reason; when available it is `reconcile` with `eligible` if switches allow. A live existing sandbox must be the actual registered worktree at its canonical real target (detached or otherwise; no branch or cleanliness requirement); unavailable catalog keeps the explicit Git reason, no matching entry keeps `not-registered`, duplicates keep `ownership-unclear`. Only after all safety checks pass: effective `enabled === false` gives `keep auto-cleanup-disabled` (master precedence), otherwise `includeSandboxes === false` gives `keep category-disabled`, otherwise the action is executable (`remove` live registered checkout, `reconcile` missing directory) with reason `eligible`. `auto-cleanup-disabled` and `category-disabled` never mask safety failures. A keep appends no activity and writes no state.

**Effective enabled precedence.** `auto-cleanup-disabled` is returned only when the safety checks above would otherwise authorize `remove` (live A or C) or `reconcile` (missing B or C) and the effective `settings.enabled === false`; for C with `enabled:true`, `includeSandboxes === false` instead yields `category-disabled` on otherwise eligible decisions. A safety rejection always keeps its honest reason (`dirty`, `head-moved`, `merge-evidence-missing`, `survey-not-finished`, `live-owner`, `liveness-unavailable`, `not-registered`, `path-outside-root`, `ownership-unclear`, explicit unavailable reasons); it is never masked as only disabled. `includeAbandoned`, `includeReviewCheckouts` and `includeLeftovers` do not disable or enable A/B or C decisions. `includeSandboxes` only disables otherwise eligible C; it never affects A/B. D–F and abandoned opt-in remain later tickets (#410–#412). With `enabled:false` (or `includeSandboxes:false` for C), `inventory`, `advisory`, `status-not-merged` rows with their `landed-unrecorded` advisories, non-terminal `survey-not-finished` rows and honest safety keeps remain visible and independent, and the automatic runtime takes no lock, writes no state/activity and deletes nothing for disabled work while explicit manual teardown is unchanged.

**`landed-unrecorded` advisory.** A kept non-merged live record gets `advisories: ["landed-unrecorded"]` when the existing read-only landing observation proves its branch work is already in the recorded base (branch tip is an ancestor of the base tip, or every branch commit has a patch-equivalent commit in the base via read-only `git rev-list`/`git cherry`; a branch sitting exactly on the base tip is "nothing to land", not landed). If the observation cannot be established (unreadable Git/base/branch, probe failure or a cancelled read), the advisory is simply omitted and the row is still kept `status-not-merged`. The advisory is never executable, never changes status and never patches `merged`. E category `unrecorded-worktree` rows stay separate factual advisory rows with no action.

**Unavailable evidence.** Git/catalog failures never empty inventory or turn unknown into removable, and a Git-unavailable outcome never reports a `remove` or `reconcile` as fact: a failed/timed-out/malformed `git worktree list` yields `advisory: { category: "E", available: false, reason, root, count: null, items: [] }` and keeps every merged row (live A and missing B, after earlier ownership/placement/root hazards) with the corresponding explicit `git-unavailable`, `git-timeout` or `worktree-list-failed` reason; later registration-passing A rows can also keep `cleanliness-unavailable` or `merge-evidence-missing` for per-item probe failures. A cancelled observation (caller signal abort or a `cancelled` catalog failure) yields every plan row — including non-merged rows — as `keep` with reason `cancelled` and no advisories. Raw error text and absolute paths from errors are not copied into the view. State-derived `settings` and `inventory` stay exact and visible; a failed probe changes no state, activity, Git or filesystem bytes.

#### Aggregates and stable vocabulary

`plan.aggregates` is `{ total, byCategory, byAction, byReason, byAdvisory }`. `total` equals `decisions.length`, the sum of `byCategory`, the sum of `byAction` and the sum of `byReason`. `byCategory` zero-initializes `{ worktree, sandbox }` with one count per decision category (A/B rows under `worktree`, C rows under `sandbox`). `byAction` zero-initializes `{ remove, reconcile, keep }`. `byReason` zero-initializes every stable reason below; `byAdvisory` zero-initializes `{ "landed-unrecorded": count }` and advisories never contribute to `byAction`/`byReason`/`total`.

| Reason | Meaning |
|---|---|
| `eligible` | Executable decision model: `remove` for a proven live A worktree or C sandbox, `reconcile` for a proven missing B or C record, with effective switches allowing the category. The view only previews; the Host runtime revalidates the same pure plan under Git authority before a real mutation. |
| `dirty` | Live A worktree has uncommitted/untracked changes; keep. |
| `head-moved` | Live A worktree HEAD is readable but differs from the proven expected merge tip; keep. |
| `merge-evidence-missing` | Expected merge tip or actual HEAD evidence is missing, malformed, stale or inconsistent; keep. |
| `status-not-merged` | Recorded live worktree's state status is not `merged`; never authorized by merged rules; keep (optional `landed-unrecorded` advisory). |
| `not-registered` | Existing path is not the actual Git-registered worktree at the canonical target on the recorded branch (A) or at its canonical real target (C); keep. |
| `path-outside-root` | Canonical real target or expected canonical location is outside the canonical effective worktree root; keep. |
| `ownership-unclear` | Malformed record, symlink redirect/non-directory C path, realPath mismatch, duplicate/other state claim or real target collision, reserved path or duplicate registration; keep. |
| `auto-cleanup-disabled` | Safety checks would otherwise authorize remove/reconcile but effective `enabled` is false (master precedence over `category-disabled`); keep. |
| `category-disabled` | Safety checks would otherwise authorize a C sandbox remove/reconcile, effective `enabled` is true and `includeSandboxes` is false; keep (never masks safety reasons). |
| `survey-not-finished` | A recorded survey sandbox belongs to a non-terminal survey (`planned`, `active`, `blocked`, `paused`); keep even when switches are disabled. |
| `live-owner` | Existing liveness rules report a live or quiet owner (including an unresolved/disposable attempt with an authoritative reading) for the C survey; keep. |
| `liveness-unavailable` | C liveness catalog is missing/unreadable/unknown and cannot prove no live owner; keep. |
| `root-unavailable` | Effective root could not be proven as a canonical directory; keep. |
| `directory-unavailable` | Directory/ancestor/canonical-location facts unreadable or unavailable (not a proven ENOENT absent directory); keep. |
| `cleanliness-unavailable` | Cleanliness could not be read for another reason; keep. |
| `git-unavailable` | Git binary/adapter or registration read unavailable; keep live A or existing C directory. |
| `git-timeout` | A bounded Git read timed out; keep live A/C or report for cleanliness. |
| `cancelled` | Observation was aborted/cancelled; every row kept as unavailable, no advisories. |
| `worktree-list-failed` | `git worktree list` failed or returned malformed catalog; keep live A or existing C directory; missing C/reconcile requires an available catalog. |

Advisory vocabulary: `landed-unrecorded` only, on kept `status-not-merged` rows. The published types are `CleanupPlanAction`, `CleanupPlanCategory`, `CleanupPlanReason`, `CleanupPlanAdvisory`, `CleanupPlanDecision`, `CleanupPlanAggregates`, `CleanupPlan`, `CleanupActivityOutcome`, `CleanupActivityCategory`, `CleanupBranchOutcome`, `CleanupBranchNote`, `CleanupActivityEvent`, `CleanupActivityWindow` and `CleanupView` in [types/index.d.ts](../../types/index.d.ts). The pure rule module `domain/integration/cleanup-plan.js` exports the stable plan reason/action/advisory constants with `buildCleanupPlan` (also exported under its #407 historical alias `buildWorktreeCleanupPlan`), `expectedCleanupMergeTip`, `cleanupWorktreeRecordOwnership` and `cleanupSandboxRecordOwnership` (the state-lock ownership rechecks for A/B and C); `domain/integration/cleanup-activity.js` owns the pure cleanup activity vocabulary/constructor/report projection including per-category outcome counts; `app/cleanupFacts.js` gathers the shared fresh read-only facts used by both the view and the runtime and normalizes C liveness (`normalizeSandboxLiveness`); `app/autoCleanup.js` runs one bounded round and `host/cleanup-runtime.js` owns the per-plugin debounce/single-flight/disposal runtime with an injectable read-only `observeLiveness` capability (production defaults to the bounded Host `observeActivity` reader). #407/#408/#409 add no new state field, tool, config key, component or CLI; #408 appended and #409 extends the existing append-only activity log with `type:"cleanup"` rows for real outcomes only (state is inventory authority; activity is best-effort history after a successful state commit, bounded by the existing retention policy).

#### Automatic cleanup runtime contract (#408/#409, parent #403)

The Host creates one cleanup runtime per plugin instance beside the scheduler runtime and disposes it through `ctx.effect` on plugin teardown/HMR; it is not a model-facing tool and never starts the scheduler. Production `openTower` attaches it to each observed repository only in **passive/unarmed** mode: it installs the cleanup commit hook on that Tower (so a later real state commit still schedules through `cleanupRuntime.onStateCommitted`) but arms no timer. Pure reads (`repo.cleanup`, `repo.status`, `tower_inspect cleanup`, gate/doctor/roster etc.), dryRun plans and refused or unauthorized calls — including facade calls opened/resolved before the access or ownership check — therefore never arm cleanup, never start a round and leave worktrees/Git/state/activity untouched even after clock advance or `tick`/`drain`. The first genuinely authorized, successful non-read/non-dryRun operation may arm at most one initial round per repository/runtime (`armInitial`), and actual durable state commits arm through the hook; both remain independent of the mission scheduler and of any live owner agent. The explicit public `runtime.attach(tower)` API keeps arm-on-attach semantics for explicit embedders/tests only and is idempotent for the same Tower; production `openTower` never calls it. Background job Towers and takeover-only `openTowerFor` Towers (approved `tower_mode` takeover and `/tower takeover`) also attach only passively: their durable `writeState` commits reach the hook, an approved successful transfer coalesces the one initial round via `armInitial`, and ownership reads, already-owner results, blockers, declined/cancelled approvals and other read paths arm nothing. Each repository's execution Tower is pinned to the main checkout root: worker/reviewer raw-cwd facade opens inside a linked worktree share the common dir but never replace the main-rooted Tower, and if only a linked Tower is observed the runtime derives a main-rooted Tower from the standard `<main>/.git` common dir, so default-root cleanup targets the main worktree root rather than a nested linked-worktree path. Each repository key is the resolved Git common dir, so distinct repositories have independent windows and never block each other while one repository is strictly serial. The debounce is a fixed **250 ms** window from the first real notification: later notifications during the window coalesce into that same round and never reset or extend it. After the window a single-flight round runs; state commits arriving while the round is running never start a concurrent round and only set one queued-rerun flag; when the round finishes, one bounded queued rerun drains against fresh persisted state. A real success state write passes through the ordinary commit hook and therefore may schedule one final empty convergence round; that rerun finds the stamped/already-reconciled record and writes no state or activity. No candidates or kept-only rows perform no state/activity write, no revision bump and no self-maintaining work. A physical failure writes no state and appends only one `failed` activity row with a stable `reason` and raw bounded `error`; it never arms a retry timer, backoff, queue or fallback scan. A later durable state commit or successful authorized mutating operation is a new normal trigger that may retry. A branch `git branch -d` refusal after a real worktree removal still records top-level `removed` (or `reconciled` for B) with `branch:{name,outcome:"retained",error}` and state `branchDeleteError`, and never upgrades the outcome to `failed` or appends a second success row; successful branch deletion clears the stale `branchDeleteError`. Tower never force-removes a dirty/unknown worktree and never runs `git branch -D`.

Effective `worktrees.autoCleanup` settings are read and snapshotted once at round start and that snapshot is reused under the Git authority for the whole round (a config change during the debounce window or an in-flight round takes effect on the next normal round). For each real candidate the runtime takes only the repository Git operation right, loads fresh persisted state, re-reads Git/worktree/filesystem/liveness evidence and re-asks the pure plan immediately before mutation; a candidate that became dirty, moved, unregistered, reserved, changed ownership or unprovable is kept with no state/activity write. Category A calls the #405 lock-free physical `removeDisposableWorktree` capability (bounded retries; never acquires a lock itself, never writes state/activity) under that Git right; category B reconstructs nothing and only attempts safe branch deletion. Category C (#409) likewise invokes the same caller-held-lock `removeDisposableWorktree` helper for a proven live registered survey sandbox after fresh revalidation of persisted state, filesystem location, ownership/reservations, registration and existing liveness rules, passing the validated canonical real target (never a recorded lexical alias through a symlink/junction); a proven missing sandbox directory is reconciled without any physical call. The Git right is released before a short state write lock. Under the state lock the runtime reopens fresh persisted state and re-checks that the original record still owns the same path/branch and that neither the recorded path nor canonical target gained a new reservation/owner (`cleanupWorktreeRecordOwnership`) before stamping `worktreeRemovedAt` (and `branchDeleteError`/`updatedAt`) and committing; the locks are never nested. The success activity row is appended best-effort only after that state commit lands. If physical deletion succeeds but the state commit fails or the process stops before recording it, no stamp or success event exists; the next normal attach/commit recomputes fresh state plus Git, sees the vanished directory as category B and reconciles it (`reconciled`) without deleting anything again — there is no outbox or in-memory pending journal across triggers. `dispose` clears future timers, drops future notifications, aborts the in-flight work signal, is idempotent and is cooperative rather than transactional: the app round checks disposal/abort before starting Git work and again before stamping state, so unstarted or not-yet-committed work stops, but a round that already passed those checkpoints may still finish its durable success state commit and best-effort success activity append before returning. Any physical deletion that raced disposal before recording is reconciled as B by the next normal trigger instead of being stamped after teardown. Master `enabled:false` returns before any lock, write or activity. An `already-gone` removal race records `failed` with reason `removal-already-gone` and leaves the next normal round to prove category B (or, for C, observe the missing directory and reconcile it). Clock/timers/log/round seams are injectable internally and explicit `tick`/`drain` plus read-only `running`/`again`/`status` are exposed for deterministic tests; `tick`/`drain` only fire an already armed pending window or await in-flight work and never start an idle/unarmed repository (proving pure reads stay inert), while no model tool, config env/CLI override or numeric threshold is added. D–F categories, abandoned opt-in, forced dirty removal, `git branch -D`, active retry/backoff/fallback and archive policy are out of scope for this runtime version; category C finished-survey sandbox disposal is implemented by #409 as follows.

**Category C runtime accounting (#409).** Effective `worktrees.autoCleanup` settings remain snapshotted once per round. With `enabled:false`, the round returns before any lock, state read/write, liveness observation or activity (manual `tower_teardown` retains its own semantics); with `includeSandboxes:false` and `enabled:true`, an otherwise eligible C candidate is a pure `category-disabled` keep, so the round takes no lock and writes nothing for it while A/B behavior is unchanged. For each shortlisted C candidate the runtime holds only the repository Git operation right, loads fresh persisted state, gathers fresh location/liveness/registration facts through the same pure plan (using the read-only observed liveness capability; a missing observer never proves absence) and requires the row to still be `remove`/`reconcile` with reason `eligible`; live, quiet, unknown/unreadable liveness, an active reservation or ownership/root changes keep it without state or activity. Live removal passes the validated canonical real checkout target to the #405 lock-free helper (bounded retry/force semantics), never a recorded lexical alias or a lock-reacquiring wrapper. Inside the helper, registration comparison canonicalizes only the Git entry paths (with normalized lexical fallback for missing/degraded paths) and compares them against the raw normalized target; the target itself is never canonicalized, so a symlink/junction redirect at the target can never turn into authorization to force-remove a different registered worktree (F341-1/F341-2). The Git right is released before a short state-write lock; under it the runtime reopens fresh state and rechecks terminal survey record ownership, the same sandbox path/target and no new claim/reservation via `cleanupSandboxRecordOwnership` before stamping `sandboxRemovedAt`, deleting `sandbox` and any stale `sandboxCleanupError`, setting `updatedAt`, bumping revision and committing. Only after that state commit lands does it append exactly one best-effort `type:"cleanup"` row with `category:"sandbox"` and outcome `removed` (real deletion) or `reconciled` (proven-absent directory compensated without a second deletion); no branch annotation is emitted. A physical refusal/failure (including injected low-level failures) or an `already-gone` race writes no state field at all — specifically no `sandboxCleanupError`, `sandboxRemovedAt` or revision — appends exactly one truthful `failed` sandbox activity row with stable reason (`removal-refused`, `removal-failed` or `removal-already-gone`) and bounded raw error, does not retry itself or arm a timer, and does not stop other candidates. A later normal attach/state commit may retry it. If physical deletion succeeds but state accounting fails or the process stops first, the next normal trigger observes the missing directory and reconciles it with `reconciled`, without double deletion and without an in-memory outbox; a successful sibling's ordinary queued rerun is the only way a failed candidate can be retried in the same drain.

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
