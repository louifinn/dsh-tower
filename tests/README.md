# Tower tests

The test suite has three layers: pure functions, protocol end-to-end, and a real DSH Web runtime. The first two need no DSH process; the third runs in a **throwaway profile** on another port and never touches the profile you are using.

All commands below run from the **repository root** (the directory containing `package.json`). `$DSH_HOME` is the DSH data directory (default `~/.dsh`; on Windows usually `C:\Users\<you>\.dsh`).

## 1. Offline suite (run before every change)

```powershell
npm test
# equivalent to: node --test "tests/*.test.mjs"
```

> Node's `--test` no longer accepts a directory argument; pass a glob instead. A bare directory fails with `Cannot find module`.

The offline suites are grouped by concern; each file runs as its own process with real temporary Git repositories and cleans them up:

- `cleanup.test.mjs` — the shared teardown helper: bounded retry/backoff for `EPERM`/`EBUSY`/`EACCES`/`ENOTEMPTY`, the quarantine rename after the first transient failure, the `os.tmpdir()` isolation guard, and a seeded real Windows `FileShare.None` handle that must be released before the tree can be removed (declared with `skip:` off Windows, so Linux reports it as `# SKIP`). It also covers `tower_teardown`'s mission-worktree removal with the same bounded retry (the decision reports `attempts`; a permanent failure keeps the mission record and the final error), its `exclude` reporting (matched ids stay protected, unmatched ids appear in `unmatchedExclude` with a `keep` decision whose reason is `exclude did not match any mission`), and its explicit `orphans: true` sweep (#185): git worktrees under the root that no mission, sandbox or review row references get one decision each, only clean checkouts are removed (a dirty one is kept, a registration whose directory is gone is pruned), and the main checkout, every state-referenced path and every path outside the root are always kept. A normal teardown never looks at them, and a `dry_run` previews the decisions without removing or pruning anything. It also pins the #261 removal batch: the decision list is identical to a serial run over the same fixture, a failing candidate keeps only itself and never aborts its siblings, four removals are recorded in one `writeState` call and one revision bump, and a revision that landed mid-batch fails closed with `stale-base` without clobbering it.
- `cleanup-helper.test.mjs` — #341 deterministic seeded-error cases for the shared teardown helper: `ENOTEMPTY` is in `TRANSIENT_CLEANUP_ERRORS` beside `EPERM`/`EBUSY`/`EACCES` with the bounded attempt budget; `removeTemp` retries a transient `ENOTEMPTY` with linear backoff and then removes the tree; the first transient failure moves the tree to a fresh sibling quarantine name and deletes the sibling, not the original path; a refused quarantine rename keeps retrying in place; persistent `ENOTEMPTY` exhausts the bounded attempts and reports the original path, attempt count and errno while keeping the errno as `cause`; and a non-transient code (`EIO`) still fails on the first attempt without renaming or sleeping. The real Windows `FileShare.None` handle remains in `cleanup.test.mjs`.
- `disposable-cleanup.test.mjs` — #405 low-level disposable checkout cleanup: with the caller already holding the real repository Git lock, sandbox and review-checkout removal succeeds (including an idempotent `already-gone` second call, #214 empty-shell removal, and keeping a non-empty shell) without re-entering `withGitLock`, taking the state lock, writing state/activity, setting `sandboxCleanupError`, or firing the `onStateCommitted` hook; real locked-worktree refusals and seeded non-Git failures exhaust the original three bounded attempts, keep the checkout, and are returned as distinct `refused`/`failed` outcomes with zero writes; the manual `removeSandbox`/`removeReviewCheckout` wrappers still acquire the original `sandbox-cleanup` Git lock once per bounded attempt; and manual `cleanupSandbox` still records its original success fields and activity text.
- `cleanup-config.test.mjs` — #406 `worktrees.autoCleanup` contract: five independent boolean keys with code defaults (`enabled`/three categories true, `includeAbandoned` false), missing/empty/partial inheritance and explicit `false`, code < profile < repository layering, strict per-layer `config-invalid` for non-plain sections and non-boolean values, `config-unknown-key` for unknown nested keys, and a live-schema mutation proof that the default is load-bearing.
- `cleanup-abandoned.test.mjs` — #412 explicit `includeAbandoned` opt-in cleanup for abandoned A/B/D: pure decision/liveness/switch tables (default-off `status-not-merged`, enabled false `auto-cleanup-disabled`, clean proven-owned A without any HEAD/merge-tip requirement, dirty never forced, truly-missing B reconcile, D `includeReviewCheckouts` dependency and dirty/detached disposable, active/reserved/no-live-owner keeps, C symmetry for completed/abandoned surveys, F independence, exact aggregates and bounded activity projection, pure state-lock ownership with proven-gone roster snapshots and alias/extra canonical claims), liveness normalization for live/quiet/unknown/gone/unavailable/no-row, data-URL mutation proofs for the opt-in, liveness and dirty/clean guards, and real temporary Git + fake-clock runtime tests for clean abandoned A removal/stamping/activity, safe `git branch -d` retained unmerged branch, dirty/live/quiet/unreadable keeps, missing B reconciliation, dirty detached D clearing only its owning roster field, default-off no abandoned writes with independent C cleanup, includeReviewCheckouts:false category-disabled, master-disabled no-op, physical failure with truthful failed activity/no state/no self-trigger and later normal retry, crash-after-delete B reconciliation without double removal, and state-lock fresh owner/alias-claim protection.
- `cleanup-sandbox.test.mjs` — #409 category C automatic cleanup of finished survey sandboxes: pure eligibility/liveness/ownership/activity-report tables (completed/abandoned vs unfinished statuses, switch and master precedence, `category-disabled`, live/quiet/unavailable liveness, path/root/reservation/duplicate claims, registration/probe failures, bounded per-category events), a data-URL mutation proof that removing the `includeSandboxes` or liveness guard turns a kept sandbox executable, and real temporary Git + fake-clock runtime tests for completed/abandoned/observed-gone removal with exact state stamping/field clearing and one sandbox `removed` row, honest keeps, master/category-disabled no-op plus manual teardown independence, physical refusal with no state/self-trigger and later retry, injected low-level failure and sibling independence, stale preview/new reservation/post-removal ownership recheck, crash-after-delete reconciliation without double deletion, F341-1 junction/symlink aliased-root real-Git removal of the canonical C sandbox and A/B worktree targets with one removed row rather than already-gone, F341-2 real-Git junction redirect at the raw target never authorizing force-removal of a foreign registered worktree via direct helper, manual wrapper or post-swap target (entries-only real-location registration comparison against the raw validated target), and N453.2 cross-category canonical target collision keeping both records ownership-unclear.
- `cleanup-review-checkout.test.mjs` — #410 category D automatic cleanup of still-recorded disposable review checkouts for merged missions: pure merged-only eligibility/safety tables (known inactive roster states, active/reserved/unknown rows, unlinked/duplicate missions, merged rows ignoring includeAbandoned (the #412 abandoned opt-in lives in cleanup-abandoned.test.mjs), dirty/detached disposable allowed, recorded/canonical reservations, other claims/target collisions, root/outside/unavailable, Git registration unavailable/duplicate/missing, master/category-disabled precedence without masking safety keeps, per-category/action/reason aggregates, activity rows), pure state-lock ownership recheck, a data-URL mutation proof that removing the canonical-target reservation guard or the `includeReviewCheckouts` guard turns a protected review checkout executable, and real temporary Git + fake-clock runtime tests for merged inactive dirty/retired removal with only the owning roster `reviewCheckout` cleared once, `reviewCommit` preserved, one revision and one `removed` activity per success, active/reserved/unregistered/outside/claimed keeps and post-run report, aliased-root canonical target removal logged once (never already-gone), category/master-disabled no-op with inventory/plan report and manual review cleanup independence, physical refusal with no state/self-trigger and later normal-trigger retry, injected `already-gone` race, injected low-level `store.exists` failure and later missing-directory reconciliation without double deletion, sibling independence, stale-preview new reservation and commit-time new reserved claimant protection, crash-after-delete reconciliation with a fresh runtime, read-only snapshot immutability, and R456 F342-1 canonical-recorded/alias-claimant state-lock protection (pure configured-root <-> canonical-root expansion for review/worktree/sandbox claims and reservations, plus real aliased-root commit-time claimant tests with configured alias and third alias spellings proving original roster field stays and no removed success row).
- `cleanup-leftovers.test.mjs` — #411 category F automatic cleanup of direct-root leftover shells: pure eligibility/aggregate/activity tables for truly empty directories, registered `node_modules` directory links with matching canonical baseline target identity, real/mixed files, nested directories, unregistered/file/dangling/retargeted/unverifiable links, root/nested/outside placement, state-referenced/sandbox/review claims, provision reservations, Git registration including advisory-only E orphans, master/category disabled precedence without masking danger reasons, alias-spelled claims/links, plus a data-URL mutation proof that removing the link target identity guard or state-reference guard turns a protected shell executable; real temporary Git + fake-clock runtime tests for empty and link-only removal with one `category:"leftover"` `removed` activity per success and zero mission/roster state change, kept mixed/unregistered/retargeted/dangling/state-referenced/reserved/E-orphan/root-file content with baseline target sentinels intact, read-only preview/post-run report and aggregates, includeLeftovers:false/master-disabled no-op with honest reasons, injected rmdir failure after link unlink logging only one truthful `failed` row with no state write/self-trigger while a sibling still succeeds and a later ordinary commit reclassifies the now-empty shell and removes it once, newly registered/reserved paths kept by fresh under-lock revalidation, and aliased-root removal through the validated canonical target.
- `cleanup-view.test.mjs` — #406 read-only `tower_inspect({ view: "cleanup" })` baseline: effective resolved settings, state-only worktree/sandbox/review-checkout inventory grouped by mission status (removed stamps excluded, explicit `unlinked` bucket, totals equal group sums, empty zeros), category-E advisory only for Git-registered in-root worktrees neither recorded nor reserved (main/outside/referenced/reserved/unregistered/leftovers excluded), enabled/category false still shows inventory and advisory with no future plan fields, missing Git/list failure/timeout/cancellation/malformed catalog emit `available:false,count:null` with stable reasons and no leaked raw errors while inventory stays exact, no state/activity/Git/files/timer/write-path mutations across repeated calls, and pure projection/unavailable-reason units.
- `unit.test.mjs` — pure helpers: scope overlap, scope validation, printable-Unicode titles (NFC, 120-character bound), glob matching.
- `unicode-titles.test.mjs` — a non-ASCII title round-trips `tower_plan` → state → `tower_inspect` with `view: "status"` → `MISSIONS.md` → briefing, the board table stays aligned, and invisible/over-long titles are rejected.
- `platform.test.mjs` — the platform branches, asserted on every OS: win32 path case folding (`isInside`), the `pwsh`/`bash` discovery shell (`shellSpec`), the transient rename/unlink retry loops via injected syscalls, and worktree path identity (`compareKey`). The one real-Windows case (renaming over an open destination) is declared with `skip:` so Linux reports it as `# SKIP` rather than dropping it.
- `preset-shell-platform.test.mjs` — #393 platform-aware writable preset shell: the frozen `PRESET_ALLOWS`/`PRESET_ALLOWS_BY_PLATFORM` contracts (`pwsh` on win32, `bash` on POSIX for `tower-worker` and `tower-survey-sandbox`; `tower-reviewer` and read-only `tower-survey` shell-less on both), legacy/allow/rc.2-deny planning and application across both platforms, late shell registration (the declared platform shell stays visible, the wrong-platform shell is denied additively), the `cordis.patch.yml` conditional bash/pwsh rows and host-compatible `!!js process.platform` polarity, and mutation-based red proofs for the policy, the patch text and the shared mount-smoke guard-removal seed. `mount-smoke.test.mjs` pins the composition oracle: exactly the matching enabled shell module for the two writable presets, none for the read-only presets, graceful handling when `compositionInventory` is unavailable, and seeded mutations that must fail.
- `errors.test.mjs` — the stable `[tower:<code>]` classifier for every documented failure family, and the #74 recovery contract: every catalog `nextAction` renders exactly once, codes without one stay byte-identical, retryable codes mark the suffix, and a message that already contains its action is not suffixed twice.
- `events.test.mjs` — #75 domain events: transitions return `{ state, events }`, the app persists then emits `tower.mission.planned/completed/reviewed/merged/abandoned` with `{ missionId, revision, at }` (+`commit` for merged), planning emits before the tool returns, failed tools emit nothing, and `tower/<tool>` remains as a tested deprecated alias.
- `config.repo.test.mjs` — repository config layer: path, precedence, legacy keys, and invalid input codes.
- `findings.test.mjs` — the finding lifecycle through the domain class.
- `finding-closure.test.mjs` — #343 finding provenance and closure at merge: `tower_finding report` stamps `by`/`reportedByRole` and defaults `missionId` to the owning mission; `tower_complete.resolves` refuses unknown ids before any write, reports already-closed ids and stores `completionReport.resolves` without closing anything at completion; `tower_merge` closes each still-open declared finding with the merged commit, this mission as `resolvedBy`, `fixedAt`/`closedAt` and a mission `resolvedFindings` receipt in the same state write as the merged record — through the normal merge, the landed reconciliation and the `record:{…}` path — appending one `finding` activity row per closure; already-closed ids keep their evidence, a failed merge closes nothing, a declared mission that never merged stays open across other writes and the receipt makes the closure idempotent. It also pins explicit `fixCommit`/`resolvedBy` links with `status:"fixed"`, backfill on an already-fixed finding, refusal on a non-fixed one, clearing on reopen, legacy findings loading and later linking, list projections/filtering, and the doctor `findings` advisory for stale high-severity or merged-claimed entries (warn only, never a health failure or merge blocker).
- `protocol.e2e.test.mjs` — drives the `Tower` class through a real temporary Git repository: init → plan → worktree → tasks → unread-inbox block → complete → finding → review → preflight → merge → teardown, plus automatic dependency for overlapping scopes and rejection of unknown dependencies.
- `plugin.test.mjs` — loads the real `apply()` from the repository-root `index.js` against a minimal mock Cordis context: every `/tower` input form, attachment forwarding, a complete `UserMessage` reaching `agent.steer`, guard denials, the dynamic prompt section, goal pausing, `tower_mode` write gating and reason validation, and mode persistence. It points `$DSH_HOME` at a temp directory and never writes the real store.
- `state-machine.test.mjs` — the documented mission transition table (allowed and denied) and the completion/merge entry points. The former seeded 200-step fuzz moved to `tests/property/state-machine.prop.mjs`, where fast-check shrinks a failing sequence instead of printing an unshrinkable loop.
- `no-random.test.mjs` — the #130 PRNG guard: walks `tests/**/*.mjs` / `*.cjs` and fails if test inputs use `Math.random`, an inlined PRNG (mulberry32, xorshift, sfc32, splitmix, seedrandom, LCG, `Math.imul`) or `node:crypto` randomness. The exemption list is explicit (live runtime plumbing, the cleanup helper's quarantine names, and the long-tier seed in the property harness) and a meta-test proves the scanner is not vacuous.
- `release-gate.test.mjs` — the `release:check` claim over real temporary Git repositories (branch, tag and prepublish modes: annotated/lightweight/unreachable tags, dirty trees, support drift, changelog and version-bump rules) plus the in-scope docs pages that restate the release contract. #M79 adds the tag-push checkout simulation: an annotated origin tag reads as `tag`; the checkout's `+<commit>:refs/tags/<tag>` fetch turns it into `commit` and the CLI fails with `[tag-lightweight]`; the workflow's own restore fetch puts the annotated object back, `git cat-file -t` reports `tag`, and the CLI passes.
- `workflow-contract.test.mjs` — the CI contract (#M72/W5-D): `scripts/check-workflow.mjs` must find the canonical `npm run check` on the three supported legs, the four required contexts (those three legs plus the `mount` job), no legacy `test` job, least-privilege permissions, per-ref cancellation, SHA-pinned actions, npm caching, bounded artifact retention and the schedule-only nightly failure reporter. Every rule has a tamper case that edits the real workflow text and expects the named problem, so the gate cannot go vacuous. #M79 adds the tag-push rule: the canonical job must force-fetch the pushed tag ref (`git fetch --force origin "+refs/tags/${GITHUB_REF_NAME}:refs/tags/${GITHUB_REF_NAME}"`) before `npm run release:check`, gated by `matrix.release` and `github.ref_type == 'tag'`; tamper cases drop the step, move it after the release check, ungate it, fetch the commit SHA instead of the ref, or drop `--force`.
- `activity-rotation.test.mjs` — #M76 bounded activity log: the pure policy/segment/plan helpers, append-driven rotation with retention, chronological tail reads across segments (including corrupt/truncated lines), the fallback that keeps appending to the live file when a rename cannot land, and `inspectActivityLog` accounting for doctor/status.
- `roles.test.mjs` — actor-role matrix with fake `subagents`: workers cannot change status/scope/blockers/pause metadata, workers can update tasks/notes/blockers, reviewers read findings but cannot mutate them, and tower-only tools reject roster workers without side effects.
- `interrupt.test.mjs` — `tower_interrupt` targets the child session id, records the roster as interrupted, is idempotent for idle agents, and `tower_send interrupt:true` interrupts before delivering. #203 adds the shipped-patch repro (a plain `tower_send` must not interrupt a running recipient), the idle queue/wake contract (`wake:true` starts a turn, `woke` reports it, an unresumable agent fails with `agent-not-resumable`), the three-state activity rule (an unreadable or empty catalog is never "stopped", so wake never claims `woke:true`, an explicit interrupt stays visible, and a failed wake never tells the caller to pass `wake:true` again), and keeps the repository-config `interruptDefault` override path. #265 adds the deliberate-stop ending: `tower_interrupt` closes the open attempt with cause `interrupted` and exactly one `agent-died` tower message, and a second interrupt adds nothing.
- `workspace-lock.test.mjs` — the advisory `<git-common-dir>/dsh-tower/tower.lock` (acquire/self reacquire/touch/release/stale takeover/corrupt lock) and the mode-level rule that a second Tower session is refused with `[tower:workspace-busy]` until the first runs `/tower off`.
- `concurrency.test.mjs` — `spawn.maxLiveWorkers`, `tower_send` per-minute rate limiting, stale roster entries (`spawn.staleMs`), and parallel writers serializing on the state lock with a monotonic revision. Also pins the #148 budget shape: a live survey row does not consume a build slot, a survey spawn is allowed while build slots are full, and a second build is refused with `worker-limit`. #459 adds torn `state.commit.lock` recovery: zero-byte and truncated leftovers older than the commit grace auto-recover on the next state mutation once the fresh state lock proves the previous writer is gone, preserving the exact bytes in a `.recovered-<timestamp>` backup and appending one `lock-recovered` activity row; live holders, torn bytes naming a live PID, fresh torn records, parseable records without a usable PID and calls without the held state-lock proof are never auto-reclaimed, and a refusal leaves the lock, state document and activity untouched while naming the path, bytes, mtime and exact `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` call. R1 adds the durable audit: when the activity append fails after the torn mutex was moved, the mutation fails closed (`state-io-failed`, `commit-lock-recovery-audit-pending`), the backup and a pending audit intent survive, the retry appends the `lock-recovered` row before committing, and a new live commit mutex that appears in the meantime is recorded against and left byte-identical.
- `doctor-ownership.test.mjs` (commit-mutex rows) — #459: doctor reports a torn `state.commit.lock` with `bytes`/`mtime` and never moves it; the unforced explicit recovery refusal names path, bytes, mtime and the exact `tower.lock.clearStale` call; forced recovery still moves the exact bytes to a backup; and `tower_init` auto-recovers an aged torn mutex with backup and activity before normal mutations proceed.
- `roster-watchdog.test.mjs` — F73 roster truth: an empty descendant catalog is never authoritative; a live row needs consecutive missing observations spanning twice `spawn.staleMs` before it can go stale; a stale-marked row that calls `tower_complete` itself is revived and recorded, because a stopped worker cannot call tools; `staleMs: 0` disables the watchdog without writing state or activity. The race cases are pinned with an injectable seam (`rosterView` parked between the snapshot and the sweep; `checkCompletion` preempted by a sweep): a row revived mid-tick stays active, a completion that races a parked tick closes its row with no `worker-stale` blocker, and a sweep that wins the lock before the commit is re-prepared instead of refused. #265 adds the attempt ledger: an `unknown` ending stays open across a non-authoritative sweep and exactly one authoritative sweep resolves it to one classified `agent-died` message, while a second death report for the same attempt is a deduplicated no-op.
- `observation.test.mjs` — #286 bounded roster observation: a catalog whose `listDescendants` never answers is pinned as the failure it used to be (the adopt step and a spawn pre-flight both hang) and then as the fixed behavior — `observeActivity` reports the parent as `unavailable: observe-timeout` with `parentAuthoritative:false` at its own deadline, the adopt step returns with only the observed rows and `counters.timedOut`, and a spawn pre-flight refuses with `spawn-unavailable`, `details.phase:"observe"`, `details.reason:"observe-timeout"` instead of starting a worker. The operator retirement is pinned too, through the registered `tower_init` tool (so the declared `InitInput` and the runtime's undeclared-argument refusal are part of the property): `retireUnreadable` + `confirm:"RETIRE_UNREADABLE_CATALOG"` retires only the row whose catalog was unreadable in that call, writes `outcome`/`outcomeAt`/`retiredBy` and one activity line, and refuses a missing confirmation and a row the catalog answered for. The watchdog cases pin single-flight (`skipped:"in-flight"`), the per-tick counters, and the doctor `observation` row rendering a timed-out tick as `warn`.
- `survey-lifecycle.test.mjs` — the survey shape against a real temporary Git repository: planning records `readCommit`/`readDirty` and no worktree/branch/baseCommit, a moved shared checkout refuses planning, provisioning is the shared checkout, completion enforces HEAD and the tracked-status fingerprint with zero commits, merge/rebase/preflight/diff are refused, a completed survey is terminal for archive/reanchor/open work, and the `tower-survey` row off refuses planning with an actionable code.
- `shape-registry.test.mjs` / `shape-migration.test.mjs` — the shape kernel (per-kind statuses, `isTerminal`/`canTransition` agreement, `dependencySatisfied`, action refusals, `migrateLegacy` fixed point) and the v3 → v4 per-kind schema migration (a branch-shaped survey becomes a read-only record, a build is unchanged, one-way and idempotent).
- `faults.test.mjs` — corrupt/unsupported state JSON (`state-corrupt`), a held writer lock (`state-locked`), and a vanished worktree reported as `branch-missing` instead of throwing.
- `status.test.mjs` — the `tower_inspect` `status` view: pagination, one-mission detail, `includeGate` digests, `format:"markdown"` and the `MISSIONS.md` board written by mutations.
- `turns.test.mjs` — #295 turn ledger: a spawn opens one turn; two accepted wakes open two turns whose `promptedBy` names the persisted message; a recorded death closes the open turn exactly once; `tower_send(interrupt:true)` closes it as `interrupted`; completion closes it in the same state write that records the completion, carrying the branch tip; the 500-record cap evicts only the oldest closed turn and never an open one; a document without `turns` loads unchanged; and the status mission detail projects the last three turns read-only. #461 reviewer endings: an accepted verdict marks the still-open reviewer turn (`acceptedReviewId`) without closing it, and only the ordinary report ending closes it as `completed` (idempotent, schema unchanged, `closedAt` not before the verdict); a refused/missing verdict or a report without one stays `died`; a prior turn's accepted verdict never completes a later woken turn; crash/quota/cancelled/interrupted reviewer endings keep their `died`/`cancelled`/`interrupted` outcomes after an accepted verdict; and worker `tower_complete` stays `completed` while a worker report without completion stays `died`.
- `perf-latency.test.mjs` — #240 read-path de-duplication, asserted by **counts, never wall clock**: one `tower_inspect` status call (dashboard and single mission) resolves the repository once, parses the state document once, and spawns two git processes (the HEAD read plus one `for-each-ref` for the page's reviewed tips); preflight and diff are pinned the same way (diff: base tip, branch tip, `merge-base`, and the three range reads). A unit case proves the per-call repository memo and the `writeState`/`persist:true` invalidation of the state memo, and a mutation case disables the memo's stat signature to show the pre-#240 six parses returning, so the counters bite instead of just describing a faster run. Its `makeCtx` harness passes the explicit ordinary-host seams `cleanup:false`, `scheduler:false` and `watchdog:false` to `registerTowerTools`, so default-on background timer writers cannot load state while these counts are taken (production core registration keeps those defaults on).
- `tasks-view.test.mjs` / `tasks-command.test.mjs` — #160 read-only `/tasks` roster panel: the pure projection (silence sort, second/hour/day labels, terminal-state hiding, the 20-row cap, the `(no tool yet)` fallback) and the command end-to-end (host `tasks`-name collision fallback, the `/tower tasks` alias, zero writes to `state.json`/the activity log/the mode store both with Tower mode off and on, the `tower_init` remedy for an uninitialized repo, and stale parity with the `tower_inspect` `roster` view).
- `report-cap.test.mjs` — `tower_complete.report` is capped in UTF-8 bytes (`gates.maxReportBytes`, 32 KiB default): a 40 KB report is rejected with the worktree `nextAction` and no state write, 30 KB of CJK is accepted, `reportBytes` is persisted, the paged summary omits the body, doctor names the largest report, and pre-cap completions load unchanged.
- `briefing.test.mjs` — worker/reviewer briefing history injection (previous review rounds, findings, completion report and checks) and truncation bounds, including a real `missionContext` fixture; the #264 Phase 2 `towerSummary` worker section renders once as a bounded Tower-authored summary (not an old transcript) and never repeats as Extra tower instructions, while plain fresh instructions keep their Extra block.
- `tool-names.test.mjs` — #75 folded: every `tower_*` name referenced in `app/briefing.js` and `skills/*.md` exists in the real registered tool surface, and a seeded rename fixture fails with file and line.
- `init.test.mjs` — `tower_init` policies: `autoGitInit` in a plain directory after explicit human approval, `snapshotDirty` mission baselines, `reanchor` preconditions, and dirty-tree reporting.
- `init-authorization.test.mjs` / `init-authorization-unit.test.mjs` / `init-authorization-red.test.mjs` — #275 human-authorized `autoGitInit` over real temporary Git repositories and fake `userQuestions`: dialog copy/order before lock or `git init`, approval runs plain `git init` + one empty initial commit (custom identity/`init.defaultBranch` vs per-field and fixed `dsh-tower <dsh-tower@localhost>` fallback) + `tower_init` and records `state.authorization` + existing `tower/init` event + one init activity line, policy master-switch and narrowing rows, declines/cancels/timeouts/no-answer/unavailable zero-side-effect `approval-declined`/`approval-unavailable` with same-turn fail-fast and later-turn re-ask, failed `tower_init` keeps repo + atomic `0600` marker and a new-session retry folds it without prompting then removes it, untrusted/foreign/malformed markers ignored, broken `.git`/subdirectory/linked worktree/foreign state/unborn and orphan HEAD refuse before prompt/init, canonical junction cwd recording (an explicit `repoRoot` is refused before any prompt since #277), doctor's unchanged check list, state schema v5 optional `authorization` validation, pure policy/dialog helpers and atomic marker overwrite/failure semantics. The red proof fails at the pre-#275 base (which silently ran `git init` with no approval).
- `tools.test.mjs` / `tool-schemas.test.mjs` / `spawn.mock.test.mjs` — tool surface, aliases, stable error prefixes, full output-schema walk, and mock-spawn role/preset/briefing behavior. `repo-root-removal.test.mjs` pins the 3.0.0 removal (#277): no registered or contract schema advertises `repoRoot`, no runtime source in the tool layer reads a caller field or the removed helpers, every registered tool (including `tower_mode`) refuses `repoRoot` with the migration message and zero repository/board/lock/activity/state mutation or creation at a supplied path, and cwd-only `tower_init` plus the #275 human-approved path still work; `repo-root-removal-red.test.mjs` is the red proof (at the mission base the same `repoRoot` call is accepted).
- `spawn-context.test.mjs` — #264 Phase 1 and Phase 2 (ADR 0019) over real temporary git repos and fake subagent catalog/activation/sendMessage services: invalid context/environment/token/role/shape refusals write nothing; `context:"tower"` requires a non-blank Unicode summary of at most 8,000 characters in `instructions` and rejects missing/blank/oversized summaries plus reviewer/survey shapes, `op:"takeover"` and explicit `environment` before any state write or host call (exact 8,000-character boundary and Unicode count included); a valid tower start sends the summary once in a dedicated bounded "Tower-authored context summary" briefing section labelled not an old transcript and never as Extra tower instructions, transfers a decision present only in the summary while an omitted decision stays absent, runs `startActivation` under the worker preset with zero `sendMessage`, keeps fresh/no-instructions briefings unchanged, records `context:"tower"`/`environment:"fresh"`/`summarySource:"tower"`/`summaryChars` on the spawn result, roster, attempt, token index and activity without persisting the summary text, and refuses a duplicate `attemptId` with no second activation; a tower-started worker can later be resumed in place with `worker:<name>`, which drops summary fields from the live row while the tower attempt and token keep them; tower-only explicit checkpoints, automatic `task_done` (single and atomic bulk) capture, honest skips without a branch tip, 24-entry/32,768-byte/40-task bounds, pruning, id and tip semantics, and bounded `tower_inspect` visibility; `attemptId` single-start guarantees for fresh starts and concurrent warm resumes, deterministic duplicate/cross-mission refusal, and no token consumption before the first write; the reuse predicate over dirty-allowed, missing, wrong-branch, detached, junction, unregistered and stale-HEAD real checkouts; in-place resume sends exactly one `sendMessage`, never `startActivation`, keeps one row/agentId and records a new attempt/turn/generation with prior outcome preserved; explicit `reuse`/`recreate`/`auto` policies; recreation in a new `-r2` branch/worktree at the newest valid checkpoint with the old row retired (`previousOutcome`), foreign checkout untouched and a bounded checkpoint briefing with no transcript copy; classified delivery failures (`agent-not-resumable`, quota) leaving the row failed and the attempt closed with resumable/remedy, then one-call recovery. R387 hardening regressions: F304-1 fills the 500-record attempt ledger, proves the consumed token survives in durable `state.attemptTokens` after the owning attempt row is pruned, and refuses the old token with no second activation/write; F304-2 runs worker attempt → reviewer attempt → worker `tower_send(wake:true)` + commits + explicit/task_done checkpoints and proves worker-attempt provenance/`lastTip` while reviewer `lastTip` stays untouched, then explicit recreate selects the newest captured tip; F304-3 deterministically prepares older c2 and newer c3 captures from the same recorded tip, commits newer first then older, and proves `lastTip` stays c3 and selection prefers c3; N387.3 races two `beginAttempt` calls with one token under the state lock; N387.1 proves a retired superseded row is refused by worker context without waking or writing.
- `timing.test.mjs` — #271 opt-in per-call timing envelope (`diagnostics.timing`): the `{ requestedAt, completedAt, durationMs }` invariants on a `define()` result and the directly registered `tower_mode`, the byte-identical disabled path, a timed guard refusal, the shared output-contract reference, and no persistence (unchanged `state.json` bytes and activity line count). #232 pins the two documented `attachToValue` refusals (non-object result; a result that already owns `timing`), and the backwards-clock case asserts the clamped endpoint instead of a `durationMs` that only looks non-negative.
- `cancellation.test.mjs` — #245/#246 cancellation and declared deadlines: a spawn queue wait, a catalog read (`tower_interrupt`), a state-lock wait and a git-mutex wait each stop with the catalogued `cancelled` code, name the tool and phase, and write nothing; a cancelled queue waiter releases its slot. #246 walks the real registered surface and fails if any registered tool omits `timeoutMs`, declares `Infinity`, or declares a value at or below its wrapped budget, and a stand-in Host policy proves an overrun surfaces `TOOL_TIMEOUT`. `spawn-timeout.test.mjs` adds the post-activation refusal (#F134): the message says the worker WAS started, names the roster entry and `agentId`, and the row exists. #265 adds the red-first pair: an activation that dies before returning leaves a classified attempt and exactly one `agent-died` message after a restart, and the same record survives when the delayed outcome write is swallowed.
- `cancel-record.test.mjs` — #285 cancelled-call records and counts: the runtime wrapper records an already-aborted entry, `tower_mode` entry cancellation, each spawn pre-flight/queue/merge-git/lock-wait/generic-handler race as exactly one activity-only `cancelled` row (no state lock, no mission/receipt/roster/blocker write), while a non-cancellation error and a successful call write none. Mission attribution is tool-aware: explicit `missionId`/`mission_id` everywhere, generic `id` only for tools whose `id` is a mission id, and a cancelled `tower_finding` update (its `id` is a finding id) never gets a `missionId` nor keys status by `F12`. The last-hour count includes only `cancelled` rows inside the window with a mission id; the zero-cancellation status path performs no extra read, the nonzero path reads one bounded activity tail, and `tower_inspect` status exposes `cancellationsLastHour` on every mission row and on `detail.mission`.
- `hmr.test.mjs` / `reload.test.mjs` — the HMR bridge (availability, scheduling, error codes, CLI block editing) and the `/tower reload` + `tower_reload` wiring.
- `regressions.test.mjs` — fixes found in the 2.0 review round: spawn limit must reject before any activation, repo-config `send.interruptDefault`/`init.snapshotDirty`, and classifier coverage for actionable refusals.
- `discovery.test.mjs` / `batch.test.mjs` — test-discovery config/TAP/json parsing, budgets, receipts, and pure batch create/close validation.
- `process-tree.test.mjs` / `verify.test.mjs` / `interruption.test.mjs` — the one tree kill both adapters share (`adapters/process-tree.js`, used by `tower_verify` and test discovery alike). The injected-seam cases assert the win32 ordering (`taskkill /pid <pid> /T /F` is asked for the tree **before** any direct kill, and a direct kill is only the fallback when taskkill cannot run, exits 128, or overruns the 2 s bound) and the POSIX ordering (`ps -A -o pid=,ppid=` is read **before** any signal, a setsid'd descendant found in that table is signalled by pid, an unreadable/throwing/hung `ps` degrades to the group kill plus the direct kill without rejecting, and a root that leads no group still gets the direct kill). `interruption.test.mjs` is the real-OS regression for F105: a `tower_test` discovery command whose timeout is 3 s spawns a grandchild that writes a marker immediately and a sentinel after 6 s, so the receipt must read `timed out after 3000ms` while the sentinel never appears — the marker assertion keeps the case from going vacuous, and the run must also return promptly, because a descendant that survives the kill keeps the capture pipes open. `verify.test.mjs` carries the matching F107 regression, whose fixture detaches the grandchild (`detached: true` → `setsid(2)`, a new process group the POSIX group kill cannot reach); that case fails on a Linux CI leg before the enumeration is added and passes after, which is why it is not evidence on a Windows-only run. A kill ordering that strangles either descendant fails here instead of surviving to a CI leg that never induces the timeout.
- `verify-electron.test.mjs` — #320's host regression: a zero-exit child that prints only an Electron banner is `inconclusive` with the no-summary reason (an empty output is the same unknown), a real TAP summary still passes and a non-zero exit still fails; the test-child environment carries `ELECTRON_RUN_AS_NODE=1` on a stubbed Electron host, drops secrets through the allow-list, leaves a plain Node host untouched, and a real verify child observes the variable.
- `red-proof.test.mjs` — #342 red-proof receipts: the pure red condition (only a named failing base test point plus a passing tip is `red`; `not-red`, load/import crash, zero tests, timeout and a moved tip never record), fixed claim phrases read only from a check's `name`/`command`/`evidence`, admissibility binding mission, base, tip and the bounded receipt shape (tampering is never verified), and the advisory `red-proof-unverified` / `red-proof-inadmissible` warnings versus a verified receipt. Real registered-tool cases run `tower_verify({kind:"red"})` at the tip and in a temporary detached base checkout, record `red-N` on `mission.redProofs` plus a `kind:"red"` `testRuns` receipt while leaving the mission worktree untouched, show that a test also passing at base is `not-red` and a base load crash is `inconclusive` (neither stores a receipt), bound the proof by its timeout, make a moved tip stale, and refuse a foreign or unknown citation. A pre-aborted invalid `redProofId` is refused before completion-time discovery runs or any state is written.
- `leases.test.mjs` / `legacy.test.mjs` / `worktree-ownership.test.mjs` — advisory leases, DSH legacy import + audit mapping, and realpath/worktree ownership checks.
- `worktree-links.test.mjs` — #284 recorded worktree dependency links over real repositories, junctions, spawn, doctor and teardown: an opted-in `spawn.nodeModules:"link"` creates the junction and its dependencies resolve, and one teardown removes both the link and worktree while the target sentinel survives; a hand-made `node_modules` junction is refused by an opted-in spawn and kept by teardown, never followed; a dangling hand-made junction is refused as occupied rather than overwritten; a recorded link that vanished is recreated on retry while a recorded path now holding a link to another target is refused and kept; and a recorded link whose target vanished makes doctor warn naming the mission and stale path. #345 adds target-identity verification over real links: a recorded junction retargeted to a hand-made link or left dangling warns in doctor and is kept by teardown and residual settlement (an intact recorded junction is still unlinked), doctor reports `retargeted`/`unverifiable` and fails closed without a usable resolver, rollback keeps a retargeted recorded junction (`tests/provision.test.mjs`), and teardown/residual settlement fail closed when top-level inspection is unavailable or loses `readdir`/`lstat` instead of assuming there is no link. The default stays `"none"`.
- `widen-requests.test.mjs` — #251 pending widen requests and atomic resolution: a worker request records one pending `wreq-…` entry without changing scope, generation, status or activity transitions and notifies the tower; `resolveWiden` approves across conflicting planned/active neighbours in one revision with no surviving deferrals, refuses by mode, declines without touching scope, names the request id on refusals, is idempotent for a repeated decision and rejects a conflicting one; direct additive `scope` preserves unlisted paths and validates removes and shapes; `dryRun` previews without a write; an `allowMissingScope` approval records one `scope.unverified` row only for actually added paths while unflagged approval re-validates tracked paths; a reviewer `request` lands with its verdict in the same revision; ADR 0025 removed `minWaitMs`, so a widen outcome is durable inbox mail: a pure `tower_inbox` read shows it unacknowledged, explicit `ack:true` records the acknowledgement, and a lingering wait option is refused; the request ledger stays bounded without dropping pending records and corrupt records fail `state-corrupt`.
- `integration-2.1.test.mjs` — end-to-end 2.1: references/review exemption, discovery admission/auto checks, failing admission without a child, batch close, leases/requireLease, legacy import/map, doctor, stale watchdog gate, board location, delivery ack, `gates.requireTests`.
- `plan-mode.test.mjs` — Tower entry clears/refuses plan mode and the pre-step keeps them mutually exclusive.
- `ralph-stance.test.mjs` — #162 Tower/Ralph mutual exclusion: tool denial stays #161's owner-derived `mode.denyTools` default, the command-owner table shadows `/ralph` with an actionable refusal while Tower mode is active (and the pre-step listener re-mounts it after a restart), entry with a live stub loop stops and records the release (`mode.ralphPolicy:"refuse"` rejects), Ralph round agents are refused while their repository is under Tower mode (so a renamed entry point cannot restart a loop), `tower_inspect({ view: "doctor" })` reports the loop as an environment fact, and `tower_mode` exposes the policy and live counts.
- `plan-review.test.mjs` / `plan-r424-runtime.test.mjs` — #267/#442 adversarial plan auto-review: the pure prompt/verdict contract and DSH 0.4.0-rc.1 text-verdict migration. The reviewer activation request carries no `outputSchema`; the prompt asks for one raw verdict JSON object in the final assistant text. `planReviewOutputText` folds final assistant `ContentBlock[]` safely (only string-text blocks contribute; malformed blocks/non-text/missing output fail closed), `planReviewStopReasonFailure` maps non-`completed` stop reasons before any parsing (`refusal` -> `reviewer-refused`, `error` -> `reviewer-error`, `max-tokens` -> `reviewer-truncated`, other -> `reviewer-incomplete`), and a legacy `structured` field is ignored even if it would pass. Fake-subagent tests cover pass / needs-human revise / reject-recommendation text, out-of-contract verdict words, malformed or truncated text, stopReason classes, reviewer identity/route/preset refusals, and the unchanged audited human pass/revise/reject loop.
- `ui-bundle.test.mjs` — root `dsh-tower` single Client entry plus its ten internal `client.*.js` chunks (#276): plain-JS chunk format/syntax and shared root module id, `ui.enabled` default true, `ui.enabled:false` registering only the review-policy settings form and its root dictionary (no cards/dock/overlay/denied rows/session section), live synced `ui.enabled` dispose/restore without re-fetching chunks, legacy `dsh-tower-ui` duplicate suppression, the 800-line root entry cap / 400-line chunk cap / 3,600 logic ceiling (3,471 measured) with red mutation proofs, locale parity and glossary terms, localized enum labels, `/tower` command-semantics no-ops, dock storage validation/failure containment, accessibility labels/roles/live regions, theme tokens and defensive rendering; #269 adds the native session-panel section and keyed actions driven through the real `apply()` registrations with a stateful fake React, fake timers, fake primitives and a recording Connection (mode-off probe, loading/empty/error/stale/retry states, single-flight 1,500 ms polling and unmount abort, native `DisclosureRow` expansion, lazy bounded mission/task detail, `nextCursor` paging and `cursorReset`, memory-only expansion across revisions, EN/ZH copy parity and read-only/storage-trap checks), plus mutated-chunk negative proofs for each gated clause and budget.
- `tower-ui-projection.test.mjs` — #269 pure read-only `towerUi` projection: bounded snapshot fields, workspace-wide totals, stable ordering, opaque session/repository-bound cursors and `cursorReset`, absent/malformed/corrupt inputs, mode-off and unavailable answers, bounded scope/blocker/task lists with 500-code-point string clipping, taskDetail mission/task shapes and no fabricated fields, and fresh JSON-safe frozen-cache outputs without writes.
- `tower-ui-service.test.mjs` — #269 Host `towerUi` Cordis service and typert Gateway remote over fake Host/Gateway seams: session gate and no-state-read unavailable answers, missing state as empty revision 0 without creating files, stat-grounded bounded LRU cache and invalidation on torn/corrupt reads, cancellation and dispose lifecycle, graceful degradation without `ctx.provide` or on conflicting provision, invalid-argument envelopes, frozen `resources` reader map refusing non-owner Peers with `resource-invalid` before any policy decision, and `typertRemote` binding/prototype descriptor discovery. #442 re-measured the installed DSH 0.4.0-rc.1 Gateway SRC rules and updated the fake Gateway to mirror original-service binding validation (`gateway/binding-invalid`), ambiguous live exporters (`gateway/ambiguous-endpoint`), simple unique SRC signatures (`gateway/signature-invalid`), and JSON-safe present arguments (`gateway/input-invalid`).
- `dsh-go-native.test.mjs` — #360 / ADR 0023 DSH Go read-only manifest and pure builders: `package.json.dshGo` v1/minApp 2.1.0 bilingual bounds, unique ids, static `open` effect, no static view file, untouched `dsh` declaration and pack snapshot; zh/en overview data and static v1 view budgets/bindings/components for on/off/unavailable/null/malformed snapshots, code-point clipping without mutating input, strip text length 1..24 for all states and counts, locale fallback and no internal error/path leakage.
- `dsh-go-native-feed.test.mjs` — #360 / ADR 0023 bounded read-only DSH Go feeds through an injected scheduler and fake `towerUi` source: immediate first read, unreffed fixed two-second refresh, session-scoped `snapshot({sessionId, limit: 20}, signal)` with change-only emit and no overlapping reads, lazy service resolution, missing/throwing service and rejected/malformed-snapshot fallback to unavailable, cancel aborting in-flight work and discarding late results, missing-session no-read, and contained emit failures.
- `dsh-go-native-bridge.test.mjs` — #360 / ADR 0023 optional `ctx.inject(['dshGo'])` bridge over a fake bridge and injected scheduler: exact `['dshGo']` dependency and absence of top-level injection, no registration without the bridge while plugin apply stays unchanged, panel/strip registrars with no `on()` and only the declared read-only views, independent subscription cancel and registration dispose, reload idempotence, contained registration/inject failures and the read-only `towerUi` access boundary.
- `dsh-go-cards.test.mjs` — #360 / ADR 0023 pure Host-safe native tool cards via `output.presentationMeta`: deterministic valid v1 fixtures for the two live card tools (`tower_mode` and `tower_script`), no script-code/raw-error/prose/path/stdout/secret leakage, output-preview and version clipping, malformed/throwing/circular/BigInt/Proxy containment, the shared <8 KiB/40-node/6-level v1 validator, attachment preserving `schema`/`render` and prior metadata with isolated fresh views, contained builder failures, retired 2.x tool names returning null/no metadata and never invoking a builder, and real `apply()` + capability registration covering exactly `tower_mode`, `tower_script` and optional `tower_reload` once (native cards only on the two live card tools).
- `locale-copy.test.mjs` — the copy gate over the root locale, generated row locales and the root `client.locales.js` client dictionary (en/zh parity, emptiness, glossary, untranslated English), with the retired `ui-bundle/locale/` meta files and `tower-ui` component entry absent; banned config/tool/command/module syntax is applied to page copy and intentionally not to client tooltips that quote `/tower` and `tower_mode`.
- `plugin-config-client.test.mjs` — the review-policy settings control in the merged root `client.js`: registration, three native radio options, save/refuse/restart states, its labelled-group/described-option/live-status accessibility contract, and the settings-only root entry path when no module system is present. `config-schema.test.mjs` / `config.repo.test.mjs` pin strict boolean `ui.enabled` default true and profile-only repository rejection; `doctor-ownership.test.mjs` pins the `legacy-ui-bundle` warning/remedy; `mount-smoke.test.mjs` pins the one `dsh-tower` Client entry + ten chunks oracle.
- `test-shards.test.mjs` — the bounded local runner (`scripts/test-shards.mjs`): its planned file set equals the live `tests/*.test.mjs` set exactly (no duplicates, no silent skips), batch sizes respect the limit and reconstruct the input order, a failing batch still runs the remaining batches and yields exit code 1, and the CLI forwards `node --test` arguments after `--`. #302 adds the `--isolate` classifier: two real fixtures in a temp tree — one that only reddens while its load marker exists, one that is genuinely broken — prove the loaded-only fixture is `load-only` (first alone pass, or a passing confirmation run), the broken one is `real` after two failures and **never** `load-only`, the exit code ignores `load-only` but honours `real` (and an unparsed batch fails closed), and the JSON summary separates `green`, `green-after-isolate` and `red`. #312 adds the stress lane's classifier: a failure that passes alone is `load-sensitive`, one that still fails is `real`, and only the latter fails the lane; the concurrent pool is pinned to its requested width and order. #398 pins the default inventory to existing, deduplicated regular files, drops the stale `tests/wait.test.mjs` entry, and proves that a missing or non-file inventory entry (default or `--files`) rejects with a named configuration error before any child starts or any line is logged, so it never enters the `load-sensitive`/`real` classifier.
- `scripts/stress.mjs` — #312 the scheduled stress lane (`npm run test:stress`): runs the known load-sensitive files (`LOAD_SENSITIVE_FILES`, the #302 and #312 ledgers) concurrently at a configurable width (default 4), re-runs every failure alone, and reports `load-sensitive` versus `real`. It is schedule-only evidence (the `stress` job in `.github/workflows/test.yml`), never a required context and never part of `npm run check`; `test-shards.test.mjs` pins the classification, the exit code and the CLI defaults. #398 removes the stale `tests/wait.test.mjs` entry (#357, ADR 0025) and validates the complete inventory — default or `--files` — before running: every entry is resolved against the repository root and must exist as a regular file, and missing or non-file paths are reported together as a `StressInventoryError` configuration error with nothing run or classified, instead of becoming a product `real` failure.
- `bench-tools.test.mjs` — #347 deterministic tests for the developer-only tool-latency benchmark harness: nearest-rank p50/p95/p99 from known samples (including zero-ms envelopes and even counts), result flag classification (`truncated` / `degraded` / `budget-exceeded`), row flag aggregation, exact fixture shape arithmetic, coverage completeness against the live shipped tool surface and registered `tower_inspect` views, JSON/Markdown consistency, committed baseline round-trip and rejection of volatile timestamps, the slow-disk injection self-check passing for effective evidence and failing for delay 0 / zero hits / counter-only / too-short / envelope-mismatch no-ops, a fake-clock shim test (no real sleeping), CLI flag parsing, developer-only packaging, and one real tiny fixture build pinning its deterministic seed commit. No wall-clock assertion is made anywhere in this file.
- `model-health.test.mjs` — #365 read-time roster inference health over a fake Host `agents` registry and `sessionProjections.stateOf(..., 'llmRetry')` (re-measured compatible with installed DSH 0.4.0-rc.1 `@deepseek-ai/dsh-llm-retry`, which still registers `llmRetry` at stateVersion 1 with `{retry:int>=0,retryId:string}` entries and resets only on `step/start`/`turn/end`): `working`/`retrying`/`idle`/`unknown` verdicts, the highest retry across provider entries, residual idle retries never making `retrying`, bounded fixed `healthReason` tokens for missing/hostile/malformed services without throwing or leaking Host error text, `stalled` staying independent across the worktree window, selected-row-only probing, the full-table and non-compact single-agent shapes, unchanged `compact` identity and `status` views, and no state or activity writes.
- `compact-reads.test.mjs` — #368 `doctorProjection` compact summary (`{ok,total,counts,checks}` with per-status counts summing to `total`, only non-passing rows keeping full detail/action/copy, malformed/missing reports degrading to zero rows without throwing) and the `tower_finding` compact list projection (whitelisted identity/locator/status rows without prose or undefined keys, retained counts/total/filtered/action, unchanged default/full/single-id reads/filters/limit, explicit compact/full conflict refusal).
- `release-evidence.test.mjs` — #366 structured release evidence and placeholder guard: the shipped tree carries no provisional markers in live release context, the newest `COMPATIBILITY.md` row claims parse consistently, `docs:check` rejects placeholders naming file/line/token, arithmetic drift names field/expected/actual, evidence-block claims are optional-by-presence, facts drift and tree-count changes are rejected, `--emit`/`--render`/`--check` round-trip measured outputs, raw measurement parsers fail closed, and the dev-only script is wired, documented and excluded from the tarball snapshot.
- `release-evidence-strict.test.mjs` — #366 R398 fail-closed release evidence: every structured category is required in the newest row while the newest evidence block stays optional-by-presence; the `CHANGELOG.md` head scan stays bounded with fewer than three `##` headings and fenced headings; facts require the complete shard plan and file list and logs require cancelled/todo summary lines.
- `upgrade-profile.test.mjs` — #298 the profile upgrade (`scripts/upgrade-profile.mjs`): a dry run is byte-inert (the printed byte comparison is the proof), `--apply` backs up `package.json` and `pnpm-workspace.yaml`, edits the dependency and the `minimumReleaseAgeExclude` entry and calls a fake pnpm exactly once, a failing pnpm keeps the backups and reports what was and was not verified, and every refusal path (missing profile/manifest/dependency/exclusion/pnpm) names its piece before any write.

> CI keeps running `npm run check` (and therefore `npm test`). On a constrained Windows machine, or when several
> agents share the host, run the same suite through the bounded runner instead:
>
> ```powershell
> node scripts/test-shards.mjs                # tests/*.test.mjs in sequential batches of 25
> node scripts/test-shards.mjs --size 10     # smaller batches on a busier host
> node scripts/test-shards.mjs --isolate     # on a red batch, re-run its failed files alone
> ```
>
> It binds the same file set, puts at most `--size` files in flight, runs every batch even after a failure, and
> exits 1 if any batch failed. `tests/test-shards.test.mjs` pins the file-set equality, so the fallback cannot
> silently skip a file. `--isolate` classifies each failed file `real` (still fails alone, exit non-zero) or
> `load-only` (passes alone, printed loudly but not a gate failure), and writes the run as JSON — by default to
> `<git dir>/test-shards-<stamp>.json`, never a tracked file — whose `outcome` tells a later reader
> `green-after-isolate` from a plain `green`. This changes only how a loaded local machine runs the suite; CI
> behaviour is untouched.
>
> The load-sensitive class has its own lane: `npm run test:stress` runs the known load-sensitive files
> concurrently on purpose (default 4 at a time), reports which failures vanish when re-run alone, and is wired as
> a schedule-only job — never a PR gate. It validates that every listed file exists before starting any test, so a
> stale inventory entry is a named configuration error rather than a classified `real` failure (#398).
> See `docs/reference/testing.md` for both workflows.

- `ownership-adversarial.test.mjs` — #455 adversarial closure matrix over real temporary Git repositories, the public `tower_script`/scheduler boundary, injectable Host/catalog/clock and fresh reopened `Tower` handles: edit vs claim in both serialised orders, unstarted takeover atomically superseding pending intents, fence before Host cancellation plus late worker/reviewer terminal/evidence/review/merge quarantine-only refusals, confirmed stop and fresh replacement against real Git commits with late old-worker output unable to move HEAD/index/worktree, simultaneous duplicate/conflicting terminal reports yielding one accepted receipt/no second audit, crash/reopen after every write boundary, manual and scheduler unknown/unreadable liveness preserving owners with attention and no retry/duplicate, mixed rc.4 legacy and new authoritative cycles with explicit audited `resolveLegacy`, campaign close copying complete hot authority to an immutable archive followed by legal extension reload-before-append continuing revision/attempt sequences, and worker/reviewer role-redaction sentinels absent from plan ledgers, role views, activity and doctor. Its nine red-first mutation proofs are recorded in `docs/architecture/hot-edit-ownership-closure.md`.

All temporary repositories and state are created under the OS temp directory and cleaned up automatically. Teardown goes through `tests/helpers/cleanup.mjs`: it retries transient `EPERM`/`EBUSY`/`EACCES`/`ENOTEMPTY` failures with bounded backoff, moves the tree to a fresh sibling name after the first one, and refuses any target that is not a strict child of `os.tmpdir()`. Do not delete a test-owned tree directly — Windows can still hold a handle after the test that created it has finished, and a bare recursive delete turns a green suite red at random. The retry path is proven by `tests/cleanup.test.mjs`, including a real Windows handle, and the seeded `ENOTEMPTY` cases (transient retry, persistent budget, first-attempt non-transient failure, and quarantine rename) are pinned deterministically in `tests/cleanup-helper.test.mjs` (#341).

Surface figures (#340) are stored once in `scripts/surface-baseline.json`: the profile ladder, all-on build facts and default-mounted count live there, `tests/surface.test.mjs` reads its baseline-owned expected values from the JSON at run time while still measuring the live surface, and `npm run surface:sync` regenerates the eight marked prose blocks in `README.md`, `README.en.md` and `docs/reference/surface-budget.md`. `npm run surface:check` rejects any derived block or recognized scanned prose figure that disagrees with the baseline, naming the file, expected and actual value; sync never edits the baseline or invents a dated decision. Coverage is limited to those blocks and recognized spellings: hand-written README headings/default-profile counts are not all synced or scanned (details in `docs/reference/surface-budget.md`).

Review fixtures follow `tower_review`'s structured contract (#282): a clean verdict submits `findings: []`, and a p1/p2 submits one `{severity, requirement, file?, line?}` object per finding. Tower assigns the `F<mission>-<n>` id; a later round copies every id still open to close it, so a fixture that submits a follow-up verdict carries the id rather than restating the prose. A fixture that writes state directly, rather than going through `tower_review`, may keep the pre-#282 prose string to prove the store still reads it as `findingsLegacy`; that row is marked as a legacy record in a comment.

### Windows fallback

Parallel file execution is the default and stays the default: `npm test` runs one process per file, exactly as CI does. The supported constrained-machine fallback is [`npm run test:shards`](#1-offline-suite-run-before-every-change) — the same file set in sequential batches of 25, with every batch reported and a failing batch never skipping the rest. If a batch still fails, `node scripts/test-shards.mjs --isolate` re-runs its failed files alone and separates a `real` red from a `load-only` one; `node --test tests/<file>.test.mjs` isolates one file by hand, and `node --test --test-concurrency=1 tests/*.test.mjs` serialises the whole suite to confirm a resource hypothesis. Those are diagnostics, not the fix: a green run that only passes when serialised still has a real teardown or resource problem, so report it instead of weakening the test.

Load-sensitive tests wait on observable state, not fixed sleeps: the lock-heartbeat case derives its freshness expectations from the doctor's own reported `heartbeatAgeMs`/`staleAfterMs` (so a slow inspection cannot age a fresh record past a fixed window), the parallel-writer case raises `mode.lockTimeoutMs` — the budget `Tower.withStateLock` passes to the state lock — so a loaded runner does not time out while the exact revision delta is still asserted, and the git-mutex case waits for the merge to reach `git merge --no-ff` or the operation to settle, with a 60 s guard only against a wedged process, instead of betting on 5 s of wall clock. Residual constraint: on Windows the filesystem can still hold a handle after a child process exits, so a full parallel `npm test` can accumulate rename/unlink pressure even when each file passes; that is what `npm run test:shards` bounds. The exclusive lock-record create also retries the transient `EPERM`/`EBUSY`/`EACCES` sharing violations inside a 1.5 s budget (proven by `tests/lock-kernel.test.mjs`), so an antivirus or indexer hold on `git.lock` is waited out rather than surfacing as a false red. No assertion is weakened to make either run green.

### Coverage and watch mode

```powershell
npm run test:coverage   # same suite plus Node's experimental coverage report
npm run test:watch      # re-run the offline suite while editing
```

Coverage is a diagnostic, not a gate; the meaningful signal is that the offline suite is green and the new behaviour has a dedicated case.

### Property-based tests (fast-check, #130)

The offline suite above is example-based; `tests/property/*.prop.mjs` adds generated inputs on top of it, using [fast-check](https://fast-check.dev/) v4 with `node:test` as the only runner. The generators live in `tests/property/arbitraries/` (mission, status, review, finding, config, state, path/scope, commit sha, merge-gate evidence) and produce **schema-shaped values only** — they never read the filesystem, a git repository, a subprocess or the network. The shared harness is `tests/property/helpers/harness.mjs`.

**16 property files carry 150 cases.** Of these, 119 register through the shared `runProperty` harness and follow the tier plan: 100 generated inputs per seed × 3 fixed PR seeds (35,700 inputs), or 2,000 inputs on 1 long-tier seed (238,000). The 13 older `plan-*` cases call `fc.assert` directly with fixed run counts totalling 1,390 per run and are not multiplied by tier seeds. The remaining 18 checks are deterministic static/frozen assertions with no generated inputs. A full green PR-tier run therefore generates **37,090 inputs**, and a full green long-tier run **239,390 inputs**. These figures are computed from the property sources by `tests/property-harness.test.mjs` (analyzer: `tests/property/helpers/harness-guard.mjs`): every `tests/property/**/*.prop.mjs` file must register through the shared harness, and only the three versioned legacy `plan-*` entries may still call `fc.assert` directly with their fixed `numRuns`; any other direct `fc.assert`/`fc.check` or `numRuns` override reddens the guard. No harness `numRuns` override is currently allowlisted.

- `smoke.prop.mjs` — the first smoke set: state shape/semantics, config resolution, relative scope entries, absolute/`..` scope rejection, commit-sha shape.
- `transition-graph.prop.mjs` — the transition table, terminal statuses and edge reachability checked against an independently written model, plus terminal absorption (every status/blocker patch rejected byte-identically, note-only updates accepted).
- `state-machine.prop.mjs` — the flagship model-based property: an `fc.commands` walk over ten mission operations compared with `tests/property/model/state-machine-model.mjs`; rejected commands are no-ops, accepted commands bump the revision by exactly one and stay atomic, and the merge gate matches the model.
- `state-semantics-roundtrip.prop.mjs` — `validateState` accepts schema-valid states and rejects 21 semantic corruptions, JSON round-trips are fixed points, and state migration/migration refusal behave as documented.
- `no-illegal-path.prop.mjs` — illegal mission sequences stay rejected and leave state unchanged; frozen completion/merge blocker matrices; the tower override is pinned.
- `scope-algebra.prop.mjs` — property 7: `fileInScope` agrees with an independently written naive matcher for `*`/`**`/`?`, `scopesOverlap` is symmetric and a sound over-approximation (a shared concrete file always implies overlap, inline-prefix globs included; overlap may over-approximate but never under-approximates a provably shared path), and case-insensitive mode folds both sides. The #200 presence property composes a scope only from tracked paths (exact file, directory, `dir/`, `dir/**`, plus `**` and `.`) and asserts `validateScopeEntries` accepts every one, so the planning check has no false positives.
- `scope-normalization.prop.mjs` — property 8: `normalizeScope` is idempotent, absolute/`..`/hostile inputs are rejected with `invalid-argument`, `validateTitle` accepts Unicode after NFC, counts code points (not UTF-16 units), and rejects bidi/zero-width/control/over-long titles before and after normalization.
- `gate-monotonicity.prop.mjs` — property 9: worsening completion or merge evidence (extra blocker, open task, missing checks, unknown/stale/busy worker, missing test receipt at a moved tip, worse review status/verdict) never removes an existing blocker or unblocks the gate; unrelated fields leave the blocker set unchanged. The documented exception — `running → inactive` clears `worker-busy` because the roster state *is* the evidence — is frozen explicitly.
- `config-resolution.prop.mjs` — property 10: `resolveTowerConfig` is total over valid configs, is strictly one-pass idempotent (`resolve(resolve(raw))` deep-equals `resolve(raw)` for every generated config, including `{}`), all 16 `gates.requireTests` × `tests` group cells resolve (the old `true` + `enabled:false` contradiction retired with the `tests.enabled` switch, #136), and a config that still writes `tests.enabled` is rejected as `config-unknown-key`.
- `error-catalogue.prop.mjs` — property 11: every `ERROR_CODES` entry is complete and reachable through `classifyError`, `renderErrorMessage` appends the ` — next:` segment exactly once (never twice), and a static scan proves every literal production constructor code is catalogued.
- `boundaries.prop.mjs` — W5 boundary properties: the `host/tool-registry.js` facade re-exports each split-module binding from exactly one home, tool registration is a sorted idempotent set independent of order, component enablement follows its reference count in frozen row order, and the pure rotation plan keeps an ordered suffix within the configured segment budget without a filesystem read.
- `artifact-acceptance.prop.mjs` — #159 artifact acceptance properties: an artifact mission cannot reach `merged` while `acceptance.tip !== head` (the pure merge gate reports `acceptance-stale` or `acceptance-missing` under every review mode), and a build or survey mission can never carry an acceptance record; a non-human acceptance author is rejected by the state validator too.
- `plan-scheduler.prop.mjs` — M326 (#263, ADR 0018) plan/scheduler properties over the pure domain: DAG invariants, revision CAS and hot-edit editability, idempotent ticks, budget admission and starvation fairness.
- `plan-revisions.prop.mjs` — M363 (#444) authoritative plan history: canonical JSON/SHA-256 digest invariance under key order, CRLF/CR and Unicode normalization, absent-vs-null distinction, snapshot determinism/content sensitivity, and accepted-hot-edit one-record append/refusal immutability.
- `plan-attempts.prop.mjs` — M364 (#445) frozen execution input: canonical attempt snapshot determinism/sensitivity to role, revision, priority and node content, live-transfer same-id/snapshot plus append-only owner-chain validation, unbound reviewer launches minting nothing, survey input freezing, and unique monotonic attempt ids/sequence/counters never decremented or reused.
- `ownership-durability.prop.mjs` — M374 (#455) durable time-domain closure: monotonic consume-only-on-accepted revisions, immutable historical snapshots/evidence, at most one owning attempt per live node with audited transfers/releases, first-wins single terminal receipt/duplicate no-op/conflict quarantine, no forged confirmed stop or ownership from missing/stale/unreadable/mismatched/derived evidence, and lossless close/archive/reopen/legal-extension continuity with no record loss, renumber or reuse. Its seven cases register through the shared `runProperty` harness, so PR/long tiers, seeds, replay and failure artifacts govern them.

Two tiers exist so the suite is affordable on every change and still thorough nightly:

- **PR tier** — `npm run test:property`. 100 runs per seed × three fixed seeds (`PR_SEEDS` in the harness). Deterministic: the same seeds always generate the same inputs, so a red build is reproducible. This runs inside `npm run check`; each canonical CI leg runs that command once, so the PR tier runs on all three supported runtime legs.
- **Long tier** — `npm run test:property:long`. 2000 runs on one seed drawn from `node:crypto`, plus an `fc.statistics` distribution report for each property that supplies a `classify` function, so a shrinking corpus or a lopsided generator shows up in the log. It runs only in the nightly/manual `property-long` CI job (`schedule` / `workflow_dispatch`, never on push or pull_request) and locally with `npm run test:property:long` (the script selects the tier through `tests/property/tiers/long.env` and `node --env-file`, which works on Windows and POSIX).

A failing property is replayable. Re-run the same seed and the recorded fast-check path:

```powershell
# POSIX
FC_SEED=131 FC_PATH=0:4:0:2:0:2:0:0 node --test tests/property/scope-algebra.prop.mjs
# PowerShell
$env:FC_SEED='131'; $env:FC_PATH='0:4:0:2:0:2:0:0'; node --test tests/property/scope-algebra.prop.mjs
```

`FC_SEED` alone switches every property in every file to that seed (comma-separate several); `FC_PATH` without `FC_SEED` is an error, because a path is only meaningful for its seed. **`FC_PATH` is per file, not per property:** the harness applies it to every `*.prop.mjs` Node happens to run, so a foreign path can make an unrelated property fail before it replays. Replay the failing file only (as above), or restrict the run with `node --test --test-name-pattern "<property name>" tests/property/*.prop.mjs` so only the recorded property executes. The harness does not edit files or the counterexample; it just feeds the same generator.

When a property fails the harness also writes a JSON artifact to `tests/property/.artifacts/` (gitignored) with the test name, tier, seed, path, run count, counterexample, error and the exact replay environment. The nightly `property-long` job uploads that directory on failure. Writing artifacts is the harness's only filesystem side effect; keep properties themselves pure.

The same PR also added `tests/no-random.test.mjs`, which fails if a future test reintroduces a hand-rolled PRNG instead of using fast-check. It scans every `tests/**/*.mjs` / `*.cjs` file for `Math.random`, mulberry32, xorshift, sfc32, splitmix, seedrandom, LCG/linear-congruential code, `Math.imul` mixing, and `randomUUID`/`randomBytes`/`randomInt`/`randomFill` used as a test input. The documented exemptions are `tests/live/**` (runtime plumbing), `tests/helpers/cleanup.mjs` (quarantine directory names) and `tests/property/helpers/harness.mjs` (the long tier's `node:crypto` seed, which fast-check replay covers); an inline `prng-guard: allow <reason>` annotation is available for a future justified exception. Seed selection belongs to fast-check plus `FC_SEED`/`FC_PATH`, not to a local PRNG.

### Tool-latency benchmark harness (#347)

The benchmark itself is **developer-only and opt-in**: it is never invoked by `npm test`, `npm run check`, the stress lane or a CI workflow, and `package.json` excludes `scripts/bench-tools.mjs` and `scripts/bench/**` from the shipped tarball. Run it by hand from the repository root when measuring tool latency (for example while working on the latency program):

```powershell
# full matrix: JSON + Markdown reports and the committed baseline format
node scripts/bench-tools.mjs --json bench-report.json --md bench-report.md --baseline baseline.json

# quick smoke on one fixture with reduced repetitions (no wall-clock assertions involved)
node scripts/bench-tools.mjs --fixtures small --reps 3 --warmup 1 --md bench-smoke.md

# slow-disk injection self-check on its own (exit 1 if the injection is ineffective)
node scripts/bench-tools.mjs --fixtures injected-slow-disk --reps 3 --warmup 1 --md slow.md
```

On Windows PowerShell the `npm run bench:tools -- --json ...` shape is not portable: after `--`, PowerShell drops the separator; npm then consumes `--json` (and every other `--flag`) as its own config, so the script receives bare positional values or nothing and prints usage. Call `node scripts/bench-tools.mjs --json ...` directly instead; it works in PowerShell, cmd and bash. Keep the npm form only in an explicitly bash/CI-only note carrying this PowerShell caveat and the direct-node alternative. With no output flag the Markdown report prints to stdout, and `-` as a path sends that one document to stdout while progress lines go to stderr. Useful flags: `--fixtures <ids>` (comma-separated subset of `small`, `medium`, `large`, `many-worktree`, `large-diff`, `injected-slow-disk`), `--reps <n>` (default 15 measured calls per row), `--warmup <n>` (default 2 discarded calls), `--slow-disk-ms <n>` (default 10), `--json <path>`, `--md <path>`, `--baseline <path>`, `--help`. The command exits 0 on success and 1 for a failed self-check, incomplete coverage, a throwing call or a cleanup failure (2 for usage errors).

How to read it: the harness registers the real Tower tools through `registerTowerTools(ctx, { deps })` with `deps` from `createDefaultDeps()` and `configureTiming({ diagnostics: { timing: true } })`, then executes each measured registered handler as the tower caller. Every sample is the returned #271 timing envelope's measured `durationMs` (the envelope has `requestedAt`/`completedAt`/`durationMs` at this commit); nothing is estimated or post-processed. Each call-SLO row carries fixture, tool, `tower_inspect` view, variant, measured call count, `stats` (nearest-rank `p50`/`p95`/`p99` plus `min`/`max`), raw `samplesMs`, and `flags`/`flagCounts` for `truncated`, `degraded` and `budgetExceeded`. Every registered read concern (`status` dashboard and mission detail, `roster`, `diff`, `preflight`, `findings`, `doctor`, and `cleanup` through the real `tower.repo.cleanup({})` facade method added by #406) has measured rows; the unregistered `plan` view and every unmeasured tool carry an N/A reason. The report matrix therefore carries 14 real `tower_script` rows per fixture across the six fixtures. ADR 0025 removed the former blocking wait tool; there is no blocking section or wait row in the SLO. The six deterministic fixtures (`small`, `medium`, `large`, `many-worktree`, `large-diff`, `injected-slow-disk`) are temporary local Git repositories built from exact declared sizes recorded in the report; `large-diff` exceeds the 64 KiB patch cap and reports `truncated:true`. `injected-slow-disk` wraps the real StorePort adapter seam with an explicit async delay and self-checks that the measured in-shim wait is real and contained in the returned timing envelope; a no-op injection fails the run. `--baseline` emits the stable `dsh-tower.bench-tools.baseline` format #348 can consume later; volatile timestamps and machine environment stay in the full report's `meta` only. The complete fixture construction, flag definitions, quantile rule and baseline schema are documented in [docs/reference/testing.md](../docs/reference/testing.md#tool-latency-benchmark-harness-347).

### CI: the canonical gate, the four required contexts and the workflow contract (#M72/W5-D)

CI does not keep its own hand-maintained list of gates. The `canonical` job runs `npm run check`
**exactly once** on each supported leg — `test (24.9)`, `test (25)` and `test (24.9, windows)` — and the
Ubuntu Node 24.9 leg adds the tag-only release check, the coverage table and
the live-harness environment check (`node tests/live/run.cjs --check`). `npm run check` includes `npm run workflow:check`
(`scripts/check-workflow.mjs`), so the workflow contract is checked locally and in every canonical leg;
the tamper cases live in `tests/workflow-contract.test.mjs`.

The tag-push release leg preserves the annotated tag object (#M79): `actions/checkout` runs with
`fetch-tags: false` and fetches a tag push's *commit* into `refs/tags/<tag>`, so the workflow
force-fetches the tag ref itself before `npm run release:check`. The check is not weakened — a genuine
lightweight tag still resolves to `commit` and is refused. `tests/release-gate.test.mjs` reproduces the
overwrite against a real clone: the origin tag is annotated (`tag`), the simulated checkout fetch turns
the local ref into `commit` and the release check fails with `[tag-lightweight]`, then the workflow's
own restore command (asserted present in the workflow text) puts the annotated object back and the
check passes.

The branch-protection cutover is complete. `main` requires exactly four contexts under `strict`
protection: `mount`, `test (24.9)`, `test (25)` and `test (24.9, windows)`. The legacy `test` job is
deleted and the contract gate rejects a reintroduced one.
[docs/operations/ci.md](../docs/operations/ci.md) documents the two-step cutover and
the SHA pins (every action — including the mount-fixtures cache and the live diagnostics upload — is
pinned to a 40-hex commit with a `# vX.Y.Z` comment; `tests/mount-smoke.test.mjs` and
`tests/live-harness.test.mjs` require those pinned forms). Run the gates locally with:

```powershell
npm run workflow:check
node --test tests/workflow-contract.test.mjs
```

## Release evidence

### 3.0.0-rc.7 release evidence (2027-01-02)

3.0.0-rc.7 is a **pre-release candidate** of 3.0.0 (release channel `next` only, never `latest`;
not stable 3.0.0), prepared on the `release/3.0.0-rc.7` line after rc.6. It delivers bounded defect
fixes and test-only guard hardening — #469 (M379), #459 (M380), #461 (M381), #464 (M382) and #423
(M383) — plus the docs-only ADR 0030 record update #472; it does not re-list 3.0 behavior and adds
no feature. Every rc.1 breaking change, migration step and default still applies, as do the rc.2
platform-shell behavior, the rc.3 completion/briefing/stress fixes, rc.4 default-on automatic
cleanup and the rc.5/rc.6 stability, host adaptation and ownership/recovery behavior. Per ADR 0024,
cutting rc.7 resets the 72-hour soak, which restarts from rc.7 publication. Publication to npm
`next` is performed by the human repository owner after this preparation commit; only after that
publish succeeds do the annotated tag, tag CI and the GitHub Release follow. This block makes no CI
and no rc.7 publication claim. State stays schema **v5**: the only state-shape addition is optional
`acceptedReviewId`/`acceptedReviewAt` evidence on an existing turn record (#461); there is no data
migration and no runtime configuration key, default, model-facing tool, approval gate or UI layout
is added. The Host hard floor is unchanged (`0.3.0-rc.2+` with `ctx.ptcRuntime`), the Node floor
stays `>=24.9`, and the installed verified pin is DSH `0.4.0-rc.1`; `scripts/support.json`,
`scripts/mount-smoke/host.json`, the live CI matrix and the newest `COMPATIBILITY.md` row agree on
that pin and Node floor. Automatic cleanup remains on by default with the same five
`worktrees.autoCleanup` keys and defaults; the rc.4 pre-attach preservation warning still applies
to upgrades from rc.3 or earlier, or to a build not yet attached with the feature, and is recorded
in the rc.4 notes and both upgrade guides. Keep a pre-upgrade `state.json` backup; a rollback
restores it rather than hand-editing fields rc.7 wrote.

**rc.7 contract surface.** Registered tools stay **3** in the build surface and **2** mounted by
default: `tower_script` for all five roles, direct tower-only `tower_mode`, and optional direct
tower-only `tower_reload` only while `tower-hmr` is on. `tower_script` stays at **71** strict
camelCase methods in **15** namespaces (tower 71, worker 28, reviewer 26, survey 25, survey-sandbox
25); this candidate adds, removes and renames no method. Config stays at **83 keys in 24 sections**;
visible components stay **12**; process-local events stay **28**; durable automatic events stay
**16 typed names from 9 sources**; stable tool error codes stay **60**; blocker/failure codes stay
**49** (33 gate, 15 merge, 3 rebase). The only additive shape is the optional turn evidence
`acceptedReviewId`/`acceptedReviewAt` on schema v5 (#461); the `commitLock` `bytes`/`mtime`/
`mtimeMs` facts in `tower.repo.doctor({})` are a read-only derived report (#459). Neither adds a
config key, schema version, tool, event, error code or approval gate.

**M379 (#469): namespace stringification stays off the RPC bridge.** In `adapters/ptc-vm.js` the
`tower.*` namespace Proxy now answers language-level probes locally: `String(tower.verify)`,
template interpolation, `+ ""`, `toLocaleString()` and `Symbol.toPrimitive` return
`tower.<namespace>`; `valueOf()` returns the namespace itself; `JSON.stringify` sees an empty
object; the `Object.prototype` reflection helpers answer from the prototype; and `__proto__` joins
`then`, `toJSON`, `inspect`, `constructor` and `prototype` as `undefined`. None of these operations
reaches `__makeCall`, so coercion, inspection, `JSON` and reflection can no longer dispatch
non-existent methods such as `verify.toString`/`test.toString` whose unknown-method refusal became
a fatal Host exit. A genuine unknown method name is still dispatched and refused as
`unknown-method`; the script fails while the Host stays alive for later scripts. Evidence:
`tests/facade.test.mjs` (namespace language-operations case over the real VM prelude plus a
registered-tool case through `tower_script` asserting the Host stays alive and unknown calls still
refuse). No facade method was added or removed.

**M380 (#459): torn `state.commit.lock` recovery with proof, backup and durable audit.** A Host
restart can leave the short-lived commit mutex as zero or truncated bytes that used to wedge every
ordinary mutation behind `state-commit-busy` until a forced clear. The next state mutation —
including the first write through `tower.repo.init` — now auto-recovers such a torn/unreadable record only after
proving the previous writer is gone: the mutation holds a fresh `state.lock` record with its own
token and PID on disk, no PID recoverable from the torn bytes is alive, and the commit record's
wall-clock mtime is at least the 5000 ms torn grace old and predates that state-lock acquisition.
The bad bytes move to a unique numeric `.recovered-<timestamp><tick>` backup (never deleted) and a
single operator-visible `type:"lock-recovered"` activity row records `lockPath`, `backup`, `bytes`,
`mtime`, `pid` and the proof. The audit is durable with the move as a pending intent: if the append
fails, the mutation fails closed with `state-io-failed`
(`details.reason:"commit-lock-recovery-audit-pending"`, naming the backup and the pending intent),
the backup and intent survive, the next state mutation appends the pending row before committing
anything, and a new live commit mutex that appears in the meantime is recorded against and left
byte-identical. When the evidence is insufficient the lock is preserved and the write is refused:
a live holder (including torn bytes naming a live PID), a parseable record without a provable PID,
a fresh torn record and a record created after this session took the state lock are never
auto-reclaimed. `state-commit-busy` names the lock `path`, `bytes` and `mtime`, exposes the exact
recovery call as `details.recovery` and in `nextAction`, and reports the decline reason in
`details.autoRecovery.reason` (`torn-fresh`, `not-torn`, `holder-alive`, `no-state-lock-proof`).
Explicit recovery remains `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })`
inside `tower_script`; without `force` an
unreadable record is refused with `state-commit-lock-unreadable` naming its path, bytes, mtime and
that call, and with `force` its exact bytes move to a backup. `tower.repo.doctor({})` stays
read-only and reports the mutex's `bytes`/`mtime`/`mtimeMs` in its `commitLock` report;
`tower.lock.status({})` stays read-only and does not expose those commit-mutex byte/mtime facts;
neither moves the record. Evidence: `adapters/commitLock.js`, `adapters/store-fs.js`,
`adapters/store.js`, `host/doctor-acceptance.js`, the EN/ZH doctor and tools references,
`tests/concurrency.test.mjs` (torn recovery, live/fresh/unproven refusals and the R1 durable-audit
pending-intent cases) and `tests/doctor-ownership.test.mjs` (commit-mutex doctor rows and
`tower.repo.init` first-write auto-recovery). No configuration key, state field or migration was added.

**M381 (#461): a successful reviewer turn closes `completed`, not `died`.** An accepted reviewer
verdict now marks the reviewer's still-open operational turn in `state.turns` with
`acceptedReviewId`/`acceptedReviewAt` (optional additive fields on the schema v5 turn record) as
evidence only; it does not close the turn. The turn stays open while the reviewer is live and
closes as `completed` only at its ordinary `report` ending through `endAttemptInState`, and only
when that same open turn recorded an accepted verdict. A report without an accepted verdict, a
crash, quota failure, cancellation or interruption keeps its `died`/`cancelled`/`interrupted`
outcome; worker endings are unchanged (`tower.mission.complete` closes `completed`, a worker report
without completion stays `died`). Documents without the marker fall back to an accepted
reviewer-role review ledger entry for the same mission and roster name inside the open turn's
window, so a prior turn's verdict can never complete a later woken turn. The durable
`reviewer-died` hold and the scheduler reconciliation mapping outside `state.turns` are unchanged.
Evidence: `app/turns.js` (`noteAcceptedReviewInState`, `reviewerReportCompletedTurn`),
`app/review.js`, `app/attempts.js`, `domain/state/schema.js`, the EN/ZH scheduler references and
`tests/turns.test.mjs` (accepted verdict stays open then closes `completed` at the ordinary report;
idempotence; refused/missing verdict and report without verdict stay `died`; a prior turn's verdict
never completes a later turn; crash/quota/cancelled/interrupted endings keep their outcomes; worker
endings unchanged).

**M382 (#464): the shared property harness and documented input-count arithmetic are enforced.**
`tests/property-harness.test.mjs` with source analyzer `tests/property/helpers/harness-guard.mjs`
scans every `tests/property/**/*.prop.mjs` on each offline run: every property must register
through the shared `runProperty` harness with the documented tier plan and input-count arithmetic,
and any unallowlisted `numRuns` override is refused. Direct `fc.assert`/`fc.check` calls are rejected outside the narrow versioned
allowlist for the three legacy `plan-*` files, each entry pinning its expected `numRuns` list and
fixed-input total; no harness `numRuns` override is currently allowlisted. The guard also compares
the literal figures documented in `docs/architecture/hot-edit-ownership-closure.md` and
`tests/README.md` with the counts recomputed from source, so adding a direct call, changing a
legacy `numRuns`, adding a harness override or editing a documented total without the matching
source change fails. This is a developer/test guard only: no shipped source, runtime behavior,
configuration, state or tool changed.

**M383 (#423): a manually woken worker or reviewer under a paused scheduler keeps its ownership
and closes its wake turn truthfully.** A global scheduler pause (`mission.pauseScheduler`,
`scheduler.workflow.status: "paused"`) is a scheduling gate only: it stops new DAG admission,
reviewer and merge starts and never pauses, fences, interrupts or reclassifies an already accepted
manual wake. Once `agent.send({wake:true})` registered the durable manual-owned plan attempt and
the post-delivery `reconcileWokenTurn` transaction made the worker node `active`/owned, repeated
attention ticks while the Host catalog proves that attempt live keep the manual owner, active node
status and open wake turn — no `in-progress-unowned`/`active-unowned` attention, no auto-pause, no
second worker, no interrupt and no scheduler action; repeated live ticks are no-ops. If the
catalog cannot confirm a live or authoritative idle identity, the fail-closed rule from #451
keeps the durable manual owner `owner-preserved unknown` with
`manual-owner-preserved-liveness-unknown` attention and never duplicates it. The delivered code
fix is on the ending side: a manual wake creates no operational `state.attempts` row, so the
operational resolver never saw its ending and the wake turn could stay open. The new
`resolveObservedIdleWakeAttemptsInState` in `app/plan-ownership.js` (called from
`resolveObservedAttempts`, wired into the roster sweep) acts only on an authoritative roster
observation of the bound row `inactive` (catalog idle) for a durable manual-owned plan attempt
with no operational row: it settles the active manual attempt `terminal`/`failed` (or `completed`
only when the mission had already completed, merged or been abandoned), keeps `owner: "manual"`
with the truthful `manual-attempt-held` operator-choice attention, and closes the open wake turn
`died` with a non-null `closedAt` in the same sweep write. A weak, stale or absent observation
never closes the turn or settles the attempt. For a manually woken reviewer whose accepted verdict
already settled the attempt `completed` and returned ownership, the same authoritative idle
observation closes only its linked open wake turn `completed` and leaves the frozen terminal
attempt unchanged; a repeated idle sweep is a no-op. When the campaign's plan cycle is already
archived, the sweep hydrates the verified archive read-only and classifies the same idle-wake
candidates: a terminal-only turn closure leaves the compact closed pointer and archive bytes
untouched with no duplicate `plan-cycle-<N+1>`, and only an active manual attempt that must be
settled restores and reopens the archived authority. `tower.mission.complete` still closes the wake turn
`completed` and atomically returns ownership; an explicit interrupt closes it `interrupted` and
fences the bound attempt; `mission.update({status:"active"})` on the plan node is still refused
with `plan-lifecycle-owned` and appends nothing. Non-plan legacy wake turns keep their historical
behavior. Evidence: `app/plan-ownership.js`, `app/attempts.js`, `app/roster.js`, the EN/ZH
scheduler references and `tests/manual-ownership-registration.test.mjs` (#423 cases, including the
real archive/restore paths, compactness assertions and repeated-tick no-ops).

**Docs-only #472.** `docs(adr): record G3 action list and G5 dialog evidence` updates ADR 0030 and
the EN/ZH DSH Go references only; it adds no runtime feature, configuration, tool or UI behavior.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals on the final rc.7 tree after the
round-two release-preparation copy fixes. They were produced by a real
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` invocation
over every `tests/*.test.mjs` file in bounded sequential batches, by `npm run test:property`
(same as `node --test tests/property/*.prop.mjs`) over every `tests/property/*.prop.mjs` file, and
by a real pinned-host `node scripts/mount-smoke.mjs --host-dir <preinstalled throwaway
@deepseek-ai/dsh@0.4.0-rc.1> --keep` run on this release-preparation working tree after the
doctor copy/doc fixes, the rc.7 CHANGELOG section and both upgrade guides were in place, and
before only the measured newest COMPATIBILITY row and this evidence prose were finalized; it
passed on the first attempt with no retry or timeout, and its exact output, duration, wall time,
loaded counts and client entry version are recorded verbatim in the newest row. The raw stdout/stderr logs, structured shard summary and
retained mount workspace stayed outside the tracked tree and were not committed. The measured
totals, batch plan, property totals and pack count live only in the newest COMPATIBILITY row and
are deliberately not restated here as run-local figures. The dev-only `node
scripts/release-evidence.mjs --emit <outside-tree facts.json> --shards-summary <outside-tree
summary.json> --shards-log <outside-tree run.log> --property-log <outside-tree property.log>
--verified-on 2027-01-02 --mount-status pass --mount-duration <measured duration text from the
mount log> --mount-wall <measured wall text from the mount log>` command wrote the facts JSON from
that final plain-green shard summary, the raw shard and property logs and the measured mount text;
`node scripts/release-evidence.mjs --check --facts <outside-tree facts.json>` then exited 0 and
reported `release evidence ok` for v3.0.0-rc.7 in COMPATIBILITY.md and tests/README.md with the
counts recorded in the newest row and no problems. The facts JSON stays outside the tracked tree
and is not committed. Static gates on the final measured tree: `npm run docs:check`
(`scripts/check-docs.mjs`, including placeholder and release-evidence guards) passes, as do
`npm run support:check` (Node >=24.9, DSH 0.4.0-rc.1, package engines/lock, host pin, live matrix
and COMPATIBILITY v3.0.0-rc.7 agree), every generated-reference check (`docs:check:generated`
errors, tools, facade, config, events, blockers, types, components, locale and shapes in sync),
`npm run docs:check:components` (locale coverage, forbidden denylist and component baseline hold),
`npm run pack:check` (`scripts/pack-manifest.txt` in sync), `npm run surface:check`, `npm run
deny:check`, `npm run architecture:check`, `npm run workflow:check`, `npm run docs:check:philosophy`,
`npm run blockers:check`, `npm run shape:audit`, `npm run domain:check`, `npm run types:coverage`,
`npm run types:strict:check` and `npm run types:check` (`tsc --noEmit`, strict tsc and
declarations). `npm run release:prepublish` at the clean committed tip passes in full
(`release-check: ok`, then `support:check`, `docs:check`, every generated-reference check through
`docs:check:generated:shapes`, and `pack:check`). The separate `npm run docs:check:components` gate
also passes on this tree, so the canonical `npm run check` chain has no static blocker, and the
final offline suite and property tier are plain green. No gate, assertion threshold or test was
weakened, nothing was waived or hidden, and no generated reference was hand-edited.

**Honest history — earlier preparation-tree runs were red; the final run of record is plain green.**
An earlier raw bounded `node scripts/test-shards.mjs --summary <outside-tree file> --
--test-concurrency=1` run on a pre-fix preparation tree finished red and is history only, not the
final measured counts. That early run started after the version bump, the rc.7 CHANGELOG section
and both upgrade guides landed but before the newest COMPATIBILITY row and this rc.7 evidence
block existed. Its runner summary recorded `outcome:"red"` with failing cases:
`tests/components.test.mjs` `the shipped component surface passes every rule and classifies all 83
keys` and `tests/locale-copy.test.mjs` `environment-health actions injected beside the doctor are
gated too (#F75)` on `doctor-copy-tool-id` errors in `host/doctor-acceptance.js` (the action
strings interpolated the internal tool id `tower_script`), `tests/r417-docs-guard.test.mjs`
`R417/R418 docs guard: current-facing guides/references/skills do not advertise removed direct
tools as live calls` on `docs/reference/doctor.md:229` naming a retired direct init tool without a
historical marker, and `tests/support-manifest.test.mjs` `the CLI is green on the checkout and
fails on a tampered copy` because the newest row still named `v3.0.0-rc.6` while `package.json`
read `3.0.0-rc.7`. A later run on the then-current tree after that honest red row and this evidence
block landed passed `tests/support-manifest.test.mjs` but still failed the same deterministic #459
product/doc-copy cases, and also `tests/release-evidence.test.mjs` `#366: the shipped newest
COMPATIBILITY row prose parses into consistent claims` because that guard requires the newest row
to claim a clean run while the then-current row reported the red state. Neither red was a
load-only flake, and neither is the run of record. For the final record the round-two rework removed
the literal internal tool id from the `check(..., action)` remedy strings in
`host/doctor-acceptance.js` (the copy now says the recovery call runs through the Tower script
interface while keeping the clear-stale-lock recovery step, `force:true`, `CLEAR_STALE_LOCK` and
the `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` call) and reworded
`docs/reference/doctor.md` and `docs/zh/reference/doctor.md` to the current `tower.repo.init` init
surface. The affected focused tests then passed (`tests/components.test.mjs`,
`tests/locale-copy.test.mjs`, `tests/r417-docs-guard.test.mjs`,
`tests/doctor-ownership.test.mjs`, `tests/support-manifest.test.mjs`) and
`node scripts/check-components.mjs` passed. The final bounded invocation is a separate, complete,
plain-green run on the final tree with every batch passing, no individual rerun and no load-only
flake. No assertion, gate or threshold was weakened and nothing was waived or hidden.

### 3.0.0-rc.6 release evidence (2026-12-31)

3.0.0-rc.6 is a **pre-release candidate** of 3.0.0 (release channel `next` only, never `latest`;
not stable 3.0.0), prepared on the `release/3.0.0-rc.6` line after rc.5. It delivers #443, the
hot-edit time-domain, durable attempt ownership and recovery feature through tickets #444–#455
(missions M363–M374), plus test-only CI stability hardening after CI exposed load-sensitive
ownership-test races; it does not re-list 3.0 behavior. Every rc.1 breaking change, migration step
and default still applies, as do the rc.2 platform-shell behavior, the rc.3 completion/briefing/
stress fixes, rc.4 default-on automatic cleanup and rc.5 stability and host adaptation. Per
ADR 0024, cutting rc.6 resets the 72-hour soak, which restarts from rc.6 publication. Publication
to npm `next` is performed by the human repository owner after this preparation commit; only after
that publish succeeds do the annotated tag, tag CI and the GitHub Release follow. This block makes
no CI and no rc.6 publication claim. State stays schema **v5**: the new authority ledgers are
optional additive fields (`plan.revisionLog[]`, `plan.attemptLog[]`, `plan.evidenceLog[]`,
`plan.legacyResolutions[]`, `plan.cycle` and related records); there is no data migration and no
runtime configuration key, default, model-facing tool, approval gate or UI layout is added.
The Host hard floor is unchanged (`0.3.0-rc.2+` with `ctx.ptcRuntime`), the Node floor stays
`>=24.9`, and the installed verified pin is DSH `0.4.0-rc.1`; `scripts/support.json`,
`scripts/mount-smoke/host.json`, the live CI matrix and the newest `COMPATIBILITY.md` row agree on
that pin and Node floor. Automatic cleanup remains on by default with the same five
`worktrees.autoCleanup` keys and defaults; the rc.4 pre-attach preservation warning still applies
to upgrades from rc.3 or earlier, or to a build not yet attached with the feature, and is recorded
in the rc.4 notes and both upgrade guides. Once rc.6 writes the append-only ledgers, rollback
requires restoring a pre-change state backup rather than installing an older binary.

**rc.6 contract surface.** Registered tools stay **3** in the build surface and **2** mounted by
default: `tower_script` for all five roles, direct tower-only `tower_mode`, and optional direct
tower-only `tower_reload` only while `tower-hmr` is on. `tower_script` now provides **71** strict
camelCase methods in **15** namespaces (tower 71, worker 28, reviewer 26, survey 25, survey-sandbox
25) and adds six tower-only methods: `agent.confirmStop`, `agent.returnForRetry`,
`agent.releaseWithoutRetry`, `agent.releaseOwnership`, `agent.cancelUnlaunchedAttempt` and
`agent.resolveLegacy`. Existing `mission.hotEdit`, `mission.planDag`, `mission.schedulerStatus`,
`mission.update`/`mission.updateMany`, `mission.complete`, `agent.spawn`, `agent.takeover`,
`agent.interrupt`, `agent.send` and `review.submit` carry the new ownership/snapshot/audit/receipt
semantics and additive fields. Config stays at **83 keys in 24 sections** (including the five
nested `worktrees.autoCleanup` booleans and the legacy top-level aliases); visible components stay
**12**; process-local events stay **28**; durable automatic events stay **16 typed names from 9
sources**; stable tool error codes stay **60**; blocker/failure codes are now **49** (33 gate,
15 merge, 3 rebase). `ui.enabled`, scheduler/plan auto-review, forge/PR landing, model routing,
cwd-only identity and human-authorized `autoGitInit` keep their existing behavior and
requirements.

**M363 (#444): authoritative plan revisions and replay.** Every accepted `mission.hotEdit` under
`expectedRevision` compare-and-set advances `plan.revision` once and appends one immutable complete
revision snapshot with canonical digest and replay metadata to `plan.revisionLog[]`; refused,
stale or invalid edits consume nothing and append nothing. `mission.planDag` can replay a retained
revision and reports `available:false` for missing or legacy revisions without fabricating
history. Edits are future supply for not-yet-started dependency-reachable nodes, supersede old
pending automatic intents and never rewrite previous snapshots, evidence or history. Evidence:
`tests/plan-revisions.test.mjs`, `tests/property/plan-revisions.prop.mjs`,
`tests/property/plan-scheduler.prop.mjs` and the adversarial matrix.

**M364 (#445): frozen scheduler attempts and bound evidence.** A scheduler claim persists a
scheduler-owned attempt with a non-reused attempt ID, frozen revision, input digest and complete
input snapshot in the state-locked claim transaction before any Host call; stale or superseded
intents create no attempt and launch nothing. Re-execution always gets a new attempt and snapshot.
Review, evidence and landed-merge acceptance bind to the executed
`(planRevision, inputDigest, attemptId, reviewedCommit)` tuple, so old verdicts stay history but a
new revision or attempt earns its own evidence and never inherits a clean pass. Evidence:
`tests/plan-attempt-snapshots.test.mjs`, `tests/property/plan-attempts.prop.mjs`, matrix rows and
durability properties.

**M365 (#446): manual ownership registration and lifecycle enforcement.** On plan-bearing nodes,
`agent.spawn`, warm resume and an eligible `agent.send({ wake: true })` register a distinct
manual-owned attempt with frozen current-revision snapshot and audited acquire before Host launch,
atomically superseding that node's unclaimed pending scheduler intents; plain steering changes no
owner. Direct lifecycle or plan-bearing scope patches through `mission.update`/`updateMany` are
refused with guidance to `mission.hotEdit`, scheduler gates or ownership-aware operations, while
non-plan legacy manual semantics stay. Manual/taken-over attempts share `spawn.maxLiveWorkers`
capacity and a transfer frees no slot; gates are never weakened. Evidence:
`tests/manual-ownership-registration.test.mjs`, `tests/manual-ownership-rework.test.mjs`,
`tests/manual-ownership-scheduler.test.mjs`, `tests/plan-wake-authority.test.mjs`.

**M383 (#423): globally paused campaign versus a manually woken worker.** With
`scheduler.workflow.status: "paused"`, an accepted `agent.send({wake:true})` on a stopped/ended manual worker
still registers its durable manual-owned plan attempt and active wake turn. Repeated attention ticks (the default
30 s fallback interval and beyond) while the Host catalog proves the attempt running produce no
`in-progress-unowned`/`active-unowned` or owner-preserved attention, no auto-pause, no interrupt, no second
worker and no scheduler action; repeated live ticks are no-ops. `tower_complete` closes the wake turn `completed`
and atomically returns ownership; an explicit interrupt closes it `interrupted` and fences the attempt. Because a
wake has no operational `state.attempts` row, an authoritative roster sweep observing the bound row `inactive`
(catalog idle) settles the active manual plan attempt `terminal`/`failed` (manual-owned, truthful
`manual-attempt-held` attention) and closes the wake turn `died` with a non-null `closedAt` in the same sweep
write; a weak stale/absent observation keeps the #451 owner-preserved unknown path and never closes the turn, and
later idle or completion observations are idempotent no-ops. A manually woken reviewer that records an accepted
verdict leaves its linked wake turn open as evidence while terminal arbitration already settled the manual
reviewer attempt `completed` (ownership returned to the scheduler); the later authoritative idle observation then
closes only that wake turn `completed` and leaves the frozen terminal attempt unchanged, with a repeated idle
sweep as a no-op. The same closure holds when the campaign's plan cycle has already been archived: after the clean
verdict clears the gate the node is merged (explicitly or by autoMerge) and the next scheduler tick completes the
workflow and strips hot plan authority; the authoritative idle sweep consults the verified archived authority
read-only, closes only the wake turn `completed` and leaves the terminal attempt byte-identical in the untouched
archive, with the compact closed pointer, no duplicate `plan-cycle-2` archive, and a follow-up tick as a strict no-op.
An unrelated authoritative sweep write on that closed campaign — which still retains the idle plan-bound worker row
and the open linked wake turn of the still-running reviewer — keeps the cycle compact; only a resolvable active manual
attempt that must be settled restores and reopens the archived authority. Repeated refused
`mission.update({status:"active"})` on the plan node appends no notes/activity
or revision. Evidence: `tests/manual-ownership-registration.test.mjs` (#423 cases).

**M366 (#447): live transfer and explicit takeover.** `agent.takeover` transfers a running
scheduler-owned attempt to manual ownership in place (same attempt ID, worker keeps running, no
stop/fence/restart) with an audited actor/role/time/call ref/bounded reason and previous→new
owner record, stopping scheduler advancement for that node only. On an unstarted planned node it
atomically supersedes unclaimed pending intents and acquires a fresh manual-owned attempt at the
current revision. Terminal/ineligible targets and worker/reviewer callers are refused without
writes; a fenced attempt is replaceable only after fresh confirmed stop; non-plan stale-roster
replacement is unchanged. Evidence: `tests/ownership-transfer.test.mjs`,
`tests/ownership-lock-scope.test.mjs`, the isolation and capacity matrix rows and properties.

**M367 (#448): fenced stop, first-wins terminal arbitration and automatic return.** On a
plan-attempt-bound row, `agent.interrupt` persists `fenced` plus fence/action audit and
cancellation intent under the state lock before requesting Host cancellation; timeout, callback
return/error or restart never restores mutation rights or confirms stop. Fenced attempts stay
fenced forever and late worker/reviewer completion, evidence, verdict or merge results are
quarantine-only with zero effect on node, evidence, merge, ownership or scheduler state. Only the
current owning unfenced attempt may commit a terminal outcome: first write wins with an immutable
receipt, identical retries are idempotent no-ops, conflicting outcomes are refused and quarantined.
Accepted manual completion atomically returns ownership to the scheduler (durable while paused,
no automatic next step until resume); failure stays held. Evidence:
`tests/ownership-fence-terminal.test.mjs`, `tests/property/ownership-durability.prop.mjs`, matrix
rows for worker/reviewer late output and simultaneous terminals.

**M368 (#449): confirmed stop and safe attempt replacement.** The new tower-only
`agent.confirmStop({ attemptId })` appends immutable confirmed-stop evidence only from a fresh
authoritative Host subagent-catalog observation bound to that attempt's identity and explicitly
reporting it inactive; timeout, callback return/error, missing roster/catalog, unreadable catalog,
restart or the fence alone is refused and writes no confirmation. Confirmation never unfences or
terminalizes the old attempt; replacement/fresh spawn remains refused until confirmation, then
receives a new attempt ID, current-revision snapshot and new runtime identity while old records
stay immutable across edit, replacement and reopen. Fenced identities are not woken automatically.
Evidence: `tests/ownership-confirmed-stop.test.mjs`, matrix rows for confirmed-stop replacement,
unreadable catalog/unknown liveness and crash/reopen.

**M369 (#450): explicit failure choices and release controls.** The new tower-only
`agent.returnForRetry({ attemptId, reason })`, `agent.releaseWithoutRetry({ attemptId, reason })`
and `agent.releaseOwnership({ attemptId, reason })` (optional `callRef`) apply only to held manual
attempts after failed/interrupted/cancelled started execution or a fenced attempt with confirmed
stop. `returnForRetry` appends an audited first-wins action and releases manual ownership so normal
scheduler dependency/gate/pause/capacity/retry policy decides future admission; it never launches,
spawns, takes over, clears a pause or gate, or reuses the old attempt ID or evidence.
`releaseWithoutRetry` releases ownership and parks an active/planned node as paused with a durable
scheduler barrier against automatic retry across ticks, resume and reopen. `releaseOwnership`
releases only the ownership claim label without touching lifecycle, tasks, plan, gates, evidence
or worktree and also records a durable no-auto-retry barrier. A plain release never retries, and
idempotent duplicates/conflicting or ineligible targets are handled without mutation. Evidence:
`tests/ownership-manual-choices.test.mjs`, `tests/manual-ownership-rework.test.mjs`,
`tests/plan-restart-recovery.test.mjs`, the manual-choice matrix rows and properties.

**M370 (#451): restart recovery and unknown liveness.** Recovery derives only from durable
attempt authority plus fresh observation; unreadable, absent, timed-out or partial Host facts are
explicit `unknown`, preserving owner, frozen snapshot and capacity with attention and never
auto-transferring, auto-retrying or declaring death. Scheduler-owned unknown/gone attempts remain
active scheduler-owned, blocked with attention; unknown manual ownership is retained for explicit
operator resolution. The new tower-only `agent.cancelUnlaunchedAttempt({ attemptId, reason })`
resolves only an active current scheduler-owned attempt proven never to have requested a Host
launch: it records a first-wins terminal `cancelled` receipt and audited action, clears the stale
claimed pending marker and atomically settles the linked unlaunched runtime row without calling
the Host or fabricating a death event or runtime identity. Activation intent is persisted before
every `startActivation`, survives roster rollback, and makes the attempt no longer proven
unlaunched (blocked/attention). `mission.planDag` and `mission.schedulerStatus` expose
`stopGates`, recovery observations/derivations and required operator next actions. Evidence:
`tests/plan-restart-recovery.test.mjs`, `tests/plan-recovery-domain.test.mjs`, matrix rows for
crash/reopen and unknown/unreadable liveness, durability property `derived or unreadable recovery`.

**M371 (#452): legacy provenance and explicit resolution.** Existing rc.4/rc.5 plan records
without the new authority metadata remain readable and byte-unchanged, projected read-time as
`legacy / unknown-provenance`; reading or resolving them creates no synthetic attempt, owner,
revision, snapshot, confirmed stop, timestamp or evidence. Unresolved legacy active-unowned nodes
refuse content edits and implicit spawn/automatic takeover. The new tower-only
`agent.resolveLegacy({ missionId, outcome, reason })` records an explicit operator attestation:
`stopped` applies the existing active→paused lifecycle (`pauseCause: "user"`), `abandoned`
applies the existing abandon lifecycle without bypassing its guards or review/merge gates. The
append-only `plan.legacyResolutions[]` entry is first-wins and audited, same-outcome repeats are
idempotent with no second audit row or state churn, conflicting outcomes refuse, and the verb by
itself grants no retry or start. Non-plan legacy records are unchanged. Evidence:
`tests/plan-legacy-domain.test.mjs`, `tests/plan-legacy-resolution.test.mjs`, the mixed
legacy/new-cycle adversarial row.

**M372 (#453): complete cycle retention and archive continuity.** Every revision, attempt,
evidence, ownership/fence/confirmed-stop, quarantine record and terminal receipt of a cycle is
retained beyond former caps with no rolling trim; pagination and activity rotation never remove
authority. Campaign close copies the complete hot authority unchanged into an immutable
`archive/plan-cycles/plan-cycle-N.json` with digest verification and compacts the hot plan to the
archive pointer; reads hydrate the archive, and a legal hot edit or further execution reloads it
first, opens the next cycle sequence and continues monotonic revision/attempt sequences without
losing, renumbering, duplicating or reusing earlier records while archive bytes stay immutable.
Stale replay is CAS-refused and closed cycles are inert to ticks. Evidence:
`tests/ownership-archive.test.mjs`, matrix rows for archive close/extension and crash/reopen, and
durability property `close/archive/reopen/legal extension`.

**M373 (#454): role-separated audit visibility and read-only doctor discrepancies.**
`mission.planDag` keeps bounded default output; tower/operators may opt in with `auditOffset`/
`auditLimit` to a complete paged `ownershipAudit` (frozen revisions/digests, owner history,
ordered acquire/transfer/fence/confirmed-stop/release/return/terminal actions with actor/role/time/
ref/bounded reason, fence/confirmed-stop source and freshness, quarantine, first terminal receipts
and required operator action) and replay any retained attempt or revision. Workers/reviewers see
only their own attempt identity, frozen input snapshot/digest and necessary state, never operator
audit, other actors' reasons/refs or withdrawn revision snapshots; `mission.schedulerStatus` and
recovery projections are equivalently role-redacted. Ledgers and projections store bounded
metadata only: credential/Bearer/raw-prompt/raw-tool-output/transcript/reasoning/report sentinels
stay out of plan ledgers, role views, activity and doctor, while the established access-controlled
raw mission completion store is unchanged. `tower.repo.doctor({})` gains the read-only
`plan-ownership` discrepancy row flagging authority-vs-derived mismatches and required operator
actions; it never auto-repairs or writes authority from derived data. Evidence:
`tests/ownership-audit-visibility.test.mjs`, `tests/plan-ownership-doctor.test.mjs`,
`tests/doctor-ownership.test.mjs`, the role-redaction sentinel matrix row and durability
properties.

**M374 (#455): adversarial closure, durable properties and test-only CI hardening.** The merged
closure adds `tests/ownership-adversarial.test.mjs` (13 public-boundary/Host-boundary adversarial
scenarios over real temporary Git repositories with injectable Host/catalog/clock and fresh
durable reopen), `tests/property/ownership-durability.prop.mjs` (seven bounded time-domain
durability properties through the shared `runProperty` harness for PR and long tiers) and
`docs/architecture/hot-edit-ownership-closure.md` (ADR 0031–0033 and ticket-to-enforcement map,
matrix, property invariants, nine temporarily applied red-first mutation proofs and restored
source record, surface/schema/privacy/generated-artifact decisions and final gates). No mutation
is committed. The measured property inventory in this file was reconciled to sixteen files and
150 cases by the merged work. Final PR head commits `f7a0c8de` and `8d5442a3` are test-only CI
hardening: ownership harnesses detach the plugin-created scheduler runtime before `repo.init`
can arm its fallback timer; the shared facade helper serializes its receipt once instead of
printing and returning the same large object; the detached-wake helper waits for the
spawn-outcome wake marker before taking no-write snapshots. Production code is unchanged.
Evidence: the named matrix/property/closure files, focused suites
`tests/plan-revisions.test.mjs`, `tests/plan-attempt-snapshots.test.mjs`,
`tests/manual-ownership-registration.test.mjs`, `tests/manual-ownership-rework.test.mjs`,
`tests/manual-ownership-scheduler.test.mjs`, `tests/ownership-transfer.test.mjs`,
`tests/ownership-lock-scope.test.mjs`, `tests/ownership-fence-terminal.test.mjs`,
`tests/ownership-confirmed-stop.test.mjs`, `tests/ownership-manual-choices.test.mjs`,
`tests/plan-restart-recovery.test.mjs`, `tests/plan-recovery-domain.test.mjs`,
`tests/plan-legacy-domain.test.mjs`, `tests/plan-legacy-resolution.test.mjs`,
`tests/ownership-archive.test.mjs`, `tests/ownership-audit-visibility.test.mjs`,
`tests/doctor-ownership.test.mjs`, `tests/plan-ownership-doctor.test.mjs`,
`tests/plan-wake-authority.test.mjs`, `tests/plan-scheduler.test.mjs`,
`tests/plan-review.test.mjs`, `tests/plan-r424-runtime.test.mjs`, and the full offline/property
tiers.

**M377 (#470): manual provisioning, the shipped `tower_script` facade, automatic auto-merge and
every Tower-owned background writer share one per-repository serialization gate.** The rc.6
pre-release red in `tests/protocol.e2e.test.mjs` (`#290` tower_teardown) and
`tests/tool-schemas.test.mjs` was reproduced on base `b791aefe` and root-caused to a real
production race, not a scheduler-only harness artifact: the default-on roster watchdog interval
recorded observations/progress for a live worker while a manual `tower_spawn` was inside its
two-phase Git provisioning, advancing the state revision that provisioning later revalidates. With
a live owner, the default-on scheduler's detached `setTimeout(0)` tick can advance the same window
and reject the manual spawn with the raw `[tower:stale-base] ... (1 -> 3)` rollback. The first
M377 repair added the process-local gate (`app/foreground-gate.js`) and the shared Host wrapper
`host/foreground-work.js`, but review found two shipped-surface defects: the production
`tower_script` facade boundary still called only `withForegroundCleanup` (so mutating facade calls
did not acquire the shared foreground section), and `scheduler.autoMerge:true` deadlocked because
the automatic drain called `tower.merge` from inside its own active background section and
`beginForeground` waited on that very drain. Round two fixes both at the real boundaries:
`host/facade-runtime.js` now executes every genuinely mutating facade call through
`withForegroundWork` (the same shared foreground + cleanup sections as the wrapped tools), and
`host/job-runtime.js` foreground jobs and direct `app/tower.js` merge/teardown acquire the same
shared section. The same audit gates the autoGitInit `tower_init` path in `tools/init.js`: because
authorization opens no Tower before approval, the handler now holds the shared foreground section
on the newly opened Tower across its bootstrap commit, pending-wake flush and revision read,
closing known open F205's load-sensitive first-revision race. The gate now runs at most one background section per repository: scheduler drains
(including automatic worker spawn, reviewer spawn and automatic merge), roster-watchdog passes and
`host/cleanup-runtime.js` cleanup rounds queue behind the active background writer, while a
foreground section synchronously skips queued/new writers and waits only for the already-active
section. A scheduler drain passes its opaque background ownership token to its internal
`tower.merge`; work already inside that own section does not wait on itself yet remains excluded
from independent foreground calls and other automatic writers. Deferred scheduler work is
re-armed after the last foreground section ends, the watchdog retries on its next heartbeat, and
a deferred cleanup round is re-armed after the fixed debounce window, so nothing is lost. External
writers still fail closed `stale-base`; ownership/fencing/history invariants are unchanged, and the
scheduler, watchdog and cleanup remain default-on in production with no new runtime config key.
The ordinary-host test aggregate keeps explicit `scheduler: false` and `watchdog: false` seams
beside `cleanup: false`, used by the manually driven `tests/protocol.e2e.test.mjs` and
`tests/tool-schemas.test.mjs` walks. `tests/spawn-scheduler-race.test.mjs` keeps its three
load-bearing manual-tool cases (real auto-attached scheduler + fake timers + real Git barrier,
real watchdog heartbeat during provisioning, and explicit seams vs default-on registration). New
`tests/foreground-facade-automerge.test.mjs` adds five real shipped-path cases using production
`registerCoreTowerTools()` and the real `tower_script` VM/facade — never the test-only
`legacy-registry.mjs` `define()` bridge: (1) a default-on scheduler tick during manual
`tower.agent.spawn` through `tower_script` parked in real Git provisioning (deferred, then resumes
to auto-spawn M2 with one manual attempt, no duplicate and no stale-base), (2) a default-on
roster-watchdog progress pass during real-timer facade provisioning (no revision advance or catalog
read while foreground is active), (3) a real automatic drain with `scheduler.autoMerge:true` that
merges a gate-clear mission through the real `Tower.merge` path within a bounded timeout and
leaves the gate usable afterwards, (4) competing background sections serializing per repository
with foreground priority skipping queued writers, and (5) an automatic cleanup round queuing behind
another background writer and running only after it settles.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals on the final rc.6 tip after the
round-two M377/#470 repair. The final-tip offline totals were produced by a real
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` invocation
over every `tests/*.test.mjs` file in bounded sequential batches, and the final-tip property totals
by `node --test tests/property/*.prop.mjs` (same as `npm run test:property`) over every
`tests/property/*.prop.mjs` file. The raw stdout/stderr logs and structured shard summary stayed
outside the tracked tree and were used for the dev-only facts JSON. The measured totals, batch
plan, property totals and pack count live only in the newest COMPATIBILITY row and are deliberately
not restated here as run-local figures. The real pinned-host `node scripts/mount-smoke.mjs --host-dir <preinstalled throwaway @deepseek-ai/dsh@0.4.0-rc.1> --keep`
run was rerun on the final repaired rc.6 tree after the changelog, both upgrade guides and this
evidence block were updated (while this measured row was being filled) and passed on the first
attempt; its measured output and wrapper wall time are recorded verbatim in the newest row. The
dev-only `node scripts/release-evidence.mjs --check --facts <outside-tree file>` verifies the
newest row and this block against structured facts derived from those measured outputs and the
tree; the facts JSON is not committed.

**Honest diagnostic history.** An earlier raw full bounded offline pass on the first committed
release-preparation tree (`77bbcfed557b71572c0f39f421c22035e7504fcd`) finished red in batch 7: the
failing case was `tests/protocol.e2e.test.mjs` `#290 tower_teardown returns counts and one-line
decisions by default`, which raised retryable `[tower:stale-base] tower state changed while the
worktree was being created (11 -> 12)` during provisioning. That affected file re-ran green alone
in the normal environment, and the other batches passed. The red counts from that raw invocation
are not the final measured counts and are recorded as history in the newest COMPATIBILITY row; a
separate plain-green full invocation on the release-preparation tree after only measured-history
wording was amended was the run of record for the earlier preparation. That red was not treated
as a harmless flake: M377/#470 later reproduced it deterministically on base `b791aefe` and fixed
the production race with the foreground/background gate and explicit test seams described above.
A first raw bounded full invocation on the first M377 commit `06ec2da3` also finished red, only in
batch 10: `tests/types-surface.test.mjs` `types coverage: every root entry point and host module is
in the shipped runtime set` expected the previous 75-module Host directory count while #470's new
shipped `host/foreground-work.js` made the real inventory 76. That assertion was updated to record
76 modules; the production behavior and gate were not weakened. Review of that first repair then
held M377 on two P1 shipped-surface findings: the production `tower_script` facade bypassed the
foreground gate (the earlier regression only exercised the test-only legacy `define()` wrapper),
and enabled `scheduler.autoMerge` self-deadlocked inside its own automatic drain. Before the
round-two repair, the new `tests/foreground-facade-automerge.test.mjs` was run against the previous
tip `37688d5c` with the production changes temporarily stashed and finished 5/5 red in one
deterministic focused invocation: the facade scheduler case failed on the manual facade spawn's
`stale-base` refusal, the facade watchdog case observed revision `8 !== 6` while the spawn was
parked (and catalog reads advanced), the real automatic autoMerge drain hit its bounded 5000 ms
timeout with the merge unpublished, the competing-background gate case saw the second automatic
writer enter concurrently, and the cleanup case saw `cleanup-start` beside the still-active
background writer. That red pass is preserved outside the tracked tree and is history only; the
round-two repair (`41d36ecb`) makes all five pass promptly in the focused run, and all three
original manual-tool cases still pass. An earlier raw bounded full run on the round-two evidence
commit `3a8ca3fa` also finished red only in the batch holding `tests/merge-dirty.test.mjs`: its
`one merge finalizer: app/tower.js carries no duplicate reconciler` static guard still pinned the
pre-#470 single-argument `withCleanupForeground(() => merge(...))` delegation while
`app/tower.js` now passes the active scheduler background section's ownership token as its
optional second argument for reentrant automatic autoMerge. That guard was updated to pin the new
signature (the same single `app/merge.js` finalizer and foreground guard remain enforced; the
change weakened no production behavior, assertion threshold or gate), the affected file re-ran
green alone; the raw red summary is history only. A later raw bounded full run on commit
`38824bb4` (after that guard fix) finished red only in the batch holding
`tests/init-authorization.test.mjs`: its approved autoGitInit case observed `result.revision` 0
instead of the post-wake revision because the pre-existing open F205 race could let the scheduler
drain consume the pending automatic event while `tower_init`'s `define()` wrapper had authorized
without a Tower (the newly opened autoGitInit Tower was therefore ungated). `tools/init.js` now
holds the shared foreground section across that opened Tower's bootstrap commit, pending-wake
flush and revision read; the known-race file passed alone repeatedly and in focused suites
afterwards. That raw red summary is history only. The pre-fix failures and diagnostic red runs
remain history only; a separate plain-green bounded full invocation on the final measured tip
after this hardening is the run of record for the final structured facts. That plain-green run had no failed or stalled batch, no
assertion or gate was waived, and the fix weakens neither assertions nor gates.

**Post-measurement test-only CI diagnostic (M378, #470 fallout).** After the rc.6 final-tip
measurements above, the Linux `test (25)` log of PR #468 (workflow run `52973428729`, job
`164014744624`) recorded its single failing case at `tests/perf-latency.test.mjs:343`:
`#240 one diff call reads the state once and keeps the patch reads bounded`, with the failing
assertion at `tests/perf-latency.test.mjs:356`: `AssertionError: diff loads the state document
once`, `stateLoads` 2 instead of 1 (the cited line numbers are those of the pre-harness-fix file at
the measured tip). The cause was test-only: the `makeCtx` harness in `tests/perf-latency.test.mjs`
called `registerTowerTools(ctx, { deps, cleanup: false })` and omitted the explicit `scheduler: false`
and `watchdog: false` ordinary-host seams added with #470, so a default-on scheduler tick armed by
fixture state writes could load state during the counted read. The harness now passes both seams
beside the preserved `cleanup: false`; the other tool-driving cases in that file all go through the
same `makeCtx` helper, and the remaining direct `Tower.open`/port-dependency cases mount no Host
runtime or timers. A local deterministic
diagnostic that deferred the scheduler's zero-delay tick and released it after `reset(counts)`
during the counted diff call reproduced the same `stateLoads` 2 instead of 1 on the old harness, and
the same diagnostic passes once the explicit seams are present (the temporary preloader stayed
outside the tracked tree). That diagnostic shows the scheduler's zero-delay tick is sufficient to
reproduce the pollution on the old harness; it does not establish whether the CI failure itself came
from the scheduler tick or from a watchdog interval. Production core registration keeps the
scheduler, watchdog and cleanup default-on; no shipped source, production default, assertion threshold or measured count changed,
and the measured totals in the newest COMPATIBILITY row remain those taken before this harness-only
change. The CI red is recorded as diagnostic history; no rerun count or CI-green result is claimed.

Other release-preparation checks passed on the final measured tree: `npm run release:prepublish` on the clean
committed tip (release-check prepublish, support:check, docs:check including placeholder and
release-evidence guards, every generated-reference check and pack:check), `npm run support:check`
(package engines/lock, DSH 0.4.0-rc.1 host pin, live CI matrix and newest row agree),
`npm run docs:check` (`scripts/check-docs.mjs`), every `npm run docs:check:generated*` check
(errors, tools, facade, config, events, blockers, types, components, locale and shapes
references), `npm run pack:check`, `npm run architecture:check`, `npm run docs:check:philosophy`,
`npm run docs:check:components`, `npm run surface:check`, `npm run deny:check`,
`npm run workflow:check`, `npm run blockers:check`, `npm run shape:audit`, `npm run domain:check`,
`npm run types:coverage`, `npm run types:strict:check`, and `npm run types:check` (including
`tsc --noEmit`, strict tsc and declarations). The pack manifest grew by the two new shipped
modules (`app/foreground-gate.js`, `host/foreground-work.js`) in the first M377 fix and was
regenerated then with `node scripts/check-pack.mjs --write`; round two added only the new
regression test file outside the packed manifest and no shipped module, so every count in the
newest row still matches the final tree. No gate, assertion threshold or test was weakened and no
generated reference was hand-edited. Known
environment-only skips are the POSIX-only `TMPDIR`
guard in `tests/live-harness.test.mjs` on Windows, the optional live GitHub smoke in
`tests/forge-github-adapter.test.mjs` skipped cleanly whenever `TOWER_FORGE_LIVE` is not exactly
`1` or `GITHUB_TOKEN` is missing (when those enable it, `TOWER_FORGE_LIVE_REPO=owner/repo` is
required and asserted; default offline coverage uses fake fetch, fake `gh` and a local bare
remote), and the optional real-package probe in `tests/preset-allow-rc2.test.mjs` skipped cleanly
when the 0.3.0-rc.2 `dsh-tools`/`dsh-scope` packages named by `DSH_TOWER_RC2_PACKAGES` are not
installed (its default offline coverage uses in-process host stubs). The real mount smoke is a
packed-bundle host boot with no model call or browser; a live-model reviewer round, a plan
auto-review live-model run, a connected-UI session-panel render or dialog smoke, live GitHub
branch-protection/checks/push-auth combinations and a locally live POSIX `bash` host smoke were
not exercised here and remain release-environment verification, not claimed. No CI result is
claimed.

### 3.0.0-rc.5 release evidence (2026-12-29)

3.0.0-rc.5 is a **pre-release candidate** of 3.0.0 (release channel `next` only, never `latest`;
not stable 3.0.0), prepared on the `release/3.0.0-rc.5` line after rc.4. It is a stability and
host-compatibility wave only (#416–#422 and #442, missions M356–M361): it adds no features and
does not re-list 3.0 behavior. Every rc.1 breaking change, migration step and default still
applies, as do the rc.2 platform-shell behavior, the rc.3 completion/briefing/stress fixes and the
rc.4 default-on automatic cleanup. Per ADR 0024, cutting rc.5 resets the 72-hour soak, which
restarts from rc.5 publication. Publication to npm `next` is performed by the human repository
owner after this preparation commit; only after that publish succeeds do the annotated tag, tag CI
and the GitHub Release follow. This block makes no CI and no rc.5 publication claim. State stays
schema **v5**: no state field or schema version changes and there is no data migration. No runtime
config key, default, facade method, tool, event, error code
or blocker code is added, removed or rewritten. The Host hard floor is unchanged (`0.3.0-rc.2+`
with `ctx.ptcRuntime`), the Node floor stays `>=24.9`, and the installed verified pin is DSH
`0.4.0-rc.1`; `scripts/support.json`, `scripts/mount-smoke/host.json`, the live CI matrix and the
newest `COMPATIBILITY.md` row agree on that pin and Node floor. Automatic cleanup remains on by
default with the same five `worktrees.autoCleanup` keys and defaults; the rc.4 pre-attach
preservation warning still applies to upgrades from rc.3 or earlier, or to a build not yet
attached with the feature, and is recorded in the rc.4 notes and both upgrade guides.

**rc.5 contract surface.** Registered tools stay **3** in the build surface and **2** mounted by
default: `tower_script` for all five roles, direct tower-only `tower_mode`, and optional direct
tower-only `tower_reload` only while `tower-hmr` is on. `tower_script` stays at **65** strict
camelCase methods in **15** namespaces (tower 65, worker 28, reviewer 26, survey 25, survey-sandbox
25) with the same four default-async methods and four synchronous human gates. Config stays at
**83 keys in 24 sections** (including the five nested `worktrees.autoCleanup` booleans and the
legacy top-level aliases); visible components stay **12**; process-local events stay **28**;
durable automatic events stay **16 typed names from 9 sources**; stable tool error codes stay **60**
and blocker/failure codes stay **48** (32 gate, 14 merge, 3 rebase). `ui.enabled`, scheduler/plan
auto-review, forge/PR landing, model routing, cwd-only identity and human-authorized `autoGitInit`
keep their existing behavior and requirements.

**M356 (#416): recover non-TTY profile upgrades.** `scripts/upgrade-profile.mjs` extends its one
bounded recovery retry to stale/outdated lockfiles (`ERR_PNPM_OUTDATED_LOCKFILE`, for example a
lockfile still pinning the previous `dsh-tower` prerelease) and non-TTY dependency-directory purge
refusals (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`): those retry once with explicit
`--no-frozen-lockfile` and `CI=true` in the pnpm child environment while dropping any inherited
`npm_config_frozen_lockfile`. The existing #308 broken-lockfile retry keeps `--fix-lockfile` alone
in the inherited environment. There is never a third attempt; release-age/resolution policy
refusals are never treated as recoverable and are never retried. Success output, failure headers
and exhausted-retry remedies report only the flags and environment actually used; exhaustion names
the condition to fix and gives PowerShell and bash manual install commands with those same actual
flags, rather than repeating the script invocation. Byte-for-byte rollback of `package.json`,
`pnpm-workspace.yaml` and `pnpm-lock.yaml` (or removal of a retry-created lockfile) and the
policy-refusal path are preserved, with no exclusion left written. Evidence:
`tests/upgrade-profile.test.mjs`; `docs/operations/runbook.md` and the rc.5 upgrade guide.

**M357 (#417): portable perf gate.** `scripts/perf-baseline.json` is now baseline v2
(`dsh-tower.bench-tools.baseline` v2) with one coherent primary capture and explicit
`additionalCaptures` rather than spliced rows: each capture records its measurement environment in
`provenance.runner` (provider, runner label, normalized image family/version, OS, architecture,
Node major, CPU/load context when recorded), stamps every row with that `runnerClass`, and records
its own `measurement` block. The primary CI capture carries no locally measured reference calibration
(`measurement.reference` is null and its rows omit `referenceMs`); each additional capture in another
runner class carries its own complete measurement block, including measured reference calibration
and per-row `referenceMs`. `parseBaseline` refuses missing provenance, mixed-host or duplicate rows,
and schema/version mismatches, validating every primary and additional capture's measurement
independently. Matched-baseline row-set and parameter parity are enforced later by `evaluatePerfGate`.
The gate compares a report only with the capture of its exact runner class, refuses cross-class
reports and rows or parameters differing
from the matched capture, and never compares foreign-host timings. For positive tolerance, an
in-job timer reference at least 1.25× the same-class baseline reference explicitly scales p99/p50
(capped at 8×) and reports `[runner-load]`/`loadAdjustments` with the factor; tolerance `0` stays
strict with no floor, median bound or load scaling. Determinism mode
`node scripts/perf-gate.mjs --reports <run1>,<run2>,...` evaluates independently measured real
report files through the same production gate, matched baseline, thresholds and waivers, publishes
`stable-pass`, `stable-fail` or `flipped` with per-run verdicts/errors/breaches, and exits nonzero
on a stable failure or a verdict flip; it runs no benchmark and adds no repeated-run CI step.
Evidence: `tests/perf-runner-class.test.mjs`, extended `tests/perf-gate.test.mjs`,
`tests/bench-tools.test.mjs`, `tests/perf-config.test.mjs`, `tests/perf-latency.test.mjs`, and the
EN/ZH testing/release references and ADR 0017 notes.

**M358 (#418, #419): cleanup foreground deferral and landed-merge reconciliation.** The automatic
cleanup runtime in `host/cleanup-runtime.js` now coordinates with foreground tool work:
genuinely mutating facade calls and background job runners hold a per-repository foreground
section through their handler, wake flush and board/arm work, while pure reads, dry-runs and
self-repairs stay outside. Entering foreground waits for a cleanup round already running for that
repository (including its bounded queued rerun) to settle before the foreground caller reads a state
revision; timers and notifications firing during foreground work start no competing round and
coalesce into one per-repository deferred flag, and the last foreground section's exit re-arms the
deferred round after the fixed debounce, so pending sweeps are delayed but not lost. Disposed
runtimes stay inert. In `app/merge.js` and `domain/integration/merge.js`, a merge commit verified
to have landed in Git with the recorded base/branch parents is no longer discarded as a stale
failure when the state revision advanced mid-operation: it is recorded on the fresh state when the
intent is still active and the mission is not merged (or returned as already merged/reconciled when
the fresh state records the same commit). When the commit cannot be recorded automatically, the
result is explicitly retryable and carries `mergeLanded: true`, the landed commit and the exact
reconcile call, never overwriting a different recorded commit or asking for a second merge; a
failed merge with no landed commit still fails closed when the compare-and-set is lost. Evidence:
`tests/cleanup-race.test.mjs`, `tests/merge-reconcile-landed.test.mjs`, extended cleanup/merge
coverage.

**M360 (#420): inspect-view reachability.** `tower_inspect` stays an internal Host-collected
read-only projection, not a model-facing 3.0 tool. Every view declared in `INSPECT_VIEWS` must now
be reachable from a production caller through the registered read-only `tower_script` facade
methods, or be explicitly listed and validated as internal-only in `INTERNAL_ONLY_INSPECT_VIEWS`;
losing an ACL row, `toLegacyArgs` translation or runner fails closed. `tools/inspect.js` executes
only through its real `INSPECT_VIEW_RUNNERS` table (an unknown view is refused with
`invalid-argument` instead of falling through to another runner), and the production surface
(`inspectViewSurface` in `domain/facade/input.js`) is derived from the ACL matrix, translation and
runner table together. DSH Go's read-only card catalog is derived from the view vocabulary, and
benchmark coverage must reach every declared view through real facade routes so a view cannot be
silently omitted. The EN/ZH tools references document the declared view-to-method mapping. This
adds no model tool, facade method or config key. Evidence:
`tests/inspect-view-reachability.test.mjs` and extended benchmark/component coverage.

**M359 (#421, #422): platform-independent path-leak oracle and callable doctor guidance.**
Diagnostic leak checking is a shared parsed-leaf oracle (`tests/helpers/path-leak.mjs`) applied to
scenario `rawErrors` for every scenario, so it is independent of Windows/POSIX path spelling and
object/array leaf shape; the cancelled cleanup-evidence branch now also runs
`assertNoDiagnosticLeaks`, closing the gap where a cancelled run skipped the check. Reachable
doctor and operator guidance across `host/doctor*.js`, `tools/views/doctor.js`, `tools/send.js`,
`app/spawn.js`, `app/teardown.js`, `host/tool-observers.js`, `domain/integration/liveness.js` and
related paths now names only registered 3.0 tools or callable `tower_script` facade calls (for
example `tower.repo.doctor({})`, `tower.repo.status({})`, `tower.agent.roster({})`, the
`tower.repo.teardown({ dryRun: true })` preview followed by `tower.repo.teardown({})`, and
`tower.repo.teardown({ orphans: true, dryRun: true })` followed by the sweep without `dryRun`)
instead of retired direct `tower_*` names. For the ten legacy names detectable in `mode.denyTools`
(the retired control, adopt, findings, legacy-import, legacy-map, status, roster, diff, preflight
and doctor entries), doctor reports
the offending config index and either `tower_mode` or the exact callable facade replacement
validated against the live ACL and strict input schemas, never echoing the retired config id as
advice. A deterministic zero-tolerance doctor-guidance guard covers every reachable row-producing
guidance scope and validates mappings against registered tools and live schemas. Evidence:
`tests/path-leak.test.mjs`, `tests/doctor-guidance.test.mjs`, the shared helpers, and extended
doctor/cleanup/interrupt coverage.

**M361 (#442): DSH 0.4.0-rc.1 adaptation and raw-text plan verdicts.** `scripts/support.json`,
`scripts/mount-smoke/host.json`, the nightly-only live CI matrix (`live (0.4.0-rc.1)` pinned in the
workflow, not a CI-run claim), the EN/ZH docs and the newest `COMPATIBILITY.md` row agree on the
installed verified host `0.4.0-rc.1`, while the hard Host floor remains `0.3.0-rc.2+` with
`ctx.ptcRuntime` and Node stays `>=24.9`. DSH 0.4.0-rc.1 removed subagent `outputSchema` requests
and `structured` results; plan auto-review (still off by default,
`plan.autoReview.enabled: false`) now asks the read-only reviewer for one raw JSON verdict object
in its final assistant text, sends no `outputSchema`/`verdictSchema`, and ignores any legacy
`structured` field even if present. Both the Host runtime and the app normalizer classify
`stopReason` before reading text: only `completed` may carry a verdict; `refusal` records
`reviewer-refused`, `error` records `reviewer-error`, `max-tokens` records `reviewer-truncated`,
and aborted, missing or unknown reasons record `reviewer-incomplete`. Text reading accepts a bare
string at direct runner seams, or a plain object `ContentBlock[]` of string `type:"text"` blocks for
Host-shaped output; malformed blocks, non-string text, missing output or no text record
`reviewer-invalid-verdict`. Every non-pass, non-`needs-human`
outcome becomes a durable `needs-human` row with a blocking finding and suggestion and the mission
stays unspawned; literal `revise`/`reject` verdicts are invalid text, never decisions, while human
pass/revise/reject remain the audited `userQuestions` channel. Guarded Host reads were re-measured
on the installed 0.4.0-rc.1 packages (PTC runtime, `llmRetry` projection/session reads, subagent
route validation, Agent and preset registries with `compositionInventory`, Typert Gateway 0.4 SRC
rules mirrored by the `tower-ui-service` fake Gateway), and the real mount smoke passed on DSH
0.4.0-rc.1. This adaptation adds no config key, tool, facade method, state field, event or error
code. Evidence: `tests/plan-review.test.mjs`, `tests/plan-r424-runtime.test.mjs`,
`tests/tower-ui-service.test.mjs`, `tests/support-manifest.test.mjs`,
`tests/workflow-contract.test.mjs`, the EN/ZH guides and the newest compatibility row.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals for this candidate; they are
deliberately not restated here as run-local counts. They were produced by
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` over every
`tests/*.test.mjs` file in bounded sequential batches and by `node --test tests/property/*.prop.mjs`
(same as `npm run test:property`) over every `tests/property/*.prop.mjs` file, on the release tree
after all package, changelog, guide, evidence and compatibility edits, including the measured
COMPATIBILITY row and this evidence block. The raw stdout/stderr log and structured summary stayed
in outside-tree temp files for the dev-only facts JSON; the runner recorded `outcome:"green"` with
no failed batch. The timed real mount smoke `node scripts/mount-smoke.mjs --host-dir <preinstalled
throwaway @deepseek-ai/dsh@0.4.0-rc.1> --keep` ran on the release-preparation working tree before
only the final measured-row/evidence wording and commit; its exact output, duration and loaded
surface are recorded in the newest row, and its retained temporary workspace was inspected and
then removed. The dev-only `node scripts/release-evidence.mjs --check --facts <outside-tree file>`
verifies the newest row and this block against structured facts derived from that green summary,
raw shard log, raw property log, mount text and the tree; the facts JSON stays outside the tracked
tree and is not committed. Other release-preparation checks passed: `npm run support:check`
(package engines/lock, mount host pin, live CI matrix and newest row agree), `npm run docs:check`
(`scripts/check-docs.mjs`, including the always-on placeholder, shell-command, guarded-constant,
surface-figure and release-evidence checks), every `npm run docs:check:generated*` check (errors,
tools, facade, config, events, blockers, types, components, locale and shapes references),
`npm run pack:check`, `npm run architecture:check`, `npm run docs:check:philosophy`,
`npm run docs:check:components`, `npm run surface:check`, `npm run deny:check`,
`npm run workflow:check`, `npm run blockers:check`, `npm run shape:audit`, `npm run domain:check`,
`npm run types:coverage`, `npm run types:strict:check`, `npm run types:check` (including
`tsc --noEmit`, strict tsc and declarations), and `npm run release:prepublish` (release-check
prepublish, support:check, docs:check, every generated-reference check and pack:check) on the
committed clean tree. No gate, assertion threshold or test was weakened and no generated reference
was hand-edited. Known environment-only skips are the POSIX-only `TMPDIR` guard in
`tests/live-harness.test.mjs` on Windows, the optional live GitHub smoke in
`tests/forge-github-adapter.test.mjs` skipped cleanly whenever `TOWER_FORGE_LIVE` is not exactly
`1` or `GITHUB_TOKEN` is missing (when those enable it, `TOWER_FORGE_LIVE_REPO=owner/repo` is
required and asserted; default offline coverage uses fake fetch, fake `gh` and a local bare
remote), and the optional real-package probe in `tests/preset-allow-rc2.test.mjs` skipped cleanly
when the 0.3.0-rc.2 `dsh-tools`/`dsh-scope` packages named by `DSH_TOWER_RC2_PACKAGES` are not
installed (its default offline coverage uses in-process host stubs). The real mount smoke is a
packed-bundle host boot with no model call or browser; a live-model reviewer round, a plan
auto-review live-model run, a connected-UI session-panel render or dialog smoke, live GitHub
branch-protection/checks/push-auth combinations and a locally live POSIX `bash` host smoke were
not exercised here and remain release-environment verification, not claimed. No CI result is
claimed.

### 3.0.0-rc.4 release evidence (2026-12-26)

3.0.0-rc.4 is a **pre-release candidate** of 3.0.0 (release channel `next` only, never `latest`; not
stable 3.0.0), prepared on the `release/3.0.0-rc.4` line after rc.3. It adds default-on automatic
cleanup (#405–#412, documented by #413; parent spec #403) and the npm 12 `pack:check` keyed-JSON fix
(#414). Every rc.1 breaking change, migration step and default still applies, as do the rc.2
platform-shell behavior and the rc.3 completion/briefing/stress fixes. Per ADR 0024, cutting rc.4
resets the 72-hour soak, which restarts from rc.4 publication. Publication to npm `next`, the
annotated tag, tag CI and the GitHub Release are lead-owned steps after this preparation commit;
this block makes no CI and no rc.4 publication claim. State stays schema **v5**: no state field or
schema version changes and there is no data migration. The Host floor is unchanged (`0.3.0-rc.2+`
with `ctx.ptcRuntime`), the installed verified pin remains DSH `0.3.0-rc.4` (Node.js `>=24.9`), and
`scripts/support.json`, `scripts/mount-smoke/host.json`, the live CI matrix and the newest
`COMPATIBILITY.md` row agree on that pin and Node floor.

**rc.4 contract surface.** Registered tools stay **3** in the build surface and **2** mounted by
default: `tower_script` for all five roles, direct tower-only `tower_mode`, and optional direct
tower-only `tower_reload` only while `tower-hmr` is on. `tower_script` now exposes **65** strict
camelCase methods in **15** namespaces (tower 65, worker 28, reviewer 26, survey 25, survey-sandbox
25) — #406 adds the read-only `repo.cleanup` — with the same four default-async methods and four
synchronous human gates. Config now counts **83 keys in 24 sections** (the five nested
`worktrees.autoCleanup` booleans added by #406; 78 before that, and the legacy top-level aliases
remain included); visible components stay **12**; process-local events stay **28**; durable
automatic events stay **16 typed names from 9 sources**; stable tool error codes stay **60** and
blocker/failure codes stay **48** (32 gate, 14 merge, 3 rebase). `ui.enabled` (still a strict
profile-only boolean defaulting to true), scheduler/plan-review, forge/PR landing, model routing,
cwd-only identity and human-authorized `autoGitInit` keep their existing behavior and requirements.

**M337 (#405): lock-free disposable checkout cleanup capability.** `app/disposableCleanup.js`
extracts `removeDisposableWorktree` and `removeDisposableReviewCheckout`, which run under a
caller-held repository Git operation right with the original bounded retry budget and never
re-acquire the Git lock, take the state lock, write state/activity or fire the state-commit hook.
`app/sandbox.js`, `app/reviewCheckout.js`, the manual `removeSandbox`/`removeReviewCheckout` wrappers
and the new automatic runtime share this physical capability; manual success accounting stays in
the manual wrappers. Evidence: the new `tests/disposable-cleanup.test.mjs`.

**M338 (#406): `worktrees.autoCleanup` configuration and read-only cleanup baseline.**
`domain/config/auto-cleanup.js` adds a nested `optional-config` group under the existing `worktrees`
section with five independent strict booleans and code defaults: `enabled: true`,
`includeAbandoned: false`, `includeSandboxes: true`, `includeReviewCheckouts: true`,
`includeLeftovers: true`. It is allowed in profile and repository config; resolution is code
defaults < profile < repository per key, partial objects inherit omitted keys, explicit `false` is
preserved and a repository layer wins for keys it sets. A non-plain `autoCleanup` or any non-boolean
value (including `null`, `"true"`, `0`, `1`, arrays and objects) fails `config-invalid`; any unknown
nested key fails `config-unknown-key`; values are never coerced, and there is no environment, CLI or
per-call override. `enabled: false` stops only automatic work (no automatic locks, state/activity
writes or deletions) while explicit manual teardown, manual review cleanup, merges, state commits
and the scheduler keep working. `tower.repo.cleanup({})` is exposed to all five roles with strict
empty input `{}` (or no argument; any key such as `enabled` or `view` is refused with
`invalid-argument`), ACL access `read`, no default async and no human gate; it returns effective
`settings`, state-only residual `inventory` grouped by mission status (including `unlinked`) even
when switches are off, category-E `advisory` for Git-registered in-root worktrees neither recorded
nor reserved, and never deletes, writes, locks, arms or invokes the runtime. Evidence:
`tests/cleanup-config.test.mjs`, the extended `tests/cleanup-view.test.mjs`, `tests/config-schema.test.mjs`,
`tests/facade.test.mjs`, `tests/facade-contract.test.mjs`, `tests/properties/config-resolution.prop.mjs`
(extended resolution surfaces) and the regenerated config/tool/facade references and surface/perf
baselines.

**M339 (#407): read-only merged-worktree cleanup plan.** The pure decision model in
`domain/integration/cleanup-plan.js` computes a read-only preview `plan` for recorded live main
worktrees (categories A/B: merged, or explicitly opted-in abandoned under the liveness gate) with
per-item `action` (`remove`, `reconcile` or `keep`), stable machine `reason`, separate `advisories`
and aggregate counts. The plan is the same pure rule the runtime later asks before mutation and
never executes a removal; unavailable evidence is kept with an honest stable reason, never reported
as eligible. Evidence: the new `tests/cleanup-plan.test.mjs` and extended `tests/cleanup-view.test.mjs`.

**M340 (#408): debounced automatic cleanup runtime for merged worktrees.** `host/cleanup-runtime.js`
creates one runtime per plugin instance, keyed by each repository's resolved Git common directory so
repositories have independent timers/in-flight state while one repository is strictly serial.
Production `openTower` attaches passively and installs only the state-commit hook; pure reads
(including `tower.repo.cleanup({})`), dry-run previews, and refused or unauthorized calls never arm
or run cleanup. The first round per repository is armed by the first durable Tower state commit or
by the first successful, authorized, genuinely non-read and non-dry-run Tower facade operation (at
most once per repository/runtime), independent of the mission scheduler and of any live mission
owner; background job and approved-takeover Towers reach the same hook. The explicit embedder/test
API `runtime.attach(tower)` keeps arm-on-attach semantics for explicit callers only. The first round
is debounced by a fixed 250 ms window from the first real notification; later notifications in the
window coalesce and never reset or extend it. A repository runs at most one round at a time; commits
arriving during a round set one boolean queued-rerun flag (never a growing queue) and after a round
that observed it one bounded rerun drains against fresh persisted state, with a success allowed to
schedule one harmless final convergence round that sees the stamped/cleared record and writes
nothing. Effective settings are snapshotted at round start. Stop, HMR reload or restart cancels
future timers and cooperatively aborts in-flight work before its late checkpoints; the next normal
trigger recomputes from persisted state and fresh Git/filesystem facts, with no in-memory pending
journal across a restart. Actual A removal requires a proven-clean, owned, root-contained
Git-registered checkout at the recorded merge tip (a local merge commit with exactly two parents and
the recorded baseline proven on the first parent's lineage, or a consistent Tower PR `merged`
observation with full-SHA `pr.headSha` and `mergedCommit`; otherwise `merge-evidence-missing`), and
actual HEAD equal to the expected tip (`head-moved` otherwise); `dirty` never force-removes. Success
stamps `worktreeRemovedAt`/`updatedAt`/`revision` and attempts only safe `git branch -d` (never
`-D`); a retained branch after a real removal stays top-level `removed` with a `branch` note and
`branchDeleteError`, and later successful deletion clears that stale error. B reconciles only a
proven-absent (`lstat` ENOENT) recorded merged worktree when ownership/root placement is valid and
the Git catalog is readable, stamps `worktreeRemovedAt` as `reconciled` without recreating anything
and attempts only safe `git branch -d`. Only real outcomes append `type: "cleanup"` rows to the
existing bounded `activity.jsonl`; a physical refusal/failure writes no state success and appends
one truthful `failed` row with a stable reason, never self-triggers a retry timer, and does not stop
independent siblings. State stays authoritative; activity is best-effort bounded history. Evidence:
the new `tests/cleanup-runtime.test.mjs` and extended cleanup/state/activity suites.

**M341 (#409): finished survey disposable sandbox cleanup (category C).** A `completed` or
`abandoned` survey that still records a non-empty absolute `sandbox` and no `sandboxRemovedAt` can
have its disposable sandbox removed when ownership/root placement is valid, no live owner is proven
under the existing liveness rules (absence of non-terminal roster rows is `gone`; authoritative
`live`/`quiet`/`unknown` keeps `live-owner`; missing, unreadable, non-authoritative or unknown
catalogs keep `liveness-unavailable`, never gone), and an existing directory is the actual
Git-registered checkout at the canonical target (detached or otherwise; no branch, cleanliness,
merge-tip or HEAD requirement); a proven-missing directory is reconciled only with a readable
catalog. C is gated only by `includeSandboxes` and never reads `includeAbandoned` or requires
`merged`; dirty sandboxes remain disposable. Success sets `sandboxRemovedAt`, clears `sandbox` and
any stale `sandboxCleanupError`, advances `updatedAt`/`revision`, and appends one `category:
"sandbox"` `removed` or `reconciled` event after the state commit; a real physical failure writes no
state field and appends only one truthful `failed` row with a stable reason and bounded error. The
same runtime uses the #405 lock-free helper with the validated raw canonical target from fresh
evidence. Evidence: the new `tests/cleanup-sandbox.test.mjs` and extended plan/view/runtime suites.

**M342 (#410): merged review-checkout cleanup (category D).** A roster entry that still records a
non-empty `reviewCheckout` is eligible for a `merged` mission (which ignores `includeAbandoned` and
liveness) when it belongs to exactly one current merged mission and is known inactive — never
`active` (`review-checkout-active`), never `reserved` (`active-reservation`), never unknown/missing
(`ownership-unclear`) — is unreserved with clear canonical root placement, and an existing checkout
is the single Git-registered worktree at its canonical target (proven-missing directories are
reconciled only with a readable catalog). Dirty files and a detached HEAD never block D, and D never
deletes a branch. Success clears only the owning roster entry's `reviewCheckout`, preserving
`reviewCommit` and all other row/mission fields, bumps `revision` and top-level `updatedAt` once,
and appends one `category: "review-checkout"` `removed`/`reconciled` event after the commit; a
physical failure writes no state and appends one truthful `failed` row. Claim/reservation ownership
rechecks compare both configured lexical and canonical real root spellings so alias-spelled claims
cannot evade detection (fix commit `420be69f`). `includeReviewCheckouts` gates only D. Evidence: the
new `tests/cleanup-review-checkout.test.mjs` and extended plan/view/runtime suites.

**M343 (#411): direct-root leftover shell cleanup (category F).** Only direct real child directories
of the effective canonical worktree root are candidates; the root itself, regular files, root
symbolic links, nested directories and outside paths never are. F has no mission dependency and
never requires `merged`, cleanliness, HEAD or liveness, and it ignores `includeAbandoned`; only
`includeLeftovers` gates it. A candidate claimed by live state (live worktree, recorded sandbox or
roster review checkout, including configured/canonical-root alias spellings) is kept
`state-referenced`; a provision reservation keeps `active-reservation`; any Git-registered worktree
at the candidate (including an unrecorded E orphan) is kept `registered-worktree` — Git registration
is never F authorization. A truly empty directory is removed with non-recursive `rmdir`. A
non-empty shell qualifies only when every immediate entry is a symbolic link/junction at
`<shell>/node_modules` registered by exactly one Tower `worktree.nodeModulesLink` record for that
exact shell, naming an absolute recorded baseline target, resolving to an existing directory whose
canonical target identity equals that baseline; validated links are unlinked without following
their targets and each is rechecked immediately before unlink, then a fresh directory read must
prove the shell empty before `rmdir` runs. Any other content (`leftover-file`, `leftover-directory`,
`leftover-unregistered-link`, `leftover-link-*` mismatch/unresolvable/unverifiable/etc.,
`leftover-unknown-entry`) keeps the whole shell; unknown or partially unreadable content is never
assumed empty. F success writes no mission/roster state and does not fire the state hook; it
appends one best-effort `category: "leftover"` `removed` event. A real failure or partial attempt
writes no state and logs one `failed` leftover event (`reason: "removal-failed"`); a partially
unlinked remaining shell is reclassified by a later normal trigger and removed once. Evidence: the
new `tests/cleanup-leftovers.test.mjs` and extended plan/view/runtime suites.

**M344 (#412): abandoned missions' A/B/D cleanup is explicit opt-in.** `includeAbandoned` defaults
to `false`: otherwise safety- and liveness-eligible abandoned A/B/D rows keep `status-not-merged`
with no action, state or activity, and `enabled: false` takes precedence as
`auto-cleanup-disabled`. Setting `includeAbandoned: true` acts only with `enabled: true` (D also
requires `includeReviewCheckouts: true`) and only after the existing liveness rules prove every
non-terminal roster row of that mission `gone` — authoritative `live`, `quiet` or `unknown` keeps
`live-owner`, missing/unreadable/non-authoritative catalogs keep `liveness-unavailable`, and under
the state lock fresh non-terminal roster keys are compared against those proven gone under Git
authority. Abandoned A still requires a real, clean, proven-owned, root-contained Git-registered
checkout on the recorded branch; it does not require HEAD equal to a merged tip or merge evidence,
and dirty is never force-removed. Abandoned B only reconciles a `lstat`-proven-missing directory
with valid ownership/root placement and a readable catalog, reconstructs nothing and attempts only
safe `git branch -d`. Abandoned D requires a uniquely abandoned mission and a known inactive,
unreserved roster entry with clear canonical ownership/root placement that passes the liveness
gate; dirty or detached checkouts remain disposable, success clears only that owning entry's
`reviewCheckout`, preserves `reviewCommit` and other fields, and never deletes a branch. **C and F
never read `includeAbandoned`:** completed and abandoned survey sandboxes remain governed solely by
`includeSandboxes` and leftover shells solely by `includeLeftovers`, so the default does not
protect or block abandoned survey sandboxes. Evidence: the new `tests/cleanup-abandoned.test.mjs`
and extended plan/view/runtime/config suites.

**M345 (#413): automatic cleanup documentation and upgrade guidance.** Adds the EN/ZH
[Automatic cleanup guide](../docs/guide/automatic-cleanup.md) and
[Chinese guide](../docs/zh/guide/automatic-cleanup.md), documents default-on behavior, the five
keys and defaults, strict validation, profile/repository layering, category evidence and limits,
the read-only report and upgrade warning in the EN/ZH config/tools references and install upgrade
migration guides, and updates both READMEs and the architecture overview. R460 qualifies dirty and
abandoned retention summaries to match the authoritative rules above. This mission changes
documentation only: no new runtime behavior, config key, state field, tool, error code or event.

**#414: `pack:check` accepts npm 12 keyed pack JSON.** `scripts/check-pack.mjs` adds `packEntry`,
which normalizes `npm pack --dry-run --json` legacy array output, a single flat entry object, and
npm 12's per-package keyed object (`{"dsh-tower": {..., "files": [...]}}`, or a single entry object
with a `files` array), using the package name from `package.json`. A missing entry, a missing
`files` list or multiple ambiguous entries now throws and exits 1 instead of silently treating the
pack as empty. Package identity, required-file guards and the reviewed `scripts/pack-manifest.txt`
file set are unchanged; `tests/packaging.test.mjs` covers array, flat, keyed, single-entry and
empty/ambiguous shapes.

**Also included from main since the rc.3 tag.** The explicit upgrade script now detects and migrates
legacy separate `dsh-tower-ui`/`tower-ui` profile remnants (dependency, `dsh.profile.bundles` entry
and profile `cordis.patch.yml` row) with backups, or stops with an actionable pending-migration
warning (#390, PR #394; `scripts/lib/legacy-ui-profile.mjs`, `scripts/upgrade-profile.mjs`,
`host/doctor.js`; evidence `tests/upgrade-profile.test.mjs`, `tests/doctor-ownership.test.mjs`).
Unreachable legacy 2.x DSH Go tool-card builders were removed from `domain/dsh-go-cards.js` and
`domain/dsh-go-card-view.js`, with their retired test cases replaced in `tests/dsh-go-cards.test.mjs`
(#391, PR #392); the files still host the live mode and script card builders. ADR 0030 and its EN/ZH DSH Go reference
prose/evidence were accepted and updated (PR #400, #401, #404; documentation only). These changes do
not alter the rc.4 contract surface counts above.

**Integration fixes in this release-preparation commit.** The merged rc.4 tree carried two
pre-existing red gates outside the release-note edits. `tests/perf-latency.test.mjs` counted the new
default-on background cleanup round's own state load while measuring one read call, because durable
writes during fixture seeding arm the 250 ms repo timer (#408). Its fixture now injects a no-op
cleanup round through the documented `cleanupRuntime` seam, so the work counters attribute only the
measured tool call; production behavior, the assertions and the runtime's own coverage in
`tests/cleanup-runtime.test.mjs` are unchanged. Four live prose mentions of a removed direct 2.x
tool in the EN/ZH `docs/reference/config.md` were flagged by the R417/R418 docs guard (#413
wording); they now name the current `tower.repo.cleanup({})` facade method and the internal cleanup
read concern. No product code or gate was weakened. The frozen rc.3 and earlier evidence blocks are
kept at their rc.3-tag text (the intermediate #406 edits to their historical surface counts were
reverted) so only this newest rc.4 block describes the rc.4 surface.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals for this candidate; they are
deliberately not restated here as run-local counts. They were produced by
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` over every
`tests/*.test.mjs` file in bounded sequential batches and by `node --test tests/property/*.prop.mjs`
(same as `npm run test:property`) over every `tests/property/*.prop.mjs` file, on the release tree
after all package, product, test, documentation and release-notes edits, including the measured
COMPATIBILITY row and this evidence block. The raw log and structured summary stayed in outside-tree
temp files for the dev-only facts JSON; the runner recorded `outcome:"green"`. The timed real mount
smoke `node scripts/mount-smoke.mjs --keep` ran on the release-preparation working tree before only
the final evidence-wording/commit step; its exact output, duration and loaded surface are recorded
in the newest row, and its retained temporary workspace was inspected and then removed. The
dev-only `node scripts/release-evidence.mjs --check --facts <outside-tree file>` verifies the newest
row and this block against structured facts derived from that green summary, raw shard log, raw
property log and the tree; the facts JSON stays outside the tracked tree and is not committed.
Other release-preparation checks passed: `npm run support:check` (package engines/lock, mount host
pin, live CI matrix and newest row agree), `npm run docs:check` (`scripts/check-docs.mjs`, including
the always-on placeholder, shell-command, guarded-constant, surface-figure and release-evidence
checks), every `npm run docs:check:generated*` check (including generated config, tools, facade,
events, blockers, types, components, locale and shapes references), `npm run pack:check`,
`npm run architecture:check`, `npm run docs:check:philosophy`, `npm run docs:check:components`,
`npm run surface:check`, `npm run deny:check`, `npm run workflow:check`, `npm run blockers:check`,
`npm run shape:audit`, `npm run domain:check`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run types:check` (including `tsc --noEmit`, strict tsc and
declarations), and `npm run release:prepublish` (release-check prepublish, support:check,
docs:check, every generated-reference check and pack:check) on the committed clean tree — the
release-check prepublish mode refuses a dirty worktree, so its component gates were run directly on
the measured working tree before the commit. No gate, test or check was weakened and no generated
reference was hand-edited; any generated reference whose version-bearing or counted prose changed
was regenerated with its official package script. Known environment-only skips are the POSIX-only
`TMPDIR` guard in `tests/live-harness.test.mjs` on Windows, the optional live GitHub smoke in
`tests/forge-github-adapter.test.mjs`, skipped cleanly whenever `TOWER_FORGE_LIVE` is not exactly
`1` or `GITHUB_TOKEN` is missing (when those enable it, `TOWER_FORGE_LIVE_REPO=owner/repo` is
required and asserted, and its default offline coverage uses fake fetch, fake `gh` and a local bare
remote), and the optional real-package probe in `tests/preset-allow-rc2.test.mjs`, skipped cleanly
when the 0.3.0-rc.2 `dsh-tools`/`dsh-scope` packages named by `DSH_TOWER_RC2_PACKAGES` are not
installed; its default offline coverage uses in-process host stubs. The real mount smoke is a
packed-bundle host boot with no model call or browser; a live-model reviewer round, a connected-UI
`tower-plan-review` dialog smoke, live GitHub branch-protection/checks/push-auth combinations and a
locally live POSIX `bash` host smoke were not exercised here and remain release-environment
verification, not claimed. No CI result is claimed.

### 3.0.0-rc.3 release evidence (2026-12-24)

3.0.0-rc.3 is a **pre-release candidate** of 3.0.0 (release channel `next` only, never `latest`; not
stable 3.0.0), prepared on the `release/3.0.0-rc.3` line. It contains only three targeted fixes and
no other product behavior change: #395 (M332) makes the completion clean check recognize Tower's
own intact recorded `node_modules` link, #396 (M333) makes tip-bound verification receipts the
worker-briefing default, and #398 (M334) validates the stress inventory before any child starts.
Every rc.1 breaking change, migration step and surface count still applies, and the rc.2 platform
shell behavior is unchanged. Per ADR 0024, cutting rc.3 resets the 72-hour soak, which restarts from
rc.3 publication. Publication to npm `next`, the annotated tag, tag CI and the GitHub Release are
lead-owned steps after this preparation commit; this block makes no CI and no rc.3 publication
claim. State stays schema **v5**: no state field or schema version changes and there is no data
migration. The Host floor is unchanged (`0.3.0-rc.2+` with `ctx.ptcRuntime`), the installed verified
pin remains DSH `0.3.0-rc.4`, and Node stays `>=24.9`.

**Unchanged rc.3 contract surface.** Registered tools stay **3** in the build surface and **2**
mounted by default: the sole orchestration entry `tower_script` for all five roles, direct
tower-only `tower_mode`, and optional direct tower-only `tower_reload` registered only while
`tower-hmr` is on. `tower_script` still exposes **64** strict camelCase methods in **15** namespaces
(tower 64, worker 27, reviewer 25, survey 24, survey-sandbox 24), with the same four default-async
methods and four synchronous human gates. Config stays at **78 keys in 24 sections** (including the
legacy top-level aliases); visible components stay **12**; process-local events stay **28**; durable
automatic events stay **16 typed names from 9 sources**; stable tool error codes stay **60** and
blocker/failure codes stay **48** (32 gate, 14 merge, 3 rebase). `ui.enabled` (still a strict
profile-only boolean defaulting to true), scheduler/plan-review, forge/PR landing, model routing,
cwd-only identity and human-authorized `autoGitInit` keep their existing behavior and requirements.

**M332 (#395): completion clean check accepts only Tower's intact recorded `node_modules` link.**
`app/dependency-links.js` adds `recordedDependencyLinkIsIntact` and
`onlyRecordedDependencyLinkUntracked`, and `app/checkCompletion.js` uses them only when the clean
invariant is not already satisfied. The exemption applies only when the worktree's Git changes are
the single untracked entry for its recorded `node_modules` link, the path still exists as a
symlink/junction rather than a real directory or file, and its canonical target still equals the
recorded target directory. Missing, unrecorded, replaced, dangling, retargeted, unreadable or
unresolvable links fail closed as dirty. Completion prefers the structured
`tower.deps.vcs.worktreeChanges` port (NUL-delimited, never quoted) and falls back to raw
`git status --porcelain` when that port is absent or its probe fails; dirty-path reporting keeps
the current path and includes a rename source. Generic `isClean`, teardown and doctor remain
strict, and every other staged, tracked, untracked or renamed entry, extra file or sandbox cwd
still stays dirty. Evidence: the new `tests/completion-link-clean.test.mjs` (with its red proof
captured before the fix) and the extended `tests/worktree-links.test.mjs`.

**M333 (#396): worker briefings default to tip-bound verification receipts.**
`app/briefing.js` now adds verification rules for worktree missions (build, artifact), and
`skills/tower-worker-protocol.md` teaches the same workflow. Workers are told to commit first,
then call `tower.verify.run({ missionId, checks })` inside `tower_script` with the fixed read-only
whitelist (`tests`, `tsc`, `shards` or single-file `red`), which runs in the mission worktree and
records each executed check as a receipt in `mission.testRuns` at the commit it ran on. The
synchronous result carries each receipt id as `runId`; a settled async job exposes `result.runIds`.
Completion cites receipts as `tower.mission.complete({ missionId, report, checks: [{ name, runId }] })`;
any later commit, fix or rebase moves the tip past the receipt, so the worker must re-run at the new
tip. Checks that report only `command`, `exitCode` and `evidence` are still accepted, but remain
uncorroborated claims and `tower.mission.preflight` reports them as the advisory
`checks-unverified` warning (never a blocker, never flips `ok`). `tower.verify.record` remains for
outside runs the whitelist cannot execute: it is synchronous, limited to the tower, owning worker
and assigned reviewer, only corroborates a check name already declared in the completion report
(undeclared names are refused and record nothing), and clears the warning only when a passing run's
commit equals the tip preflight reads. No tool, method, config key, state field or error code is
added or changed. Evidence: extended `tests/briefing.test.mjs` and `tests/verify.test.mjs`.

**M334 (#398): stress inventory validated before any test starts.** `scripts/stress.mjs` drops the
stale `tests/wait.test.mjs` entry from `LOAD_SENSITIVE_FILES` and adds `validateStressFiles` plus
the named `StressInventoryError`. Both the default inventory and `--files` are checked before any
log line or child process: missing paths and non-regular files are reported together as a named
configuration error instead of being classified as `load-sensitive` or `real`. That invalid
inventory also exits 1: the named `StressInventoryError` is raised before anything runs and the
CLI maps any non-usage error to exit 1. Exit code 1 therefore means either a reproducible real
product failure that remained after the lane re-ran it alone or an invalid inventory
configuration; load-sensitive failures alone never fail the lane. The EN/ZH testing references
and the test ledger document the contract; evidence is the extended `tests/test-shards.test.mjs`.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals for this candidate; they are
deliberately not restated here as run-local counts. They were produced by
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` over every
`tests/*.test.mjs` file in bounded sequential batches and by `node --test tests/property/*.prop.mjs`
(same as `npm run test:property`) over every `tests/property/*.prop.mjs` file, on the release tree
after all package, product, test and release-notes edits. The runner summary recorded
`outcome:"green"`, with no failed batch or file, no stalled batch, no individual file rerun and no
load-only flake; the raw log was captured byte-for-byte to an outside-tree file for the structured
facts. Honest history: an earlier full diagnostic pass on the same product/test tree (before this
row named rc.3's final counts) was red only in the batches holding the port-call and repository-shape
guards — the #395 JSDoc in `app/dependency-links.js` wrote the optional VCS reader as a literal
`deps.vcs.worktreeChanges` call in prose, and the #396 briefing rule in `app/briefing.js` wrote the
receipt ledger as literal `mission.testRuns`; both are static text guards. The comment was reworded
to name the optional reader without that call shape, the briefing wording became the mission's
`testRuns` ledger and the matching assertion in `tests/briefing.test.mjs` was aligned; the affected
guard files passed alone before the plain-green full run recorded here. That earlier red pass is
history only and is not the final result. The timed real mount smoke `node scripts/mount-smoke.mjs --keep` ran on the
release-preparation working tree before this evidence wording and the commit; its exact output,
duration and loaded surface are recorded in the newest row, and its kept temporary workspace was
inspected and then removed. The dev-only `node scripts/release-evidence.mjs --check --facts
<outside-tree file>` verifies the newest row and this block against structured facts derived from
that green summary, raw shard log, raw property log and the tree; the facts JSON stays outside the
tracked tree and is not committed. Other release-preparation checks passed: `npm run support:check`
(package engines/lock, mount host pin, live CI matrix and newest row agree), `npm run docs:check`
(`scripts/check-docs.mjs`, including the always-on placeholder, shell-command and guarded-constant
checks), every `npm run docs:check:generated*` check, `npm run pack:check`, `npm run surface:check`,
`npm run deny:check`, `npm run architecture:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run docs:check:components`, `npm run blockers:check`,
`npm run shape:audit`, `npm run domain:check`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run types:check` (including `tsc --noEmit`), and
`npm run release:prepublish` (release-check prepublish, support:check, docs:check, every
generated-reference check and pack:check) on the committed clean tree — the release-check
prepublish mode refuses a dirty worktree, so its component gates were also run directly on the
measured working tree before the commit. No gate, test or check was weakened and no generated
reference was hand-edited; the events reference was regenerated with its official generator so its
method-count prose names 3.0.0-rc.3 (the Chinese mirror was updated to match). Known
environment-only skips are the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs` on Windows,
the optional live GitHub smoke in `tests/forge-github-adapter.test.mjs`, which is skipped cleanly
whenever `TOWER_FORGE_LIVE` is not exactly `1` or `GITHUB_TOKEN` is missing (when those enable it,
`TOWER_FORGE_LIVE_REPO=owner/repo` is required and asserted, and its default offline coverage uses
fake fetch, fake `gh` and a local bare remote), and the optional real-package probe in
`tests/preset-allow-rc2.test.mjs`, skipped cleanly when the 0.3.0-rc.2 `dsh-tools`/`dsh-scope`
packages named by `DSH_TOWER_RC2_PACKAGES` are not installed; its default offline coverage uses
in-process host stubs. The real mount smoke is a packed-bundle
host boot with no model call or browser; a live-model reviewer round, a connected-UI
`tower-plan-review` dialog smoke, live GitHub branch-protection/checks/push-auth combinations and a
locally live POSIX `bash` host smoke were not exercised here and remain release-environment
verification, not claimed. No CI result is claimed.

### 3.0.0-rc.2 release evidence (2026-12-22)

3.0.0-rc.2 is a **pre-release candidate** of 3.0.0 (release channel `next` only, never `latest`; not
stable 3.0.0), prepared on the `release/3.0.0-rc.2` line after the published rc.1 shell policy needed
the #393 platform-aware preset-shell correction (M330). It contains only that targeted fix and no
other product behavior change; every rc.1 breaking change, migration step and surface count still
applies. Per ADR 0024, cutting rc.2 resets the 72-hour soak, which restarts from rc.2 publication.
Publication to npm `next`, the annotated tag, tag CI and the GitHub Release are lead-owned steps
after this preparation commit; this block makes no CI and no rc.2 publication claim. State stays
schema **v5**: no state field or schema version changes and there is no data migration. The Host
floor is unchanged (`0.3.0-rc.2+` with `ctx.ptcRuntime`), the installed verified pin remains DSH
`0.3.0-rc.4`, and Node stays `>=24.9`.

**Unchanged rc.2 contract surface.** Registered tools stay **3** in the build surface and **2**
mounted by default: the sole orchestration entry `tower_script` for all five roles, direct
tower-only `tower_mode`, and optional direct tower-only `tower_reload` registered only while
`tower-hmr` is on. `tower_script` still exposes **64** strict camelCase methods in **15** namespaces
(tower 64, worker 27, reviewer 25, survey 24, survey-sandbox 24), with the same four default-async
methods and four synchronous human gates. Config stays at **78 keys in 24 sections** (including the
legacy top-level aliases); visible components stay **12**; process-local events stay **28**; durable
automatic events stay **16 typed names from 9 sources**; stable tool error codes stay **60** and
blocker/failure codes stay **48** (32 gate, 14 merge, 3 rebase). `ui.enabled` (still a strict
profile-only boolean defaulting to true), scheduler/plan-review, forge/PR landing, model routing,
cwd-only identity and human-authorized `autoGitInit` keep their rc.1 behavior and requirements.

**M330 (#393): platform-aware writable preset shell.** `domain/exposure.js` now derives the
writable `tower-worker` and `tower-survey-sandbox` preset contracts from the Host platform:
`pwsh` on Windows (`win32`) and `bash` on POSIX (every non-`win32` platform), while read-only
`tower-reviewer` and shared read-only `tower-survey` stay shell-less on both platforms. The frozen
`PRESET_ALLOWS` is the current-platform table; `PRESET_ALLOWS_BY_PLATFORM`, `presetShellFor`,
`presetAllowsFor`, `narrowPresetAllow`, `planPresetMask`, `presetToolAllow`, `applyPresetAllow`
and the late tool-change refresh all use the same platform contract, including legacy/allow and
0.3.0-rc.2 deny host shapes. `cordis.patch.yml` ships conditional bash/pwsh rows for both writable
presets with the same `!!js process.platform` polarity as the DSH Web presets (`pwsh` disabled on
non-Windows, `bash` disabled on Windows); those rows are part of the patch rather than profile
edits. The mount-smoke probe captures `agentPresets.compositionInventory()` for the four Tower
presets and `checkPresetShellComposition` requires exactly the matching platform shell module for
the two writable presets and no shell for the two read-only presets, degrading to an explicit
`unavailable` report (not a false pass or a boot failure) when the host exposes no readable API.
`seedShellGuardsRemoved` is the shared mutation seed that strips the four shipped guards and must
redden the oracle. Evidence: `tests/preset-shell-platform.test.mjs` (new; both-platform frozen
policy, planning/application, late shell registration, patch polarity and mutation red proofs),
`tests/mount-smoke.test.mjs`, `tests/exposure.test.mjs`, `tests/preset-allow-rc2.test.mjs`,
`tests/preset-modules.test.mjs`, `tests/presets.test.mjs` and `tests/tool-masks-preset.test.mjs`.
The real rc.2 mount smoke was measured on a Windows host against DSH `0.3.0-rc.4`; its
host-reported composition confirmed `pwsh` enabled and `bash` disabled for both writable presets
and no shell rows for the two read-only presets, as recorded verbatim in the newest
[COMPATIBILITY.md](../COMPATIBILITY.md) row. The POSIX `bash` path is covered by the offline
platform tests and the Linux CI matrix and is not claimed as locally live-verified on this Windows
host.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals for this candidate; they are
deliberately not restated here as run-local counts. They were produced by
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` over every
`tests/*.test.mjs` file in bounded sequential batches and by `node --test tests/property/*.prop.mjs`
(same as `npm run test:property`) over every `tests/property/*.prop.mjs` file, on the final release
tree after all product, test and release-notes edits. The first full pass on the same product/test
tree happened while the newest COMPATIBILITY row still named rc.1 and was red solely on the
release-state assertion that the row must name the version being released; that pass is recorded
honestly in the newest row as history and is not the final count. After the row was renamed to
v3.0.0-rc.2, the plain-green rerun on the final tree after all product, test and release-notes edits
passed every batch with runner summary `outcome:"green"`, no failed batch or file, no stalled
batch, no individual file rerun and no load-only flake; its exact totals are recorded in the newest
row, and its raw log was captured byte-for-byte to an outside-tree file for the structured facts. The timed real mount smoke
`node scripts/mount-smoke.mjs --keep` ran on the final release-preparation working tree before this
evidence wording and the commit; its exact output, duration and host-reported preset shell
composition are recorded in the newest row, and its kept temporary workspace was removed after
inspection. The dev-only `node scripts/release-evidence.mjs --check --facts <outside-tree file>`
verifies the newest row and this block against the structured facts derived from that green
summary, raw shard log, raw property log and the tree; the facts JSON stays outside the tracked
tree and is not committed. Other release-preparation checks passed: `npm run support:check`
(package engines/lock, mount host pin, live CI matrix and newest row agree), `npm run docs:check`
(`scripts/check-docs.mjs`, including the always-on placeholder, shell-command and guarded-constant
checks), every `npm run docs:check:generated*` check, `npm run pack:check`,
`npm run surface:check`, `npm run deny:check`, `npm run architecture:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run docs:check:components`, `npm run blockers:check`,
`npm run shape:audit`, `npm run domain:check`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run types:check` (including `tsc --noEmit`), and
`npm run release:prepublish` (release-check prepublish, support:check, docs:check, every
generated-reference check and pack:check) verified on the clean committed tree — the release-check
prepublish mode refuses a dirty worktree, so its component gates were also run directly on the
measured working tree before the commit. No gate, test or check was weakened and no generated
reference was hand-edited; the events reference was regenerated with its official generator so its
method-count prose names 3.0.0-rc.2 (the Chinese mirror was updated to match). Known
environment-only skips are the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs` on Windows
and the optional live GitHub smoke in `tests/forge-github-adapter.test.mjs`, which is skipped
cleanly whenever `TOWER_FORGE_LIVE` is not exactly `1` or `GITHUB_TOKEN` is missing; when those
enable it, `TOWER_FORGE_LIVE_REPO=owner/repo` is required and asserted, and its default offline
coverage uses fake fetch, fake `gh` and a local bare remote. The real mount smoke is a packed-bundle
host boot with no model call or browser; a live-model reviewer round, a connected-UI
`tower-plan-review` dialog smoke, live GitHub branch-protection/checks/push-auth combinations and a
locally live POSIX `bash` host smoke were not exercised here and remain release-environment
verification, not claimed. No CI result is claimed.

### 3.0.0-rc.1 release evidence (2026-12-22)

3.0.0-rc.1 is the feature-complete **pre-release candidate** of 3.0.0 (release channel `next`, never
`latest`; not stable 3.0.0), prepared on the `release/3.0.0-rc.1` line. Per ADR 0024 it contains all
ten 3.0 implementation issues — #274, #275, #276, #277, #357, #358, #359, #263, #266 and #267 — and
follows the 72-hour soak policy for the final candidate before stable 3.0.0. Publication, tagging,
CI and the GitHub Release are lead-owned steps after this preparation commit; this block makes no CI
claim. State schema stays **v5**: all 3.0 state additions are optional additive fields/ledger rows
(`plan`, `scheduler`, `events`/`eventSeq`, `authorization`, roster `expectedCommonDir` and
`modelAssignment`, mission `latestAssignment`/`landing`/`pr`/`landingOrigin`, root
`forgeIntent`/`forgeSeq`) and legacy state loads as plan revision 0 / idle with no migration command.

**Final 3.0.0-rc.1 contract surface.** Registered tools are **3** in the build surface and **2**
mounted by default: the sole orchestration entry `tower_script` for all five roles, direct
tower-only `tower_mode`, and optional direct tower-only `tower_reload` registered only while
`tower-hmr` is on. All legacy `tower_*` tools (including `tower_wait`) are removed with no aliases.
`tower_script` exposes **64** strict camelCase methods in **15** namespaces (role method counts:
tower 64, worker 27, reviewer 25, survey 24, survey-sandbox 24), of which exactly four default async
(`verify.run`, `test.run`, `mission.complete`, `mission.merge`) and four are synchronous human gates
(`repo.init` when `autoGitInit` needs authorization, `mission.accept`, `mission.revisePlan`,
`rule.set`). Config is **78 keys in 24 sections** (including the legacy top-level `section` and
`allowAgentControl` aliases), visible components are **12**, process-local events are **28** (five
stable mission domain events, two stable plan domain events and 21 deprecated tool-shaped aliases),
durable automatic events are **16 typed names from 9 sources** (job, subagent, review, mission,
agent, human, planReview, scheduler, forge), stable tool error codes are **60** and blocker/failure
codes are **48** (32 gate, 14 merge, 3 rebase). The Host pin is DSH `0.3.0-rc.4` on Node.js `>=24.9`;
the hard code floor is DSH `0.3.0-rc.2+` with `ctx.ptcRuntime` (missing/unsupported fails startup
with `host-unsupported` and doctor's `ptc-runtime` row, no old-tool fallback).

**M319–M321 (#274, #275, #277): strict cwd identity, human-authorized autoGitInit, no repoRoot.**
A main session uses repository-scoped methods only when its canonical cwd is the main checkout root
owning `<git-common-dir>/dsh-tower/state.json`; subdirectories, linked worktrees used as the main
session, foreign repositories, broken `.git`, and mismatched state/workspace-lock bindings are
`repo-invalid` with canonical paths, zero writes. Spawned children remain allowed in mission
worktrees resolving to the recorded `expectedCommonDir`. `init.autoGitInit` is the policy switch;
initialization of a non-Git cwd requires a plain human `initialize` answer through `userQuestions`
before locks or `git init` (one empty initial commit, `dsh-tower <dsh-tower@localhost>` identity
fallback when unset), records a mode-`0600` pending marker
`<git-common-dir>/dsh-tower/init-authorization.json`, folds the authorization into optional
`state.authorization`, and fails closed `approval-declined`/`approval-unavailable` with zero side
effects; an unborn HEAD or broken `.git` is refused before prompting. `repoRoot` is refused on every
tool and method as `invalid-argument` with a migration message, even when equal to cwd or
`undefined`; it remains only as stored `state.repoRoot` and `tower/*` payload. Doctor adds read-only
`workspace-identity`; feature tests include `tests/workspace-identity.test.mjs`,
`tests/init-authorization.test.mjs`, `tests/repo-root-removal.test.mjs`.

**M322 (#357): automatic events replace waits.** `tower_wait` and the `minWaitMs`/`wait`/`waitMs`
wait surfaces are removed and refused; there is no sleep/poll/watch/subscribe primitive and state
rejects `watches`/`watchSeq`. The finite durable catalog writes one `state.events` row plus exactly
one inbox notice in the same state commit as its business transition, deduplicated by source key,
and makes at most one best-effort wake after unlock (`followup` idle, `steer` busy; absent/cold
notice-only, no retry loop, failed wake never rolls back state). `inbox.list` is pure, `inbox.ack`
acknowledges explicitly, unread direct mail still blocks completion, and `human.answer` covers real
approved/declined artifact acceptance, takeover and `autoGitInit` paths. Internal `event.list`
exists as a bounded service/descriptor but is intentionally not exposed among the 64 `tower_script`
methods in this candidate; the generated events reference now states that explicitly. Evidence:
`tests/automatic-events.test.mjs` and related job/inbox suites.

**M323 (#358, #278): `tower_script` facade and hard Host floor.** The isolated `node:vm` PTC
provider runs top-level-await scripts against role-generated async `tower.*` bindings with budgets
of 64 `tower.*` calls per script, default 60 s / maximum 120 s, 12,000 characters / 500 lines output
and code limits, string/Wasm code generation disabled, no dynamic import loader, and no Node APIs,
`process`, `require`, `fetch` or filesystem. One ACL matrix drives enforcement, generated role
bindings and `docs/reference/tower-script.generated.md`; invalid old aliases/`op`/`ids`/snake_case
and `repoRoot` fail whole-script before dispatch, business refusals return `{ok:false,...}`, reads
return structured objects, and accepted async jobs settle outside the returned script. `spawn.rule`
(`enabled`/`text`/`requireApproval`) and `spawn.agentCanEditRule` (default false) gate text-only
human-approved `rule.set`; rule text is injected literally into bounded runtime context. Evidence:
`tests/facade-contract.test.mjs`, `tests/facade.test.mjs`,
`tests/r417-facade-jobs.test.mjs`, `tests/r417-facade-regressions.test.mjs`,
`tests/forge-facade.test.mjs`, `tests/tool-repo.test.mjs` and the generated reference check.

**M324 (#359, ADR 0027): model pool, defaults, per-spawn override and bounded direct fallback.**
Profile `spawn.models` defines named routes; `spawn.defaults.{worker,reviewer,survey}` select an
alias or reserved `inherit`; `spawn.followMain` (default false) only governs advertising `inherit`.
The removed `spawn.workerModel`/`reviewerModel`/`surveyModel` keys fail load/save/spawn with
`config-unknown-key` and a migration note; a repository config may select only `spawn.defaults`,
while `spawn.models`/`followMain`/`rule`/`agentCanEditRule` are profile-owned (`config-invalid` in a
repository file). Only `tower.agent.spawn` and `tower.agent.takeover` accept `spawnModel`; fallback
is direct, deduplicated, at most four candidates including the primary and never recursive, advances
only on spawn-time model/route/pre-start failures, never switches a started child, and typed
non-route Host failures preserve their own code. Live Host `subagentModelSelection.allowedRoutes()`
is enforced at load/save/doctor/spawn; invalid enabled selection fails closed
`model-selection-invalid`. Every spawn records sanitized attempts and effective route in roster
`modelAssignment`, mission `latestAssignment` and activity; stable codes are `model-alias-unknown`,
`model-route-not-allowed`, `model-route-unavailable`, `model-fallback-exhausted` and
`model-selection-invalid`; doctor adds read-only `model-routing`. Evidence:
`tests/model-routing.test.mjs`, `tests/model-routing-doctor.test.mjs`,
`tests/model-routing-facade.test.mjs`, `tests/facade.test.mjs`.

**M325 (#276): merged Web UI and `ui.enabled`.** The separate `dsh-tower-ui` package identity,
version, `ui-bundle` bundle row and package-level locale are retired; the root `client.js` is the
only Client entry and carries the merged `dsh.client` externals/injections with ten internal
package-local `client.*.js` chunks under root module id `dsh-tower`. Profile-only strict boolean
`ui.enabled` (default true, new `ui` section) registers no rendered Tower UI surfaces or UI
dictionary entries when false while settings form, validation and all Host paths keep working;
non-booleans and repository `ui` fail `config-invalid`. Doctor's read-only `legacy-ui-bundle` warns
for a still-registered old package/row for one minor window (3.0.x, remove before 3.1.0), with
duplicate root registration suppressed meanwhile; Tower never edits the profile. Evidence:
`tests/ui-bundle.test.mjs`, `tests/dsh-go-native.test.mjs` and generated component reference.

**M326 (#263, #267, ADR 0018/0021): autonomous scheduler and plan auto-review.** `scheduler.enabled`
defaults true; tick advancement is event-driven with a bounded Host-internal fallback timer, scoped
by `spawn.maxLiveWorkers`, deterministic topology, priority, starvation protection and 64 queue cap,
never bypassing review/acceptance/blockers/tests/base gates and never auto-tearing down.
`scheduler.autoMerge` defaults false (opt-in reuses the same gated merge); crash/liveness
reconciliation, durable reviewer holds, digest/revision CAS, atomic hot edits and claim-time
revalidation prevent silent respawn and stale side effects; the process-local action gate is
explicitly only pre-claim atomic. Seven tower-facing methods were added to `tower_script`
(`mission.planDag`, `mission.schedulerStatus`, `mission.hotEdit`, `mission.pauseScheduler`,
`mission.resumeScheduler`, `mission.requestPlanReview`, human-gated `mission.revisePlan`); the
engine calls internal services directly. `plan.autoReview.enabled` defaults false; when enabled it
requires the built-in read-only `tower-reviewer` preset and an explicit distinct `spawn.models`
alias, verifies the actual child route, binds pass to revision and digest, fails closed to
`needs-human` on errors/timeouts/malformed/non-independent/drifted results, and lets the Host
runtime open one detached `tower-plan-review` question without auto-looping. Evidence:
`tests/plan-scheduler.test.mjs`, `tests/plan-review.test.mjs`, `tests/plan-facade.test.mjs`,
`tests/plan-r424-*.test.mjs`, `tests/property/plan-scheduler.prop.mjs`.

**M327 (#266, ADR 0020): Tower-owned forge and first-class PR landing.** Defaults stay branch-only
(`forge.provider:"none"`, `landing.default:"branch"`, `landing.mergeMethod:"merge"`,
`forge.remote:"origin"`); legacy missions without `landing` read as branch and state stays v5. Four
additive config keys in `forge`/`landing` sections have no token/credential key (`forge.token`,
`landing.tokens` rejected as `config-unknown-key`). The dependency-free GitHub adapter resolves
`GITHUB_TOKEN` per call through optional Host `ctx.get('credentials').resolve`, then Host process
environment, then the `gh` CLI's own auth; a throwing `resolve` fails closed `unauthenticated`.
`mission.plan`/`mission.update` accept optional `landing:"branch"|"pr"` (tower-only edits only in
planned/paused/blocked and before PR identity/intent); pure-forge planning refusals throw
`forge-unavailable` with zero writes and no branch fallback; PR-mode build missions always require
a clean Tower review bound to PR head even under `optional` review, artifacts keep head-bound human
acceptance. `landing.status` (pure read, all roles), `landing.open`, `landing.sync` and
`landing.land` (tower-only synchronous actions) are in the 64-method facade; PR-mode
`mission.merge` stays in the existing durable merge job. Intents reconcile before provider calls,
`landing.open` pushes only absent branches or safely fast-forwards an open PR tip with non-force
push and missing/moved refs fail closed as retryable `stale-head`; merge intent is a revision CAS
(`stale-base` on mismatch) and guards accepted and provider head SHAs; external merges reconcile
`pr-external`, closed-unmerged PRs record `pr-closed` without fabricating merged; four explicit
`forge` automatic events notify once. Doctor adds `forge` facts only when active. Evidence:
`tests/forge-domain.test.mjs`, `tests/forge-github-adapter.test.mjs`, `tests/forge-landing-e2e.test.mjs`,
`tests/forge-facade.test.mjs`, `tests/forge-public-tools.test.mjs`.

**Release-preparation checks and measured evidence.** The newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md) records the measured totals for this candidate; they are
deliberately not restated here as run-local counts. They were produced by
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` over every
`tests/*.test.mjs` file (bounded sequential batches; deviations are recorded honestly in that row)
and `node --test tests/property/*.prop.mjs` (same as `npm run test:property`) over every
`tests/property/*.prop.mjs` file, both run on the release tree committed as
`6bf6d04d4bbea12ed4414347d018b18a6f49e7f8`. Later docs-only amends beginning with
`441dc9278f85dec775945d889425127f214896ae` and the final evidence-wording amend changed only
Markdown documentation/test-evidence prose; they were verified with docs, surface, generated-events,
support, structured-evidence and pack checks, and the full offline suite was not rerun on them. The
timed worker mount smoke was run on the final release-preparation working tree before the later
docs/evidence wording and test-only regex alignments and before commit; its measured result and the
lead's independent real mount smoke on the docs-only amended commit
`441dc9278f85dec775945d889425127f214896ae` are recorded precisely in the newest COMPATIBILITY row.
Other release-preparation checks: `npm run release:prepublish` (release-check prepublish,
support:check, `scripts/check-docs.mjs` inside `npm run docs:check` including placeholder and
shell/doc guards, every generated-reference check
and pack:check), `npm run surface:check`, `npm run architecture:check`, `npm run deny:check`,
`npm run workflow:check`, `npm run docs:check:philosophy`, `npm run docs:check:components`,
`npm run blockers:check`, `npm run shape:audit`, `npm run domain:check`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run types:check` (including `tsc --noEmit`), the dev-only
`node scripts/release-evidence.mjs --check --facts <outside-tree file>` against structured facts,
and the real mount smoke `node scripts/mount-smoke.mjs` on the pinned `@deepseek-ai/dsh@0.3.0-rc.4`
host. The property config-resolution surface table was reconciled to all 25 top-level resolution
surfaces (24 sections plus legacy `section`, with `allowAgentControl` folded into `mode`) without
weakening any property, and release-prep test-only assertions were aligned with SemVer pre-release
versions: the docs-truth newest-evidence-block finder now accepts the same optional pre-release
suffix as production `EVIDENCE_BLOCK` (so this rc block is the live guarded block instead of the
older stable heading), and the release-evidence/support-manifest tag assertions accept an optional
pre-release suffix consistent with `scripts/release-check.mjs`. No product behavior changed. Known
environment-only skip is the POSIX-only `TMPDIR` guard in
`tests/live-harness.test.mjs` on Windows. The optional live GitHub smoke is also skipped cleanly
whenever `TOWER_FORGE_LIVE` is not exactly `1` or `GITHUB_TOKEN` is missing; when those enable it,
`TOWER_FORGE_LIVE_REPO=owner/repo` is required. The real mount smoke is a packed-bundle host boot (no
model call or browser); a live-model reviewer round, a connected-UI `tower-plan-review` dialog
smoke, and live GitHub branch-protection/checks/push-auth combinations were not exercised on the
network and remain release-environment verification, not claimed here. No CI result is claimed.

### 2.16.0 release evidence (2026-12-20)

2.16.0 is the final planned 2.x minor release preparation wave (#365, #366, #367, #355 and #368),
delivered by M312 through M316. `state.json` stays schema v5 and no existing state field changes:
no state field, config key, config section, tool, visible component, process-local event or tool
error code is added. Registered tools stay at 23 (18 mounted by default), the config surface stays
at 67 keys in 19 sections, visible components stay at 13, process-local events stay at 26, blocker
codes stay at 40 and tool error codes stay at 47; the pinned supported host is DSH
`0.3.0-rc.4` (Node.js `>=24.9`), and the private Web Client bundle `dsh-tower-ui` stays at 0.3.0
with the same ten chunks. The 3.0 prerequisite ADRs 0025–0027 synced from main are documentation
only; no 3.0 feature is claimed or shipped here.

**M312 (#365): read-only inference health on the roster.** `tower_inspect({view:"roster"})` rows
and the non-compact single-agent roster reply add optional read-time `health`
(`working`/`retrying`/`idle`/`unknown`), `modelRetries` (the highest valid `retry` across the
current step's Host `llmRetry` projection entries, or zero for a readable empty/all-zero record;
zeros when a live idle agent's projection is unavailable or unreadable) and `healthReason` (a
bounded fixed token only when `health` is `unknown`). The probe is one
synchronous, bounded read per selected row from `ctx.get('agents').get(agentId)` and
`ctx.get('sessionProjections').stateOf(agent.session, 'llmRetry')`; it never reads catalogs,
transcripts, session logs, base64 or events, starts no timer, polling loop or helper process, and
never throws into the view. A live agent's `status` is authoritative: live idle stays `idle` even
with a residual or unreadable projection; `running` with a positive recorded retry is `retrying`
(not proof of current backoff or sleep), running with an empty/all-zero record is `working`, and a
running agent's unavailable, throwing or malformed projection yields `unknown`. A missing or
hostile `agents` registry, a non-live handle or an undecidable status also yields `unknown` with a
fixed reason token and no `modelRetries`, never a guess or Host error text. `modelRetries` is
present whenever `health` is known. Fields are recomputed per read and never
persisted; no config key, schema field, tool argument, state write or activity row is added.
`stalled` and `progress` keep the #309 worktree rules independently, the `compact:true` identity
shape and the `status` view are unchanged, and `agent`/`tail` narrow the probed rows first. The
feature-specific file is `tests/model-health.test.mjs`; `tests/types-surface.test.mjs` pins the
additive type surface.

**M313 (#366): structured release evidence and the always-on placeholder guard.** The dev-only
`scripts/release-evidence.mjs` and its `scripts/lib/release-evidence.mjs` /
`scripts/lib/release-evidence-measure.mjs` core are excluded from the npm tarball and add no
runtime command, tool or config. `--emit` derives a temporary facts JSON from the real
`scripts/test-shards.mjs --summary` output, raw offline/property Node summary logs and the tree
(live `tests/*.test.mjs` set, `tests/property/*.prop.mjs` count, `scripts/pack-manifest.txt` count
and `scripts/support.json` pin); it refuses a non-plain-green summary, failed batches,
cancelled/todo cases, arithmetic drift or a plan that disagrees with the live files, and never
invents a duration. `--render` prints the canonical measured clause for the newest
`COMPATIBILITY.md` row. `--check` verifies the facts against the tree and the newest row
fail-closed on every structured category (tests totals and file count, shard batch plan,
property counts, pack count, tag, host, Node floor and verified date), checks the newest
`tests/README.md` evidence block only for numeric claims it actually states
(optional-by-presence), and requires recorded mount text verbatim. The same structured check is
the release-prep companion to `npm run release:prepublish`; the facts JSON stays outside the
tree and is never committed. `scripts/check-docs.mjs` inside `npm run docs:check` always rejects
provisional uppercase markers and uppercase at-sign template tokens in live release context — the newest
`COMPATIBILITY.md` row, the live `CHANGELOG.md` sections, the newest evidence block and the
release guides — naming file, line and token, while frozen history and qualifying code examples
are ignored. The feature-specific files are `tests/release-evidence.test.mjs` and
`tests/release-evidence-strict.test.mjs`; `tests/docs-truth.test.mjs` covers the live docs gate.

**M314 (#367): guarded numeric constants in accepted ADRs and reference docs.** Prose that quotes
a number owned by an exported constant wraps it in paired inline markers such as
`<!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const -->`, placed after prose on the same
line because a marker-led line would start an HTML block. `npm run docs:check` imports the owning
module from the tree being checked and compares the claimed number with the live export, naming
file, line, constant, module, expected and actual on drift; unknown, malformed, non-numeric,
marker-led or unclosed markers fail closed, inline/fenced examples are ignored, and the registry
in `scripts/lib/doc-constants.mjs` maps guarded names to modules without storing values. The
correction in ADR 0023 changes the documented DSH Go overview mission-row limit from 50 to the
exported 20 (`DSH_GO_MAX_MISSIONS`, `DSH_GO_SNAPSHOT_LIMIT`); the refresh interval, strip width,
overview node/depth view budgets, ADR 0019 checkpoint bounds and bounded context summary length
are guarded as well. The convention is documented in `CONTRIBUTING.md` and
`docs/reference/testing.md`, and `tests/docs-truth.test.mjs` proves tampering fails.

**M315 (#355): PowerShell-safe direct-node docs and guard.** Current instructions show direct
`node scripts/...` invocations for flagged scripts (for example
`node scripts/test-shards.mjs -- --test-concurrency=1`, `node scripts/bench-tools.mjs ...` and
`node scripts/perf-gate.mjs ...`), because on Windows PowerShell the npm-run form with flags after
the separator drops the separator and npm consumes them as its own config; direct node works in
PowerShell, cmd and bash. `scripts/lib/doc-shell.mjs` inside `npm run docs:check` scans the docs
tree outside ADRs and frozen release history, both READMEs, `CONTRIBUTING.md` and
`tests/README.md`, rejecting unqualified npm-run flag examples including line-wrapped ones and
reporting the starting line; only blocks that name PowerShell and give the direct-node alternative
(literal trap or explicitly bash/CI-only notes) pass. F202: the `host/doctor-perf.js` runtime
advice now prints the direct-node form, pinned by `tests/doctor-perf.test.mjs`.
`tests/docs-truth.test.mjs` covers the guard with tamper and wrap fixtures.

**M316 (#368): compact supervision reads.** `tower_inspect({view:"doctor", compact:true})` now
returns the bounded summary `{ok, total, counts, checks}`: `total` is the full check-row count,
`counts` reports every status (`pass`/`warn`/`fail`/`skip` always present plus any other observed
status, summing to `total`), and `checks` keeps only non-passing rows with their full original
`id`, `status`, `detail`, `action` and copy; passing rows are omitted and counted in
`counts.pass`, and a missing or malformed report degrades to zero rows without throwing.
`checks:true` alone keeps every row without diagnostics, compact wins when both are given, and
the default full doctor report is unchanged. `tower_finding({op:"list", compact:true})` projects
list rows to the identity/locator/status whitelist (`id`, `title`, `type`, `severity`, `status`,
`missionId`/`location` when present, `fixCommit`, `resolvedBy`, and `fixedAt` when fixed),
omitting prose (`summary`, `details`, `suggested_fix`, `notes`) and bookkeeping metadata while
retaining `counts`, `total`, `filtered`, `action` and the filters and marking `compact:true`;
`full:true` is the explicit default full-row form, the contradictory pair is refused with
`invalid-argument`, and the default list, single-`id` full read, filters and `limit` stay
unchanged. The read-model helper lives in `domain/read/doctor.js`; the feature-specific file is
`tests/compact-reads.test.mjs`. `COMPATIBILITY.md` carries a dated history marker above the frozen
v2.14.0 row whose quoted surface figures reflect its release time.

The checks this block records are the ones the tree can prove, named by pattern rather than by
the run's own figures: every `tests/*.test.mjs` file for the offline suite through
`node scripts/test-shards.mjs --summary <outside-tree file> -- --test-concurrency=1` (the newest
COMPATIBILITY row records measured totals and any load-only rerun), every
`tests/property/*.prop.mjs` file for the property tier through `node --test tests/property/*.prop.mjs`,
and `npm run release:prepublish` (which includes `node scripts/release-check.mjs --mode prepublish`,
`scripts/check-docs.mjs` / `npm run docs:check`, every generated-reference check,
`npm run support:check` and `npm run pack:check`), plus `npm run surface:check`,
`npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run docs:check:components`, `npm run blockers:check`,
`npm run types:coverage`, `npm run types:strict:check`, `npm run types:check`,
`npx --no-install tsc --noEmit`, `npm run shape:audit`, `npm run domain:check`, the structured
`node scripts/release-evidence.mjs --check --facts <outside-tree facts file>` and the real mount
smoke on `@deepseek-ai/dsh@0.3.0-rc.4`. The known environment-only skip remains the POSIX-only
`TMPDIR` guard in `tests/live-harness.test.mjs`. Measured totals for this release are in the
newest row of [COMPATIBILITY.md](../COMPATIBILITY.md); they are deliberately not restated here.
The release-evidence tooling is developer-only and not shipped; installed users need no state,
config or UI migration and only a normal restart or reinstall plus an open-page refresh.

**Support-pin correction before publication (M318, #329).** The single published support pin moved
from DSH `0.3.0-rc.2` to `0.3.0-rc.4` (Node.js `>=24.9`) while the package version stayed 2.16.0;
the offline-suite, property-tier and static-gate facts above remain the measured ones. The real
mount smoke was re-run on `@deepseek-ai/dsh@0.3.0-rc.4`: the first `node scripts/mount-smoke.mjs`
attempt timed out while installing the host and packed nothing, and the single plain retry passed,
loading the full tower surface recorded verbatim with its durations in the newest COMPATIBILITY row.

### 2.15.0 release evidence (2026-12-19)

2.15.0 is the read-only DSH Go native adaptation release implementing the accepted ADR 0023
(#360), delivered by M309 (native `dshGo` manifest, optional `ctx.dshGo` bridge and overview
surfaces) and M310 (native `dsh-go/view` tool cards). `state.json` stays schema v5 and no existing
field changes: no state field, config key, tool, component, event or error code is added.
Registered tools stay at 23 (18 mounted by default), the config surface stays at 67 keys in 19
sections, visible components stay at 13, process-local events stay at 26, blocker codes stay at 40
and error codes stay at 47; the pinned supported host remains DSH `0.3.0-rc.2` (Node.js `>=24.9`).
The private Web Client bundle `dsh-tower-ui` stays at 0.3.0 with the same ten chunks, and no tool
output schema, Web renderer or UI bundle logic changes.

**M309 (#360, ADR 0023): read-only `dshGo` manifest, optional bridge and overview surfaces.**
`package.json.dshGo` (protocol v1, `minApp: "2.1.0"`, bilingual zh/en) declares one composer
action `tower-open` with a static `open` effect to `panel:tower-overview` (the App executes it
locally; no Tower command or handler runs), one composer strip `tower-strip` (one line of at most
24 Unicode code points reporting on/off/unavailable with mission counts when on, opening the
overview) and one read-only `tower-overview` panel placed in `session.tab` and `chat.panel`
(localized headline, mission / in-progress task / executing / done metrics, and at most 20 recent
mission rows clipped by code points). Chinese is chosen only when the App locale starts with `zh`;
every other locale falls back deterministically to English. The manifest declares no `wants`,
`assets` or extra capabilities, ships no static view file, HTML, CSS or client script, and leaves
the existing `dsh` Web declaration unchanged. The optional Host bridge registers only from
`ctx.inject(['dshGo'], ...)`; `dshGo` is never a top-level injection, so DSH Web and bridge-less
hosts load and register exactly as before. Data comes only from the existing bounded `towerUi`
service/projection resolved lazily at read time and called as `snapshot({sessionId, limit: 20},
signal)` with the subscription's own `scope.sessionId`; there is no second state reader, no
conversation-history read and no write to `state.json`, activity, locks, roster or mode. The first
read starts at subscription, refreshes run at a fixed two-second interval without overlapping an
in-flight read and emit only when the complete serialized payload changed; cancellation or plugin
disposal clears the timer, aborts through `AbortSignal` and discards late results. A missing
`towerUi`, a rejected read or a malformed snapshot degrades to the explicit unavailable model and
never throws through the bridge. Budgets are 32 KiB for the panel data model, 32 KiB / 120
components / depth 8 for the static v1 view and 24 code points for the strip; no config key,
state field, event or component is introduced. The feature-specific files are
`tests/dsh-go-native.test.mjs` (manifest/schema and pure builders),
`tests/dsh-go-native-feed.test.mjs` (injected scheduler and fake `towerUi` source) and
`tests/dsh-go-native-bridge.test.mjs` (fake bridge lifecycle, absence of top-level injection,
read-only boundary), plus the updated `tests/types-surface.test.mjs`; the published protocol and
docs are the compatibility oracle.

**M310 (#360, ADR 0023): native `dsh-go/view` tool cards.** Eleven selected tools —
`tower_mode`, `tower_init`, `tower_inspect`, `tower_plan`, `tower_spawn`, `tower_mission`,
`tower_review`, `tower_verify`, `tower_test`, `tower_complete` and `tower_merge` (ADR 0025 removed the former wait tool and its card) —
attach optional read-only card metadata `{"dsh-go/view": <view>}` through
`output.presentationMeta(args, value)`; the direct `tower_mode` definition is decorated as well.
Cards are pure, deterministic, bounded summaries of the already-returned result (at most 8 KiB /
8192 UTF-8 bytes of view JSON, 40 component nodes, 6 component levels, read-only v1 components
only: a root `stack` with a short title, a metric `row` and at most one small `keyValue` or `list`
detail block, with no actions, inputs, data bindings, HTML, CSS or client code). They never read
files, environment, Tower state or logs, never mutate arguments or results, and never include
instructions, raw output, git patches, prose findings, report bodies, absolute paths, tokens or
secrets. `presentationMeta` has no locale parameter, so card titles and labels are
language-neutral field keys, IDs, booleans, numbers and short technical literals; prose
localization stays in the manifest, strip and panel. Unknown, malformed, circular, BigInt, Proxy,
throwing or oversized shapes produce no view so the App falls back to its generic tool row, and a
builder failure never reaches the tool call. Card metadata is independent of `ctx.dshGo` and has
no manifest slot; DSH Web ignores it and keeps its existing renderer, tool output schemas and
renderers are preserved, and every other Tower tool keeps the native generic row.
`tests/dsh-go-cards.test.mjs` covers deterministic fixtures for all eleven selected tools, leak
and bound cases, tampered/oversized/throwing inputs and real `apply()` plus capability
registration proving the historical eleven decorated tools were each decorated once (2.x card contract; 3.0 live tools are tower_script, tower_mode and optional tower_reload).

**Documentation and verification boundary.** ADR 0023 is accepted and the bilingual pages
`docs/reference/dsh-go.md` / `docs/zh/reference/dsh-go.md` document the manifest contributions,
rendering, tool cards, data source/scope/refresh/budgets and the deliberate omissions, and are
indexed from the READMEs, docs indexes and architecture overview. The adaptation is read-only:
native settings, write controls and mode switches, denied-tool rows, transient overlays or
toasts, turn notes, message/session actions and composer tools are not ported; Host tools/config
and the DSH Web UI stay authoritative. Acceptance for this release is the published
protocol/schema validation plus deterministic builder, fake-feed and fake-bridge tests, the real
DSH desktop mount smoke on pinned `@deepseek-ai/dsh@0.3.0-rc.2` and the offline suites. **Live
DSH Go 2.1.0 rendering and interaction verification is pending and not claimed**: no local DSH Go
2.1.0 runtime was available, and neither the DSH desktop smoke nor the offline suites are DSH Go
evidence. Native cards are likewise covered by fixtures and the shared v1 view validator, not
observed in a live DSH Go host.

The checks this block records are the ones the tree can prove, named by pattern rather than by
the run's own figures: every `tests/*.test.mjs` file for the offline suite through
`scripts/test-shards.mjs` (the newest COMPATIBILITY row records measured totals and any
load-only rerun), every `tests/property/*.prop.mjs` file for the property tier, and
`npm run release:prepublish` (which includes `scripts/check-docs.mjs` / `npm run docs:check`,
every generated-reference check, `npm run support:check` and `npm run pack:check`), plus
`npm run surface:check`, `npm run architecture:check`, `npm run deny:check`, `npm run
workflow:check`, `npm run docs:check:philosophy`, `npm run docs:check:components`,
`npm run blockers:check`, `npm run types:coverage`, `npm run types:strict:check`, `npm run
types:check`, `npm run shape:audit`, `npm run domain:check` and the real mount smoke on
`@deepseek-ai/dsh@0.3.0-rc.2`. The known environment-only skip remains the POSIX-only `TMPDIR`
guard in `tests/live-harness.test.mjs`. Measured totals for this release are in the newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md); they are deliberately not restated here.

### 2.14.0 release evidence (2026-12-19)

2.14.0 is the context-handoff, read-only session-projection and native-panel UI release implementing
the accepted ADR 0019 (#264) and ADR 0022 (#269); it does not include #357. `state.json` stays
schema v5 and no existing field changes: the new fields are optional additive state —
per-mission `checkpoints`/`checkpointSeq` (build and artifact missions only), attempt `requestId`,
`environment`, `context`, `summarySource`, `summaryChars`, `resumeOf`, `priorCause`,
`priorResumable`, `startTip` and `lastTip`, the roster provenance/previous-outcome fields, and the
root `attemptTokens` durable token index — so a legacy document loads as-is with no migration.

**#264 Phase 1 (ADR 0019): worker context, checkpoints and idempotent attempts.** `tower_spawn`
accepts optional `context:"worker:<name>"`, `environment:"auto"|"reuse"|"recreate"` and
`attemptId`; omitting them keeps the default `fresh` cold start unchanged. `worker:<name>` accepts
only a stopped Tower-owned worker row of the same mission on a branch-worktree, build-shaped
mission; reviewers, surveys, other roles/shapes, running/reserved rows, retired/superseded rows and
unknown targets are refused before any write, and a retired row's old child is never woken.
`environment` is valid only with worker context and is refused with `fresh`/`tower` or takeover.
`auto` resumes in place only when the reuse predicate proves the recorded checkout (real registered
worktree directory, common git dir, ownership/realpath, attached recorded branch, matching roster
cwd/branch, authoritative stopped observation, no earlier open attempt, HEAD a full commit
descended from the prior attempt's recorded tip; dirty/untracked work allowed and preserved) and
sends exactly one guarded `sendMessage` through the existing message-driven host path: same row and
`agentId`, new attempt/turn/generation, prior outcome preserved as `previousOutcome`, returning on
delivery (`resumed:true`) without waiting for the child; later settlement arrives as an automatic event (ADR 0025). Undelivered sends leave the row
`failed`, never active, with the new attempt closed and classified `resumable`/remedy. An invalid,
missing, stale, foreign or unverifiable environment never wakes the old child: `auto` and
`recreate` retire the old row and start a fresh worker on a new branch/worktree (`-r2`, `-r3`, …)
at the newest valid checkpoint whose tip is a full commit ancestor of the prior attempt's recorded
tip, with a bounded checkpoint briefing (no transcript copy, uncommitted changes not carried);
no valid checkpoint refuses `no-valid-checkpoint` with a remedy and never silently falls back to
fresh, and explicit `reuse` refuses an invalid environment with no fallback. Checkpoints
(`ckpt-<missionId>-<seq>`, never reused) are recorded explicitly by the tower-only single-mission
`tower_mission({id, checkpoint:{note?}})` and automatically on `task_done` in the same revision as
the task edit (or an honest `checkpoint skipped after task_done` activity line when no branch tip
exists). A mission keeps at most 24 entries / 32,768 UTF-8 bytes (oldest pruned first); a task
snapshot keeps at most 40 tasks with text clipped to 160 characters and a note of at most 500
characters. Provenance names the mission's worker attempt/roster row (never a reviewer attempt);
`lastTip` advances by compare-and-swap under the state lock only when the checkpoint tip descends
from the recorded tip, so a late older capture is appended without rewinding and valid-candidate
selection prefers the most advanced valid ancestor tip. Surveys carry no checkpoints.
`tower_inspect` shows bounded checkpoints in single-mission status detail only, plus the new
attempt and agent provenance fields. `attemptId` (1–120 characters from `[A-Za-z0-9._:-]`,
starting alphanumeric) is stored as the attempt's `requestId`; the first durable attempt write
consumes it atomically under the state lock, one token starts at most one worker across missions,
and a retry is refused deterministically as `duplicate-attempt-token` with no second activation or
send; pre-write refusals consume nothing. The token is mirrored into the never-pruned additive
`state.attemptTokens` index, so it stays refused after its owning attempt row is pruned from the
500-record `state.attempts` ledger.

**#264 Phase 2 (ADR 0019): bounded Tower-authored summary.** `context:"tower"` starts a new worker
from the existing `instructions` input as its one and only summary source: required, non-blank and
at most 8,000 Unicode code points; missing, blank or oversized summaries (and reviewer/survey
shapes, takeover or explicit `environment`) are refused with `invalid-argument` before any write.
It takes only the ordinary fresh cold-start path (one `startActivation` under the worker preset),
never `sendMessage`, resume, reuse or session-log read. The briefing adds one dedicated
"Tower-authored context summary" section labelled not an old transcript, rendered once and never
repeated as Extra tower instructions; decisions omitted from the summary do not arrive. Result,
roster, attempt, token index and activity record `context:"tower"`, `environment:"fresh"`,
`summarySource:"tower"` and `summaryChars`; the summary text is never persisted. The host-limit
evidence is static inspection of installed DSH `0.3.0-rc.4` (M302): stock managed APIs expose no
native fork/resume primitive, so Tower claims only message-driven warm resume of a named stopped
child and checkpoint-guided fresh recreation, never native transcript cloning or forking. Both
phases are covered by offline tests with real temporary Git repositories and fake host services;
no live installed-host recovery probe was run for this release's evidence.

**#269 (ADR 0022): read-only `towerUi` projection and Gateway Remote (M306).** The Host entry
provides the read-only Cordis service `towerUi` inside its apply effect; it is a projection, not a
tool, and registers no tool, prompt, event, config key, error code, state field or activity record.
The installed DSH `0.3.0-rc.4` Typert Gateway discovers the frozen `typertRemote` binding and the
frozen remote-methods descriptor for `snapshot` and `taskDetail`. Both declare a frozen `resources`
reader map whose reader deliberately returns an empty list; the Gateway treats that as invalid
resources and refuses non-owner peers with `remote-access/denied` reason `resource-invalid` before
any `remoteAccess` policy decision, while owner peers skip resource resolution and are allowed.
Clients call the owner-only `/api` channel with `towerUi/snapshot` (default `limit` 40, accepted
1–100; opaque session/repository-bound cursor; workspace-wide totals; stable mission order;
`cursorReset:true` when the revision changed) or `towerUi/taskDetail` (bounded scope/blockers at
most 20 entries each, at most 200 task rows, strings clipped to at most 500 Unicode code points;
only persisted fields, no fabricated evidence, checks, timestamps or blocker reasons). Mode-off or
unavailable sessions answer `active:false, available:false` with `reason:"mode-off"` or
`"session-unavailable"` without reading state. Missing state is an honest empty projection at
revision 0 and creates nothing; corrupt/torn reads fail explicitly and drop the cache entry. The
stat-grounded cache is a 16-file LRU of deep-frozen documents, and every response is a fresh
JSON-safe object with `null` for absent optional values. Calls are cancellation-aware and
`dispose()` clears the cache and cancels in-flight calls; a Host without `ctx.provide` skips the
service silently and a conflicting provision warns and is skipped without failing apply. The
published shapes are the `TowerUi*` declarations in `types/index.d.ts`.

**#269 (ADR 0022): Tower section in the native session panel and UI bundle 0.3.0 (M307).** The
separate private `dsh-tower-ui` bundle moves from 0.2.2 to 0.3.0 and adds one Tower section inside
the native 0.3.0 session-panel card through `conversation.session.panel.section` (`id:"tower"`,
`order:150`, locale `tower-ui`) and its keyed `.actions` entry; it never replaces, clones or forks
the native card. Its first bounded `towerUi/snapshot` probe decides visibility per session
(`active:false` makes both components return `null` and stops polling, preserving the pure native
panel). The native header owns the single global fold; mission and task rows are native
`DisclosureRow` controls with native `aria-expanded` and keyboard activation. The section only
reads `towerUi/snapshot` and `towerUi/taskDetail` over the lazily resolved Connection RPC; the new
chunk has no state or browser-storage write, fetch, WebSocket, tool call or extra DOM write.
Loading, empty, error (with retry, never raw host text), unavailable and stale (only retained live
data after a failed refresh, explicitly out of date) states are localized EN/ZH; no history-derived
snapshot is presented as live and the fallback is not implemented. Polling is single-flight
recursive 1,500 ms `setTimeout` with one `AbortController` per mounted lifecycle, paging uses
`nextCursor`/`cursorReset`, details load lazily on expansion and render only real projected fields,
and expansion state is memory-only by mission id and task index, surviving live updates for
surviving ids and resetting on refresh. The locale catalogue holds 211 EN/ZH key pairs. The bundle
has ten chunks including the new `ui-bundle/client.section.js`, with 3,073 measured logic lines
against the owner-approved 3,300 ceiling of ADR 0011's 2026-12-18 amendment; the 400-line
per-file cap (locale catalogue included), the 1,782-line floor and the locale data guards remain
unchanged, and no config key or flag gates the section (Tower mode on for the session does).
`#276` remains shelved and is not enabled. The UI, projection and section are covered by offline
fake-loader/fake-hooks/fake-timer/fake-Gateway tests. Separately, the release lead packed the
merge candidate `8bcbf3e`, loaded it into the installed Desktop DSH `0.3.0-rc.4` through HMR, and
in the real Web shell observed the native session panel's Tower section and expanded M307's row to
its localized detail and 12 completed tasks; collapse/keyboard, task-detail expansion, paging and
pixel-level visual acceptance were not exercised live.

<!-- tower-surface-history 2026-12-21: #275 human-authorized autoGitInit reworded tower_init and InitInput, moving host:idle, host:active and the all-on build bytes; this 2.16.0 release evidence keeps its then-current figures -->
The contract surface moved as follows: registered tools stay at 23 (18 mounted by default),
config stays at 67 keys in 19 sections, visible components stay at 13, process-local events stay
at 26, blocker codes stay at 40 and error codes stay at 47; no tool, config key, component,
section, event or error code is added. `tower_spawn` gains optional `context`, `environment` and
`attemptId`, and `tower_mission` gains the tower-only single-mission `checkpoint:{note?}` form;
their descriptions, inputs and `types/index.d.ts` are regenerated. The re-pinned surface baseline
and synchronized READMEs record the default host-admitted surface at 41,296 B / 15 tools, the
all-on build surface at 55,285 B / 23 tools, `preset:worker` at 28,444 B / 7,
`preset:survey` and `preset:survey-sandbox` at 24,807 B / 5 each and `preset:reviewer` at
14,461 B / 6 (#368 keeps every count unchanged and grows only the advertised tower_inspect
compact description and tower_finding compact/full list flags plus its description; the #274 R409
N409.3 cwd-truth tower_init wording update records host:idle at 3,009 B and moves the all-on
build figure to 55,285 B without changing any count). The UI bundle version is 0.3.0, ten chunks, 3,073 measured logic lines against
the 3,300 ceiling. The `types/index.d.ts` `TowerUiService` comment is corrected to describe the
frozen empty-list `resources` reader mechanism (N391.1, doc-only). The EN and ZH upgrade notes
state the patch release, unchanged schema v5 with additive optional fields, no migration, the
optional spawn context/environment/attemptId and checkpoint semantics, the bounded summary
limits, the read-only projection and native-panel section, and the refresh/restart and
unmeasured live-UI scope.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite through
`scripts/test-shards.mjs` (the newest COMPATIBILITY row records batch outcomes and measured
totals) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs` / `npm run docs:check`, every
generated-reference check, `npm run support:check` and `npm run pack:check`), `npm run
surface:check`, `npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run docs:check:components`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run types:check` (both TypeScript configurations and
declarations), `npm run shape:audit`, `npm run domain:check` and the real mount smoke on
`@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files are `tests/spawn-context.test.mjs`,
`tests/tower-ui-projection.test.mjs`, `tests/tower-ui-service.test.mjs` and the new cases in
`tests/briefing.test.mjs`, `tests/ui-bundle.test.mjs`, `tests/types-surface.test.mjs` and
`tests/type-contracts.ts`. The known skip remains the POSIX-only `TMPDIR` guard in
`tests/live-harness.test.mjs`. Measured totals for this release are in the newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md); they are deliberately not restated here.

### 2.13.0 release evidence (2026-12-18)

2.13.0 is the durable jobs and wakeups minor release implementing the accepted ADR 0013: the durable
job ledger with optional `async` on `tower_merge` (#259), optional `async` on `tower_verify`,
`tower_test` and `tower_complete` with their cancellation boundaries (#260), the settlement wake
of the captured live owner (#262), and the measured evidence dossier that decides the #272 gate
(`docs/operations/jobs-2.13.0-evidence.md`). `state.json` stays schema v5; the optional root
`jobs` array and monotonic `jobSeq` are additive, so a legacy document without them remains valid
and no migration is required. A job row (`job-<n>`, never reused) moves from `running` to one
terminal `completed`, `failed`, `cancelled` or `unknown`; each repository retains the newest 100
terminal or `unknown` rows while `running` is never pruned, and result/error summaries are capped
at 8 KiB with a deterministic truncation marker while evidence stays in the existing merge and
mission records. `(kind, missionId, inputDigest)` is the idempotence key: a matching running call
returns `deduplicated:true` and starts nothing, while a settled matching row never blocks a fresh
call. One `merge` job per repository and one repository-code job across `verify`/`test`/`complete`
per mission may be active; conflicts are refused with the new catalogued `job-active` error naming
the holder, jobs are not queued, and a synchronous call with no holder behaves as before. The
optional boolean `async` defaults to `false`, which keeps the synchronous pipeline and its result
bytes unchanged; `true` validates first and returns the accepted handle with no `ok` flag, then
runs the same pipeline in a detached async-local frame. A `merge` job survives its submitting turn
interrupt, while `verify`, `test` and `complete` cancel with that turn at explicit boundaries:
committed receipts and red proofs remain evidence, a cancelled job carries no result and never
claims a pass, and a completion whose state write already landed stays `completed` and wakes. A
background failure settles `failed` with the underlying catalogued code in `error.code` and
changes no mission status.

Settlement is one first-wins state transaction that writes the terminal row and exactly one
durable `tower-jobs` inbox notice from the synthetic sender to the captured submitting owner, with
its id stored as `noticeId`; the terminal transaction itself never wakes and leaves `notifiedAt`
null. Late or duplicate settlement cannot overwrite the row or append a second notice, and a
notice-store failure leaves the terminal row with `noticeId:null`. The notice is the durable
signal, visible to `tower_inbox`, and an unread notice still blocks `tower_complete`. Under the ADR 0025 contract, the terminal transaction also appends one `job.settled` automatic
event. Only after that commit and the Tower state-lock release does the running instance make at
most one best-effort wake attempt, for every actual terminal outcome: `completed`, `failed`,
`cancelled` and the reconciled `unknown`. A duplicate or late settlement makes no new attempt; a
disposed runtime, a teardown or an absent/cold owner makes none (notice-only, no marker). The
wake resolves the captured `agentId` through the optional `ctx.get('agents')?.get(ownerId)`
registry: a live idle owner receives `followup` (a new turn); any other live status is busy and
receives `steer` (the notice enters its current turn, never a second concurrent turn). There is
no `inject` path, broadcast, cold-session resume or root proxy. A throw reading status or invoking
`followup`/`steer` is contained and recorded once as skipped `wake-threw`; it never fails the job
or rolls back state, and there is no retry or new config key. `notifiedAt` is only the attempt
timestamp written by a short best-effort second transaction after `followup`/`steer` was actually
invoked (attempted, including a throw), not proof that a turn started or a model replied. Crash
reconciliation runs at the first authorized, non-cancelled mutating tool call of a new process or
HMR boot: untrusted `running` rows become `unknown` once with one durable event/notice each, then
that live runtime makes the standard one best-effort attempt to the owner still present in the
agents registry; absent/cold owners stay notice-only. Pure reads, denied calls and
already-cancelled calls never reconcile.
`tower_recover`'s lock-record self-repair actions also skip that pre-handler reconciliation so
`clear-stale-lock` can observe and rename the dead lock itself rather than an implicit acquisition
reclaiming it first. Durability is record-only: no job execution resumes after a crash, DSH quit, reload, closed
session or natural child disposal; a new call re-runs the work and only the durable inbox notice
waits for the next turn. The recorded live go/no-go on the installed Desktop Host `0.3.0-rc.3`
observed an idle Tower root submit `tower_merge({missionId:"M299", async:true})`, receive accepted
`job-1`, end its turn, and later auto-start a new turn carrying the `tower-jobs` notice after the
job settled `completed`, merged M299 and recorded `notifiedAt`, with no human input. That proves
only the observed idle-root completed-merge followup path; busy-owner `steer` (legacy `inject` in
that 2.13 build), failed-job wake,
live cancellation, live `unknown`/reconciliation, HMR/disposal and notice-only restart/cold paths
were not exercised live and rest on fake-Host unit tests, real async-tool integration tests or
reason-verified static coverage.

The evidence dossier records the measured synchronous cost on the repository's real registered
handlers in-process under Node (not the installed Host): on deliberately slow fixtures every
measured synchronous path crosses the p95 >120 s limb, the merge path additionally crosses the
git-mutex wait limb only under forced contention, and the near-declared-deadline limb is not
crossed on any path; the fast everyday baseline is unscored context and not evidence that ordinary
merges or tests are slow. The fully-optimized verdict concludes that Tower's own synchronous
overhead is already optimized and the remaining tail is external hook/test wall-clock time, so the
measured p95 evidence admits durable jobs without an owner waiver; the dossier does not measure
production frequency, implement a tool or demonstrate the wake mechanism.

The contract and generated surface moved as follows: the four tools gain the optional `async`
input and the accepted-handle output union, their descriptions and `types/index.d.ts` are
regenerated, and the profile input-byte figures are re-pinned in `scripts/surface-baseline.json`
and the generated references. Registered tools stay at 23 (18 mounted by default), config stays
at 67 keys in 19 sections, process-local events stay at 26, visible components stay at 13 and
blocker codes stay at 40; the error registry adds `job-active`, growing from 46 to 47 codes. No
tool, config key, component, section, event or job read surface is added. The EN and ZH migration
notes state the minor release, unchanged state v5, the additive `jobs`/`jobSeq` keys, the new
error code, the owner decision on turn interrupt and precisely what the installed-host probe did
and did not observe.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite through
`scripts/test-shards.mjs` (the newest COMPATIBILITY row records batch outcomes, any per-file rerun
and measured totals) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs` / `npm run docs:check`, every
generated-reference check, `npm run support:check` and `npm run pack:check`), `npm run
surface:check`, `npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run docs:check:components`, `npm run types:coverage`,
`npm run types:check` (both TypeScript configurations and declarations) and the real mount smoke
on `@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files are `tests/jobs.test.mjs`,
`tests/job-merge.test.mjs`, `tests/job-repo-code.test.mjs`,
`tests/job-repo-code-rework.test.mjs`, `tests/job-wake.test.mjs`,
`tests/job-wake-integration.test.mjs`, together with the async-surface cases in
`tests/tools.test.mjs` and `tests/types-surface.test.mjs`. The known skip remains the POSIX-only
`TMPDIR` guard in `tests/live-harness.test.mjs`. Measured totals for this release are in the newest
row of [COMPATIBILITY.md](../COMPATIBILITY.md); they are deliberately not restated here.

### 2.12.0 release evidence (2026-12-17)

2.12.0 is the minor performance release: a developer-only latency benchmark harness (#347), a tunable
`perf` config section with an advisory doctor latency row and a dual CI performance gate plus
named waivers (#348), and a synchronous fast path for hot tools with explicitly bounded `diff` and
`doctor` views (#349). `npm run bench:tools` drives the real registered handlers with the
`diagnostics.timing` envelope over the six-fixture matrix and emits a report and stable baseline
projection; it is developer-only, outside the shipped npm package and outside `npm test` /
`npm run check`. The optional `perf` section adds four bounded natural-number tuning keys and is
classified `optional-config`; the config surface is now 67 keys in 19 sections, the registered tool
count is still 23, visible components stay 13, the blocker and error registries stay at 40 and 46,
and the state schema stays v5 with no migration. The gate enforces the coarse ceiling and baseline
regression — relative tolerance plus the fixed 50 ms noise floor on both the p99 and the median for
positive tolerances, so a lone tail spike is reported as an ignored note rather than a breach, while
tolerance zero stays strict on p99 — and only an explicitly referenced named, dated, exact-scope
waiver suppresses its own row and breach class. The doctor's `perf-latency` row is advisory `pass` or `warn` only:
missing, malformed or provenance-less recorded reports warn honestly, and reports without a usable
full `meta.source.commit` and ISO-8601 `meta.generatedAt` never pass the gate either.

The sync fast path caches repository resolution, worktree/ref/range facts and read-only state
snapshots against validated filesystem or revision stamps with pre/post probe checks, reads the
activity tail in bounded newest-first windows across rotated segments, and keeps ordinary attached
checkout ref reads behind `Tower.revParse` interception. `tower_inspect` `diff` and `doctor` share a
10,000 ms read budget and give explicit `truncated`, `degraded` or `budgetExceeded` markers only on
degradation; normal shapes are unchanged. Read paths write no state, board or lock (preflight keeps
its documented `gate.aggregate` activity row), and no tool becomes asynchronous in this release.
The before/after measurements, remaining lower-bound notes and committed 90-row baseline are in
[docs/operations/perf-349.md](../docs/operations/perf-349.md) and
[ADR 0017](../docs/adr/0017-latency-slos-and-perf-gate.md), whose dated amendments record the F197
noise floor, the F199 sustained-slowdown rule and the shared-host policy.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite through
`scripts/test-shards.mjs` (the newest COMPATIBILITY row records batch outcomes, any per-file rerun
and measured totals) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs` / `npm run docs:check`, every
generated-reference check, `npm run support:check` and `npm run pack:check`), `npm run surface:check`,
`npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run types:coverage`, `tsc --noEmit` and the real mount smoke on
`@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files are `tests/bench-tools.test.mjs`,
`tests/perf-config.test.mjs`, `tests/perf-gate.test.mjs`, `tests/doctor-perf.test.mjs`,
`tests/perf-latency.test.mjs`, `tests/sync-cache.test.mjs`, `tests/sync-read-path.test.mjs`,
`tests/activity-tail.test.mjs` and `tests/inspect-budget.test.mjs`. The known skip remains the
POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. The EN and ZH migration notes state the
minor release, unchanged state schema, the config growth and each behaviour change; the generated
references and host pin agree.

### 2.11.5 release evidence (2026-12-16)

2.11.5 is the patch that adds pending widen requests with one-call atomic resolution and target-checks
recorded worktree dependency links. A worker may record one pending request on its own build or artifact
mission with `tower_mission({id, request:{scope, reason, allowMissingScope?}})`, and an assigned reviewer
may attach the same `request` to its `tower_review` verdict in the same revision; the request validates
scope shape, reason, directory expansion and tracked-file presence, is recorded as `wreq-<mission>-<n>`
in the bounded per-mission `widenRequests` ledger (resolved records pruned oldest first, pending never
dropped), changes no scope/generation/status/deferral/owner, notifies the tower inbox and refuses the
worker's own scope/widen/deferred/resolveWiden attempts naming the pending id (#251).
`tower_mission({id, resolveWiden:{requestId, approve, mode?, status?, dryRun?}})` is tower-only and
single-mission: `approve:false` records `declined` with `resolvedAt`/`resolvedBy`/`outcome` without
touching scope; `approve:true` applies the requested paths (a full list means add; `{add,remove}` is
explicit), increments `scopeGeneration` once, keeps the mission status, defaults to `mode:"defer-conflicts"`
(conflicting planned/active/blocked path-owning neighbours are yielded and restored in the same revision
with no surviving deferral) or refuses on any conflict with `mode:"refuse"`, re-validates tracked paths
unless the request carried `allowMissingScope:true`, and appends one `scope.unverified` row naming only
paths actually added when that flag was relied on; `dryRun` returns the computed outcome without writes;
repeating a decision is idempotent and a conflicting later decision is refused naming the request;
approval and decline enqueue one result message to the requester in the same transaction (#251). Direct
tower `scope` edits accept the additive `{add, remove}` shape alongside the full array,
`tower_inspect({view:"status"})` reports top-level `pendingWidenRequests:{count, oldestAgeMs}` and status
detail carries the bounded `widenRequests` history. ADR 0025 removed the bounded inbox wait (`minWaitMs`): reads are pure, explicit `ack:true` acknowledges the returned page, and the widen outcome is durable inbox mail. State schema stays v5 with optional `widenRequests`/`widenRequestSeq`
on build and artifact missions; there are no new tools, config keys, error codes or blocker codes.
Doctor's `worktree-links` check now verifies a recorded `node_modules` link's canonical target against its
record — `retargeted` names the mission, path, recorded target and actual target, while `unverifiable`
fails closed as a warning when resolution is unavailable or fails — and teardown, residual settlement and
provision rollback keep a retargeted or unverifiable recorded link as unrecorded instead of unlinking it;
teardown and residual settlement also fail closed on unavailable or unreadable top-level inspection (#345).
The EN and ZH migration notes state the patch release, schema v5, the unchanged config/tool/component/blocker
surface and each user-visible change; the generated references and host pin agree.

The pre-merge follow-up on the #251 branch (`ce4422d`) records the `scope.unverified` activity row on an
`allowMissingScope` approval listing only the newly added entries; the #251 test file pins that audit row,
the request ledger bound, reviewer attachment, additive scope, idempotent/declined/dry-run resolution and
the bounded inbox wake. The release gates surfaced no integration defect in merged code. The real mount
smoke passed on its first attempt. The single bounded offline suite invocation completed all seven
batches; one known load-sensitive timing case in `tests/spawn-timeout.test.mjs` (listed in
`scripts/stress.mjs` under `LOAD_SENSITIVE_FILES`) expected the preflight deadline to land in `activate`,
but under load it fired in `provision`, failing its batch. Re-running that file alone in the normal
environment passed, so its result is counted at the isolated green rerun; every other batch and file
passed, and the newest COMPATIBILITY row records the invocation's raw and counted totals. The full
static chain and `npm run release:prepublish` also ran from this release worktree.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything
re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs`, `npm run docs:check`, every
generated-reference check, `npm run support:check` and `npm run pack:check`), `npm run surface:check`,
`npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run types:coverage`, `tsc --noEmit` and the real mount smoke on
`@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files include `tests/widen-requests.test.mjs` for
pending requests, reviewer attachment, additive scope, atomic approval across neighbours, decline,
idempotence, dry-run, `allowMissingScope` audit, bounded inbox wake and ledger bounds, and
`tests/worktree-links.test.mjs` plus `tests/provision.test.mjs` for retargeted and dangling recorded links
kept by teardown, residual settlement and rollback, doctor's `retargeted`/`unverifiable` warnings and
fail-closed inspection. The known skip is still the POSIX-only `TMPDIR` guard in
`tests/live-harness.test.mjs`. As before, measured totals for this release are in the newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.11.4 release evidence (2026-12-16)

2.11.4 is the patch that makes cancellation observable, finding closure atomic at merge, recorded
worktree links verified end to end, and red-then-green regression proof citable. Every cancelled Tower
call now leaves exactly one activity-only `cancelled` row `{at, type:"cancelled", tool, phase, elapsedMs,
missionId?}` written by the wrapper — at entry, in the spawn queue/pre-flight, in merge git phases, lock
waits or a handler race — with mission attribution only from explicit mission spellings or a tool whose
`id` is a mission id (never `tower_finding.id`); `tower_inspect` status adds the bounded
`cancellationsLastHour` per mission and its docs qualify both the bounded tail and the pre-existing
`tower_send` row (#285). `tower_verify` accepts `kind:"red"` for the named `tests/*.test.mjs` path,
runs it at the tip and in a temporary detached base checkout with the tip's copy of that file, and
records a bounded `red-N` receipt on `mission.redProofs` only when the base fails a named test and the
tip passes; `redProof`, `redProofId` and `not-red` are returned, `tower_complete.checks[].redProofId`
cites a receipt (invalid or foreign citations refused before discovery or writes; a stale tip is
warned), and `red-proof-unverified` / `red-proof-inadmissible` are advisory warnings shared with
preflight, never blockers (#342). Findings carry report provenance (`by`, `reportedByRole`, default
`missionId`); `tower_finding list` rows are projected with the audit fields (`by`, `reportedByRole`,
`fixedAt`, `fixCommit`, `resolvedBy`, `null` when absent; `by` falls back to `reportedBy` for legacy rows) and the `resolvedBy` filter, while `read`
returns the stored record (absent keys stay absent); `tower_complete.resolves` declares
fixes without closing anything, and every merge path (`tower_merge`, landed reconciliation and
`record:{…}`) closes each still-open declared finding in the same token-checked state write as the
merged record, stamps `fixCommit`/`resolvedBy`/`fixedAt`, stores `mission.resolvedFindings`, reports
it in the reply and appends one `finding` activity row per closure; explicit `tower_finding update`
links and backfill are validated, reopening clears them, and doctor's `findings` row is warn-only.
The ledger surfaces are `tower_finding` list/read and `tower_inspect({view:"status"})`;
`tower_inspect({view:"findings"})` remains the review-findings projection and does not read it (#343).
State-lock samples record `op`/`phase` and doctor's `lock-holds` row names the operation holding the
p95 when attribution is deterministic, otherwise `no single operation dominates` and never a guess for
legacy samples (#303). Recorded `spawn.nodeModules:"link"` junctions survive or are recreated only while
they still resolve to the recorded target, foreign/replaced/dangling occupants are refused by a retried
spawn, doctor names the mission and path, and teardown unlinks the junction at the recorded path while
keeping links at unrecorded paths (a junction at the recorded path swapped to another target is not yet
detected by target — #345); the default stays `"none"` (#284). The client dock, mode chip, summary dialog and overlay toast use native interaction
shapes in the injected `dsh-tower-ui/dock-pill.css` sheet — tooltip, dialog with in-dialog copy
feedback and focus return, hover/focus-only ring and `×` copy action, toast Copy/Dismiss — within the
ADR 0011 amended ceiling of 2,600 logic lines (measured 2,578) and the unchanged nine chunks (#256). The
EN and ZH guides now state the observed uninstall route `dsh plugin --profile <profile> remove dsh-tower`
on throwaway profiles against released 2.11.3 with the DSH 0.3.0-rc.2 CLI, and warn that manual
`pnpm` deletion leaves `dsh.profile.bundles` stale; the `remove_bundle` refusal is source-confirmed
only (#304). `docs/agents/workflow.md` gained the agent-facing call shapes and the Windows shell/`gh`
traps (#313). The EN and ZH migration notes state the patch release, schema v5, the unchanged config
surface and each user-visible change; the generated references and host pin agree.

No integration defect surfaced when the wave branches met at the integrated base: the clean bounded-runner invocation passed every batch with no per-file rerun. A first launch from a stripped child environment missing `PATHEXT`/`COMSPEC` reddened `tower_test` discovery smoke cases because their PowerShell command runs `node -e`; the same command exits 0 when PowerShell receives the normal environment, so that invalid launch is not the recorded run. The clean run's measured totals are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything
re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs`, `npm run docs:check`, every
generated-reference check, `npm run support:check` and `npm run pack:check`), `npm run surface:check`,
`npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run types:coverage`, `tsc --noEmit` and the real mount smoke on
`@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files include
`tests/cancel-record.test.mjs` for the cancelled row, tool-aware attribution and bounded status count;
`tests/red-proof.test.mjs` for the red verdict, admissibility, warnings, real tip/base runs and
validation before completion discovery; `tests/finding-closure.test.mjs` and `tests/findings.test.mjs`
for provenance, explicit links, `resolves` validation, atomic merge closure on every persistence path,
idempotence and the doctor advisory; `tests/lock-kernel.test.mjs` and
`tests/doctor-ownership.test.mjs` for lock-hold `op`/`phase` and p95 attribution;
`tests/worktree-links.test.mjs` for the recorded-junction spawn/doctor/teardown cases;
`tests/ui-bundle.test.mjs` for the stateful interaction wiring, cascade-aware pseudo-state model and
in-dialog copy feedback; `tests/docs-truth.test.mjs`, `tests/tool-schemas.test.mjs` and
`tests/types-surface.test.mjs` for the verified uninstall text, output/input schema additions and
published types. The known skip is still the POSIX-only `TMPDIR` guard in
`tests/live-harness.test.mjs`. As before, measured totals for this release are in the newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.11.3 release evidence (2026-12-15)

2.11.3 is the patch that makes verification evidence attributable and waiting for a review verdict
bounded. The owning worker may now call `tower_verify` — the fixed read-only whitelist and the
mission-participation guard are unchanged — and each receipt records `by`/`role`/`agentId` plus the
same full worktree HEAD in `commit` and `tip`; check resolution names the recorded source and adds
`inadmissible` for receipts from another mission, a non-owner worker, another role or an incomplete
source, while legacy source-less receipts and `tower_test` receipts stay admissible (#252). On an
Electron host the verifier runs the Node-based checks on a real plain Node when one is installed and
only falls back to `process.execPath` with `ELECTRON_RUN_AS_NODE=1` otherwise; receipts carry parsed
per-test points and a bounded failing-test summary instead of trailing assertion punctuation (#325).
ADR 0025 removed the former verdict wait: a recorded round is delivered as one automatic `review.verdict` event and durable notice to the tower (with the reviewer/commit/round facts in that event). Preflight scopes
activity to the mission's live roster parents and, when observation times out or is incomplete, still
returns `status:"partial"` with the real deterministic gate verdict, ordered plan and checks,
`liveness:"unproven"` and the `liveness-unproven` warning inside a bounded grace (#339).
`tower_inspect({view:"status",missionId})` now defaults to `reviews:"verdicts"` (bounded headers plus
`reviewCount`), supports `none` and `full`, projects top-level `detailFields`, and enriches only the
requested mission while preserving the numeric `archivedMissions` and `archive` envelope (#250).
`scripts/surface-baseline.json` is the single stored source for the gated surface figures, with
`surface:sync` regenerating the marked prose blocks and `surface:check` rejecting drift; the test
cleanup helper retries transient `ENOTEMPTY` within its bounded budget (#340, #341). The EN and ZH
migration notes state the patch release, schema v5, the unchanged config surface and each user-visible
change; the generated references and the host pin agree.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything
re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs`, `npm run docs:check`, every
generated-reference check, `npm run support:check` and `npm run pack:check`), `npm run surface:check`,
`npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`,
`npm run docs:check:philosophy`, `npm run types:coverage`, `tsc --noEmit` and the real mount smoke on
`@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files include
`tests/verify-electron.test.mjs` and `tests/verify.test.mjs` for plain-Node resolution, per-test
receipt points, failing-test summaries and worker provenance receipts;
`tests/preflight-budget.test.mjs` and `tests/observe-bounded.test.mjs` for the partial verdict and
mission-scoped observation; `tests/surface.test.mjs`, `tests/docs-truth.test.mjs`,
`tests/exposure.test.mjs`, `tests/cleanup.test.mjs` and the new `tests/cleanup-helper.test.mjs` for
the stored surface source, derived prose, transient cleanup retries and the seeded `ENOTEMPTY`
cases; `tests/authorization.test.mjs`, `tests/presets.test.mjs`, `tests/preset-allow-rc2.test.mjs`,
`tests/tool-masks-preset.test.mjs`, `tests/evidence.test.mjs` and `tests/tool-schemas.test.mjs` for
the worker `tower_verify` grant, receipt admissibility and tool schemas; `tests/automatic-events.test.mjs` for
verdict attribution, death and timeout notices through the automatic event catalog; and `tests/status.test.mjs` for the bounded review
projection, `detailFields` and the single-mission archive envelope. The known skip is still the
POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. As before, measured totals for this release
are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

Integration defects found when the wave branches met were fixed before release. `tests/shape-audit.test.mjs` failed its repository-audit case because `domain/evidence.js` compared `role` to the string literals `'worker'` and `'reviewer'` added by #252 instead of using the role predicates (`[role-literal]`); it now imports `isWorkerRole` and `isReviewerRole` from `domain/roles.js`. `tests/integration-2.1.test.mjs`'s `#310 tower_test: a tip receipt records mission and commit and clears the warning` failed because #252's `domain/gate.js` rendered claimed commands and names with `JSON.stringify`, so missing-evidence warnings no longer contained the raw command text; the warning builders restore the raw quoted display while keeping the new source labels, `inadmissible` state and remedies. One release-doc inconsistency was corrected here: the verification whitelist prose in `docs/reference/tools.md` and its ZH mirror still said an Electron-host verify child always runs on `process.execPath` with `ELECTRON_RUN_AS_NODE=1`, which #325 superseded; both now describe plain-Node resolution, the fallback, per-test receipt points and the bounded failing-test summary. The full offline suite rerun after these fixes is recorded in the newest COMPATIBILITY row.

### 2.11.2 release evidence (2026-12-15)

2.11.2 is the release that moves the supported host pin to DSH `0.3.0-rc.2` (#329, ADR 0016 Q5) and ships the fixes verified on that build. The `tower_review` card renders structured findings one row per finding with localized severity/status labels while the legacy prose branch is unchanged (#326, F183). The preset mask keeps the host's own native tools visible on `0.3.0-rc.2`, forms the offered-and-known union from the `getAll()` views, `names().known` and `names().restrictable`, computes `deny` as that union minus the preset's own declared names and `run_code`, and follows late `tools/change` registrations with an additive `restrict({ deny })` that is accounted for and rolled back on throw (#336, F189). An ordinary `report` ending on a healthy terminal row records the attempt and turn without posting an `agent-died` inbox message, while abnormal endings and structured attempt notifications stay pending until acknowledged; only legacy text-only report notices settle from the roster (#333). `upgrade:profile` edits a folded `minimumReleaseAgeExclude` entry as a whole, refuses shapes it cannot edit exactly before writing, rolls the profile back on failure, and bounds its post-install version verification (#335, #328). The tag-push Release check authenticates `gh` with a read-only workflow token and validates the tag run (#323), and the zero-row inactive wait cases assert observable poll counts instead of wall clock (#324). The EN and ZH migration notes state the patch release, the supported host floor and the behaviour changes; the pins agree across `scripts/support.json`, the mount host pin, the live CI matrix and the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

The checks this block records are the ones the tree can prove, named by pattern rather than by the run's own figures: every `tests/*.test.mjs` file for the offline suite (through `scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus `npm run release:prepublish` (which includes `scripts/check-docs.mjs` and `npm run docs:check`), the generated-reference checks, `npm run support:check`, `npm run surface:check`, `npm run architecture:check`, `npm run deny:check`, `npm run workflow:check`, `npm run docs:check:philosophy`, `npm run types:coverage`, `tsc --noEmit` and the real mount smoke on `@deepseek-ai/dsh@0.3.0-rc.2`. The feature-specific files include `tests/ui-bundle.test.mjs` for the review-card structured findings and localized labels, `tests/preset-allow-rc2.test.mjs`, `tests/tool-masks-preset.test.mjs`, `tests/tool-masks.test.mjs` and `tests/exposure.test.mjs` for the preset-mask and preset-allow behaviour, `tests/death-record.test.mjs`, `tests/inbox.test.mjs`, `tests/roster-watchdog.test.mjs` and `tests/spawn-outcome.test.mjs` for the ordinary-ending wording and settlement rules, `tests/upgrade-profile.test.mjs` for the folded-exclude edit, rollback, manual policy advice and bounded verify, `tests/release-gate.test.mjs` and `tests/workflow-contract.test.mjs` for the release-gate and tag-push workflow contract, `tests/automatic-events.test.mjs` for the replacement automatic-event and zero-row no-wait cases, and `tests/support-manifest.test.mjs`, `tests/docs-truth.test.mjs` and `tests/workflow-contract.test.mjs` for the host pin, documentation truth and workflow contract. The known skip is still the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. As before, measured totals for this release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.11.1 release evidence (2026-12-14)

2.11.1 is the patch that makes a role child's allow-list real on DSH 0.3.x (#F188). 0.3.0 evaluates
every preset's `tools.restrict({ allow })` against the inherited registrations and throws on a name it
no longer knows — `skill` — and the preset policy swallowed that throw, so each allow-list became a
no-op; with the #164 ladder abstaining for preset agents, only the #163 role contract remained and a
child kept the whole registered surface. The preset list is now narrowed to the host's restrictable
names (`domain/exposure.js`), the dropped names are recorded, and the per-agent deny mask subtracts
the preset's own allow list (`host/tool-masks.js`), so the shipped lists apply as declared. On
`0.2.2-rc.5` nothing changes: the host cannot enumerate names, the list is passed unchanged and the
`{ when }` condition still decides exposure step by step. Doctor gains the read-only `tool-masks` row
that reports the last derivation and any preset `restrict()` that failed to install. The pins in
`scripts/mount-smoke/host.json`, `scripts/support.json` and the CI matrix stayed at `0.2.2-rc.5`
when 2.11.1 shipped; the 0.3.x fix was not yet live-verified (#329). They have since moved to
`0.3.0-rc.2`. The EN and ZH migration notes state the no-migration patch, the behaviour change,
the new doctor row and the unchanged verified floor.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything
re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs` and `npm run docs:check`), the
generated-reference checks, `npm run support:check`, `npm run surface:check`,
`npm run architecture:check`, the type checks and the real mount smoke. The feature-specific files are
`tests/tool-masks-preset.test.mjs`, `tests/tool-masks.test.mjs` and `tests/exposure.test.mjs`. The
known skip is still the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. As before,
measured totals for this release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.11.0 release evidence (2026-12-14)

2.11.0 is a patch release that restores tool *exposure* on a registry host. DSH 0.3.x registers a
tool from its single argument and silently drops the second `{ when }` Tower passes, so ADR 0009's
step-time ladder stopped hiding anything there while registration and refusal kept working. Tower
keeps the registration and installs the same role × phase decision as one
`agent.ctx.tools.restrict({ deny })` mask per live agent: installed for the agents present when the
plugin loads and on `agent/created`, lifted on `agent/disposed`, re-derived after a tower tool call
and on the next `agent/pre-step` after a mode toggle. The deny set is strict, the capability is
detected rather than version-checked, an empty mask installs nothing and every failure leaves the
surface open (#329, ADR 0016). At 2.11.0 the supported pin was unchanged: on `0.2.2-rc.5` the
`{ when }` condition still decides exposure step by step; it has since moved to `0.3.0-rc.2`. The
release also ships the mount-probe fix that
landed on `main` after 2.10.0: the probe reads `tools.getAll()` when the host has no root
`schemas()`, so `npm run smoke:mount` reports the real surface on 0.3.0-rc.1 instead of a false
failure (PR #330). The EN and ZH migration notes state that this is a patch release requiring no
migration, name both changes and keep the host pin.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own figures: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything
re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus
`npm run release:prepublish` (which includes `scripts/check-docs.mjs` and `npm run docs:check`), the
generated-reference checks, `npm run support:check`, `npm run surface:check`,
`npm run architecture:check`, the type checks and the real mount smoke. The feature-specific files
are `tests/tool-masks.test.mjs` and `tests/exposure.test.mjs`. The known skip is still the
POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. As before, measured totals for this
release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.10.0 release evidence (2026-12-13)

2.10.0 makes review findings structured and gives a child its own inbox note. `tower_review.findings` is
now an array of finding objects; Tower assigns each new finding a stable `F<mission>-<n>` id, a later
round closes it with `status: "fixed"` or `"wontfix"` plus a note, a re-review must mention every
still-open id of that mission, and a `clean` verdict means every finding is fixed or wontfix. The
2.9.15 rule that refused a non-string finding is superseded: a prose string is no longer accepted for
a new round, while the rounds recorded before this release keep their prose and render as legacy that
closes and names no finding id — a legacy round that is still a mission's latest non-clean review keeps
producing the generic `not-clean` blocker until a structured clean verdict replaces it (#282, #314,
ADR 0014). A `tower_merge` on a tip with an open `p1`
finding refuses with the named `findings-open` ids, and `tower_inspect({view: "findings", missionId})`
lists one row per id with the round it opened and the round it closed. Every Tower tool result returned
to a worker, reviewer or survey through the standard `define()` registration carries an optional
`inbox` field when that child has unread mail: at most three entries, a 60-character subject, no body,
read-only, broadcasts marked `broadcast: true` (#280, ADR 0015).

The wave kept the documentation honest as it landed: the EN and ZH migration notes state both contract
changes and the six advertised `tower_inspect` views; `docs/reference/tools.generated.md` and the
surface prose were regenerated for the structured inputs; and the shared review fixtures were migrated
so legacy prose remains only in tests that deliberately read a legacy record.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (through `scripts/test-shards.mjs`;
the newest COMPATIBILITY row records its batches, outcome and anything re-run by file) and every
`tests/property/*.prop.mjs` file for the property tier, plus `npm run release:prepublish` (which
includes `scripts/check-docs.mjs` and `npm run docs:check`), the generated-reference checks,
`npm run support:check`, `npm run surface:check`, `npm run architecture:check`, the type checks and the
real mount smoke. The known skip is still the POSIX-only `TMPDIR` guard in
`tests/live-harness.test.mjs`. As before, measured totals for this release are in the newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.9.16 release evidence (2026-12-12)

2.9.16 stops the tools that could only answer by timing out, and makes the release lane tell a real red
from one that only fails under load. `tower_interrupt` shares one absolute deadline — its declared
budget minus a lock cushion — across the roster read, the catalog read, the delivered stop and the state
write; a stop it cannot settle answers `pending:true` with a receipt whose `requested` says whether
the stop was delivered, and a catalog-gone row is retired as `retired:true` instead of being left `active` (#319).
The former blocking wait and its retrying read loop were removed by ADR 0025 (#315's historical behavior is covered by removal tests asserting no wait surface exists). A
spawn cancelled while it waits for the queue stops at its next liveness gate before writing, and a
cancel that lands after a lock is acquired releases the lock without running the critical section
(#305). The release lane gains `npm run test:shards -- --isolate`, which re-runs a failed batch's files
singly and classifies each as a real failure or load-only, with an optional JSON summary (#302), and a
scheduled `test:stress` lane that keeps the load-sensitive files in their own job instead of a required
pull-request context (#312). A tag run is polled for after the push and keeps its verdict when `gh`
cannot answer (#299), and `upgrade:profile` replays a drifted foreign install once with
`--fix-lockfile` and prints the exact exclusion line when pnpm refuses a version (#308).

The wave's review-recorded documentation drift was fixed on the release branch rather than by widening a
gate: the `tower_interrupt` description now names the `pending` and `retired` receipts, and the surface
baseline, both READMEs, `docs/reference/surface-budget.md` and the docs-truth fixtures were re-pinned to
the measured bytes that change produced; both reference pages describe the wait retry and
`attempts`/`lastReason`; the upgrade guides no longer say a post-lock cancel runs the callback; and the
end-to-end test for a gone interrupt row no longer calls retirement an idempotent no-op.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; the newest COMPATIBILITY row records its batches, outcome and anything
re-run by file) and every `tests/property/*.prop.mjs` file for the property tier, plus `npm run
release:prepublish` (which includes `scripts/check-docs.mjs` and `npm run docs:check`), the
generated-reference checks, `npm run support:check`, `npm run surface:check`, `npm run
architecture:check`, the type checks and the real mount smoke. The feature-specific files are
`tests/interrupt.test.mjs`, `tests/automatic-events.test.mjs`, `tests/spawn-timeout.test.mjs`,
`tests/cancellation.test.mjs`, `tests/test-shards.test.mjs`, `tests/upgrade-profile.test.mjs`,
`tests/release-gate.test.mjs`, `tests/roster-watchdog.test.mjs` and `tests/protocol.e2e.test.mjs`. The
known skip is still the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. The focused files,
the failing-case list and the mount-smoke checks live in the CI job log; the measured totals for this
release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.9.15 release evidence (2026-12-12)

2.9.15 makes the gate's evidence and the work behind it legible without changing what blocks a
merge. A test receipt now binds the commit it ran at (#310), so preflight resolves each declared
check as `passed at <sha>`, `failed at <sha>`, `no recorded run` or `no recorded run at <tip>`, and
`tower_mission`'s new `record_check` records a run that happened outside Tower; the warning stays
advisory and `checks-unverified` never blocks. A mission may carry one task in `in_progress` through
the new `task_start` / `task_stop` (#268): a second start is refused, pause and abandon return the
running task to `open` in the same state write, `tower_complete` refuses with the new
`tasks-in-progress` gate blocker while the task runs, and `tower_inspect` derives `execution`.
`tower_review` refuses non-string `findings` and `decision` and malformed `checks` before storing,
while stored legacy prose stays readable (#314). 2.10.0 supersedes the `findings` half with the
structured array (#282): `[]` for a clean verdict, one object per finding, and the old prose is
readable only as `findingsLegacy`. A complete preflight appends one `gate.aggregate`
activity row and doctor reports it read-only in one of three states — `passed`, `completed with
blockers` or `no recorded full gate` — without blocking anything (#294). A zero-exit run that prints
no runner summary is now `inconclusive`, not passed (#320), and Electron hosts run test children with
`ELECTRON_RUN_AS_NODE=1` so they stay Node instead of starting a second app instance. The spawn
pre-flight's catalog read is bounded by its own budget instead of a fixed observation constant
(#316), and the refusal names the key that raises it.

The wave left two integration defects that only appeared when the branches met, both fixed on the
release branch rather than by widening a gate: `6658404` re-pinned the surface and `#223` fixtures
after the new surface bytes and activity rows landed, and `fafe379` split the task-position policy
out of `domain/missions/lifecycle.js` so the 800-line architecture ceiling holds again, with no
behaviour change.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (through
`scripts/test-shards.mjs`; anything a batch could not finish is re-run by file, and the newest
COMPATIBILITY row records what was re-run and why) and every `tests/property/*.prop.mjs` file for
the property tier, plus `npm run release:prepublish` (which includes `scripts/check-docs.mjs` and
`npm run docs:check`), the generated-reference checks, `npm run support:check`, `npm run
surface:check`, `npm run architecture:check`, the type checks and the real mount smoke. The
feature-specific files are `tests/task-in-progress.test.mjs`, `tests/gate-aggregate.test.mjs`,
`tests/evidence.test.mjs`, `tests/review-findings-shape.test.mjs`, `tests/verify-electron.test.mjs`,
`tests/spawn-timeout.test.mjs`, `tests/observe-bounded.test.mjs` and `tests/blocker-registry.test.mjs`.
The known skip is still the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. The focused
files, the failing-case list and the mount-smoke checks live in the CI job log; the measured totals
for this release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.9.14 release evidence (2026-12-11)

2.9.14 turns the questions a live orchestration could not answer without lying into recorded facts:
a child that dies leaves an attempt record with its ending time, whether it is resumable, a remedy
and a pointer to any partial output, and an active mission whose last worker died is blocked in the
same state write instead of running forever (#265); a session-catalog read is bounded as a whole and
per parent, so an observation returns what it did read and names the rest in `unfinished` instead of
hanging the tool, and doctor reports the last completed pass per repository (#239); a live child that
produces nothing carries the edits, commits and last-write facts behind a `stalled` verdict, sampled
only from a worker checkout it can write to (#309); and `tower_rebase` judges the branch's real tip,
answers `externalTip` with both shas when the record disagrees, records a conflicted replay's paths
and base/ours/theirs shas, and finishes, adopts or aborts it on request (#311). The wave left two
integration defects that only appeared when the branches met, both fixed on the release branch rather
than by widening a gate: `tests/types-surface.test.mjs` pinned the host-module count and the progress
sampler added one, and `host/tool-progress.js` used a `kind` literal where `shape:audit` requires
`shapeFor(mission.kind)`.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (through `scripts/test-shards.mjs`,
with the files a loaded batch stalled on re-run individually — the newest COMPATIBILITY row records
which ones and why) and every `tests/property/*.prop.mjs` file for the property tier, plus `npm run release:prepublish` (which
includes `scripts/check-docs.mjs` and `npm run docs:check`), the generated-reference checks, `npm run
support:check`, `npm run surface:check`, `npm run architecture:check`, the type checks and the real
mount smoke. The known skip is the POSIX-only `TMPDIR` guard in `tests/live-harness.test.mjs`. The
focused files, the failing-case list and the mount-smoke checks live in the CI job log; the measured
totals for this release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.9.13 release evidence (2026-12-10)

2.9.13 bounds the calls that used to answer only by timing out: preflight spends its own 60 s budget
and returns `status:"partial"` with the unfinished checks and a hint instead of dying at the host's
call limit (#301), `tower_send` stops waiting after 20 s and returns an honest `timedOut:true` receipt
for a message that stays in the inbox (#296), and a test-kind command that exits 0 without running a
test is recorded as inconclusive rather than passed (#279). A turn ledger makes each activation or
accepted wake an auditable record that completion, interrupt and death close in the same state write
(#295), the inbox persists a real `ackAt` for direct messages and classifies unreachable mail as a
dead letter (#253), and the profile upgrade ships as `scripts/upgrade-profile.mjs` with a dry run, a
backup and an installed-version check (#298). The uninstall section is marked unverified and points
at #304, and the release reconciles the findings ledger: F135, F144, F145 and F146 are recorded fixed
with the mechanism that fixed them, F154 and F156 are recorded as 2.10.0 follow-ups, and F155 was
already fixed on the release branch. The wave also left one integration defect that only appeared when
the branches met: #296 pushed `tools/send.js` one line past the aggregate-size ceiling as
`scripts/architecture.mjs` counts it, and the release trims a blank line in that file rather than
widening the rule.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (in the six sequential batches
of the offline shard runner `scripts/test-shards.mjs`, the constrained-Windows path) and every
`tests/property/*.prop.mjs` file for the property tier, plus `npm run release:prepublish` (which
includes `scripts/check-docs.mjs` and
`npm run docs:check`), the generated-reference checks, `npm run support:check`, `npm run
surface:check`, `npm run architecture:check`, the type checks and the real mount smoke. The focused
files, the failing-case list and the mount-smoke checks live in the CI job log; the measured totals
for this release are in the newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

This section is the one place release evidence lives: [`CONTRIBUTING.md`](../CONTRIBUTING.md) and
[`docs/guide/release.md`](../docs/guide/release.md) both link here instead of restating a run. Each
release records its evidence under `### <version> release evidence (YYYY-MM-DD)`, newest first; the
GitHub anchor that form produces (`#2913-release-evidence-2026-12-10`) is how a note cites that
block, so a heading is stable and never renamed. The newest block is machine-checked by
`scripts/check-docs.mjs`, which runs inside `npm run docs:check`: it must name that
gate, and it refuses declaration, pass, skip, file and wall-clock counts, because those describe
the CI job's output and cannot be recomputed from the tree — record them in the CI job log instead.
Figures the tree can prove, such as the live surface counts and byte totals, stay in the block and
are re-measured by the same docs check. Older blocks are frozen records of their release's run.

### 2.9.12 release evidence (2026-12-02)

2.9.12 turns the roster from a written guess into an evidence record: a dead child gets a classified
cause and exactly one ledger entry (#265), roster and single-agent status rows carry a liveness verdict
so a worker that cannot be observed is `quiet` rather than dead (#287), and an active mission whose last
worker dies carries the new `worker-died` blocker until a replacement is recorded. Catalog reads are
bounded per parent and per watchdog pass, and adopt gains the explicit `retireUnreadable` operator action
(#239/#286). Change-kind tools reply with a summary and keep the previous body behind `full:true`
(#290/#292), an actor string is normalised instead of failing shape checks, and a landed branch behind a
moved base names the record call instead of sending the caller to a rebase that can only answer
`alreadyMerged` (#291). The release prep also fixed the two findings from the 2.9.12 reviews: the landed
fork is stated by the blocker registry, the gate and the resolution plan (F162), and the adopt/watchdog
copy now matches what the code actually bounds (F163); the Chinese 2.9.10 note carries the real 16 → 17
section change (#288), and the evidence-block check refuses counts spelled as words (#293).

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (in the six sequential batches
of `npm run test:shards`, the constrained-Windows path) and every `tests/property/*.prop.mjs` file for
the property tier, plus `npm run release:prepublish`, the generated-reference checks, `npm run
support:check`, the type checks and the real mount smoke. The focused files, the failing-case list and
the mount-smoke checks live in the CI job log; the measured totals for this release are in the newest
row of [COMPATIBILITY.md](../COMPATIBILITY.md).

### 2.9.11 release evidence (2026-11-30)

2.9.11 closes seven issues and two base findings about the shape of a call: every tool result can carry an optional timing
envelope (#271), the blocking phases consume the caller's signal so a cancelled call fails with the
catalogued `cancelled` code instead of `tool-internal` or `spawn-unavailable` (#245/#246), a foreign
workspace lock denies only the orchestration rows (#238), one read path per call replaces the repeated
resolves and parses (#240), teardown removes worktrees through a bounded pool and commits the state
once per batch (#261), the retired legacy snapshot importer is gone (#270), and two base failures found
on the way are fixed here: the shapes generator still promised a removed status remap (F149) and the
property surface table pinned one section short once `diagnostics.timing` landed (F150).
`tests.timeoutMs` is now one budget for a discovery run, not a budget per command.

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (in the six sequential batches
of `npm run test:shards`, the constrained-Windows path) and every `tests/property/*.prop.mjs` file for
the property tier. The focused files, the failing-case list and the mount-smoke checks live in the CI
job log; the measured totals for this release are in the newest row of
[COMPATIBILITY.md](../COMPATIBILITY.md).

The one integration defect this wave found when the branches met is F150: `diagnostics.timing` made
the property's surface table one section short, and the fix names the new section in the same change
that adds it rather than relaxing the property. The cases that prove each 2.9.11 item run inside the
`tests/*.test.mjs` and `tests/property/*.prop.mjs` files named in the paragraph above; the 2.9.10
record below keeps its release narrative.

### 2.9.10 release evidence (2026-11-29)

2.9.10 closes nine issues about what the tool surface says when it cannot see: a landing that
already happened can be recorded instead of wedging `reanchor`/`plan`/`teardown` (#248), the
recorded base survives the release branch being deleted (#249), teardown keeps a checkout when the
subagent catalog cannot be read (#242), `tower_send` marks a turn instead of killing a worker's
roster row (#244) and stops inventing wakes it cannot observe (#243), a spawn timeout no longer
writes an activity word into a roster state (#241), `tower_test` no longer fails a suite that
succeeded (#236), `lock-holds.jsonl` is bounded and sampled newest-first (#224), and a tool only
reads the catalogs its decision needs (#239, first half).

The checks this block records are the ones the tree can prove, named by pattern rather than by the
run's own counts: every `tests/*.test.mjs` file for the offline suite (in the six sequential
batches of `npm run test:shards`, the constrained-Windows path) and every
`tests/property/*.prop.mjs` file for the property tier. The focused files, the failing-case list
and the mount-smoke checks live in the CI job log; the measured totals for this release are in the
newest row of [COMPATIBILITY.md](../COMPATIBILITY.md).

Two integration defects this wave found only when the branches met, both fixed before the release:
the config-surface property pinned the section table at sixteen entries after `lockHolds` made it
seventeen (`config-resolution.prop.mjs` now names the new section in the same change that adds it),
and the 5 MiB seed in `doctor-ownership.test.mjs` could land exactly on the ceiling and flake the
`size > 5 MiB` assertion (F135).

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs). The cases that prove each 2.9.10 item run
inside the files named in the block's first paragraph; the tool-card work from 2.9.9 is unchanged
and keeps the record it wrote below.

### 2.9.8 release evidence (2026-11-22)

2.9.8 closes the fifteen issues filed from the two retros about how the tool surface behaves
under real use: a bounded blocking wait and per-agent read views, a reviewer-owned read-only
execution surface with citable `runId`s, batched `tower_mission` plus a plan `dry_run`,
link-safe teardown, and one shared process-tree kill. Release preparation re-ran the gates
below on the same bounded runner and machine as the 2.9.7 block; the run's own counts and
durations stay in the CI job log:

> Scope of the tree-kill evidence in this block: it was produced on a Windows host, and the
> `interruption.test.mjs` fixture deliberately spawns its grandchild **without** `detached`, so
> the F105 proof covers the win32 ordering and an ordinary POSIX group kill. It does **not**
> cover a POSIX descendant that calls `setsid(2)`; that gap is F107, filed from the Linux legs
> of the gate on PR #226 and fixed with the `ps`-enumerated sweep described above. The facts
> below are the 2.9.8 record and were not recomputed after F107 added
> [`process-tree.test.mjs`](process-tree.test.mjs).

The checks this block records are the ones the tree can prove: its surface figures are re-measured
by `npm run docs:check`, and `scripts/check-docs.mjs` refuses the run-local counts and
durations it used to restate, so the suites are named by pattern instead — every
`tests/*.test.mjs` file for the offline suite and every `tests/property/*.prop.mjs` file for the
property PR tier. The focused files, the failing-case list and the mount-smoke checks are the
run's own record and live in the CI job log.

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs). The 2.9.8 cases run inside the
batches: the automatic-event contract (closed catalog, relationship routing, one durable notice,
one best-effort idle/busy/absent/cold wake attempt, pure inbox reads and explicit acknowledgement),
including an unreadable activity catalog never claiming a wake and a mission reaching `inactive`
only after its live row settles, in [`automatic-events.test.mjs`](automatic-events.test.mjs) and
[`automatic-events-apply.test.mjs`](automatic-events-apply.test.mjs); the closed `tower_verify` whitelist (path rule, closed kind
union, argument arrays only, one `shards` batch), the reviewer-only enforcement, and the
mission binding that refuses a reviewer assigned to another mission before touching its
worktree, in [`verify.test.mjs`](verify.test.mjs); the real-OS proof that a timed-out run's
grandchild cannot write its sentinel after the 3 s discovery timeout, with a start marker as
the vacuity guard, in [`interruption.test.mjs`](interruption.test.mjs); a `runId` that must
exist in the mission's `testRuns` before any state is written, plus the advisory
`checks-unverified` warning that never becomes a blocker, in
[`evidence.test.mjs`](evidence.test.mjs); the plan-time scope validation and its plan/widen
next actions, in [`scope-reach.test.mjs`](scope-reach.test.mjs); link-aware teardown
(unlink the recorded junction alone, keep a checkout that holds an unrecorded one, remainders
handled without recursion), in [`cleanup.test.mjs`](cleanup.test.mjs); and the registered-tool
surface for the new optional `orphans` input, in [`tool-schemas.test.mjs`](tool-schemas.test.mjs).
<!-- tower-surface-history 2026-11-22: what the 2.9.8 tree measured at its release; #219 re-pinned the ladder afterwards -->

The supporting static gates also pass on that tree: `npm run docs:check`, every
`npm run docs:check:generated:<name>` target (`tools`, `events`, `shapes`, `config`,
`blockers`, `types`, `locale`, `components`), `npm run types:check`, `npm run types:coverage`,
`npm run types:strict:check`, `npm run architecture:check`, `npm run surface:check`,
`npm run blockers:check`, `npm run shape:audit`, `npm run deny:check`, `npm run pack:check`,
`npm run domain:check` and `npm run support:check`. The 2.9.8 surface itself did not move in
release preparation beyond what the fix missions re-pinned: at that release `host:active` read
15 tools / 23,699 B, the build surface read 23 tools, and
[`scripts/surface-baseline.json`](../scripts/surface-baseline.json) still matched the committed
classification.

### 2.9.7 release evidence (2026-11-21)

2.9.7 makes a planned mission's fence editable, adds the `deferred` ordering flag, allows
`planned ↔ paused`, and makes the widen `allowMissingScope` hatch reachable through the
registered tool; a `**` plan now warns from the sanctioned blocker registry, and the mission
summary shows the persisted `deferred` field. Release preparation re-ran every number below
on the same bounded runner and machine as the 2.9.6 block; declarations are counted, so the
one skip is included in the total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Focused gate (6 files) | `node --test tests/domain-missions.test.mjs tests/protocol.e2e.test.mjs tests/state-machine.test.mjs tests/tool-schemas.test.mjs tests/surface.test.mjs tests/exposure.test.mjs` | **57** | 57 pass, 0 fail |
| Property PR tier (12 files) | `npm run test:property` | **124** | 124 pass, 0 fail (124 × 3 seeds × 100 runs = 37,200 generated inputs) |
| Bounded offline suite, all 126 files | `npm run test:shards` (six sequential batches of at most 25 files) | **1383** | 1382 pass, 1 skip, 0 fail |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs). The 2.9.7 cases run inside the
batches: a planned scope edit staying `planned` with `scopeGeneration` +1, the widen
overlap skipped for `deferred` and paused missions while a real in-flight overlap still
rejects, `planned → paused` requiring `pause_cause` and `paused → planned` clearing it
without authorization in [`domain-missions.test.mjs`](domain-missions.test.mjs) and
[`state-machine.test.mjs`](state-machine.test.mjs); the registered-tool end-to-end proof
that `tower_mission({ scope, allowMissingScope: true })` widens to a path that does not
exist yet, the `broad-scope` plan warning with its quiet counterpart, and the raw-state
proof that `deferred` is stored while `allowMissingScope` is not, in
[`protocol.e2e.test.mjs`](protocol.e2e.test.mjs); the two-mission batch that must not repeat
a same-batch companion id in the warning, and the split shape/status deferral refusals
(F98, F99); `deferred` reachable through `tower_inspect`; the transition-tool reachability
of `planned ↔ paused` in [`exposure.test.mjs`](exposure.test.mjs); each warning row's own
generated paragraph (including the plan-only `broad-scope` text) in
[`blocker-registry.test.mjs`](blocker-registry.test.mjs); and the regenerated shape
reference in [`shapes.md`](../docs/reference/shapes.md). The supporting static gates also
pass on this tree: `npm run docs:check`, every `npm run docs:check:generated:<name>` target
(`tools`, `events`, `shapes`, `config`, `blockers`, `types`, `locale`, `components`),
`npm run types:check`, `npm run types:coverage`, `npm run architecture:check` and
`npm run surface:check`. The 2.9.7 surface itself did not move in release preparation: M147
re-measured the ladder and re-pinned [`scripts/surface-baseline.json`](../scripts/surface-baseline.json)
with the date and reason on the record, and the committed baseline still matches.

### 2.9.6 release evidence (2026-11-20)

The bounded suite is **126 `tests/*.test.mjs` files**, run as six sequential `node --test <files...>`
batches through the bounded runner (`npm run test:shards`, 25 files per batch) on Windows 11 with Node
`v25.8.1` (never an unbounded `npm test`). Declarations are counted, so the one skip is included in the
total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, all 126 files | `npm run test:shards` (six sequential batches of at most 25 files) | **1342** | 1341 pass, 1 skip, 0 fail |
| Property PR tier (12 files) | `npm run test:property` | **121** | 121 pass, 0 fail (121 × 3 seeds × 100 runs = 36,300 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 16/16 default tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.5` (71.1 s) |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32). No file is
excluded from the batches: `concurrency.test.mjs`, `lock-heartbeat.test.mjs`,
`git-mutex-budget.test.mjs`, `lock-kernel.test.mjs` and `roster-watchdog.test.mjs` run inside them and
passed. The 2.9.6 cases run inside the batch as well: the bounded worktree-removal retry, the dry-run
`archivePreview`, unmatched `exclude` ids and the opt-in orphan sweep with its protections in
[`cleanup.test.mjs`](cleanup.test.mjs) and [`archive.test.mjs`](archive.test.mjs); the awaiting-teardown,
`worktrees-orphans` and `foreign-capabilities` advisories, the capability stance inventory and the
shared cordis loader reader in [`doctor-ownership.test.mjs`](doctor-ownership.test.mjs); the
reviewed-pin deny guard in [`deny-surface.test.mjs`](deny-surface.test.mjs); the subagent package that
the auto-review stance imports; and the native tool-card, toast and dock chrome in
[`ui-bundle.test.mjs`](ui-bundle.test.mjs).

### 2.9.5 release evidence (2026-11-19)

The bounded suite is **126 `tests/*.test.mjs` files**, run as six sequential `node --test <files...>`
batches through the bounded runner (`npm run test:shards`, 25 files per batch) on Windows 11 with Node
`v25.8.1` (never an unbounded `npm test`). Declarations are counted, so the one skip is included in the
total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, all 126 files | `npm run test:shards` (six sequential batches of at most 25 files) | **1280** | 1279 pass, 1 skip, 0 fail |
| Property PR tier (12 files) | `npm run test:property` | **121** | 121 pass, 0 fail (121 × 3 seeds × 100 runs = 36,300 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 16/16 default tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.3` (91.1 s) |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32). No file is
excluded from the batches: `concurrency.test.mjs`, `lock-heartbeat.test.mjs`,
`git-mutex-budget.test.mjs`, `lock-kernel.test.mjs` and `roster-watchdog.test.mjs` run inside them and
passed. The F87 cases in [`workspace-lock.test.mjs`](workspace-lock.test.mjs) (recovery through the real
`tower_recover` tool path, the 30 s torn grace, and the unreadable/live-holder refusals) and the two F85
cases in [`ui-bundle.test.mjs`](ui-bundle.test.mjs) (the live UI key table derives from the bundle's
`TOOL_NAMES`, plus the negative proof) run inside the batch and passed. These were the 2.9.5
totals, and this block is their record: later releases keep their own numbers in their own blocks,
the newest block above records only what the tree can prove, and each run's declaration counts live
in the CI job log. The W5 table below is the historical record of `feat/2.8.0-structure` at
`bad249c` and is kept as written.

### 2.9.4 release evidence (2026-11-19)

The bounded suite is **126 `tests/*.test.mjs` files**, run as six sequential `node --test <files...>`
batches through the bounded runner (`npm run test:shards`, 25 files per batch) on Windows 11 with Node
`v25.8.1` (never an unbounded `npm test`). Declarations are counted, so the one skip is included in the
total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, all 126 files | `npm run test:shards` (six sequential batches of at most 25 files) | **1271** | 1270 pass, 1 skip, 0 fail |
| Property PR tier (12 files) | `npm run test:property` | **121** | 121 pass, 0 fail (121 × 3 seeds × 100 runs = 36,300 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 16/16 default tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.3` (78.7 s) |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32). No file is
excluded from the batches: `concurrency.test.mjs`, `lock-heartbeat.test.mjs`,
`git-mutex-budget.test.mjs`, `lock-kernel.test.mjs` and `roster-watchdog.test.mjs` run inside them and
passed. These were the 2.9.4 totals, and this block is their record: later releases keep their own
numbers in their own blocks, the newest block above records only what the tree can prove, and each
run's declaration counts live in the CI job log. The W5 table below is the historical record of
`feat/2.8.0-structure` at `bad249c` and is kept as written.

### 2.9.3 release evidence (2026-11-18)

The bounded suite is **126 `tests/*.test.mjs` files**, run as six sequential `node --test <files...>`
batches through the bounded runner (`npm run test:shards`, 25 files per batch) on Windows 11 with Node
`v25.8.1` (never an unbounded `npm test`). Declarations are counted, so the one skip is included in the
total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, all 126 files | `npm run test:shards` (six sequential batches of at most 25 files) | **1267** | 1266 pass, 1 skip, 0 fail |
| Property PR tier (12 files) | `npm run test:property` | **121** | 121 pass, 0 fail (121 × 3 seeds × 100 runs = 36,300 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 16/16 default tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.3` (65.5 s) |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32). No file is
excluded from the batches: `concurrency.test.mjs`, `lock-heartbeat.test.mjs`,
`git-mutex-budget.test.mjs`, `lock-kernel.test.mjs` and `roster-watchdog.test.mjs` run inside them and
passed. These were the 2.9.3 totals; the W5 table below is the historical record of
`feat/2.8.0-structure` at `bad249c` and is kept as written.

### 2.9.2 release evidence (2026-11-18)

The bounded suite is **125 `tests/*.test.mjs` files**, run as five sequential `node --test <files...>`
batches on Windows 11 with Node `v25.8.1` (never an unbounded `npm test`). Declarations are counted, so
the one skip is included in the total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, all 125 files | five sequential batches, `node --test --test-reporter=tap <files>` | **1252** | 1251 pass, 1 skip, 0 fail |
| Property PR tier (12 files) | `npm run test:property` | **121** | 121 pass, 0 fail (121 × 3 seeds × 100 runs = 36,300 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 16/16 default tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.3` (79.1 s) |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32). No file is
excluded from the batches: `concurrency.test.mjs`, `lock-heartbeat.test.mjs`,
`git-mutex-budget.test.mjs` and `roster-watchdog.test.mjs` run inside them and passed. These were the
2.9.2 totals; the W5 table below is the historical record of `feat/2.8.0-structure` at `bad249c` and is
kept as written.

### 2.9.1 release evidence (2026-11-17)

The bounded suite is **124 `tests/*.test.mjs` files**, run as five sequential `node --test <files...>`
batches on Windows 11 with Node `v25.8.1` (never an unbounded `npm test`). Declarations are counted, so
the one skip is included in the total:

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, all 124 files | five sequential batches, `node --test --test-reporter=tap <files>` | **1168** | 1167 pass, 1 skip, 0 fail |
| Survey-spawn contract | `node --test tests/tool-schemas.test.mjs tests/spawn.mock.test.mjs tests/roster-reserved.test.mjs` | 25 | 25 pass (`tower_spawn` reports `worktree: null` for a survey and still satisfies the real spawn schema) |
| Property PR tier (12 files) | `npm run test:property` | **119** | 119 pass, 0 fail (119 × 3 seeds × 100 runs = 35,700 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 16/16 default tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.3` (63.9 s) |

The single skip is still the POSIX-only `TMPDIR` guard in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32). No file is
excluded from the batches: `concurrency.test.mjs`, `lock-heartbeat.test.mjs` and
`git-mutex-budget.test.mjs` run inside them and passed. These were the 2.9.1 totals; the W5 table
below is the historical record of `feat/2.8.0-structure` at `bad249c` and is kept as written.

### W5 integration evidence (#M77, v2.8.0 debt close-out)

This is the final W5 integration record for the branch that carries the M75 structure split and the M76
bounded-activity/advisory-budget/Windows-flake work. It was taken from a clean worktree of
`feat/2.8.0-structure` at `bad249c` (M75 + M76 merged) on Windows 11 with Node `v25.8.1`, npm `11.21.2`
and 24 logical CPUs. Every number below is a Node `--test` declaration count, so skipped declarations
are included. It is history: the newest evidence block above records only what the tree can prove,
and that run's declaration counts live in the CI job log.

| Run | Command | Declarations | Result |
|---|---|---|---|
| Bounded offline suite, 110 of the 113 files (excludes `git-mutex-budget.test.mjs`, `lock-heartbeat.test.mjs`, `concurrency.test.mjs`) | eight sequential chunks of 12–14 files, `node --test --test-reporter=tap <files>` | **1019** | 1018 pass, 1 skip, 0 fail |
| `git-mutex-budget.test.mjs` isolated | `node --test tests/git-mutex-budget.test.mjs` | 3 | 3 pass |
| `lock-heartbeat.test.mjs` isolated | `node --test tests/lock-heartbeat.test.mjs` | 8 | 8 pass |
| `concurrency.test.mjs` isolated | `node --test tests/concurrency.test.mjs` | 11 | 11 pass |
| **Offline suite, all 113 files** | bounded chunks + the three isolated runs | **1041** | **1040 pass, 1 skip, 0 fail** |
| Property PR tier (11 files) | `npm run test:property` | **117** | 117 pass, 0 fail (117 × 3 seeds × 100 runs = 35,100 generated inputs) |
| Mount smoke | `npm run smoke:mount` | — | 28/28 tower tools, 3 skills, 4 presets (4 distinct labels), `/tower` present, 1 top-level bundle row on pinned `@deepseek-ai/dsh@0.2.2-rc.1` |

The single skip is the POSIX-only `TMPDIR` guard case in
[`tests/live-harness.test.mjs`](live-harness.test.mjs) (declared with `skip:` on win32); it is counted,
not dropped. The bounded suite is chunked deliberately: the three excluded files are the documented
Windows isolation cases (the known parallel-run hang and the two load-sensitive lock/parallel-writer
suites), and serialising groups of files keeps a full parallel pass from accumulating rename/unlink
pressure across all 113 files at once. The three isolated runs are executed one at a time.

Every static gate in `npm run check` (the whole chain except its two test commands) plus the CI-only
release check exited 0 in that same checkout:

<!-- tower-surface-history 2026-11-12: the W5 static-gate table records that run's own surface line -->

| Group | Commands | Exit |
|---|---|---|
| Generated references | `docs:check:generated`, `:tools`, `:config`, `:events`, `:blockers`, `:types`, `:components`, `:locale`, `:shapes` | 0 |
| Docs, components, blockers, shapes | `docs:check`, `docs:check:philosophy`, `docs:check:components`, `blockers:check`, `shape:audit` | 0 |
| Surface, pack, workflow, support | `surface:check` (57 keys / 16 sections / 29 tools, 12 visible), `pack:check` (337 files), `workflow:check` (3 canonical legs, 4 legacy contexts, 15 SHA pins), `support:check` (Node >=24.9, DSH 0.2.2-rc.1) | 0 |
| Architecture, types, domain | `architecture:check` (2 waivers), `types:coverage` (181/181), `types:strict:check` (10 pinned), `types:check` (main, strict, declarations), `domain:check` (42.3% pure) | 0 |
| Release claim | `release:check` | 0 (one expected `version-not-bumped` warning; this branch does not bump the version) |

The W5 `workflow:check` row records that run's numbers (3 canonical legs, 4 legacy contexts, 15 SHA
pins). W5-D then deleted the frozen legacy job, so the final contract is 4 required contexts (`mount`
plus the three canonical legs) and 13 SHA pins.

Environment caveats and residual known failures: the only non-pass declaration is the Windows
`# SKIP` above; the bounded, isolated and property runs have no failing or cancelled declarations.
`git-mutex-budget.test.mjs` (3/3) and `lock-heartbeat.test.mjs` (8/8) are green when run alone but are
not part of the bounded parallel chunk run, per the residual Windows constraint documented in
[Windows fallback](#windows-fallback). `release:check` intentionally warns because the version stays
`2.7.1` on this debt branch. The `COMPATIBILITY.md` `0.2.2-rc.1` row predates W5 and still records the
pre-W5 counts (976 offline tests / 111 property cases); it is outside this evidence update and must be
refreshed when the release is cut. The evidence run left the worktree clean: nothing was pushed,
merged or released.

## 2. Real Web runtime (isolated profile)

Purpose: verify command registration, real `agent.steer`, `ctx.goals`, the guard, and tool output. It uses **another profile and another port**, so your active profile is untouched.

### Install the live harness (reproducible, once)

```powershell
npm ci --prefix tests/live                 # Playwright version pinned in tests/live/package-lock.json
npx --prefix tests/live playwright install chromium
```

The live scripts resolve `playwright` from `tests/live/node_modules` first, then from `NODE_PATH`. A global install still works as a fallback (`npm root -g` prints the directory; put it on `NODE_PATH`), but the local install is the supported path: the root `npm ci` deliberately downloads neither Playwright nor a browser.

### Create the throwaway profile

```powershell
# 1) Create a throwaway profile from the shipped web template
#    (do not use `desktop`: it can only be started by the Electron app)
dsh --profile towertest --from-default-profile web --dump-config
# 2) Add this repository to that profile (the repo root is the bundle root;
#    it is registered into dsh.profile.bundles automatically)
dsh plugin --profile towertest add <repo-root>
# 3) Start the isolated server (note the tokenized URL it prints)
dsh --profile towertest --port 59001 --no-open
```

### Run the live suite

`npm run test:live` validates the environment and the Playwright resolution before anything runs. A missing install prints the two commands above and exits 2; it never prints a `MODULE_NOT_FOUND` stack.

```powershell
# A disposable DSH_HOME, always under the OS temp directory (never ~/.dsh):
$env:DSH_LIVE='1'
$env:DSH_HOME=(New-Item -ItemType Directory "$env:TEMP\dsh-live-$(Get-Random)").FullName
# The tokenized URL printed by the isolated server in step 3:
$env:DSH_TEST_URL='http://127.0.0.1:59001/?token=<token printed at boot>'
# Optional: the host build under test, named on the first output line:
$env:DSH_HOST_VERSION='0.3.0-rc.4'
# Optional: the writable documents directory used to seed the first-use
# Workspace (absolute). Defaults to <DSH_HOME>/documents.
$env:DSH_LIVE_DOCUMENTS_DIR="$env:DSH_HOME\documents"

node tests/live/run.cjs                       # boot smoke against DSH_TEST_URL (default)
node tests/live/run.cjs --check               # environment + resolution only, no browser, < 10 s
node tests/live/run.cjs --script command      # the /tower command acceptance
node tests/live/run.cjs --list                # the selectable scripts
```

`DSH_HOME` must exist and resolve under `os.tmpdir()`. The guard refuses the operator's real `DSH_HOME` and any profile under `$DSH_HOME/profiles`; the error names `npm run test:live`. The first line of live output names the resolved home and host version, for example `live: DSH_HOME=/tmp/dsh-live-abc host=0.3.0-rc.4`.

Browsers come from Playwright by default; set `DSH_TEST_CHROME` to force a specific executable. The individual scripts still run with `node tests/live/<name>.cjs` once the same environment is exported.

The browser run is **nightly-only** in CI: `.github/workflows/test.yml` schedules it against a pinned host matrix (`live (0.3.0-rc.4)`) and keeps only `node tests/live/run.cjs --check` on push (no browser). The `nightly` script is the CI orchestrator that provisions the throwaway profile, boots the server, and runs `boot-smoke`.

`nightly` also seeds a default Workspace for a first-use CI runner (#47). An Ubuntu runner has no xdg Documents directory, so `@deepseek-ai/dsh-api-workspace-controller` cannot resolve its first-use workspace: the Web shell parks on the Preview Notice / "Choose workspace" state and the composer never renders (a Windows machine resolves Documents, which is why this was CI-only). The orchestrator creates a writable documents directory — `DSH_LIVE_DOCUMENTS_DIR` when set (must be absolute), otherwise `<DSH_HOME>/documents` — and writes a loader overlay at `<DSH_HOME>/workspace-override.patch.yml`:

```yaml
- id: workspace-controller
  config:
    documentsDirectory: '<absolute path>'
```

It passes that file to the host server as `--patch <overlay>`, a launcher flag that must precede the inner app flags (`--port`, `--no-open`). The profile's own layers stay untouched, and the run logs the documents directory and overlay path (paths only, no secrets). To boot the same way by hand, create the directory and the overlay, then add `--patch <overlay>` to the step-3 command. This is how CI gets a usable default Workspace instead of the notice.

`boot-smoke` requires the composer as its success target: a shell that rendered only the sidebar is a broken boot, not a pass. After navigation it waits up to 15 s for the first render to show either the composer or a visible Preview Notice button with the exact label `Continue` / `继续`; if the notice is present it is clicked and the log records `dismissed:preview-notice` (a present-but-unclickable notice is recorded too). Readiness is then a bounded poll for the composer alone; set `DSH_LIVE_BOOT_TIMEOUT_MS` to override the 60 s timeout (milliseconds, clamped to 1000–600000; an unset or invalid value falls back to the 60 s default). The page signals log both sidebar markers (`New Session` and `新会话` as `newSessionEnglish` / `newSessionChinese`, with `newSession` true for either) plus whether a Preview Notice or a Choose-workspace state is still visible. It always writes `tests/live/boot-smoke.png` and `tests/live/boot-smoke.log`; a failure logs the page signals, a redacted `body.innerText` snippet (URLs and `token=` values become `<redacted>`), and the full non-benign page/console errors. The nightly job uploads both files with `if: always()` as the `live-boot-diagnostics` artifact (7-day retention), so a red nightly is diagnosable from the run page even though it cannot be reproduced on push.

### Command semantics (no model required)

```powershell
$env:DSH_TEST_URL='http://127.0.0.1:59001/?token=<token printed at boot>'
node tests/live/run.cjs --script command
```

The script opens a new session and submits `/tower on 继续`, `/tower`, `/tower off 继续`, and `/tower 继续` in order, saving screenshots and a log under `tests/live/`.

### Model-driven tools and guard (requires a usable account)

The `towertest` profile name is not `desktop`, so the account route is unavailable by default. Mount the account platform with the overlay:

```powershell
dsh --profile towertest --patch <repo-root>\tests\live\account.patch.yml --port 59002 --no-open
$env:DSH_TEST_URL='http://127.0.0.1:59002/?token=<token printed in the previous step>'
node tests/live/run.cjs --script model
```

`model.cjs` asks the model to: `tower_mode` with `active: true` and a reason → read `tower_mode` → call `create_goal` (must be denied by the guard) → `tower_mode` with `active: false` and a reason.

### Hot reload and the root Tower UI (dev runtime)

`npm run dev:hmr` enables the DSH HMR service for this repository in the selected profile (idempotent; supports `--dry-run` and `--remove`; needs one restart). See `docs/guide/hot-reload.md` for the profile patch details.

- `node tests/live/run.cjs --script hmr` — opt-in live acceptance for `/tower reload` and the `tower_reload` tool. It drives only `DSH_TEST_URL`; a missing `DSH_TEST_URL` prints SKIP and exits 0, and a missing Playwright install prints the two setup commands and exits 2. Set `DSH_TEST_HMR_ROOT` to a scratch copy under `%TEMP%` when you want the script to touch a watched file.
- `node tests/live/run.cjs --script ui-slots` — read-only check for the root `dsh-tower` Client entry and internal UI chunks (no separate UI package since 3.0.0 #276): it binds a session with a bare `/tower`, then verifies the state-aware dock chip, tool cards and `window.__TOWER_UI_DIAG__` registrations. `DSH_TEST_EXPECT_HINT=1` makes a missing dock entry a failure; `DSH_TEST_EXPECT_MODE=1` also requires the `Tower · on` chip. A legacy profile still listing `dsh-tower-ui` gets doctor's `legacy-ui-bundle` warning; remove it with `pnpm remove dsh-tower-ui` or the DSH plugin CLI instead.

Neither live script touches the desktop profile or the live `$DSH_HOME` session state.

### Cleanup

```powershell
# After stopping the servers:
Remove-Item -Recurse -Force "$env:USERPROFILE\.dsh\profiles\towertest"
Remove-Item -Recurse -Force $env:DSH_HOME   # the disposable temp home from this run
# Delete only the sessions created by this test run; never delete by timestamp,
# and remove the test entries left in $DSH_HOME/tower-mode/modes.json.
```

`*.log`, `*.png`, and `backup/` under `tests/live/` are local acceptance artifacts. They are excluded by `.gitignore` and never enter the repository.

### Diagnostic and repair scripts (`tests/live/`)

These are read-only diagnostics (except `repair-session.cjs`) against the DSH home whose sessions you inspect, usually the operator's real `$DSH_HOME`. They are opt-in (`DSH_LIVE=1`) but deliberately do **not** go through the live-suite isolation guard: the live suite must run only against a temp home, while a diagnostic has to read the real one. They resolve `$DSH_HOME` from the environment and derive the session directory from the **current working directory** by default; set `DSH_SESSION_ROOT` to override.

- `scan-session.cjs <text>` — search all session logs for a text fragment (decodes concatenated zstd frames).
- `dump-session.cjs <session-suffix> <from> <to>` — print events by sequence number; useful for locating a malformed message.
- `validate-messages.cjs <session-suffix>` — verify every user/assistant/system/tool message and inbox splice has an `id` and `role` (`problems=0` means clean).
- `repair-session.cjs <session-suffix>` — repair the 1.0.0 `missing field role` corruption: it only accepts exactly two role-less user messages, backs up the original under `tests/live/backup/`, replaces it atomically, and writes a validation copy under a fresh session id.
- `steer-role.cjs` — isolated Web regression for 1.0.1: `/tower 这是一条测试消息` must produce a normal model reply.

## 3. Manual acceptance checklist for a desktop install

After installing/restarting desktop (Host plugins load at process start, so a code change requires a DSH restart):

> The desktop Web UI answers plain browsers with 401 (it requires the boot token), so automation cannot type `/tower` for you. Items 1–4 must be typed by a human in the desktop composer. Items 5–8 can be verified by calling `tower_mode` directly (`active: true|false` with a non-empty `reason` for a write; omit `active` to read), by a human or by the model.

1. `/tower` → mode on; `tower_mode` reports `mode:"on"`.
2. `/tower on 继续` → mode on, and “继续” becomes the next user message.
3. `/tower off 继续` → mode off, and “继续” becomes the next user message.
4. `/tower 继续` → mode on with the instruction forwarded.
5. While the mode is on: `create_goal`, `todo_write`, `spawn_teammate`, and `update_goal(resume)` are refused by the guard.
6. With an active goal: after `/tower on`, the goal becomes paused (`tower_mode.pausedGoal` is set).
7. After `/tower off`, `todo_write` works again and the tower guard no longer blocks `update_goal`.
8. After a restart, `tower_mode` is still on for the same session id (`$DSH_HOME/tower-mode/modes.json`).
9. With `allowAgentControl: true`, a `tower_mode` write (`active: true|false` plus a reason) changes the mode; with the default `false` the write is refused with `not-authorized` while the read still works.
10. Full chain: `tower_init → plan → spawn(worker) → inbox → complete → spawn(reviewer) → review → preflight → merge → teardown`, exercising the blocker/failure codes listed in [docs/reference/blockers.md](../docs/reference/blockers.md) (the repository `README.md` states the live surface).
