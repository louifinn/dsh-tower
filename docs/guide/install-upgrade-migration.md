# Install, upgrade and migration

## Requirements

- DSH **`0.3.0-rc.2`+ with `ctx.ptcRuntime`** (hard 3.0.0 Host floor; the installed verified build is `0.4.0-rc.1`); see
  [COMPATIBILITY.md](../../COMPATIBILITY.md) for the builds actually verified per release. A missing/unsupported service fails startup with `host-unsupported` and doctor's `ptc-runtime` row, with no legacy fallback.
- Node.js 24.9+
- Git (local worktrees; branch landing needs no network access; the optional PR landing feature you configure pushes to your git remote and calls GitHub through REST or the `gh` CLI)

## Install

```bash
dsh plugin --profile web add dsh-tower
```

Or inside DSH: `plugin_manager({ action: "install_bundle", target: "dsh-tower" })`. From a checkout:

```bash
dsh plugin --profile web add github:louifinn/dsh-tower
```

The Host plugin loads at DSH startup: **restart DSH after install or update**.

## Upgrade

### Upgrading from 3.0.0-rc.6 to 3.0.0-rc.7 (pre-release): namespace safety, torn commit-lock recovery, reviewer turns and manual-wake closure (#469, #459, #461, #423)

`3.0.0-rc.7` is the next pre-release candidate after `3.0.0-rc.6`. It delivers only bounded defect
fixes and test-only guard hardening (#469, #459, #461, #464, #423; missions M379–M383) plus a
docs-only ADR 0030 record update (#472); it does not re-list 3.0 behavior and adds no feature.
It is a pre-release for npm `next` only, **never** `latest`; `latest` stays on 2.16.0 until stable
3.0.0 ships, and rc.7 is not stable 3.0.0. Per
[ADR 0024](../adr/0024-release-channels-and-issue-delivery.md), cutting rc.7 resets the 72-hour
soak, which restarts from rc.7 publication. This page describes the candidate; it does not claim
that rc.7 is published, tagged, CI-green or has a GitHub Release, and it does not claim that 3.0.0
is stable. All rc.1 breaking changes and migration steps, the rc.2 platform-shell behavior, the
rc.3 guards, rc.4 default-on automatic cleanup and the rc.5/rc.6 stability, host adaptation and
ownership/recovery behavior still apply.

**No data migration; schema stays v5 and the configuration surface is unchanged.** State stays
schema **v5** on your existing state. rc.7 adds no runtime configuration key, default, migration
command, model-facing tool, approval gate or UI layout. Config stays at **83** keys in **24**
sections, `tower_script` stays at **71** methods in **15** namespaces (tower 71, worker 28,
reviewer 26, survey 25, survey-sandbox 25), registered tools stay **3** with **2** mounted by
default, visible components stay **12**, process-local events stay **28**, durable automatic
events stay **16 typed names from 9 sources**, stable tool error codes stay **60**, and the
blocker/failure registry stays at **49** codes (33 gate, 15 merge, 3 rebase). The only state-shape
addition is evidence on the existing turn record (#461): `acceptedReviewId` and `acceptedReviewAt`
are optional additive fields on the schema v5 turn, so older documents and closed turns stay
valid and no existing field is rewritten by a migration. The `commitLock` `bytes`/`mtime`/
`mtimeMs` facts reported by `tower.repo.doctor({})` (#459) are a read-only derived report, not a
new state field. You do not need to hand-edit `state.json` or add runtime configuration. Reinstall
or update the package normally (or with the upgrade script below), restart DSH, refresh an open
Web Client page, and confirm `tower_mode` reports `pluginVersion: "3.0.0-rc.7"`. The 3.0.0 Host
floor is unchanged at DSH **`0.3.0-rc.2`+ with `ctx.ptcRuntime`**, the installed and verified pin
remains DSH **`0.4.0-rc.1`**, and Node.js **24.9+** is unchanged.

> **Rollback safety.** Keep a pre-upgrade `state.json` backup as usual. rc.7 runs no migration and
> rewrites no historical record; it only adds optional turn evidence when a reviewer verdict is
> accepted. If a rollback to rc.6 is required, restoring that backup is the supported data path
> rather than hand-editing fields rc.7 wrote.

> **Upgrade warning — automatic cleanup remains on by default with no grace period.**
> rc.7 continues to include the automatic cleanup introduced in rc.4 (#405–#413), with the same
> five `worktrees.autoCleanup` keys and defaults. An already-attached rc.4, rc.5 or rc.6 deployment
> keeps its effective settings. If you are upgrading from rc.3 or earlier, or have not yet attached
> a build that contains this feature, the full pre-attach warning in the rc.4 section below still
> applies: once the upgraded build is started and the Host plugin is attached, the first real
> cleanup trigger can immediately reclaim **pre-existing** eligible records with no migration
> marker, grace period or existing-stamp requirement. To keep old checkouts, set effective
> `worktrees.autoCleanup.enabled: false` in profile and/or repository config
> (`<git-common-dir>/dsh-tower/config.json`) **before starting and attaching that build**. Clean
> checkouts already deleted by cleanup cannot be recovered by Tower. See the
> [Automatic cleanup guide](automatic-cleanup.md) for the evidence rules and limits.

**What changes for operators, plans and reviewers.** These are behavior consequences of the fixes,
not data transformations; rc.7 runs no migration command and invents no historical facts.

- **Namespace stringification no longer reaches the RPC bridge (#469).** A `tower.*` namespace is a
  Proxy whose language-level probes now answer locally: `String(tower.verify)`, template
  interpolation, `+ ""`, `toLocaleString()` and `Symbol.toPrimitive` return `tower.<namespace>`;
  `valueOf()` returns the namespace itself; `JSON.stringify` treats it as an empty object; the
  `Object.prototype` reflection helpers (`hasOwnProperty`, `isPrototypeOf`,
  `propertyIsEnumerable`, `__defineGetter__`, `__defineSetter__`, `__lookupGetter__`,
  `__lookupSetter__`) answer from the prototype; and `__proto__` joins `then`, `toJSON`, `inspect`,
  `constructor` and `prototype` as `undefined`. None of these operations dispatches a facade RPC
  any more, so `inspect(tower.verify)` or `String(tower.test)` cannot turn into a call to a
  non-existent `verify.toString`/`test.toString` method whose unknown-method refusal used to kill
  the Host. Genuine unknown method names still dispatch and are refused as `unknown-method`; the
  script fails, the Host stays alive and later scripts run normally. No method was added or
  removed.
- **A torn `state.commit.lock` is recovered only with proof, and the evidence is preserved (#459).**
  `state.commit.lock` is the short-lived mutex around one state rename; a Host restart can leave it
  as zero bytes or truncated bytes, which used to wedge every ordinary mutation behind
  `state-commit-busy` until a manual forced clear. The next state mutation — including the first
  write through `tower.repo.init` — now reaps such a torn/unreadable record automatically, but only
  after proving the previous writer is gone: this mutation holds a fresh `state.lock` record with
  its own token and PID on disk, no PID recoverable from the torn bytes is alive, and the commit
  record's wall-clock mtime is at least the 5000 ms torn grace old and predates that state-lock
  acquisition. The bad bytes are moved to a unique numeric `.recovered-<timestamp><tick>` backup
  (never deleted) and one operator-visible `type:"lock-recovered"` activity row records the lock
  path, backup, bytes, mtime, PID and the proof. The audit row is made durable with the move as a
  pending intent: if appending it fails, the mutation fails closed with `state-io-failed`
  (`details.reason:"commit-lock-recovery-audit-pending"`, naming the backup and the pending
  intent), and the next state mutation appends the pending row before it may commit anything; a
  new live commit mutex that appears in the meantime is recorded against and left byte-identical.
  A live holder (including torn bytes naming a live PID), a parseable record without a provable
  PID, a fresh torn record and a record created after this session took the state lock are never
  auto-reclaimed. When proof is unavailable the lock is preserved and the write is refused:
  `state-commit-busy` names the lock `path`, `bytes` and `mtime`, exposes the exact recovery call
  as `details.recovery` and in `nextAction`, and reports why automatic recovery declined in
  `details.autoRecovery.reason` (`torn-fresh`, `not-torn`, `holder-alive`,
  `no-state-lock-proof`). The explicit recovery call remains the
  `tower.lock.clearStale({ force: true, confirm: "CLEAR_STALE_LOCK" })` call made through the Tower
  script interface inside `tower_script`; without `force` an unreadable record is refused with
  `state-commit-lock-unreadable` naming its path, bytes, mtime and that call, and with `force` its
  exact bytes move to a backup. `tower.repo.doctor({})` remains read-only and now
  reports the mutex's `bytes`/`mtime`/`mtimeMs` in its `commitLock` report; `tower.lock.status({})`
  is read-only too but does not expose those commit-mutex byte/mtime facts; neither moves the
  record. No configuration key or state field is added.
- **A successful reviewer turn is recorded as `completed`, not `died` (#461).** In the operational
  turn ledger (`state.turns`), an accepted reviewer verdict now marks the reviewer's still-open
  turn with `acceptedReviewId`/`acceptedReviewAt` as evidence without closing it. The turn stays
  open while the reviewer is live and closes as `completed` only at its ordinary `report` ending
  through `endAttemptInState`, and only when that same open turn recorded an accepted verdict. A
  report without an accepted verdict, a crash, quota failure, cancellation or interruption keeps
  its `died`/`cancelled`/`interrupted` outcome. Worker turn endings are unchanged:
  `tower.mission.complete` closes `completed`, and a worker report without completion stays `died`.
  Documents without the marker fall back to an accepted reviewer-role review ledger entry for the
  same mission and roster name inside the open turn's window, so a prior turn's verdict can never
  complete a later woken turn. The durable `reviewer-died` hold and the scheduler reconciliation
  mapping outside `state.turns` are unchanged.
- **A manually woken worker or reviewer under a paused scheduler keeps its ownership and closes its
  wake turn truthfully (#423).** A global scheduler pause (`mission.pauseScheduler`,
  `scheduler.workflow.status: "paused"`) is a scheduling gate only: it stops new DAG admission,
  reviewer and merge starts, and never pauses, fences, interrupts or reclassifies an already
  accepted manual wake. Once `agent.send({wake:true})` has registered the durable manual-owned
  attempt and the post-delivery `reconcileWokenTurn` transaction made the worker node
  `active`/owned, repeated attention ticks while the Host catalog proves that attempt live keep
  the manual owner, active node status and open wake turn — no `in-progress-unowned`/
  `active-unowned` attention, no auto-pause, no second worker, no interrupt and no scheduler
  action; repeated live ticks are no-ops. If the catalog cannot confirm a live identity, the
  existing #451 fail-closed rule keeps the durable manual owner `owner-preserved unknown` with
  `manual-owner-preserved-liveness-unknown` attention and never duplicates it. The delivered code
  fix is on the ending side: a manual wake creates no operational `state.attempts` row, so the
  operational resolver never saw its ending and the wake turn could stay open. The new
  `resolveObservedIdleWakeAttemptsInState` (wired into the roster sweep through
  `resolveObservedAttempts`) acts only on an authoritative catalog-idle observation of the bound
  `inactive` roster row for a durable manual-owned plan attempt with no operational row: it
  settles the active manual attempt `terminal`/`failed` (or `completed` only when the mission had
  already completed, merged or been abandoned), keeps `owner: "manual"` with truthful
  `manual-attempt-held` operator-choice attention, and closes the open wake turn `died` with a
  non-null `closedAt` in the same sweep write. A weak, stale or absent observation never closes
  the turn or settles the attempt. For a manually woken reviewer whose accepted verdict already
  settled the attempt `completed` and returned ownership, the same authoritative idle observation
  closes only its linked open wake turn `completed` and leaves the frozen terminal attempt
  unchanged; a repeated idle sweep is a no-op. When the campaign's plan cycle is already archived,
  the sweep hydrates the verified archive read-only and classifies the same idle-wake candidates:
  a terminal-only turn closure leaves the compact closed pointer and archive bytes untouched with
  no duplicate `plan-cycle-<N+1>`, and only an active manual attempt that must be settled restores
  and reopens the archived authority. `tower.mission.complete` still closes the wake turn `completed` and
  atomically returns ownership; an explicit interrupt closes it `interrupted` and fences the bound
  attempt; `mission.update({status:"active"})` on the plan node is still refused with
  `plan-lifecycle-owned` and appends nothing. Non-plan legacy wake turns keep their historical
  behavior.
- **Test-only guard, no runtime behavior (#464).** `tests/property-harness.test.mjs` and its
  source analyzer `tests/property/helpers/harness-guard.mjs` now require every property under
  `tests/property/**/*.prop.mjs` to register through the shared `runProperty` harness with the
  documented tier arithmetic (PR: 3 fixed seeds × 100 generated inputs; long: 1 seed × 2,000
  inputs), reject unallowlisted `numRuns` overrides and direct `fc.assert`/`fc.check` calls
  outside the narrow versioned allowlist for the three legacy `plan-*` files, and compare the
  documented literal input-count figures with counts recomputed from source. This changes tests
  and documentation only; shipped code, configuration, state and tools are unaffected.

**Steps.**

1. **Coming from rc.3 or earlier, act before first attach.** If any pre-existing eligible clean
   merged main worktree, finished survey sandbox, review checkout or leftover shell must be kept,
   set effective `worktrees.autoCleanup.enabled: false` in profile and/or repository config
   **before** starting and attaching rc.7 as described in the rc.4 section below and the
   [Automatic cleanup guide](automatic-cleanup.md). If you already attached rc.4, rc.5 or rc.6, its
   effective cleanup settings continue to apply unchanged; review them with the read-only
   `await tower.repo.cleanup({})` inside `tower_script` at any time.
2. **Update the installed package from the existing rc.6 profile.** Run the rc.7 upgrade script,
   for example from the 3.0.0-rc.7 release checkout; the dry run writes nothing:

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.7
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.7 --apply
   ```

   `--apply` backs up `package.json`/`pnpm-workspace.yaml` as `.bak-3.0.0-rc.7`, pins the
   `dsh-tower` dependency to `3.0.0-rc.7`, appends `|| 3.0.0-rc.7` to the `dsh-tower@…` entry under
   `minimumReleaseAgeExclude`, runs `pnpm install --prefer-offline` in the profile and polls for the
   installed version; it never reloads or starts the Host and restores the profile byte-for-byte on
   failure. A profile's older rc.4 script predates the #416 recovery and may still stop on a
   non-TTY purge refusal or a stale lockfile; prefer the rc.7 script above, or once rc.7 is
   installed rerun the newly installed rc.7 script with `--version 3.0.0-rc.7 --apply`. Then verify
   from the profile directory:

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.7
   ```

3. **Restart DSH and confirm.** Restart DSH after replacing the package (or reload the Host/profile
   if your setup supports it) and refresh an open Web Client page. `tower_mode` should report
   `pluginVersion: "3.0.0-rc.7"` and the expected `allowAgentControl`;
   `inspect(await tower.repo.doctor({}))` inside `tower_script` shows the current
   `ptc-runtime`/`workspace-identity` and conditional rows. No state edit and no migration command
   are required. Existing rc.6 plan records, authority ledgers and `legacy / unknown-provenance`
   labels are read unchanged. If a Host stop left a torn `state.commit.lock`, the next state write
   recovers it automatically only when the proof above holds, keeps the original bytes in a
   `.recovered-*` backup and records a `lock-recovered` activity row; if the write still reports
   `state-commit-busy`, read its `path`/`bytes`/`mtime`, `details.autoRecovery.reason` and
   `details.recovery` and use the named `tower.lock.clearStale({ force: true, confirm:
   "CLEAR_STALE_LOCK" })` call only after confirming no Tower writer is active. Reviewer and
   worker prompts or configuration need no change.
4. **Coming from 2.16.0 or earlier, from rc.1 without later candidates, or if you skipped part of
   the 3.0 migration**, follow the rc.6, rc.5, rc.4, rc.3, rc.2 and rc.1 sections below unchanged,
   using `3.0.0-rc.7` as the target version in their commands. All earlier breaking notes, shell
   and guard behavior, and the rc.4 automatic-cleanup preservation warning still apply.

**Verification caveat.** The real rc.7 mount smoke is measured on a Windows host against DSH
`0.4.0-rc.1`; the POSIX `bash` path remains covered by offline platform tests and the Linux CI
matrix and is not claimed as locally live-verified here. Measured release evidence is recorded in
the newest [COMPATIBILITY.md](../../COMPATIBILITY.md) row. No rc.7 npm publication, tag, CI result
or GitHub Release is claimed by this guide.

### Upgrading from 3.0.0-rc.5 to 3.0.0-rc.6 (pre-release): authoritative plan revisions, attempt ownership and recovery (#443)

`3.0.0-rc.6` is the next pre-release candidate after `3.0.0-rc.5`. It delivers #443, the hot-edit
time domain, durable execution ownership and recovery feature through tickets #444–#455 (missions
M363–M374), plus test-only CI stability hardening; it does not re-list 3.0 behavior. It is a
pre-release for npm `next` only, **never** `latest`; `latest` stays on 2.16.0 until stable 3.0.0
ships, and rc.6 is not stable 3.0.0. Per [ADR 0024](../adr/0024-release-channels-and-issue-delivery.md),
cutting rc.6 resets the 72-hour soak, which restarts from rc.6 publication. This page describes the
candidate; it does not claim that rc.6 is published, tagged, CI-green or has a GitHub Release, and
it does not claim that 3.0.0 is stable. All rc.1 breaking changes and migration steps, the rc.2
platform-shell behavior, the rc.3 guards, rc.4 default-on automatic cleanup and rc.5 stability and
host adaptation still apply.

**No data migration; additive schema v5 and no new runtime configuration.** State stays schema
**v5** on your existing state. The new authority ledgers (`plan.revisionLog[]`, `plan.attemptLog[]`,
`plan.evidenceLog[]`, `plan.legacyResolutions[]`, `plan.cycle` and related additive fields) are
optional and validated fail-closed when present; rc.6 adds no runtime configuration key, default,
migration command, model-facing tool, approval gate or UI layout. Config stays at **83** keys in
**24** sections, registered tools stay **3** with **2** mounted by default, visible components stay
**12**, process-local events stay **28**, durable automatic events stay **16 typed names from 9
sources**, and stable tool error codes stay **60**. The blocker/failure registry grows to **49**
codes (33 gate, 15 merge, 3 rebase), and `tower_script` grows to **71** methods in **15**
namespaces (tower 71, worker 28, reviewer 26, survey 25, survey-sandbox 25) by adding six
tower-only methods listed below. You do not need to hand-edit `state.json` or add runtime
configuration. Reinstall or update the package normally (or with the upgrade script below),
restart DSH, refresh an open Web Client page, and confirm `tower_mode` reports
`pluginVersion: "3.0.0-rc.6"`. The 3.0.0 Host floor is unchanged at DSH **`0.3.0-rc.2`+ with
`ctx.ptcRuntime`**, the installed and verified pin remains DSH **`0.4.0-rc.1`**, and Node.js
**24.9+** is unchanged.

> **Rollback safety.** The new append-only revision, attempt, evidence and cycle ledgers become
> authoritative as rc.6 writes them. Once durable state contains them, rolling back by installing
> an older Tower binary is not a supported data path. Keep a pre-upgrade `state.json` backup and, if
> a rollback is required, restore that backup rather than deleting or hand-editing rc.6 fields.

> **Upgrade warning — automatic cleanup remains on by default with no grace period.**
> rc.6 continues to include the automatic cleanup introduced in rc.4 (#405–#413), with the same
> five `worktrees.autoCleanup` keys and defaults. An already-attached rc.4 or rc.5 deployment keeps
> its effective settings. If you are upgrading from rc.3 or earlier, or have not yet attached a
> build that contains this feature, the full pre-attach warning in the rc.4 section below still
> applies: once the upgraded build is started and the Host plugin is attached, the first real
> cleanup trigger can immediately reclaim **pre-existing** eligible records with no migration
> marker, grace period or existing-stamp requirement. To keep old checkouts, set effective
> `worktrees.autoCleanup.enabled: false` in profile and/or repository config
> (`<git-common-dir>/dsh-tower/config.json`) **before starting and attaching that build**. Clean
> checkouts already deleted by cleanup cannot be recovered by Tower. See the
> [Automatic cleanup guide](automatic-cleanup.md) for the evidence rules and limits.

**What changes for plans, operators and reviewers.** These are behavior and compatibility
consequences of the delivered feature, not data transformations; rc.6 runs no migration command
and invents no historical facts.

- **Authoritative plan revisions (#444).** `mission.hotEdit({ expectedRevision, operations })`
  remains compare-and-set. Each accepted edit advances `plan.revision` once and appends one
  immutable complete revision record with replayable snapshot/digest; refused, stale or invalid
  edits consume no revision number and leave no record. `mission.planDag` can replay a retained
  revision or attempt; missing or legacy revisions report `available:false`. Edits affect only
  not-yet-started dependency-reachable nodes, supersede the old revision's pending automatic
  intents, and never rewrite existing snapshots, evidence or history.
- **Frozen attempts and bound evidence (#445).** A scheduler claim first commits a durable
  scheduler-owned attempt with a non-reused `attemptId`, frozen `planRevision`, node input digest
  and complete input snapshot, then calls the Host. Re-execution is always a new attempt with a
  new snapshot. Review, evidence and landed-merge acceptance are bound to the executed
  `(planRevision, inputDigest, attemptId, reviewedCommit)` tuple: old verdicts remain historical,
  but a new revision or attempt earns its own applicable evidence and cannot inherit a prior pass.
- **Manual ownership is registered and enforced (#446).** On a plan-bearing node, `agent.spawn`,
  warm resume and an eligible `agent.send({ wake: true })` register a distinct manual-owned
  attempt with a frozen current-revision snapshot and audited acquire before any Host launch;
  plain steering of a running owner changes nothing. Unstarted scheduler intents for that node are
  atomically superseded, and manual/taken-over attempts share `spawn.maxLiveWorkers` capacity
  without freeing a slot on transfer. Direct `mission.update`/`mission.updateMany` lifecycle or
  plan-bearing scope patches on plan nodes are refused with guidance to `mission.hotEdit`,
  scheduler gates or ownership-aware operations; non-plan missions keep their legacy manual
  behavior. Integrations that previously patched plan-node lifecycle or scope directly must move
  to those routes.
- **Live transfer and explicit takeover (#447).** On a plan node, `agent.takeover` transfers a
  running scheduler-owned attempt in place (same attempt ID, worker keeps running, no stop, fence
  or restart) with a full audit action and stops scheduler advancement for that node only. On an
  unstarted planned node it atomically supersedes unclaimed pending intents and acquires a fresh
  manual-owned attempt at the current revision. Terminal or ineligible targets and worker/reviewer
  callers are refused with zero writes. A fenced attempt can be replaced only after fresh
  confirmed-stop evidence. Non-plan legacy stale-roster replacement is unchanged.
- **Fence before cancel, first terminal wins, automatic return (#448).** On a plan-attempt-bound
  row, `agent.interrupt` commits `fenced` plus the fence/action audit and cancellation intent
  under the state lock before requesting Host cancellation. A fenced attempt never regains
  mutation rights; timeout, callback return, error or restart does not confirm stop, and late
  completion/failure/verdict/evidence/merge is quarantine-only with no node, evidence, merge,
  ownership or scheduler effect. Only the current owning unfenced attempt may write a terminal
  outcome: the first write wins with an immutable receipt, an identical retry is idempotent and
  writes nothing, and a conflicting outcome is rejected and quarantined. Accepted manual
  completion atomically returns ownership to the scheduler (durable while paused, but no
  automatic next step until resume); failure stays held pending an explicit operator choice.
- **Confirmed stop before replacement (#449).** The new tower-only `agent.confirmStop({ attemptId })`
  appends immutable confirmed-stop evidence only from a fresh authoritative Host subagent-catalog
  observation bound to that attempt and explicitly reporting it inactive. Timeout, callback
  return/error, missing roster/catalog, unreadable catalog, restart or the fence alone is refused
  and writes no confirmation. Confirmation does not unfence or terminalize the old attempt;
  replacement or a fresh `agent.spawn` stays refused until then, and after confirmation the new
  attempt gets a new ID, a current-revision snapshot and new runtime identity while the old
  records stay unchanged. Fenced plan identities are not woken automatically.
- **Explicit failure choices (#450).** New tower-only `agent.returnForRetry({ attemptId, reason })`,
  `agent.releaseWithoutRetry({ attemptId, reason })` and `agent.releaseOwnership({ attemptId, reason })`
  (optional `callRef`) apply only to held manual attempts. `returnForRetry` appends an audited,
  first-wins return and releases manual ownership so normal scheduler policy decides future
  admission; it never launches, spawns or clears a pause or gate and never reuses the old attempt.
  `releaseWithoutRetry` releases ownership and parks an active/planned node as paused with a
  durable barrier against automatic retry across ticks, resume and reopen.
  `releaseOwnership` releases only the ownership claim without changing lifecycle, tasks, plan,
  gates, evidence or worktree and also records a durable no-auto-retry barrier. A plain release
  never retries, and none of these choices is automatic.
- **Restart recovery and unknown liveness (#451).** Recovery derives only from durable authority
  plus fresh observation. Unreadable, absent, timed-out or partial Host facts are explicit
  `unknown`; the durable owner, frozen snapshot and capacity are preserved with attention, never
  auto-transferred, auto-retried or declared dead. Scheduler-owned unknown/gone attempts stay
  active and blocked with attention; operators resolve unknown manual ownership explicitly. The
  new tower-only `agent.cancelUnlaunchedAttempt({ attemptId, reason })` is solely for an active
  current scheduler-owned attempt proven never to have requested a Host launch: it writes a
  first-wins terminal `cancelled` receipt and audited action, clears the stale claimed pending
  marker and atomically settles the linked unlaunched runtime row. Once activation intent has
  been durably recorded (before every Host start) the attempt is not proven unlaunched and is
  refused as blocked/attention. `mission.planDag` and `mission.schedulerStatus` now expose
  `stopGates`, recovery observations/derivations and legal operator next actions.
- **Legacy provenance is labelled, never fabricated (#452).** Pre-rc.6 plan records without the
  new authority metadata remain readable and byte-unchanged, projected read-time as
  `legacy / unknown-provenance`. Reading or resolving them creates no synthetic attempt, owner,
  revision, snapshot, confirmed stop, timestamp or evidence. An unresolved legacy
  active-unowned node refuses content edits and implicit spawn or automatic takeover; the
  tower-only `agent.resolveLegacy({ missionId, outcome, reason })` records an explicit operator
  attestation: `stopped` applies the existing `active → paused` lifecycle (`pauseCause: "user"`),
  and `abandoned` applies the existing abandon lifecycle without bypassing its guards or
  review/merge gates. The durable `plan.legacyResolutions[]` entry is first-wins, audited and
  idempotent for the same outcome (conflicting outcomes refuse), and by itself grants no retry or
  new execution. Non-plan legacy records are unaffected.
- **Complete retention and archive continuity (#453).** Every revision, attempt, evidence, fence,
  confirmed stop, quarantine record and terminal receipt of a cycle is retained without rolling
  trim; pagination and activity rotation never remove authority. Campaign close copies the
  complete hot authority into an immutable `archive/plan-cycles/plan-cycle-N.json` and compacts
  the hot plan to an archive pointer; reads hydrate the archive, and a legal hot edit or further
  execution reloads it first, opens the next cycle and continues monotonic revision/attempt
  sequences without losing or renumbering old records. Stale replay is CAS-refused and closed
  cycles are inert to scheduler ticks.
- **Role-separated audit and read-only doctor discrepancies (#454).** `mission.planDag` keeps
  bounded default output; tower/operators may opt in with `auditOffset`/`auditLimit` to a complete
  paged `ownershipAudit` (owners, ordered actions with actor/role/time/ref/bounded reason, fences,
  confirmed-stop freshness, quarantine, terminal receipts and required operator action) and
  replay any retained attempt/revision. Workers and reviewers see only their own attempt
  identity, frozen input snapshot/digest and necessary state, never operator audit, other actors'
  reasons/refs or withdrawn revision snapshots; `mission.schedulerStatus` and recovery projections
  are equivalently role-redacted. Ledgers and projections carry only bounded metadata, not
  credentials, Bearer tokens, raw prompts, raw tool output, transcripts, reasoning or reports
  (the established access-controlled raw mission completion store is unchanged).
  `tower.repo.doctor({})` gains a read-only `plan-ownership` discrepancy row that flags authority
  vs derived-view mismatches and required operator actions; it never auto-repairs or writes
  authority from derived data.
- **Manual provisioning is serialized from Tower's own automatic background writers (#470).**
  A mutating foreground call now holds one repository foreground section across its state prepare
  and two-phase Git work and until it settles. On the shipped model-facing surface this is the
  real `tower_script` facade boundary in `host/facade-runtime.js` (`tower.agent.spawn`,
  `tower.agent.takeover` and every other genuinely mutating facade method), not only the legacy
  `define()` tool wrapper; durable foreground jobs (`host/job-runtime.js`) and direct
  merge/teardown (`app/tower.js`) hold the same shared section and cleanup foreground section.
  Tower's default-on automatic writers — the scheduler drain (including automatic worker and
  reviewer spawn), the roster-watchdog progress pass and automatic cleanup rounds — run one at a
  time per repository through the shared gate. A pass already in flight settles before the
  foreground call reads state; writers arriving during the call are deferred (the scheduler tick
  is re-armed after the last foreground section ends, the watchdog retries on its next heartbeat
  and a deferred cleanup round is re-armed after the fixed debounce window), never half-written.
  Additional automatic writers queue behind the active background section instead of running
  concurrently. A scheduler drain passes its background-section ownership token to its internal
  automatic merge, so supported `scheduler.autoMerge: true` work already inside its own background
  section never waits on itself, while independent foreground calls and other automatic writers
  remain excluded. A manual spawn therefore no longer rolls back with retryable `stale-base` or
  races into a duplicate launch because Tower itself advanced the state revision. External writers
  are unaffected and still fail closed with `stale-base`; manual/scheduler ownership, fencing and
  history are unchanged, and the scheduler, watchdog and cleanup remain default-on in normal
  production. Tests that drive manual spawning opt out explicitly through the ordinary-host
  `scheduler: false` / `watchdog: false` seams alongside the existing `cleanup: false` seam; no
  runtime configuration key is added.

**Steps.**

1. **Coming from rc.3 or earlier, act before first attach.** If any pre-existing eligible clean
   merged main worktree, finished survey sandbox, review checkout or leftover shell must be kept,
   set effective `worktrees.autoCleanup.enabled: false` in profile and/or repository config
   **before** starting and attaching rc.6 as described in the rc.4 section below and the
   [Automatic cleanup guide](automatic-cleanup.md). If you already attached rc.4 or rc.5, its
   effective cleanup settings continue to apply unchanged; review them with the read-only
   `await tower.repo.cleanup({})` inside `tower_script` at any time.
2. **Update the installed package from the existing rc.5 profile.** Run the rc.6 upgrade script,
   for example from the 3.0.0-rc.6 release checkout; the dry run writes nothing:

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.6
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.6 --apply
   ```

   `--apply` backs up `package.json`/`pnpm-workspace.yaml` as `.bak-3.0.0-rc.6`, pins the
   `dsh-tower` dependency to `3.0.0-rc.6`, appends `|| 3.0.0-rc.6` to the `dsh-tower@…` entry under
   `minimumReleaseAgeExclude`, runs `pnpm install --prefer-offline` in the profile and polls for the
   installed version; it never reloads or starts the Host and restores the profile byte-for-byte on
   failure. A profile's older rc.4 script predates the #416 recovery and may still stop on a
   non-TTY purge refusal or a stale lockfile; prefer the rc.6 script above, or once rc.6 is
   installed rerun the newly installed rc.6 script with `--version 3.0.0-rc.6 --apply`. Then verify
   from the profile directory:

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.6
   ```

3. **Restart DSH and confirm.** Restart DSH after replacing the package (or reload the Host/profile
   if your setup supports it) and refresh an open Web Client page. `tower_mode` should report
   `pluginVersion: "3.0.0-rc.6"` and the expected `allowAgentControl`;
   `inspect(await tower.repo.doctor({}))` inside `tower_script` shows the current
   `ptc-runtime`/`workspace-identity` and conditional rows. No state edit and no migration command
   are required. Existing plan records are labelled `legacy / unknown-provenance` read-only; if
   you need to settle an unresolved legacy active-unowned node, use
   `await tower.mission.planDag({})`/`tower.repo.doctor({})` to inspect it and the tower-only
   `tower.agent.resolveLegacy({ missionId, outcome: "stopped"|"abandoned", reason })` to record
   your explicit choice. Reviewers and workers need no prompt or configuration migration; they
   will see only their own attempt's frozen input and digest.
4. **Coming from 2.16.0 or earlier, from rc.1 without later candidates, or if you skipped part of
   the 3.0 migration**, follow the rc.5, rc.4, rc.3, rc.2 and rc.1 sections below unchanged, using
   `3.0.0-rc.6` as the target version in their commands. All earlier breaking notes, shell and
   guard behavior, and the rc.4 automatic-cleanup preservation warning still apply.

**Verification caveat.** The real rc.6 mount smoke is measured on a Windows host against DSH
`0.4.0-rc.1`; the POSIX `bash` path remains covered by offline platform tests and the Linux CI
matrix and is not claimed as locally live-verified here. Measured release evidence is recorded in
the newest [COMPATIBILITY.md](../../COMPATIBILITY.md) row. No rc.6 npm publication, tag, CI result or
GitHub Release is claimed by this guide.

### Upgrading from 3.0.0-rc.4 to 3.0.0-rc.5 (pre-release): stability and DSH 0.4.0-rc.1 adaptation

`3.0.0-rc.5` is the next pre-release candidate after `3.0.0-rc.4`. It is a stability and
host-compatibility wave only (#416–#422, #442, M356–M361); it adds no new features and does not
re-list 3.0 behavior. It is a pre-release for npm `next` only, **never** `latest`; `latest` stays on
2.16.0 until stable 3.0.0 ships, and rc.5 is not stable 3.0.0. Per [ADR 0024](../adr/0024-release-channels-and-issue-delivery.md),
cutting rc.5 resets the 72-hour soak, which restarts from rc.5 publication. This page describes the
candidate; it does not claim that rc.5 is published, tagged, CI-green or has a GitHub Release, and it
does not claim that 3.0.0 is stable. All rc.1 breaking changes and migration steps, and the rc.2
platform-shell, rc.3 guard and rc.4 default-on automatic-cleanup behavior, still apply.

**No data migration and no new runtime configuration.** State stays schema **v5** on your existing
state: rc.5 adds or removes no state field, schema version, configuration key, default, migration
command, registered tool, `tower_script` method, event or error code. The config surface is unchanged
at **83** keys in **24** sections (including the five `worktrees.autoCleanup` booleans from rc.4),
the facade stays at **65** methods in **15** namespaces with **3** registered tools and **2** mounted
by default, and visible components, events, error codes and blocker codes are unchanged. You do not
need to hand-edit `state.json` or add any runtime configuration for rc.5. Reinstall or update the
package normally, restart DSH, refresh an open Web Client page, and confirm `tower_mode` reports
`pluginVersion: "3.0.0-rc.5"`. The 3.0.0 Host floor is unchanged at DSH **`0.3.0-rc.2`+ with
`ctx.ptcRuntime`**, while the installed and verified pin is now DSH **`0.4.0-rc.1`**; Node.js **24.9+**
is unchanged.

> **Upgrade warning — automatic cleanup remains on by default with no grace period.**
> rc.5 continues to include the automatic cleanup introduced in rc.4 (#405–#413), with the same five
> `worktrees.autoCleanup` keys and defaults. An already-attached rc.4 deployment keeps its effective
> settings. If you are upgrading from rc.3 or earlier, or have not yet attached a build that contains
> this feature, the full pre-attach warning in the rc.4 section below still applies: once the upgraded
> build is started and the Host plugin is attached, the first real cleanup trigger can immediately
> reclaim **pre-existing** eligible records with no migration marker, grace period or existing-stamp
> requirement. To keep old checkouts, set effective `worktrees.autoCleanup.enabled: false` in profile
> and/or repository config (`<git-common-dir>/dsh-tower/config.json`) **before starting and attaching
> that build**. Clean checkouts already deleted by cleanup cannot be recovered by Tower. See the
> [Automatic cleanup guide](automatic-cleanup.md) for the evidence rules and limits.

**What the upgrade fixes for you.**

- **Profile upgrades in non-TTY terminals (#416, M356).** `scripts/upgrade-profile.mjs` now recovers
  once automatically from two common non-interactive install states: a stale/outdated lockfile
  (`ERR_PNPM_OUTDATED_LOCKFILE`, for example one still pinning the previous `dsh-tower` prerelease)
  and a non-TTY modules-directory purge refusal (`ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`).
  That single retry explicitly uses `--no-frozen-lockfile` and sets `CI=true` in the pnpm child
  environment, dropping any inherited `npm_config_frozen_lockfile`; the existing broken-lockfile
  recovery (#308) still retries only with `--fix-lockfile` in the inherited environment. There is
  never a third attempt, and a release-age/resolution policy refusal is never retried. Output and
  any exhausted-automatic-recovery remedy name only the flags and environment actually used, and
  every failure still restores `package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml`
  byte-for-byte (or removes a lockfile the retry created) so no exclusion is left behind.
- **Plan auto-review on DSH 0.4.0-rc.1 (#442, M361).** The verified host pin moves to
  `0.4.0-rc.1`, which removed subagent structured output (`outputSchema` and `structured`). Plan
  auto-review is still off by default (`plan.autoReview.enabled: false`) and keeps its existing
  configuration keys. When enabled, the reviewer is asked for **one raw JSON object in its final
  assistant text** (no prose, no Markdown fence) and Tower sends no `outputSchema` and ignores any
  legacy `structured` field. Tower checks `stopReason` before reading text: only `completed` may
  carry a verdict; `refusal` records `reviewer-refused`, `error` records `reviewer-error`,
  `max-tokens` records `reviewer-truncated`, and `aborted`, missing or any other reason records
  `reviewer-incomplete`. Malformed or non-text output records `reviewer-invalid-verdict`. All
  non-pass, non-`needs-human` outcomes fail closed to a durable `needs-human` row with a blocking
  finding and suggestion, and the mission is not spawned; literal out-of-contract verdicts such as
  `revise` or `reject` are invalid text, not decisions. Human pass/revise/reject remain the audited
  `userQuestions` decisions. Guarded Host reads were re-measured on the installed 0.4.0-rc.1
  packages, and a real mount smoke passed on DSH 0.4.0-rc.1.
- **Cleanup and merge coordination (#418, #419, M358).** Cleanup now waits for, or is deferred
  behind, active foreground mutating tool work instead of racing it for a state revision. A round
  that fires during foreground work is remembered as one deferred pending sweep and runs after the
  last foreground section ends, so the sweep is delayed but not lost. A merged commit that has
  already landed in Git is recorded even when another writer advanced the state revision while the
  merge ran. If it cannot be recorded automatically, the result is a retryable recovery carrying
  `mergeLanded: true` and the exact reconcile call; do not merge again. A failed merge with no landed
  commit still stays fail-closed.
- **Diagnostics and inspect views (#420–#422, M359–M360).** Doctor and operator remedies now name
  only callable 3.0 tools or `tower_script` facade calls instead of retired direct `tower_*` tools;
  for the ten legacy `mode.denyTools` names the doctor reports the offending config index and the
  callable `tower_mode` or facade replacement. The diagnostic path-leak oracle is platform
  independent and also covers cancelled runs. Every declared read-only inspect view is reachable
  through production `tower_script` methods or explicitly internal-only; `tower_inspect` remains an
  internal projection, not a new model tool, and no caller action is required.
- **Portable performance gate (#417, M357).** The developer/CI performance gate compares a report
  only with the baseline capture of the same runner class, refuses cross-class or mixed-provenance
  comparisons, validates each capture's own measurement block, and provides deterministic
  `node scripts/perf-gate.mjs --reports <run1>,<run2>,...` re-evaluation. This changes no plugin
  runtime behavior or configuration.

**Steps.**

1. **Coming from rc.3 or earlier, act before first attach.** If any pre-existing eligible clean
   merged main worktree, finished survey sandbox, review checkout or leftover shell must be kept,
   set effective `worktrees.autoCleanup.enabled: false` in profile and/or repository config
   **before** starting and attaching rc.5 as described in the rc.4 section below and the
   [Automatic cleanup guide](automatic-cleanup.md). If you already attached rc.4, its effective
   cleanup settings continue to apply unchanged; review them with the read-only
   `await tower.repo.cleanup({})` inside `tower_script` at any time.
2. **Update the installed package from the existing rc.4 profile.** Run the rc.5 upgrade script,
   for example from the 3.0.0-rc.5 release checkout; the dry run writes nothing:

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.5
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.5 --apply
   ```

   `--apply` backs up `package.json`/`pnpm-workspace.yaml` as `.bak-3.0.0-rc.5`, pins the
   `dsh-tower` dependency to `3.0.0-rc.5`, appends `|| 3.0.0-rc.5` to the `dsh-tower@…` entry under
   `minimumReleaseAgeExclude`, runs `pnpm install --prefer-offline` in the profile and polls for the
   installed version; it never reloads or starts the Host and restores the profile byte-for-byte on
   failure. A profile's older rc.4 script predates the #416 recovery and may still stop on a non-TTY
   purge refusal or a stale lockfile (for example one still pinning rc.4); use the rc.5 script above,
   or once rc.5 is installed rerun the newly installed rc.5 script with `--version 3.0.0-rc.5
   --apply`. Then verify from the profile directory:

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.5
   ```

3. **Restart DSH and confirm.** Restart DSH after replacing the package (or reload the Host/profile
   if your setup supports it) and refresh an open Web Client page. `tower_mode` should report
   `pluginVersion: "3.0.0-rc.5"` and the expected `allowAgentControl`;
   `inspect(await tower.repo.doctor({}))` inside `tower_script` shows the current
   `ptc-runtime`/`workspace-identity` and conditional rows. No state edit and no migration command
   are required. If you use plan auto-review, the reviewer's final-text JSON verdict and fail-closed
   `stopReason` handling described above need no prompt or configuration migration on your side.
4. **Coming from 2.16.0 or earlier, from rc.1 without later candidates, or if you skipped part of
   the 3.0 migration**, follow the rc.4, rc.3, rc.2 and rc.1 sections below unchanged, using
   `3.0.0-rc.5` as the target version in their commands. All earlier breaking notes, shell and
   guard behavior, and the rc.4 automatic-cleanup preservation warning still apply.

**Verification caveat.** The real rc.5 mount smoke is measured on a Windows host against DSH
`0.4.0-rc.1`; the POSIX `bash` path remains covered by offline platform tests and the Linux CI
matrix and is not claimed as locally live-verified here. Measured release evidence is recorded in
the newest [COMPATIBILITY.md](../../COMPATIBILITY.md) row. No rc.5 npm publication, tag, CI result or
GitHub Release is claimed by this guide.

### Upgrading from 3.0.0-rc.3 to 3.0.0-rc.4 (pre-release): automatic cleanup is on by default — act before first attach (#405–#414)

`3.0.0-rc.4` is the next pre-release candidate after `3.0.0-rc.3`: it adds default-on automatic cleanup (#405–#412, documented by #413) and the npm 12 `pack:check` fix (#414). It is a pre-release for npm `next` only, **never** `latest`; `latest` stays on 2.16.0 until stable 3.0.0 ships, and rc.4 is not stable 3.0.0. Per [ADR 0024](../adr/0024-release-channels-and-issue-delivery.md), cutting rc.4 resets the 72-hour soak, which restarts from rc.4 publication. All rc.1 breaking changes and migration steps, and the rc.2 platform-shell and rc.3 guard behavior, still apply. No state field, schema version, config key or migration command is removed or rewritten for existing state: state stays schema **v5** and no data migration is required, but automatic cleanup is a default behavior change with real delete effects described below.

> **Upgrade warning — default behavior change with no grace period.**
> The next supporting 3.0 pre-release candidate, `3.0.0-rc.4`, turns automatic cleanup **on by default**. This page describes that candidate; it does not claim that `3.0.0-rc.4` is published, tagged, CI-green or that `3.0.0` is stable. Once the upgraded build is started and the Host plugin is attached to a repository, the first real cleanup trigger can immediately remove **pre-existing** checkouts that satisfy the same evidence rules as newly merged work. There is no migration marker, no grace period, no new state field and no requirement for an existing stamp. If you want to keep old checkouts, set `worktrees.autoCleanup.enabled: false` in profile and/or repository config **before starting and attaching the upgraded build**. Clean checkouts already deleted by cleanup cannot be recovered by Tower.

**What the upgrade changes.** Existing state is read as-is. After the upgraded build is started and attached, the first real trigger evaluates pre-existing records without waiting for a new merge:

- a `merged` mission's recorded clean main worktree that is still Git-registered at its recorded merge tip can be removed (category A), and a recorded merged worktree whose directory is already provably missing can be reconciled (category B); A/B then attempt only safe `git branch -d`;
- a finished (`completed` or `abandoned`) survey that still records `sandbox` can have its disposable sandbox removed when the existing liveness rules prove no live owner (category C, `includeSandboxes: true`);
- a `merged` mission's inactive, unreserved roster entry that still records a disposable `reviewCheckout` can have it removed (category D, `includeReviewCheckouts: true`);
- a direct real child directory of the effective worktree root that is truly empty, or holds only Tower-registered `node_modules` directory links whose canonical target matches the recorded baseline target, can be removed (category F, `includeLeftovers: true`).

For A/B main worktrees, dirty worktrees or moved HEADs, missing or inconsistent merge evidence (`merge-evidence-missing`), unregistered, outside-root or ownership-ambiguous items, unknown/partial leftover content and disabled categories are kept with stable reasons and no automatic action; C survey sandboxes and D review checkouts remain disposable even when dirty or detached, with their own ownership and availability keeps. **Abandoned A/B/D stay untouched by default:** `includeAbandoned` is `false`, so otherwise-eligible abandoned A/B/D rows keep `status-not-merged`. Setting `includeAbandoned: true` is an explicit opt-in (with `enabled: true`, plus `includeReviewCheckouts: true` for D) that permits abandoned A/B/D only after the existing liveness rules prove every non-terminal roster row `gone`; abandoned A still requires a clean proven checkout and no merged-tip proof, abandoned B requires provable absence and reconstructs nothing, and abandoned D requires an inactive unreserved roster entry (dirty/detached disposable) and clears only its recorded checkout. Completed and abandoned survey sandboxes are governed only by `includeSandboxes`; leftover shells only by `includeLeftovers`. Category E unrecorded registered worktrees are advisory only and are never auto-deleted; G/H/I (root non-worktree content, outside-root worktrees and branches without an eligible worktree) are outside automatic scope.

**Actual timing in the merged runtime.** Starting DSH and attaching Tower in production is passive: the Host installs a per-repository state-commit hook but arms no timer. Pure reads such as `tower.repo.cleanup({})`, `tower.repo.status({})`, doctor, roster or gate views, dry-run previews and refused or unauthorized calls do nothing. The initial 250 ms round is armed by the first **durable Tower state commit** (any committed state write through the hook) or by the **first successful authorized genuinely non-read/non-dry-run Tower operation** (at most once per repository/runtime); approved takeovers/background job Towers also reach the same hook. This is independent of the mission scheduler being paused or enabled and needs no live mission owner agent. Once attached and triggered, the round runs after a fixed 250 ms debounce, coalesces notifications and is single-flight with at most one queued rerun; a success may schedule one harmless convergence round. Only the explicit embedder/test API `runtime.attach(tower)` arms directly on attach; production `openTower` never calls it. Restart/HMR disposal cancels future timers; the next normal trigger after restart recomputes from persisted state. There is no background daemon when the Host is not running.

**If you want to preserve existing work.** Before first starting and attaching `3.0.0-rc.4`, set the effective master switch off in profile config and/or repository config (`<git-common-dir>/dsh-tower/config.json`). Layering is code defaults < profile < repository per key, so a repository's explicit `enabled: true` overrides a profile `enabled: false`; the read-only report's `settings` is authoritative. Setting `enabled: false` in the repository config protects that repository; setting it in both layers is the conservative fleet default.

```yaml
# profile config under the dsh-tower plugin row
worktrees:
  autoCleanup:
    enabled: false
```

```json
{
  "worktrees": {
    "autoCleanup": {
      "enabled": false
    }
  }
}
```

To stop only one category while keeping A/B cleanup, set `includeSandboxes: false` (C only), `includeReviewCheckouts: false` (D only) or `includeLeftovers: false` (F only). Abandoned A/B/D already require the separate `includeAbandoned: true` opt-in. All five keys are strict booleans; non-plain sections or non-boolean values fail `config-invalid`, unknown nested keys fail `config-unknown-key`, there is no coercion and no environment-variable, CLI or per-call override. With `enabled: false` the automatic runtime performs no locks, state/activity writes or deletions, while explicit manual `tower.repo.teardown({})`, manual review cleanup, merges, state commits and the scheduler keep working. For A/B main worktrees, dirty or unknown items stay untouched, and abandoned A/B/D stay off without `includeAbandoned: true`; finished survey sandboxes remain in scope under `includeSandboxes: true`, and dirty or detached review checkouts remain disposable. The cleaner never invokes archive, adds no new archive rule, and creates no backup; existing stamps written by cleanup can satisfy archive's existing eligibility on archive's normal path.

**Inspect first, read-only.** Inside `tower_script`, `await tower.repo.cleanup({})` returns the effective `settings`, state-only `inventory`, category-E `advisory`, pure preview `plan` (per-item decisions with stable reasons, aggregate counts) and bounded recent actual cleanup `activity`. It never cleans, deletes, writes state/activity, acquires a lock, arms a timer or invokes the runtime; it remains inert whether cleanup is enabled or disabled. Use it before any real trigger (or with the master switch off) to see what the current rules would keep or remove and, afterward, which real outcomes were recorded. State remains authoritative; `activity.jsonl` is bounded, best-effort history.

**Steps.**

1. **Decide and set preservation before first attach of rc.4.** If any pre-existing clean merged main worktree, finished survey sandbox, review checkout or leftover shell should be kept, write the effective `worktrees.autoCleanup.enabled: false` in profile and/or repository config (`<git-common-dir>/dsh-tower/config.json`) **before** the upgraded build is started and attached (see the YAML/JSON examples above). The repository layer wins per key: a repository's explicit `enabled: true` overrides a profile `enabled: false`, so setting it in both layers is the conservative fleet default. To keep one category only, leave `enabled: true` and set `includeSandboxes: false` (C only), `includeReviewCheckouts: false` (D only) or `includeLeftovers: false` (F only); abandoned A/B/D already require the separate `includeAbandoned: true` opt-in.
2. **Update the installed package from the existing rc.3 profile using a rc.4 upgrade script.** Run `scripts/upgrade-profile.mjs` from the 3.0.0-rc.4 release checkout (or from a newly installed rc.4 package once it is in place); the dry run writes nothing:

   ```bash
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.4
   node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.4 --apply
   ```

   The upgrade script shipped inside an rc.3 profile predates #390: it can pin and install rc.4, but it cannot perform the legacy-UI pass. If you use that rc.3 script instead of the rc.4 script above, after it installs rc.4 rerun the newly installed rc.4 script with `node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.4 --apply` to run the legacy detection and migration before restarting.

   The rc.4 script's `--apply` backs up `package.json`/`pnpm-workspace.yaml` as `.bak-3.0.0-rc.4`, sets the `dsh-tower` dependency to `3.0.0-rc.4`, appends `|| 3.0.0-rc.4` to the `dsh-tower@…` entry under `minimumReleaseAgeExclude`, runs `pnpm install --prefer-offline` in the profile and polls for the installed version; it restores the profile on failure and never reloads or starts the Host. The rc.4 script detects legacy `dsh-tower-ui`/`tower-ui` profile remnants and lists them under `PENDING LEGACY UI MIGRATION`; its `--apply` migrates them with backups or stops with the exact remediation. Then verify from the profile directory:

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.4
   ```

3. **Restart DSH after replacing the package** (or reload the Host/profile if your setup supports it), then refresh an open Web Client page. The upgrade script itself never reloads the Host. The preservation settings from step 1 must already be effective at this first attach; do not rely on a later edit or on a grace period. No state edit and no migration command are required for rc.4, and do not hand-edit `state.json` for this upgrade (the rc.1 backup advice still applies before replacing the package).
4. **Confirm and inspect read-only.** `tower_mode` should report `pluginVersion: "3.0.0-rc.4"` and the expected `allowAgentControl`; `inspect(await tower.repo.doctor({}))` inside `tower_script` should show the same `ptc-runtime`/`workspace-identity` and conditional rows as before. `inspect(await tower.repo.cleanup({}))` shows the effective `settings` (authoritative after layering), state-only `inventory`, `advisory`, pure preview `plan` and bounded recent `activity`, without cleaning, writing or arming cleanup. With `enabled: false` the automatic runtime takes no lock, writes nothing and deletes nothing, while manual `tower.repo.teardown({})`, manual review cleanup, merges, state commits and the scheduler keep working. To opt back into automatic reclamation later, remove the disabling override and perform a normal Tower mutation or state commit; the first round can then reclaim pre-existing eligible records without a new merge.
5. **Coming from 2.16.0 or earlier, from rc.1 without rc.2/rc.3, or if you skipped part of the 3.0 migration**, follow the rc.3, rc.2 and rc.1 sections below unchanged (use `3.0.0-rc.4` as the target version in their commands). All rc.1 breaking notes, rc.2 shell behavior and rc.3 guard behavior still apply.

**Verification caveat.** The real rc.4 mount smoke is measured on a Windows host against DSH `0.3.0-rc.4`; the POSIX `bash` path remains covered by offline platform tests and the Linux CI matrix and is not claimed as locally live-verified here. Measured release evidence is recorded in the newest [COMPATIBILITY.md](../../COMPATIBILITY.md) row. No rc.4 npm publication, tag, CI result or GitHub Release is claimed by this guide.

For the complete rules, every category's evidence and limits, failure/reconciliation behavior and the preservation checklist, see the [Automatic cleanup guide](automatic-cleanup.md); generated key/default rows are in the [Config reference](../reference/config.md), and the full read-only report contract is in the [Tools reference](../reference/tools.md).

### Upgrading from 3.0.0-rc.2 to 3.0.0-rc.3 (pre-release)

`3.0.0-rc.3` is a targeted pre-release correction to the `3.0.0-rc.2` candidate. It contains three
fixes and no other product behavior change: link-aware completion clean checks (#395, M332),
tip-bound verification receipts as the worker-briefing default (#396, M333), and upfront stress
inventory validation (#398, M334). It is not stable 3.0.0: like earlier candidates it is published
to npm `next` only, never `latest`; `latest` stays on 2.16.0 until stable 3.0.0 ships. Per
[ADR 0024](../adr/0024-release-channels-and-issue-delivery.md), cutting rc.3 resets the 72-hour soak,
which restarts from rc.3's publication. All rc.1 breaking changes and migration steps, and the
rc.2 platform-shell behavior, still apply.

**No data migration.** The Host floor and verified pin are unchanged: DSH **`0.3.0-rc.2`+ with
`ctx.ptcRuntime`** (verified on **`0.3.0-rc.4`**) and Node.js **24.9+**. State stays on schema **v5**;
no state field, schema version, config key or migration command changes, so do not hand-edit
`state.json` for this upgrade (the rc.1 backup advice still applies before any package replacement).
The surface is unchanged from rc.2: **78 config keys in 24 sections**; **3** registered tools with
**2** mounted by default (`tower_script` and `tower_mode`, plus optional `tower_reload` only while
`tower-hmr` is on); **64** `tower_script` methods in **15** namespaces (role counts tower 64 /
worker 27 / reviewer 25 / survey 24 / survey-sandbox 24); **12** visible components; **28**
process-local events; **16** automatic event types from **9** sources; **60** tool error codes;
**48** blocker codes. `ui.enabled`, scheduler/plan-review, forge/PR landing, model routing, cwd
identity and human-authorized `autoGitInit` keep their existing defaults and configuration.

**What rc.3 changes.**

- **Completion clean check recognizes Tower's own `node_modules` link (#395, M332).** A worktree
  mission whose only Git change is the single untracked entry for the `node_modules` link Tower
  itself recorded can now complete: the entry must still be a symlink/junction at
  `<worktree>/node_modules`, its canonical target must equal the recorded directory, and that
  target must still be a directory. Missing, retargeted, replaced, unrecorded or unresolvable links
  fail closed as dirty. The exemption is completion-only: generic `isClean`, teardown and doctor
  stay strict, and every other staged, tracked, untracked or renamed entry — or an extra file —
  still fails the clean invariant. This is a bug fix with no configuration or state change and no
  new ignore rule.
- **Worker briefings now make tip-bound verification receipts the default (#396, M333).** For
  worktree missions (build, artifact), the generated worker briefing and the worker protocol skill
  tell the worker to commit first, then call `tower.verify.run({ missionId, checks })` inside
  `tower_script` with the fixed read-only whitelist (`tests`, `tsc`, `shards`, or single-file
  `red`). Each executed check is stored as a receipt in `mission.testRuns` at the commit it ran on;
  the synchronous result carries the receipt id as `runId`, and a settled async job exposes
  `result.runIds`. Completion cites those receipts as
  `tower.mission.complete({ missionId, report, checks: [{ name, runId }] })`; any later commit,
  including a fix or rebase, moves the tip past the receipt, so the worker must re-run at the new
  tip. Completion still accepts checks that report only `command`, `exitCode` and `evidence`, but
  they are uncorroborated claims and `tower.mission.preflight` reports them as the advisory
  `checks-unverified` warning (never a blocker, never flips `ok`). `tower.verify.record` remains
  for outside runs the whitelist cannot execute, only corroborates check names already declared in
  the completion report (undeclared names are refused and record nothing), and clears the warning
  only when the passing run's commit equals the tip preflight reads. No tool, `tower_script`
  method, config key, state field or error code is added or changed.
- **Stress inventory is validated before any test runs (#398, M334).** This changes the developer
  and scheduled `scripts/stress.mjs` lane, not plugin runtime behavior. The stale
  `tests/wait.test.mjs` entry (removed with the `tower_wait` surface) is dropped from
  `LOAD_SENSITIVE_FILES`, and both the default inventory and `--files` are checked before any
  child process starts: a missing path or non-regular file fails up front with a named
  `StressInventoryError` configuration error that lists every bad entry, instead of being
  classified as a `load-sensitive` or `real` product failure. That invalid inventory exits 1
  too: it is a configuration error, not a product red, and the named `StressInventoryError` is
  raised before anything runs. Exit code 1 therefore means either a reproducible real product
  failure that remained after the lane re-ran it alone or an invalid inventory configuration;
  load-sensitive failures alone never fail the lane. The contract is documented in the EN/ZH
  testing references.

**Steps.**

1. Update the installed package from the existing rc.2 profile. Run the profile-shipped upgrade
   script (or `scripts/upgrade-profile.mjs` from the release checkout); the dry run writes nothing:

   ```bash
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.3
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.3 --apply
   ```

   `--apply` backs up `package.json`/`pnpm-workspace.yaml` as `.bak-3.0.0-rc.3`, sets the
   `dsh-tower` dependency to `3.0.0-rc.3`, appends `|| 3.0.0-rc.3` to the `dsh-tower@…` entry under
   `minimumReleaseAgeExclude`, runs `pnpm install --prefer-offline` in the profile and polls for the
   installed version; it restores the profile on failure and never reloads or starts the Host. Then
   verify from the profile directory:

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.3
   ```

2. **Restart DSH after replacing the package** (or reload the Host/profile if your setup supports
   it). Refresh an open Web Client page. The upgrade script itself never reloads the Host. No new
   config or state edit is required for rc.3 itself; the rc.2 conditional shell rows remain in
   place from that upgrade.
3. Confirm `tower_mode` reports `pluginVersion: "3.0.0-rc.3"` and `allowAgentControl` is what you
   expect; inside `tower_script`, `inspect(await tower.repo.doctor({}))` should show the same
   `ptc-runtime`/`workspace-identity` and conditional `model-routing`/`legacy-ui-bundle`/`plan-review`/`forge`
   rows as rc.2. No config or state edit is required for rc.3 itself.
4. Coming from 2.16.0 or earlier, from rc.1 without rc.2, or if you skipped part of the 3.0
   migration, follow the rc.2 and rc.1 sections below unchanged (use `3.0.0-rc.3` as the target
   version in their commands). All rc.1 breaking notes and the rc.2 shell behavior still apply.

**Verification caveat.** The real rc.3 mount smoke was measured on a Windows host against DSH
`0.3.0-rc.4`; the POSIX `bash` path remains covered by offline platform tests and the Linux CI
matrix and is not claimed as locally live-verified here. Measured release evidence is recorded in
the newest [COMPATIBILITY.md](../../COMPATIBILITY.md) row. No rc.3 npm publication, tag, CI result
or GitHub Release is claimed by this guide.

### Upgrading from 3.0.0-rc.1 to 3.0.0-rc.2 (pre-release)

`3.0.0-rc.2` is a targeted pre-release correction to the published `3.0.0-rc.1` candidate's shell
policy (#393, M330). It contains only the platform-aware preset-shell fix; every 3.0 breaking change
and migration step from rc.1 still applies. Like rc.1 it is a pre-release for npm `next` only, never
`latest`; `latest` stays on 2.16.0 until stable 3.0.0 ships. Per
[ADR 0024](../adr/0024-release-channels-and-issue-delivery.md), cutting rc.2 resets the 72-hour soak,
which restarts from rc.2's publication.

**No data migration.** The Host floor and verified pin are unchanged: DSH **`0.3.0-rc.2`+ with
`ctx.ptcRuntime`** (verified on **`0.3.0-rc.4`**) and Node.js **24.9+**. State stays on schema **v5**;
no state field, schema version, config key or migration command changes, so do not hand-edit
`state.json` for this upgrade (the rc.1 backup advice still applies before any package replacement).
The surface is unchanged: **78 config keys in 24 sections**; **3** registered tools with **2** mounted
by default (`tower_script` and `tower_mode`, plus optional `tower_reload` only while `tower-hmr` is
on); **64** `tower_script` methods in **15** namespaces (role counts tower 64 / worker 27 / reviewer 25
/ survey 24 / survey-sandbox 24); **12** visible components; **28** process-local events; **16**
automatic event types from **9** sources; **60** tool error codes; **48** blocker codes. `ui.enabled`
is unchanged: a strict profile-only boolean defaulting to `true`; scheduler/plan-review, forge/PR
landing, model routing, cwd identity and human-authorized `autoGitInit` keep their rc.1 defaults and
configuration.

**What rc.2 changes — the native platform shell.**

- `tower-worker` and the detached writable `tower-survey-sandbox` now declare **exactly the Host's
  platform shell**: `pwsh` on Windows (`win32`) and `bash` on POSIX (every non-`win32` platform).
  The read-only `tower-reviewer` and shared read-only `tower-survey` stay **without any shell** on
  both platforms. This applies to the writable worker/survey-sandbox presets only; no new tool name,
  `tower_script` method, config key or permission is added.
- `cordis.patch.yml` now ships the conditional shell rows that implement that contract: for each of
  `tower-worker` and `tower-survey-sandbox`, a `dsh-tool-bash` row disabled on Windows and a
  `dsh-tool-pwsh` row disabled on non-Windows, using the same `!!js process.platform` polarity as the
  DSH Web presets. These conditional rows are part of the shipped patch; do not replace them with an
  unconditional shell row or add a platform shell to the read-only presets by hand. On Windows the
  writable presets receive `pwsh`; on POSIX they receive `bash`.
- The rc.2 mount smoke checks the Host-reported preset composition (`compositionInventory`): both
  writable presets must enable exactly the matching platform shell module and both read-only presets
  must enable none.

**Steps.**

1. Update the installed package from the existing rc.1 profile. Run the profile-shipped upgrade script
   (or `scripts/upgrade-profile.mjs` from the release checkout); the dry run writes nothing:

   ```bash
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.2
   node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.2 --apply
   ```

   `--apply` backs up `package.json`/`pnpm-workspace.yaml` as `.bak-3.0.0-rc.2`, sets the
   `dsh-tower` dependency to `3.0.0-rc.2`, appends `|| 3.0.0-rc.2` to the `dsh-tower@…` entry under
   `minimumReleaseAgeExclude`, runs `pnpm install --prefer-offline` in the profile and polls for the
   installed version; it restores the profile on failure and never reloads or starts the Host. Then
   verify from the profile directory:

   ```bash
   node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.2
   ```

2. **Restart DSH after replacing the package** (or reload the Host/profile if your setup supports
   it); on Windows, restart/reload after the upgrade before starting workers so the profile is
   recomposed with the rc.2 conditional shell rows. Refresh an open Web Client page. The upgrade
   script itself never reloads the Host.
3. Confirm `tower_mode` reports `pluginVersion: "3.0.0-rc.2"` and `allowAgentControl` is what you
   expect; inside `tower_script`, `inspect(await tower.repo.doctor({}))` should show the same
   `ptc-runtime`/`workspace-identity` and conditional `model-routing`/`legacy-ui-bundle`/`plan-review`/
   `forge` rows as rc.1. No config or state edit is required for rc.2 itself.
4. Coming from 2.16.0 or earlier, or if you skipped part of the 3.0 migration, use the rc.1 migration
   below unchanged (remove `dsh-tower-ui` from legacy profiles, migrate removed model keys to
   `spawn.models`/`spawn.defaults`, and use the rc.1 step names with `3.0.0-rc.2` as the target
   version). All rc.1 breaking notes still apply.

**Verification caveat.** The real rc.2 mount smoke was measured on a Windows host against DSH
`0.3.0-rc.4`, proving the Windows `pwsh` composition; the POSIX `bash` path is covered by the offline
platform tests and the Linux CI matrix and is not claimed as locally live-verified here. No rc.2 npm
publication, tag, CI result or GitHub Release is claimed by this guide.

### Upgrading from 2.16.0 to 3.0.0-rc.1 (pre-release)

`3.0.0-rc.1` is the feature-complete first external pre-release of 3.0.0: it contains all ten
implementation issues (#263, #266, #267, #274, #275, #276, #277, #357, #358, #359) and is a
**pre-release published to npm `next`**, never to `latest`. `latest` stays on 2.16.0 until the stable
3.0.0 release. Do not treat this candidate as stable 3.0.0; see
[ADR 0024](../adr/0024-release-channels-and-issue-delivery.md) for the soak and release policy.
This guide is the 2.16.0 → 3.0.0-rc.1 migration path. For the current `3.0.0-rc.6` candidate, start
with the rc.5 → rc.6, rc.4 → rc.5, rc.3 → rc.4, rc.2 → rc.3 and rc.1 → rc.2 sections above; this rc.1 migration remains valid history and
is still the base path from 2.16.0 (use `3.0.0-rc.6` as the target version in its commands).

**Requirements and host floor.**

- DSH **`0.3.0-rc.2` or newer with the Host PTC service `ctx.ptcRuntime`** is a hard floor. The
  installed and verified build for this candidate is **`0.3.0-rc.4`** (Node.js `>=24.9`; verified
  with Node v25.8.1 / npm 11.21.3). Upgrade DSH first. A missing or unsupported service fails plugin
  startup with `host-unsupported`, and `tower.repo.doctor({})` reports a failing `ptc-runtime` row
  with an upgrade remedy. There is no fallback to the old tools.
- Node.js **24.9+**, Git, and `pnpm` on `PATH` for the profile upgrade script.

**State backup before upgrading.** `state.json` stays on schema **v5**, and the 3.0 additions are
optional additive fields (see “State, schema and reload” below); no state-edit command is needed.
Still take one backup of the main checkout's state before replacing the package. From the main
checkout root:

```powershell
# PowerShell
Copy-Item .git\dsh-tower\state.json .git\dsh-tower\state.json.before-3.0.0-rc.1
```

```bash
# bash
cp "$(git rev-parse --git-common-dir)/dsh-tower/state.json" "$(git rev-parse --git-common-dir)/dsh-tower/state.json.before-3.0.0-rc.1"
```

Do not edit `state.json` by hand to migrate configuration: config lives in the DSH profile and the
repository's `<git-common-dir>/dsh-tower/config.json`, and the removed model keys fail closed until
you change them.

**Step 1 — update the profile with the upgrade script.** The script is dry-run by default and
accepts the pre-release version string:

```bash
node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.1
node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.1 --apply
```

`<profile-dir>` is the directory holding the profile's `package.json`; a DSH profile lives at
`<DSH_HOME>/profiles/<name>` (`DSH_HOME` defaults to `~/.dsh`). The dry run prints the five steps and
the exact edits without writing a byte. `--apply` copies `package.json` to
`package.json.bak-3.0.0-rc.1` and `pnpm-workspace.yaml` to `pnpm-workspace.yaml.bak-3.0.0-rc.1`,
sets the `dsh-tower` dependency to `3.0.0-rc.1`, appends `|| 3.0.0-rc.1` to the `dsh-tower@…` entry
under `minimumReleaseAgeExclude`, and runs `pnpm install --prefer-offline` in the profile. A wrapped
plain YAML exclude item is folded across its continuation lines and the version is appended to its
last line; shapes the script cannot edit exactly are refused before writing. After the install the
script polls `node_modules/dsh-tower/package.json` for up to about 3 seconds for the expected
version. The script needs Node.js only; it never reloads the running Host or starts a server.
Releases from 2.9.13 on ship the script inside the package, so later upgrades can also run
`<profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs`.

The same explicit upgrade also detects legacy separate UI profile remnants (#390): a
`dsh-tower-ui`/`tower-ui` dependency in `package.json`, an entry in `dsh.profile.bundles`, and a legacy
row in the profile's `cordis.patch.yml`. The dry run prints them under a `PENDING LEGACY UI MIGRATION`
warning, so they are visible without waiting for an on-demand doctor call. `--apply` removes the
editable dependency, bundle selection and loader row, keeps `package.json.bak-<version>`,
`pnpm-workspace.yaml.bak-<version>` and (when edited) `cordis.patch.yml.bak-<version>`, moves any stale
`node_modules/dsh-tower-ui`/`tower-ui` left by the package manager aside to a `.bak-<version>` sibling,
and verifies that no legacy entry remains before reporting success. If a legacy row shape cannot be
edited safely, the script writes nothing, exits non-zero with an unmissable pending-migration warning,
and prints the exact remediation: remove the legacy `tower-ui`/`dsh-tower-ui` row from the profile's
`cordis.patch.yml` (or run `pnpm remove dsh-tower-ui` in the profile / `dsh plugin --profile <name>
remove dsh-tower-ui`), reload DSH, and re-run the upgrade. The root `dsh-tower` client then owns the
merged Web UI; no separate UI package is reintroduced.

If anything fails after the edits were written (a refused install, a policy block, or a version that
is still missing or wrong after the bounded wait), the profile is restored byte-for-byte:
`package.json`, `pnpm-workspace.yaml` and `pnpm-lock.yaml` return to their pre-run bytes (or the
lockfile is removed if pnpm created it), and the backups stay in the profile. When a foreign
dependency has drifted, the install can fail on a stale lockfile
(`Broken lockfile: no entry for '<package>@<version>' in pnpm-lock.yaml`,
`ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`); the script replays the install once with
`--fix-lockfile`. If pnpm then refuses a version under the profile's release-age policy
(`minimumReleaseAge`), the report names the offending `package@version` and prints the exact line
for `minimumReleaseAgeExclude` in `<profile-dir>/pnpm-workspace.yaml`. Nothing is left added on a
refused install: a foreign dependency's line is printed for manual addition, and `dsh-tower` stays
an explicit policy decision (the script never leaves a `dsh-tower` exclude it added by the run).
Add the printed line(s) by hand only if the profile policy allows them, then re-run the upgrade:

```bash
node scripts/upgrade-profile.mjs --profile <profile-dir> --version 3.0.0-rc.1 --apply
node -p "require('./node_modules/dsh-tower/package.json').version"   # must print 3.0.0-rc.1
```

Step 2 of the script's own report verifies the installed dependency version; the `node -p` command
above is the independent check from the profile directory. Continue with the remaining steps before
restarting DSH.

**Step 2 — remove the old separate UI package from legacy profiles (#276, #390).** `dsh-tower-ui` no
longer exists as a separate bundle or version. The explicit upgrade in Step 1 detects and cleans the
legacy dependency, `dsh.profile.bundles` entry and profile `cordis.patch.yml` row with backups (or
stops with the actionable pending-migration warning when a row cannot be edited safely). The manual
route remains available: from the profile directory use its package manager, for example
`pnpm remove dsh-tower-ui`, or let the DSH plugin CLI remove that bundle (`dsh plugin --profile
<profile> remove dsh-tower-ui`); if the `tower-ui`/`dsh-tower-ui` row was hand-added to the profile's
`cordis.patch.yml`, delete that row as well. Doctor's read-only `legacy-ui-bundle` check still warns
and names the row(s) with the remedy for the one-minor compatibility window (3.0.x pre-releases and
patches; removal is required before 3.1.0). While a legacy module id is still registered, the root
bundle skips its own duplicate UI registration so surfaces cannot double-register; remove the old
package/row to reactivate the root UI behavior. The upgrade script itself now surfaces and cleans this
migration state outside an on-demand doctor call. New profiles install only `dsh-tower`.

**Step 3 — migrate model configuration (#359, ADR 0027).** The 2.x keys `spawn.workerModel`,
`spawn.reviewerModel` and `spawn.surveyModel` are removed. A profile or repository config that still
contains one fails load, save and spawn with `config-unknown-key` and an explicit migration note
naming `spawn.models` and `spawn.defaults.<worker|reviewer|survey>`; there is no silent mapping.
In the DSH profile define named routes and role defaults, for example:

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

- Each `spawn.models.<alias>` requires non-empty `provider` and `model`; `description`,
  `reasoningEffort`, `maxTokens` (positive integer) and `fallback` are optional, and unknown route
  keys are rejected. `inherit` is reserved and cannot be an alias.
- `spawn.defaults.{worker,reviewer,survey}` name a defined pool alias or `inherit`. A repository
  `dsh-tower/config.json` may set **only** these three selections; `spawn.models`, `spawn.followMain`,
  `spawn.rule` and `spawn.agentCanEditRule` are profile-owned and rejected in a repository file with
  `config-invalid`. A repository selection must reference a profile-defined alias.
- Fallback is a direct ordered list of pool aliases only: deduplicated with the primary, at most four
  candidates including the primary, never recursive, and `inherit` is never a candidate. It advances
  only on spawn-time model resolution/route/pre-start failures (for example unavailable provider,
  quota or model not found) before any child starts; argument/ACL/domain/cancellation and post-start
  failures never advance it, and an already-started child is never switched. Typed non-route Host
  failures such as `UNSUPPORTED_CAPABILITY`, `CONTINUATION_UNAVAILABLE`, `UNAUTHORIZED`,
  `INVALID_REQUEST`, `MODEL_SELECTION_DISABLED` or `INVALID_MODEL_SELECTION_SETTINGS` keep their own
  code end to end and never retry another alias.
- Per-spawn selection is the optional strict camelCase `spawnModel` on `tower.agent.spawn` and
  `tower.agent.takeover` only (a pool alias or `inherit`); omit it to use the role default. No other
  method, and never `mission.plan`, accepts or binds a model: `tower.agent.spawn({ missionId: "M1", spawnModel: "strong" })`.
- When Host `subagentModelSelection` is enabled with a non-empty allowed list, every pool alias and
  default route must lie in `allowedRoutes()` at config load/save, in doctor's `model-routing` row
  and at spawn. An enabled but invalid/unreadable Host setting fails closed with
  `model-selection-invalid`; only a valid disabled or absent service is unrestricted. The `ctx.llm`
  catalog is advisory only; the Host `defaultModel` is never used.
- Every spawn records requested alias, source (`default|override|fallback`), the effective child
  provider/model/reasoningEffort/maxTokens after Host parent-option merging, every attempt/failure
  code and outcome on roster `modelAssignment`, mission `latestAssignment` and bounded activity. Old
  rows read as `{known:false,status:"unknown"}`; an explicit differing `spawnModel` on in-place resume
  is not applied and adds a `modelWarning` receipt.
- Stable routing errors: `model-alias-unknown`, `model-selection-invalid`,
  `model-route-not-allowed`, `model-route-unavailable`, `model-fallback-exhausted`. For example a
  final failure with several attempts is `model-fallback-exhausted`, while one failed/denied primary
  is `model-route-unavailable`/`model-route-not-allowed`.
- `spawn.rule { enabled, text, requireApproval }` and `spawn.agentCanEditRule` (default `false`)
  control the operating rule. Only the tower may call `tower.rule.set({ text })` when
  `agentCanEditRule:true`; only `text` is editable, approval through `userQuestions` is required by
  default, unavailable/blocked approval refuses with `approval-unavailable` without writes, and an
  approved edit persists through the Host settings API as volatile `spawn.rule.text` and records
  structured rule audit activity. Runtime context includes current pool aliases/descriptions/efforts
  and enabled rule text verbatim, bounded and with interpolation disabled.

**Step 4 — migrate scripts, prompts and allow-lists to `tower_script` (#358, ADR 0026).** All former
`tower_*` tools are removed with no aliases. Every role (tower, worker, reviewer, survey,
survey-sandbox) exposes only `tower_script({ code, timeoutMs? })`, plus the direct tower-only
`tower_mode` and optional `tower_reload` (registered only while `tower-hmr` is on). Update profile
presets, tool allow/deny lists and saved prompts that name old Tower tools to `tower_script`. Scripts
run as an async JavaScript body with top-level `await` against a generated global `tower.*` grouped
by resource. Every call takes exactly one plain object with strict camelCase keys; old
`op`/`ids` multiplexers, bulk `ids` shorthand, snake_case spellings, historical aliases and any
`repoRoot` are refused whole-script (`invalid-argument`). `inherit` is reserved for model routing
only, never a method or alias.

Budgets and isolation: at most **64** `tower.*` calls per script; default timeout **60000 ms**,
maximum **120000 ms**; output at most **12,000 characters / 500 lines**; `code` at most
**12,000 characters / 500 lines**; over-limit execution is interrupted. Tower runs in its own
isolated `node:vm` PTC provider: fresh context, string/Wasm code generation disabled, no dynamic
import loader, only role-filtered `tower.*` bindings plus ECMAScript, standard timers, `console`,
`inspect` and `Image`. There is **no Node.js API** (`process`, `require`, `module`, `Buffer`, `fs`),
no `fetch`, no sleep/poll/wait/subscribe helper, and no general npm/Node execution inside the script.
`tower.verify.run` is a fixed read-only whitelist runner, not an arbitrary shell: `tests` runs
`node --test` on listed `tests/*.test.mjs` files, `tsc` runs the worktree TypeScript compiler with
`--noEmit`, `shards` runs one batch of the `tests/*.test.mjs` shard plan, and `red` runs one listed
test file at the tip and at the mission base to record a red proof. `tower.test.run` runs the
repository's own declared test discovery. Use the agent's own tools for other shell/commands; do
not try to import Node modules in `tower_script`. The VM is not a security boundary; file and
network policy remains the Host's.

The ACL matrix generates each role's available `tower.*` keys. The final surface has **64 methods in
15 namespaces** (tower 64, worker 27, reviewer 25, survey 24, survey-sandbox 24); reads are available
broadly, management/global methods are tower-only, `job.list`/`job.get` are tower or job owner, and
`verify.record` is tower plus the owning worker or assigned reviewer with ownership checks. Calling a
method your role is not allowed to use throws `not-authorized`; role-forbidden methods are absent
from that role's generated `tower.*` bindings. Unknown method names and methods whose optional
component row is disabled are absent from every role's bindings and throw `unknown-method`. Reads
return structured objects;
actions return `{ ok, output, fields, detached? }`; operational/business refusals return
`{ ok: false, output, fields }` without throwing; parameter/schema/ACL/unknown-method/read failures
throw whole-script and create no job.

Only **four methods default async**: `verify.run`, `test.run`, `mission.complete` and
`mission.merge`. They reuse the durable job layer and return `{ ok: true, detached: true, fields: { jobId } }`;
pass `async: false` to get the synchronous result. Read job progress with `tower.job.list`/`tower.job.get`;
settlement arrives through the finite automatic event catalog as one inbox notice plus at most one
best-effort wake. Pre-accept errors/business refusals create no job; post-accept failures settle on
the job. All other methods are synchronous and reject an `async` input. Synchronous human gates are
`mission.accept`, `rule.set`, `repo.init` when `autoGitInit` authorization is needed, and tower-only
`mission.revisePlan` (plus direct `tower_mode` takeover); missing approval channel or refused policy
returns `approval-unavailable`/`approval-declined`, and approved answers are recorded once as
`human.answer`. `inbox.list` is a pure read; `inbox.ack` acknowledges explicitly; unacknowledged
direct mail still blocks completion. `agent.send` uses `preempt` (replacing `interrupt`): tower-only
delivery preemption that never stops the agent or writes roster `interrupted`; `wake` stays and
`agent.interrupt` is the lifecycle stop.

**Mapping from the 2.16 tool list:**

| 2.16 tool | 3.0.0 replacement |
|---|---|
| `tower_init` | `repo.init`; `repo.adopt` for adopt |
| `tower_plan` | `mission.plan` (`dryRun`) |
| `tower_mission` | `mission.update` (single), `mission.updateMany` (atomic multi), `mission.accept`, `mission.requestWiden`, `mission.resolveWiden`, `mission.foldNotes`; outside check recording moves to `verify.record` |
| `tower_inspect` | `repo.status`, `repo.gate`, `repo.doctor`, `mission.list`, `mission.get`, `mission.diff`, `mission.preflight`, `mission.findings`, `agent.roster`, `agent.get`, `agent.transcript` |
| `tower_spawn` | `agent.spawn`; `agent.takeover` for takeover |
| `tower_send` | `agent.send`; `interrupt` is renamed `preempt` (tower-only delivery preemption: never stops the agent or writes roster `interrupted`); `wake` stays |
| `tower_inbox` | `inbox.list` (pure read) and `inbox.ack` (explicit acknowledgement); `minWaitMs` removed |
| `tower_complete` | `mission.complete` (default async) |
| `tower_interrupt` | `agent.interrupt` |
| `tower_finding` | `finding.report`, `finding.list`, `finding.update`; `suggestedFix` is camelCase |
| `tower_review` | `review.submit` (optional `request` stays atomic) |
| `tower_verify` | `verify.run` (default async) and `verify.record` (tower + owning worker + assigned reviewer only) |
| `tower_merge` | `mission.merge` (default async) |
| `tower_rebase` | `mission.rebase` |
| `tower_teardown` | `repo.teardown` |
| `tower_recover` | `lock.status`, `lock.clearStale`, `lock.clearWorkspace` |
| `tower_test` | `test.run` (default async; only while `tower-tests` is on) |
| `tower_batch` | `batch.status`, `batch.create`, `batch.close`, `batch.abandon` (`tower-batch`) |
| `tower_resource` | `lease.status`, `lease.acquire`, `lease.release` (`tower-leases`) |
| `tower_import` | `import.snapshot`, `import.map`, `import.status` (`tower-import`) |
| `tower_wait` | **removed**, no replacement; automatic events, notices and jobs replace waits/polling |
| `tower_mode`, `tower_reload` | unchanged direct tower-only tools (`tower_reload` only while `tower-hmr` is on) |

For example, replace a direct-tool prompt with:

```js
// tower_script({ code: `...` }) — top-level await; only return/inspect output reaches the model
inspect(await tower.repo.init({}))                    // former tower_init, cwd only
const plan = await tower.mission.plan({ missions: [{ title: "Feature A", scope: ["src/a/**"], tasks: ["implement"], kind: "build" }] })
inspect(await tower.agent.spawn({ missionId: "M1", role: "worker" }))
inspect(await tower.mission.preflight({ missionId: "M1" }))
const job = await tower.mission.merge({ missionId: "M1" })   // default async: { ok:true, detached:true, fields:{ jobId } }
inspect(await tower.job.get({ jobId: job.fields.jobId }))    // or end the turn and wait for automatic notices
```

The complete generated ACL matrix, per-role method lists, ownership rules and every input are in
[tower-script.generated.md](../reference/tower-script.generated.md); the curated guide is
[tools.md](../reference/tools.md); the concise command recipes are in
[quickstart.md](quickstart.md).

**Step 5 — enforce cwd-only workspace identity and remove `repoRoot` (#274, #277, ADR 0028).** A main
session may use repository-scoped Tower methods only when its canonical cwd is exactly the Tower
repository root — the main checkout that owns `<git-common-dir>/dsh-tower/state.json`. Paths are
canonicalized with realpath, trailing separators stripped, and case-insensitive on Windows. A
subdirectory, a linked worktree used as the main session, a foreign repository, a broken `.git`, or
a Tower state/workspace-lock binding that disagrees with the cwd is refused with `repo-invalid`
naming current and required canonical paths; refused calls write no state or activity. A workspace
lock only confirms the cwd repository and can no longer select another repository.

`repoRoot` is removed from every tool and method contract: no tool accepts, advertises, documents or
reads it, and there is no replacement selector. Passing `repoRoot` to any registered tool —
including `tower_mode`, `tower_reload`, `tower_script` methods and `repo.init` — is refused as an
undeclared key with `invalid-argument` and a 3.0.0 migration message, even when the value equals cwd
or is `undefined`, before authorization, any human prompt or any state/activity/board/lock write.
`repoRoot` survives only as the stored identity field `state.repoRoot` (schema v5) and as a
`tower/*` event payload field.

How to move:

- **Interactive sessions:** stop the old session and start a new one with its cwd at the main
  checkout root, not a subdirectory or mission worktree. Remove every `repoRoot` argument from saved
  prompts, presets, wrappers and examples. Switching repositories requires a new session at the
  other main checkout root (or `/tower off` first), not a parameter.
- **Headless and embedded callers:** run each tool from a session/process whose working directory is
  the repository root and omit `repoRoot`. Embedded hosts must supply the calling agent's session
  cwd (`agent.cwd`); they can no longer name a different repository. The package/HTTP/tool schema
  no longer has a field for it.
- **Non-Git cwd:** `tower_mode` may still enter Tower mode and returns a `notice` to run `repo.init`
  there; repository-scoped tools remain exposed and return `repo-invalid` naming `repo.init({})`.
  `tower_reload` keeps its no-repository escape hatch.
- **Broken or unborn repositories:** a broken `.git` is always refused and never initialized over.
  An existing Git root whose HEAD has no commits (unborn/orphan HEAD) requires you to create the
  initial commit yourself; Tower does not prompt or commit automatically.
- **Spawned workers/reviewers:** they may still run inside mission worktrees because their cwd must
  resolve to the parent repository's same Git common dir, recorded as optional roster field
  `expectedCommonDir` (schema v5, legacy rows remain valid). A child resolving elsewhere is refused
  with `repo-invalid` before tool execution.
- **Diagnose:** `tower.repo.doctor({})` (in `tower_script`) includes the read-only
  `workspace-identity` row reporting pass/warn/fail for session cwd, state `repoRoot`/`commonDir` and
  an active workspace-lock binding, with an actionable remedy.

**Step 6 — authorize `autoGitInit` through the human dialog or initialize manually (#275, ADR 0029).**
`repo.init` initializes only the canonical session cwd. When the cwd is not a Git repository and
`init.autoGitInit:true` (the bundled patch enables this policy), the Host asks the human through DSH
`userQuestions` **before** taking any workspace/state/git lock or running `git init`. The dialog
names the canonical cwd, the existing file count, warns that existing files stay untracked and never
appear in mission worktrees, and lists the exact steps: plain `git init` at that cwd using the
user's `init.defaultBranch`; one empty initial commit using configured `user.name`/`user.email`, or
`dsh-tower <dsh-tower@localhost>` when absent; then `repo.init`. The stable choices are
`Initialize anyway` (`initialize`) and `Cancel` (`cancel`). Only a single plain `initialize` answer
with no custom text authorizes it. No model argument, string, environment variable or configuration
can substitute: `init.autoGitInit` is the policy master switch (set it `false` to refuse without a
prompt), `auto_git_init:false` always refuses without a prompt, and `auto_git_init:true` only
confirms an already-enabled policy.

A decline, cancel, close, timeout or no answer returns `approval-declined` with zero side effects
(no `.git`, state, marker or directory change); the same turn fails fast without re-prompting and a
later turn may ask again. A missing `userQuestions` service or failed channel returns
`approval-unavailable` and creates nothing. Damage checks (broken `.git`, subdirectory, linked
worktree as main session, foreign repository/state, any `repoRoot` call, unborn HEAD) reject before
prompting or initializing. After approval, Tower writes a mode-`0600` pending marker at
`<git-common-dir>/dsh-tower/init-authorization.json`. If `repo.init` then fails, the initialized
repository is kept with no Tower state; retry `repo.init({})` in a new session — it completes without
asking again, folds the structured authorization into optional top-level `state.authorization`
(schema v5; old states load unchanged; old builds ignore the additive field), then deletes the
marker. A marker whose cwd does not match, or that is malformed/corrupt, is never trusted or
consumed; folding the same record is idempotent. The approved init records authorization in the
existing `tower/init` result/event and one init activity row; no new event/tool/config key is added
and doctor adds no check for legacy repositories.

How to move: start at the main checkout root; for a new directory either enable `init.autoGitInit`
and call `tower.repo.init({})` there and approve the dialog, or initialize yourself before starting
Tower:

```bash
git init
git add -A
git commit -m "chore: initialize repository"
```

Use your own Git identity for the manual commit. Arbitrary-path initialization and silent/automatic
initialization are gone.

**Step 7 — autonomous scheduler, plan review and forge defaults (#263, #267, #266).** No action is
required for repositories that want the new defaults; these features are additive on schema v5. To
opt out or configure them, use the profile or repository config as appropriate:

```yaml
scheduler:
  enabled: true             # default true; set false to keep advancement manual
  autoMerge: false          # default false; gate-clear missions wait at merge-awaiting-human
  fallbackIntervalMs: 30000 # Host-internal bounded fallback timer only
plan:
  autoReview:
    enabled: false          # default false; enabling has prerequisites below
    reviewerPreset: tower-reviewer
    reviewerModel: ""       # required alias from spawn.models when enabled
    maxRounds: 3
    timeoutMs: 120000
    onReviewerError: needs-human
forge:
  provider: none            # default none = branch landing only
  remote: origin
landing:
  default: branch           # default branch; set pr to default newly planned missions to PR
  mergeMethod: merge        # merge | squash | rebase
```

- **Scheduler (#263, ADR 0018):** `scheduler.enabled:true` (default) advances ready missions of a
  completed plan through internal Tower services on events (state commits, worker settlement, plan
  edits, human actions and the bounded internal fallback timer), bounded by `spawn.maxLiveWorkers`
  with deterministic topological order, priority, starvation protection and the 64-entry queue cap.
  It spawns at most one required reviewer, keeps artifact acceptance human, merges only through the
  existing gate, and never tears down automatically. To keep purely manual advancement set
  `scheduler.enabled:false`; direct `tower_script` calls remain explicit manual/override paths.
  Automatic merge is separately opt-in: `scheduler.autoMerge:false` (default) surfaces a gate-clear
  completed mission as `merge-awaiting-human`; setting true only calls the same internal merge when
  every gate already passes and records refusals as holds, never bypassing review, acceptance,
  blockers, tests or base checks and never looping. A dead/absent worker is reconciled to a paused
  node with durable attention — never silently respawned. Plan edits run through
  `tower.mission.hotEdit({ expectedRevision, operations })` with compare-and-set on `state.plan.revision`;
  inspect with `tower.mission.planDag({})`/`tower.mission.schedulerStatus({})`; pause/resume
  automatic advancement with `tower.mission.pauseScheduler({})`/`tower.mission.resumeScheduler({})`.
  The engine calls internal services directly and never goes through `tower_script`; there is no
  dedicated tool, no `tower_inspect view:"plan"` and no wait/poll method. Legacy state reads as plan
  revision 0 / idle and is never auto-spawned until the next plan or edit.
- **Plan auto-review (#267, ADR 0021):** default `plan.autoReview.enabled:false` leaves plan and
  spawn behavior unchanged. To enable it, the profile must register the built-in read-only
  `tower-reviewer` preset (active `dsh-tower/reviewer` policy and read-only file tools) and define a
  distinct reviewer route under `spawn.models`; set `reviewerPreset:"tower-reviewer"` and an explicit
  `reviewerModel` that is a defined pool alias — empty, `inherit`, unknown aliases, arbitrary or
  writable presets, broken/unreadable registry metadata, and a route equal to the live planner route
  all fail closed to `needs-human`. The actual child route is verified after activation and
  recorded as `reviewerRoute`. A required reviewer round runs before the first spawn of each plan
  revision; `pass` needs no blocking findings and is bound to the revision and digest. Any error,
  timeout, malformed output, non-independent identity or same-revision digest drift fails closed
  (needs-human or discarded verdict with a fresh bounded round), and any plan edit invalidates a
  previous pass. Reviewer failures create durable holds that block respawn and merge until an
  explicit resume/edit. After a needs-human/exhausted commit the Host runtime opens at most one
  detached `tower-plan-review` question (Pass / Revise / Reject) against the live owner session when
  `userQuestions` is available; Revise records opinion only and still requires explicit
  `tower.mission.revisePlan` edits, while pass/reject decisions are audited. A reviewer crash or
  absence never fabricates a pass. Live-model reviewer smoke and a real connected-UI dialog smoke
  remain release-environment checks and are not claimed as run by the offline suite.
- **Forge and PR landing (#266, ADR 0020):** defaults are branch-only — `forge.provider:"none"`,
  `landing.default:"branch"`, `landing.mergeMethod:"merge"`, `forge.remote:"origin"`; existing
  missions are never switched by a later config change, omitted `landing` reads as `branch`, and
  schema stays v5. There are **no token or credential keys**: unknown keys such as `forge.token` or
  `landing.tokens` fail as `config-unknown-key`. To enable PR landing, add a GitHub remote and set
  `forge.provider:"github"`, `forge.remote:"origin"`, optional `landing.mergeMethod` and
  `landing.default:"pr"` in the profile or repository config. Credentials are resolved per request:
  optional Host `ctx.get('credentials').resolve('GITHUB_TOKEN')` first (a throwing `resolve` fails
  closed as `unauthenticated`, no fallback), then Host process `process.env.GITHUB_TOKEN`, then the
  `gh` CLI's own authenticated session. Plan with `landing:"pr"` or rely on repository
  `landing.default:"pr"`; a pure-forge planning refusal throws `forge-unavailable` and writes
  nothing — no automatic fallback to branch. Change `landing` only as the tower, only while the
  mission is `planned`, `paused` or `blocked` and before any PR/intent exists. PR-mode build missions
  require a clean Tower review bound to the PR head even when `review.mode:optional`; artifacts keep
  their head-bound human acceptance. Drive it through `tower_script`: `tower.landing.open({ missionId })`
  (pushes only the missing remote branch or fast-forwards an already-open PR tip safely; never
  force-pushes), `tower.landing.status({ missionId })` (pure read, all roles), `tower.landing.sync({ missionId })`
  (refresh checks/head and reconcile external merge/closed/stale) and `tower.landing.land({ missionId })`
  (tower-only synchronous gated merge); PR-mode `tower.mission.merge({ missionId })` stays one of the
  four default-async methods and reuses the existing durable merge job. Merge guards both the
  accepted reviewed/acceptance SHA and provider head; moved heads return `stale-head` naming both
  full SHAs. External/human merges reconcile to `merged` with `landingOrigin:"pr-external"`; a PR
  closed unmerged records `closed` plus `pr-closed` and is never reported as merged. Failure classes
  carry remedies: `unauthenticated`, `unreachable`, `stale-head`, `protected`,
  `method-not-allowed`, plus `forge-unavailable`, `pr-closed`, `forge-intent-pending` and the merge
  race `stale-base`. The experimental raw forge plugin stays `warn+allow` and is reported without
  being auto-disabled; keep it unmounted during Tower PR runs or use one gated path at a time. Real
  GitHub branch-protection/checks/push-auth combinations and the live GitHub smoke (enabled only
  when `TOWER_FORGE_LIVE` is exactly `1` and `GITHUB_TOKEN` is set, otherwise skipped cleanly; once
  enabled, `TOWER_FORGE_LIVE_REPO=owner/repo` is required and asserted) are not exercised by
  default and remain release-environment verification.

**Step 8 — restart/reload and confirm.** After the profile upgrade and any config edits, restart DSH
(install or replace of the Host plugin requires a restart; the upgrade script never reloads it). If
the Web Client page is open, refresh it. `ui.enabled` and `spawn.rule.text` are volatile settings:
the profile's review-policy settings and the UI surfaces can toggle without remounting, but restart is
still the clean way to verify the new package. Then check `tower_mode`: `pluginVersion` should report
`3.0.0-rc.1` and `allowAgentControl` should be what you expect. Inside `tower_script`, run
`inspect(await tower.repo.doctor({}))` and confirm `ptc-runtime`, `workspace-identity`, and when
applicable `model-routing`/`legacy-ui-bundle`/`plan-review`/`forge` are as intended; `doctor`
`compact:true` returns only non-passing rows. If the upgrade script reported a `PENDING LEGACY UI
MIGRATION` blocker, clean the named `tower-ui`/`dsh-tower-ui` entries (or re-run the explicit upgrade
after removing the uneditable row) before treating the migration as complete. Do not upgrade through `plugin_manager` and do not use
it to uninstall while the Host plugin is loaded: `remove_bundle dsh-tower` answers `bundle-in-use`
because it reads the live loader, which still serves the `tower-host` row — a row that is not in
`list_plugins` and is not addressable. Quit DSH and use the CLI route in [Uninstall](#uninstall) to
uninstall.

### State, schema and reload

- **State schema stays `v5`.** No migration command or hand edit is required for a 2.16.0 state.
  The 3.0 additions are optional and additive: root `state.plan` and `state.scheduler` (legacy
  state reads as plan revision 0 / idle and is never auto-spawned until the next plan/edit), root
  optional `state.events`/`eventSeq` and event-decorated `state.messages`, optional
  `state.authorization` after an approved `autoGitInit`, roster `expectedCommonDir` and
  `modelAssignment`, mission `latestAssignment`, `landing`, `pr`, `landingOrigin`, and root
  `forgeIntent`/`forgeSeq`. Older states load as before; optional fields are validated when present.
  `watches`/`watchSeq` and removed model keys are rejected where they appear. Older schema versions
  still migrate through the normal locked-write loader with its `state.json.v<N>.bak` backup; that
  is unchanged from 2.x.
- **Backup and rollback safety.** Keep the backup from the start of this guide. Because the schema
  version does not move, a 2.16.0 state is still readable by rc.1; if a candidate is rolled back,
  restore the backup rather than deleting or hand-editing fields added by 3.0.
- **Restart and caches.** Restart DSH after changing the installed package; refresh an open Web
  Client page. Profile config changes are read at startup unless documented volatile (`ui.enabled`,
  `spawn.rule.text`). `state.json` is written only by the Host under its locks; do not run a second
  Tower process against the same state while upgrading.

## Migration notes

- **3.0.0-rc.5 → 3.0.0-rc.6 — pre-release delivering #443 authoritative plan revisions, durable attempt ownership/recovery and additive schema v5, with no data migration**:
  follow the
  [3.0.0-rc.5 → 3.0.0-rc.6 upgrade guide](#upgrading-from-300-rc5-to-300-rc6-pre-release-authoritative-plan-revisions-attempt-ownership-and-recovery-443)
  above. rc.6 delivers #444–#455: append-only authoritative plan revisions with replay (#444),
  scheduler/attempt frozen input snapshots and evidence bound to the executed tuple (#445), unified
  manual ownership registration and capacity accounting (#446), in-place live transfer and explicit
  takeover (#447), fence-before-cancel with first-wins terminal arbitration, quarantine and
  automatic return on accepted completion (#448), fresh confirmed stop before replacement (#449),
  explicit failure choices `returnForRetry`/`releaseWithoutRetry`/`releaseOwnership` (#450),
  restart recovery and unknown-liveness handling plus `cancelUnlaunchedAttempt` for a proven
  never-launched scheduler claim (#451), read-time `legacy / unknown-provenance` labelling and
  explicit `resolveLegacy` attestation without fabricated facts (#452), complete cycle retention
  and archive continuity (#453), role-separated audit and read-only doctor discrepancies (#454),
  and the adversarial integration matrix, bounded durability properties and mutation evidence
  (#455), plus test-only CI hardening. State stays schema **v5** and the new ledgers are optional
  additive fields: no migration command, hand edit, new runtime config key, model tool, approval
  gate or UI layout. Config stays **83** keys in **24** sections, tools **3** (**2** mounted by
  default), visible components **12**, process-local events **28**, automatic events **16 typed
  names from 9 sources**, stable tool error codes **60**; blockers become **49** codes (33 gate,
  15 merge, 3 rebase) and `tower_script` becomes **71** methods in **15** namespaces (tower 71,
  worker 28, reviewer 26, survey 25, survey-sandbox 25), adding the tower-only `agent.confirmStop`,
  `agent.returnForRetry`, `agent.releaseWithoutRetry`, `agent.releaseOwnership`,
  `agent.cancelUnlaunchedAttempt` and `agent.resolveLegacy`. Existing rc.4/rc.5 plan records stay
  readable and byte-unchanged as legacy/unknown-provenance; unresolved legacy active-unowned nodes
  refuse content edits and implicit spawns until an explicit operator attestation, and non-plan
  legacy missions are unchanged. Once rc.6 writes the new append-only ledgers, rollback requires
  restoring a pre-change state backup, not simply installing an older binary. Node `>=24.9`, DSH
  hard floor `0.3.0-rc.2+` with `ctx.ptcRuntime` and verified installed pin `0.4.0-rc.1` are
  unchanged. Update the package to `3.0.0-rc.6` (profile upgrades can use
  `scripts/upgrade-profile.mjs --version 3.0.0-rc.6` as above), restart DSH and confirm
  `tower_mode` reports `3.0.0-rc.6`. Automatic cleanup remains on by default with the same five
  `worktrees.autoCleanup` keys and defaults: if you are coming from rc.3 or earlier, the rc.4
  pre-attach preservation warning still applies. All rc.5, rc.4, rc.3, rc.2 and rc.1 notes remain
  applicable. This guide makes no rc.6 publication, tag, CI or GitHub Release claim.

- **3.0.0-rc.4 → 3.0.0-rc.5 — pre-release stability and host-compatibility wave, no data migration**:
  follow the
  [3.0.0-rc.4 → 3.0.0-rc.5 upgrade guide](#upgrading-from-300-rc4-to-300-rc5-pre-release-stability-and-dsh-040-rc1-adaptation)
  above. rc.5 adapts Tower to DSH `0.4.0-rc.1` (the installed verified pin; the hard floor stays
  `0.3.0-rc.2+` with `ctx.ptcRuntime`) and contains stability fixes only: automatic recovery for
  non-TTY/stale-lockfile profile upgrades (#416), a runner-class-aware portable performance gate
  with deterministic report re-evaluation (#417), foreground-coordinated deferred cleanup and
  landed-merge reconciliation (#418, #419), inspect-view production reachability (#420),
  cross-platform path-leak diagnostics and callable 3.0 doctor/deny guidance (#421, #422), and
  fail-closed raw-text JSON plan auto-review verdicts on DSH 0.4.0-rc.1 (#442). State stays schema
  **v5**, Node `>=24.9`, **83** config keys in **24** sections, **3** tools (**2** mounted by
  default), **65** `tower_script` methods in **15** namespaces, **12** visible components, **28**
  process-local events, **60** tool error codes and **48** blocker codes are unchanged; no new
  runtime config key or data migration is required. Update the package to `3.0.0-rc.5` (profile
  upgrades can use `scripts/upgrade-profile.mjs --version 3.0.0-rc.5` as above), restart DSH and
  confirm `tower_mode` reports `3.0.0-rc.5`. Automatic cleanup stays on by default: if you are
  coming from rc.3 or earlier, the pre-attach preservation warning in the rc.4 section below still
  applies. All rc.4, rc.3, rc.2 and rc.1 notes remain applicable.

- **3.0.0-rc.3 → 3.0.0-rc.4 — pre-release with default-on automatic cleanup, no data migration**: follow the
  [3.0.0-rc.3 → 3.0.0-rc.4 upgrade guide](#upgrading-from-300-rc3-to-300-rc4-pre-release-automatic-cleanup-is-on-by-default--act-before-first-attach-405414) above.
  rc.4 adds automatic cleanup on by default (#405–#412, user docs #413) and fixes `pack:check` for
  npm 12 keyed JSON (#414). **Before first starting and attaching rc.4**, set effective
  `worktrees.autoCleanup.enabled: false` in profile and/or repository config if pre-existing eligible
  clean merged main worktrees, finished survey sandboxes, merged-mission review checkouts or leftover
  shells must be preserved: there is no grace period or migration marker, the first real cleanup
  trigger can immediately remove them, and clean checkouts deleted by cleanup cannot be restored by
  Tower. All five `worktrees.autoCleanup` booleans are strict with defaults `enabled: true`,
  `includeAbandoned: false`, `includeSandboxes: true`, `includeReviewCheckouts: true` and
  `includeLeftovers: true`; layering is code defaults < profile < repository per key, non-plain
  groups or non-boolean values fail `config-invalid`, unknown nested keys fail `config-unknown-key`,
  and no environment/CLI/per-call override exists. For A/B main worktrees, dirty, moved HEAD,
  unprovable or unknown evidence stays; default `includeAbandoned: false` excludes only abandoned
  A/B/D; completed or abandoned survey sandboxes remain in scope under `includeSandboxes: true` even
  when dirty or lacking merge/HEAD evidence; dirty or detached review checkouts remain disposable;
  C and F never consult `includeAbandoned`. Use read-only `await tower.repo.cleanup({})` to inspect
  effective settings, inventory, preview plan and recent activity without cleaning, writing or arming
  cleanup. Manual teardown remains available, archive policy is unchanged, and failures are truthful
  history, not a retry queue. The Host floor (`0.3.0-rc.2+` with `ctx.ptcRuntime`, verified on
  `0.3.0-rc.4`), Node `>=24.9`, state schema **v5**, **83** config keys in **24** sections, **3**
  tools (**2** mounted by default), **65** `tower_script` methods in 15 namespaces, 12 visible
  components, 28 process-local events, 16 automatic event types from 9 sources, 60 tool error codes
  and 48 blocker codes apply; everything else stays at its rc.3 default. Update the package to
  `3.0.0-rc.4`, restart DSH, and confirm `tower_mode` reports `3.0.0-rc.4`. All rc.3, rc.2 and rc.1
  notes below remain applicable.

- **3.0.0-rc.2 → 3.0.0-rc.3 — pre-release fixes, no data migration**: follow the
  [3.0.0-rc.2 → 3.0.0-rc.3 upgrade guide](#upgrading-from-300-rc2-to-300-rc3-pre-release) above.
  rc.3 makes the completion clean check recognize Tower's own intact recorded `node_modules` link
  (#395), makes tip-bound `tower.verify.run` receipts the worker-briefing default (#396), and makes
  a missing or non-file stress inventory fail up front as a named `StressInventoryError`
  configuration error instead of a product red (#398). The Host floor (`0.3.0-rc.2+` with
  `ctx.ptcRuntime`, verified on `0.3.0-rc.4`), Node `>=24.9`, state schema **v5**, **78** config keys
  in **24** sections, **3** tools (**2** mounted by default), **64** `tower_script` methods,
  `ui.enabled` and every other existing default are unchanged; there is no data migration. Update the
  package to `3.0.0-rc.3`, restart DSH, and confirm `tower_mode` reports `3.0.0-rc.3`. All rc.1
  breaking notes and the rc.2 platform-shell behavior below still apply.

- **3.0.0-rc.1 → 3.0.0-rc.2 — pre-release shell correction, no data migration**: follow the
  [3.0.0-rc.1 → 3.0.0-rc.2 upgrade guide](#upgrading-from-300-rc1-to-300-rc2-pre-release) above.
  rc.2 only makes the writable `tower-worker`/`tower-survey-sandbox` presets use the Host's platform
  shell (`pwsh` on Windows, `bash` on POSIX; `cordis.patch.yml` carries the conditional rows) while
  `tower-reviewer` and shared `tower-survey` stay shell-less. The Host floor (`0.3.0-rc.2+` with
  `ctx.ptcRuntime`, verified on `0.3.0-rc.4`), Node `>=24.9`, state schema **v5**, **78** config keys
  in **24** sections, **3** tools (**2** mounted by default), **64** `tower_script` methods,
  `ui.enabled` and every other rc.1 default are unchanged; there is no data migration. Update the
  package to `3.0.0-rc.2`, restart DSH (on Windows restart/reload so presets recompose), and confirm
  `tower_mode` reports `3.0.0-rc.2`. All rc.1 breaking notes below still apply.

- **2.16.0 → 3.0.0-rc.1 — pre-release with breaking changes**: follow the
  [2.16.0 → 3.0.0-rc.1 upgrade guide](#upgrading-from-2160-to-300-rc1-pre-release) in the Upgrade
  section above. In summary: DSH `0.3.0-rc.2+` with `ctx.ptcRuntime` is a hard floor (verified on
  `0.3.0-rc.4`) and `host-unsupported` has no fallback; the 23 old `tower_*` model tools (including
  `tower_wait`) are gone with no aliases and the 64-method `tower_script` facade is the sole
  orchestration entry (`tower_wait`, `minWaitMs`, `spawn wait`/`waitMs` are refused; automatic events
  and four default-async methods replace waits; no Node APIs in scripts); repository identity is the
  canonical session cwd only and `repoRoot` is refused on every tool; `autoGitInit` requires an
  explicit human `userQuestions` approval; removed `spawn.workerModel`/`reviewerModel`/`surveyModel`
  fail with `config-unknown-key` and must move to profile `spawn.models` + `spawn.defaults`; the
  separate `dsh-tower-ui` package is retired (the explicit upgrade script detects and cleans
  `dsh-tower-ui`/`tower-ui` profile remnants with backups or stops with an actionable pending-migration
  warning; remove them from legacy profiles before 3.1.0) and `ui.enabled` is a
  strict profile boolean defaulting true; the scheduler is enabled by default (`scheduler.autoMerge`
  and `plan.autoReview` default false); forge PR landing is off by default (`forge.provider:"none"`,
  `landing.default:"branch"`). State stays schema **v5** with optional additive fields; back up
  `state.json`, restart DSH/reinstall, and refresh an open page. Final surface is 3 tools (2 mounted
  by default), 78 config keys in 24 sections, 12 visible components, 28 process-local events, 16
  automatic event types from 9 sources, 60 tool error codes and 48 blocker codes in package
  `3.0.0-rc.1`. Details and commands are in the upgrade section; history for earlier upgrades is
  kept below unchanged.

- **2.15.0 → 2.16.0 — minor release, no migration required**: the state schema stays **v5**, no
  existing state field changes and no state field is added, so a legacy state document remains
  valid and loads as-is with no state edit or migration. The config surface is unchanged at **67
  keys in 19 sections** (no new config key or section), the registered tool count stays **23** (18
  mounted by default; no new tool), the visible component surface stays **13**, process-local
  events stay **26**, the blocker registry stays **40** codes, the error-code registry stays **47**,
  and the supported host pin moves to DSH `0.3.0-rc.4` (Node.js `>=24.9`), the verified supported
  host for this release (the real mount smoke passed on 0.3.0-rc.4; see
  [COMPATIBILITY.md](../../COMPATIBILITY.md)). The private Web Client
  bundle `dsh-tower-ui` stays at **0.3.0** with the same ten chunks; there are no breaking or
  default-shape tool output schema changes — the only additions are optional additive fields —
  and the Web renderer is unchanged. Behaviour to know about:
  - **Optional read-time roster health (#365).** `tower_inspect({view:"roster"})` rows and the
    non-compact single-agent roster reply may additionally carry `health`
    (`working`/`retrying`/`idle`/`unknown`), `modelRetries` (the highest `retry` in the current
    step's Host `llmRetry` projection; present when health is known) and `healthReason` (only for
    `unknown`). These fields are additive and optional: they are computed on each read from the
    live Host agent and its `llmRetry` session projection, never persisted, never derived from
    worktree silence or elapsed time, and never read transcripts or logs. A live agent's status is
    authoritative: a live `idle` agent stays `idle` even when its projection is absent, unreadable
    or malformed (a readable residual retry is reported, otherwise `modelRetries:0`), and a live
    `running` agent whose projection lookup fails or is malformed degrades to `unknown` with
    `modelRetries` omitted. `modelRetries` is present whenever `health` is known. A missing or
    unavailable `agents` registry, a non-live handle, an undecidable status, or a failing
    projection on a running agent yields `unknown` with a bounded stable reason token, never a
    guess or Host error text. No config key, tool argument, state schema field or state write is
    added; `compact:true` roster/status shapes and `stalled`/`progress` keep their previous
    meaning.
  - **Compact supervision reads (#368).** `tower_inspect({view:"doctor", compact:true})` now
    returns `{ok, total, counts, checks}`: `total` is the full check-row count, `counts` counts
    every status (`pass`/`warn`/`fail`/`skip` are always present and the counts sum to `total`),
    and `checks` contains only non-passing rows, each keeping its original `id`, `status`, full
    `detail`, `action` and copy; passing rows are omitted and counted in `counts.pass`.
    `checks:true` alone still returns every check row without diagnostics, compact wins when both
    are given, and the default full doctor report is unchanged. `tower_finding` with `op:"list"`
    accepts `compact:true`, which projects each list row to the follow-up whitelist (`id`,
    `title`, `type`, `severity`, `status`, `missionId`/`location` when present, `fixCommit`,
    `resolvedBy`, and `fixedAt` when fixed) and omits prose (`summary`, `details`,
    `suggested_fix`, `notes`) and bookkeeping metadata while keeping `counts`, `total`,
    `filtered`, `action` and the filters unchanged and marking `compact:true`. `full:true` is the
    explicit default full-row form; combining `compact:true` with `full:true` is refused with
    `invalid-argument`. The default list, single-`id` full read, filters and `limit` are
    unchanged. These are response-shape choices for callers that opt in; no state migration is
    needed.
  - **PowerShell-safe commands in the docs (#355).** Current instructions show direct-node
    commands such as `node scripts/test-shards.mjs -- --test-concurrency=1`,
    `node scripts/bench-tools.mjs --json ...` and `node scripts/perf-gate.mjs --report ...`,
    which work in PowerShell, cmd and bash. On Windows PowerShell the npm-run form that passes
    flags after the separator drops the separator and lets npm consume those flags as its own
    config, so `npm run docs:check` now rejects any unqualified example of that form (including
    line-wrapped ones) in current documentation; only explicit PowerShell trap notes or
    bash/CI-only notes that name PowerShell and give the direct-node alternative may quote it.
    The doctor's performance advice (`host/doctor-perf.js`) prints the same direct-node form.
    This affects documentation and advice text only, not installed runtime behaviour.
  - **Guarded numeric constants in docs (#367).** Accepted ADRs and reference pages that quote a
    number owned by an exported constant now wrap it in paired inline markers such as
    `<!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const -->` on one line after prose;
    `npm run docs:check` imports the owning module from the tree being checked and compares the
    claimed number with the live export, failing with file, line, constant, module, expected and
    actual on drift. Unknown, malformed, non-numeric, marker-led or unclosed markers fail closed;
    examples inside code are ignored, and the registry stores no values. This release also
    corrects ADR 0023's overview row limit from 50 to 20 mission rows, matching the exported
    `DSH_GO_MAX_MISSIONS` and `DSH_GO_SNAPSHOT_LIMIT` — a documentation correction only, with no
    runtime change and no claim about any 3.0 feature. The convention is described in
    `CONTRIBUTING.md` and `docs/reference/testing.md`.
  - **Release-evidence tooling is developer-only (#366).** `scripts/release-evidence.mjs` and its
    library modules produce a temporary structured facts file from real measurements and verify
    the newest `COMPATIBILITY.md` row fail-closed; they are excluded from the npm tarball and add
    no shipped command, tool, config key or runtime behaviour. The facts JSON is never committed,
    and the always-on placeholder guard in `docs:check` only affects documentation checks.
    Installed users need to do nothing for this item.
  Restart DSH or reinstall the plugin to load the updated package files, regenerated tool
  descriptions, schemas and types; refresh the page if the Web Client is open. No state migration,
  config edit, new section or UI bundle change is required.
- **2.14.0 → 2.15.0 — minor release, no migration required**: the state schema stays **v5**, no
  existing state field changes and no state field is added, so a legacy state document remains
  valid and loads as-is with no state edit or migration. The config surface is unchanged at **67
  keys in 19 sections**, the registered tool count stays **23** (18 mounted by default), the
  visible component surface stays **13**, process-local events stay **26**, the blocker registry
  stays **40** codes, the error-code registry stays **47**, and the supported host pin remains DSH
  `0.3.0-rc.2` (Node.js `>=24.9`). The private Web Client bundle `dsh-tower-ui` stays at **0.3.0**
  with the same ten chunks; no tool output schema, Web renderer or UI bundle logic changes.
  Behaviour to know about:
  - **Optional `dshGo` manifest and `ctx.dshGo` bridge (#360, ADR 0023).** `package.json` gains an
    additive, optional `dshGo` manifest (protocol v1, `minApp: "2.1.0"`, bilingual
    Chinese/English) contributing one composer action `tower-open` (a static `open` effect to
    `panel:tower-overview`; it never invokes a Tower command or handler), one composer strip
    `tower-strip` (one line of at most 24 Unicode code points, opening the overview when tapped)
    and one read-only `tower-overview` panel placed in `session.tab` and `chat.panel` (localized
    headline, four metrics and at most 20 recent missions). On a host without the `dshGo` bridge —
    including DSH Web — the manifest is ignored, the optional `ctx.inject(['dshGo'], ...)`
    registration never runs, `dshGo` is never a top-level injection, and the plugin loads and
    behaves exactly as before. When the bridge is present, the Host registers only the read-only
    strip/panel data readers: data comes solely from the existing bounded `towerUi` projection
    scoped to the subscription's own session, the first read starts on subscription, refreshes
    are bounded at a fixed two-second interval without overlapping reads and emit only on change,
    cancellation or disposal stops the timer and aborts and discards in-flight work, and a missing
    service, rejected read or malformed snapshot degrades to an explicit unavailable view. Nothing
    in the native surfaces writes `state.json`, activity, locks, roster or mode, and no config
    key, state field, event or component is added. An App older than `minApp` hides only the
    native contribution.
  - **Read-only scope and deliberate omissions.** The DSH Go surfaces never toggle Tower mode or
    ownership, answer reviews, spawn workers, merge, approve or edit settings; Host tools and
    configuration and the DSH Web UI remain the authority for those actions. Not ported in 2.15.0:
    native settings or any write controls, denied-tool rows, transient overlays or toasts, turn
    notes, message/session actions and composer tools.
  - **Native `dsh-go/view` tool cards (#360, ADR 0023).** Twelve tools (`tower_mode`, `tower_init`,
    `tower_inspect`, `tower_plan`, `tower_spawn`, `tower_mission`, `tower_review`, `tower_verify`,
    `tower_test`, `tower_complete`, `tower_merge`, `tower_wait`) attach optional read-only card
    metadata `{"dsh-go/view": <view>}` through `output.presentationMeta`. Each card is a pure,
    bounded (at most 8 KiB JSON, 40 component nodes, 6 levels) summary of the already-returned
    result with language-neutral field keys because that API has no locale parameter; a
    malformed, oversized, throwing or unknown result produces no view and falls back to the
    generic row. Web hosts ignore the metadata, other tools keep the generic native row, and tool
    output schemas and Web renderers are unchanged.
  - **DSH Go target and verification boundary.** `dshGo.minApp` is `2.1.0`. The manifest and views
    are validated against the published DSH Go protocol schemas with deterministic builder and
    fake-bridge tests; live rendering and interaction on a real DSH Go 2.1.0 host is **pending and
    not claimed** (no local DSH Go runtime was available). The DSH desktop mount smoke and offline
    suites run against the pinned DSH `0.3.0-rc.2` host as before; they are not DSH Go evidence.
    The full read-only contract and omissions are documented in
    [DSH Go native surfaces](../reference/dsh-go.md).
  Restart DSH (or DSH Go) or reinstall the plugin to load the updated package manifest; refresh
  the page if the Web Client is open. Existing tool descriptions, schemas, types and the UI bundle
  are unchanged.
- **2.13.0 → 2.14.0 — patch release, no migration required**: the state schema stays **v5** and no
  existing state field changes. Every new field is optional and additive: per-mission
  `checkpoints`/`checkpointSeq` (build and artifact missions only; surveys carry neither), attempt
  `requestId`, `environment`, `context`, `summarySource`, `summaryChars`, `resumeOf`, `priorCause`,
  `priorResumable`, `startTip` and `lastTip`, the roster provenance/previous-outcome fields, and the
  root `attemptTokens` durable token index. A legacy state document without them remains valid and
  loads as-is, so no state edit or migration is required. The config surface is unchanged at **67
  keys in 19 sections**, the registered tool count stays **23** (18 mounted by default), the visible
  component surface stays **13**, process-local events stay **26**, the blocker registry stays **40**
  codes, the error-code registry stays **47**, and the supported host pin remains DSH `0.3.0-rc.2`
  (Node.js `>=24.9`). The separate private Web Client bundle `dsh-tower-ui` (`ui-bundle/package.json`)
  moves from **0.2.2** to **0.3.0**: ten chunks instead of nine, adding `ui-bundle/client.section.js`;
  the measured logic total is **3,073** lines against the **3,300** ceiling the owner approved on
  2026-12-18 in ADR 0011's dated amendment (previously 2,600), while the 1,782-line floor, the
  400-line per-file cap (including `client.locales.js`) and the locale data guards are unchanged.
  Restart DSH or reinstall the plugin to load the regenerated tool descriptions, schemas, types and
  the updated UI bundle; refresh the page if the Web Client is open. Behaviour to know about:
  - **Optional spawn context, environment policy and idempotent attempt tokens (#264 Phase 1, ADR
    0019).** `tower_spawn` accepts three optional additive inputs; omitting all of them keeps the
    historical `fresh` cold start and its result bytes unchanged.
    `context:"worker:<roster-name>"` names a **stopped** Tower-owned `worker` roster row of the same
    mission on a branch-worktree, build-shaped mission (build or artifact). Reviewers, surveys,
    other roles/shapes, foreign missions, running/active/reserved rows, `retired`/superseded rows and
    unknown targets are refused with `invalid-argument`/`invalid-transition` before any write; a
    retired row's old child is never woken. `environment:"auto" | "reuse" | "recreate"` (default
    `auto`) is valid only with `worker:<name>`; an explicit `environment` with `context:"fresh"` or
    `context:"tower"`, or combined with `op:"takeover"`, is refused before writes. `auto` resumes in
    place only when the reuse predicate proves the recorded environment: the target is that mission's
    stopped worker row, the recorded path is a real registered worktree directory of this repository
    with matching ownership, realpath, attached branch and roster `cwd`/`branch`, the descendant
    catalog is authoritative and reports the child not running, no earlier attempt for the row is
    still open, and HEAD is a full commit descended from the prior attempt's recorded tip
    (`lastTip ?? startTip`); dirty and untracked files are allowed and preserved in place. In-place
    resume sends exactly one guarded `sendMessage(exec.agent, target.agentId, [briefing], {signal})`
    through the existing message-driven host path used by `tower_send(wake:true)`, keeps the same
    roster row and `agentId`, records a new attempt/turn/generation and preserves the prior outcome
    as `previousOutcome` and related fields. It returns on delivery (`resumed:true`,
    `environment:"reused"`; `wait:true` reports `waitUnsupported:true`) and later completion/watchdog,
    interrupt or death writers close the new attempt. An undelivered `sendMessage` leaves the row
    `failed` (never active), closes the new attempt with the classified cause, `resumable` and
    `remedy`, and recovery is one explicit call with a **new** token. If the environment is missing,
    invalid, foreign or unverifiable the old child is never woken: `auto` and explicit `recreate`
    select the newest checkpoint whose `tip` is a retrievable full commit and an ancestor of (or
    equal to) the prior attempt's recorded tip, retire the old row (keeping `previousOutcome`), and
    start a fresh worker on a **new** branch/worktree (`<mission branch>-r2`, `-r3`, …; the old
    checkout/branch is left untouched and never adopted) at that checkpoint tip, with a bounded
    (≤6,000-character) checkpoint briefing naming the checkpoint id/sequence/tip, compact task
    counts and up to 20 open tasks, the last worker report/residue excerpt (≤1,200 characters) and
    `git diff --stat` (≤1,200 characters), and stating honestly that no transcript was copied and
    uncommitted changes from the old checkout are absent. With no valid checkpoint, recreation
    refuses with `invalid-transition` (`details.reason:"no-valid-checkpoint"`, `resumable:false`)
    and a remedy to record a checkpoint or use `context:"fresh"`; it never silently falls back to
    fresh. Explicit `reuse` refuses an invalid environment with no fallback and no writes.
  - **Checkpoints (#264 Phase 1, schema v5 additive).** A checkpoint is a committed branch tip plus
    a compact task snapshot, never uncommitted work. The tower records one explicitly with
    `tower_mission({id, checkpoint:{note?}})` (tower-only single-mission form; workers/reviewers get
    `not-authorized`, the bulk form is rejected, and a mission with no valid branch/commit tip is
    refused cleanly). `task_done` (single and atomic bulk forms) captures automatically in the same
    state revision as the task edit with note `task done: <text>`; when no retrievable branch tip
    exists the task still completes, no bogus sha is recorded, and an activity line
    `checkpoint skipped after task_done: …` is written instead. Each entry is `{id, seq, at, tip,
    tasks, note, source, attemptId?, rosterName?}` with `id` `ckpt-<missionId>-<seq>` monotonic and
    never reused, and `source` `explicit` or `task_done`. A mission keeps at most **24** entries and
    **32,768 UTF-8 bytes** of serialized checkpoints (oldest pruned first); a task snapshot keeps at
    most **40** tasks with text clipped to 160 characters; `note` is at most 500 characters.
    `mission.checkpointSeq` records the last allocated sequence. Provenance names the mission's
    **worker** attempt/roster row at capture (the current worker owner, else the newest non-retired
    worker row), never a reviewer attempt even when newer; with no worker attempt the provenance is
    omitted and `lastTip` does not move. `lastTip` advances only when the checkpoint tip descends
    from that attempt's recorded tip, using a compare-and-swap under the state lock; a late older
    capture is still appended as a checkpoint but never rewinds `lastTip`, and valid-candidate
    selection prefers the most advanced valid ancestor tip. Surveys carry no checkpoints.
    `tower_inspect` shows them in single-mission `status` detail as `detail.mission.checkpoints` and
    `detail.checkpoints` (bounded, oldest first), never on dashboard rows; attempt projections add
    `requestId`, `environment`, `context`, `checkpointId`, `resumeOf`, `priorCause`,
    `priorResumable`, `startTip`, `lastTip` and `tip`, and agent-scoped rows add `environment`,
    `context`, `checkpointId`, `resumeOf`, `lastAttemptId` and previous-outcome facts.
  - **`attemptId` idempotency and the durable token index (#264 Phase 1).** `attemptId` is an optional
    caller-supplied token of 1–120 characters from `[A-Za-z0-9._:-]`, starting alphanumeric. It is
    stored on the attempt as `requestId`, distinct from Tower's generated `attempt-<uuid>`
    `attemptId`. The first durable attempt write consumes it atomically under the state lock; one
    token can start or activate at most one worker across all missions and roster names. A retry
    with the same token (or presenting it for another mission/target) is refused deterministically
    with `invalid-transition` (`details.reason:"duplicate-attempt-token"`, `details.existing`,
    `details.attemptId`, and `details.mismatch` or the remedy to retry with a new token), with no
    second activation or `sendMessage`. Calls refused before the first attempt write (validation and
    pre-write environment/stop refusals) consume nothing. The spent token is mirrored into the
    additive durable root index `state.attemptTokens` (`{requestId, attemptId, missionId,
    rosterName, environment, context, agentId, state, summarySource?, summaryChars?}`). The ordinary
    `state.attempts` ledger still prunes ended attempts beyond 500 records, but `attemptTokens` is
    intentionally **never pruned**, so an old token remains refused even after its owning attempt
    row is pruned.
  - **Bounded Tower-authored summary `context:"tower"` (#264 Phase 2, ADR 0019).** With
    `context:"tower"`, the existing `instructions` input is the one and only summary source. It is
    required, must be non-blank and is limited to **8,000 Unicode characters** (code points;
    `summaryChars` reports that count). A missing, non-string, blank/whitespace-only or oversized
    summary is refused with `invalid-argument` before any precheck, reservation, attempt or write,
    with `details.reason` `tower-summary-missing` / `tower-summary-invalid` / `tower-summary-blank`
    / `tower-summary-too-long`, `field:"instructions"`, `length`, `max:8000` and a `nextAction`.
    Reviewer/survey roles and shapes, `op:"takeover"` and explicit `environment` are refused before
    writes. A valid call starts a **new** worker on the ordinary fresh cold-start path: it
    provisions a new checkout and calls `subagents.startActivation` once under the `worker` preset.
    It never calls `sendMessage`/wake, never resumes, reuses or attaches to an old child, never reads
    a Tower or worker session log, and never forks or inherits a conversation transcript. The
    briefing keeps the usual sections and adds one dedicated **Tower-authored context summary**
    section whose header says it is a bounded summary written by the Tower, is not an old
    transcript and is not forked/inherited; the summary is `instructions` verbatim and is never
    repeated as `Extra tower instructions` (that block stays only for `fresh` and `worker:<name>`).
    Nothing omitted from the summary reaches the worker. The spawn result, roster row, attempt
    record, durable token row and spawn activity record `context:"tower"`,
    `environment:"fresh"`, `summarySource:"tower"` and `summaryChars:<N>`; the summary text itself
    is never persisted in state, the token index or activity. `attemptId` follows the same
    idempotency rule. `summarySource` and `summaryChars` are additive optional attempt/roster/token
    provenance validated by state semantics (`summarySource:"tower"` only with `context:"tower"`,
    `summaryChars` an integer 1–8,000). On the installed DSH `0.3.0-rc.4` stock managed APIs have no
    fork/resume/source option (static host inspection, M302); Tower therefore offers only the
    message-driven warm resume described above and checkpoint-guided fresh recreation, and claims
    no native transcript cloning or fork. The behaviour of this release is covered by offline
    tests with real temporary repositories and fake host services; it was not exercised on the
    installed host in this release's measured evidence.
  - **Read-only `towerUi` projection and Gateway Remote (#269, ADR 0022).** The Host entry provides
    a read-only Cordis service under `towerUi` from inside its `apply` effect. It is a projection,
    not a tool: it registers no tool, prompt, event, config key, error code, state field or activity
    record. On installed DSH `0.3.0-rc.4`, the Typert Gateway discovers it through the generic SRC
    path: the frozen `typertRemote` binding `{service, serviceKey:"towerUi", namespace:"towerUi"}`
    plus the frozen `"@deepseek-ai/dsh-typert-protocol/remote-methods"` prototype descriptor whose
    `snapshot` and `taskDetail` methods each declare a frozen `resources` reader map
    `{towerUi: <frozen reader returning an empty list>}`. The Gateway treats an empty reader list
    as invalid resources, so every non-owner Peer is refused with `remote-access/denied` reason
    `resource-invalid` before `ctx.remoteAccess.decide()` is consulted, independently of any
    permissive policy binding; owner Peers skip resource resolution and are allowed. Clients call
    the owner-only `/api` channel with `connection.rpc.call('/api', 'towerUi/snapshot', {args:
    {request}}, signal)` or `towerUi/taskDetail` and receive `{ok:true, value}` or
    `{ok:false, error}`; `signal` is the final Gateway-injected Host parameter and never a wire
    field. `snapshot` takes `{sessionId, cursor?, limit?}` with default `limit` **40** and accepted
    range **1–100** (bad values or malformed/foreign cursors are `invalid-argument`, never silently
    clamped) and returns `{active:true, available:true, revision, totals:{missions, done, open,
    inProgress, executing}, missions:[{id, title, kind, status, execution, owner, tasks:{total,
    done, open, dropped, inProgress}, updatedAt}], nextCursor, cursorReset?}`. Mission rows use a
    stable locale-independent order (`updatedAt` descending, then `id` ascending); `totals` is
    workspace-wide over all live missions, never just the current page, and `inProgress` is broken
    out of `open` (never counted in both). `nextCursor` is opaque and bound to the issuing session
    and repository state file; continuing on the same revision yields no gaps or duplicates, and if
    the revision changed the response is the first page of the new revision with
    `cursorReset:true`. `taskDetail` takes `{sessionId, missionId, taskIndex?}` and searches only
    live `state.missions`: mission expansion returns bounded `scope` and `blockers` (at most **20**
    entries each with full totals and `truncated`) plus at most **200** task rows with their
    original 0-based `index` and `tasksTruncated`; single-task lookup returns only that task and a
    small mission summary. Every projected string is clipped to at most **500 Unicode code points**
    ending in `…` and never splits a surrogate pair. Only persisted fields are projected: today the
    task row has `index`, `text`, `status` and `note`; no evidence, checks, test runs, notes,
    reviews, per-task timestamps or blocker reasons exist in this state model and none are
    fabricated. Archived and historic missions are never read. A missing/invalid session or a
    Tower-mode-off session answers `{active:false, available:false, reason:"mode-off" |
    "session-unavailable", ...}` without reading state. Missing state is an honest empty projection
    at revision 0 and creates no directory, state file, lock, board or activity row; corrupt or
    torn state reads fail explicitly, drop the cache entry and never return an older cached
    document. The cache is a **16**-file LRU keyed by state-file path and stat signature taken
    before and after the read; documents are deep-frozen and every response is a fresh plain
    JSON-safe object with `null` for absent optional values. Calls honour `signal` and reject with
    `cancelled` when already or subsequently aborted; `dispose()` clears the cache and cancels
    in-flight calls. HMR/unload withdraws the Cordis provision and disposes the service; a Host
    without `ctx.provide` skips it silently, and only a conflicting existing provision warns and
    is skipped. Neither fails plugin apply or affects Tower tools. TypeScript shapes are the
    `TowerUi*` declarations in `types/index.d.ts`.
  - **Tower section inside the native session panel and the separate UI bundle 0.3.0 (#269, ADR
    0022).** The optional private bundle `dsh-tower-ui` moves from 0.2.2 to **0.3.0** and adds one
    Tower section **inside** the native 0.3.0 session-panel card — never a replacement, clone or
    fork of it. It registers one `conversation.session.panel.section` list entry (`id:"tower"`,
    `order:150`, `locale:"tower-ui"`, localized `label` thunk) and one keyed
    `conversation.session.panel.section.actions` entry (`key:"tower"`) for trailing `done/total`
    progress, the localized in-progress count and a short stale tag; it registers nothing else
    beyond the existing card/dock/denied-row/overlay surfaces. The first bounded `towerUi/snapshot`
    probe decides visibility per `sessionId`: `active:false` (`mode-off` or `session-unavailable`)
    makes both components return `null` and stops polling, so the native panel keeps its pure
    state and layout. A mode toggled while the same panel stays open is picked up when the
    section remounts (reopen the panel or refresh the page). The native header owns the single
    global fold; mission and task rows are the native `DisclosureRow` primitive (click or keyboard
    Enter/Space, native `aria-expanded`), with no second title card or toggle, and native semantics
    hide the collapsed body from view and focus. The section only reads the two `towerUi` RPCs
    over a lazily resolved `ctx.get('connection')`; the new chunk has no state/activity/lock write,
    tool call, `localStorage`/`sessionStorage`/cookie, `fetch`, WebSocket or extra DOM write (the
    bundle's only DOM write remains the existing guarded style-tag injection). Loading, empty,
    error, unavailable and stale states are localized EN/ZH: errors offer retry and never render
    raw RPC/host text, codes or paths; stale applies only when a refresh fails after earlier live
    data, retaining the rows under an explicit out-of-date banner that the next success clears;
    no history-derived snapshot is presented as live and the history fallback is not implemented.
    Polling is single-flight recursive `setTimeout` every **1,500 ms**; one `AbortController` per
    mounted lifecycle is aborted on unmount with the timer cleared and late settlements ignored.
    Paging uses the default `limit:40` and a localized load-more button for `nextCursor`, with a
    page error keeping loaded rows and retrying; `cursorReset:true` or a revision change replaces
    the list with the new revision's first page. Mission and task detail loads lazily on first
    expansion, cached per revision, and renders only real projected fields (an honest
    no-note/no-more-details message when absent). Expansion state lives only in controller memory
    keyed by mission id and `(missionId, taskIndex)`: it survives live updates for surviving ids,
    new nodes start collapsed, collapsed missions keep their task expansion and cached details,
    vanished ids are pruned, and a page refresh resets everything. Visible text, buttons and
    aria labels come from the `tower-ui` EN/ZH dictionary (**211** key pairs; `client.locales.js`
    258 lines). The bundle has **ten** chunks including the new `ui-bundle/client.section.js` (377
    lines); measured logic is **3,073** lines against the **3,300** ceiling of ADR 0011's
    2026-12-18 amendment, every `.js` file (including the locale catalogue) stays at most **400**
    lines, and the 1,782-line floor and locale data guards are unchanged. No config key or feature
    flag gates the section: Tower mode on for the session does. #276 (merge the UI into the main
    bundle) remains shelved and is not enabled. Restart DSH or reinstall the plugin and refresh
    the page to load the updated bundle. Measured evidence in this release is offline
    fake-loader/fake-hooks/fake-timer tests (`tests/ui-bundle.test.mjs` plus budget negative
    proofs). Separately, the release lead packed the merge candidate `8bcbf3e`, loaded it into the
    installed Desktop DSH `0.3.0-rc.4`, and in the real Web shell observed the native session
    panel's Tower section (`90/101`) and expanded the M307 mission row to its localized detail
    and 12 completed tasks. Collapse/keyboard, task-detail expansion, paging and pixel-level
    geometry/visual acceptance were not exercised live.
- **2.12.0 → 2.13.0 — minor release, no migration required**: the state schema stays v5 and no
  existing state field changes. The durable-job ledger adds only the optional root keys `jobs` and
  `jobSeq`; a legacy state document without them stays valid and loads as-is, so no state edit or
  migration is required. The config surface is unchanged at **67 keys in 19 sections**, the
  registered tool count stays **23** (18 mounted by default), the visible component surface stays
  **13**, process-local events stay **26**, the blocker registry stays **40** codes, and the
  supported host pin remains DSH `0.3.0-rc.2` (Node.js `>=24.9`). The error-code registry grows
  from 46 to **47** by adding `job-active`; there is no new tool, config key, component, section,
  event or job read surface. Restart DSH or reinstall the plugin to load the regenerated
  descriptions, schemas and docs, and refresh the page if you use the UI. Behaviour to know about:
  - **Optional `async` on four tools; the default synchronous path is unchanged (#259, #260).**
    `tower_merge`, `tower_verify`, `tower_test` and `tower_complete` accept an optional boolean
    `async` (default `false`). Absent or `false` keeps the existing synchronous pipeline and its
    result bytes unchanged; a non-boolean `async` is refused with `invalid-argument` before any job
    row is written. `async:true` performs the same authorization and validation first, then returns
    an accepted handle `{accepted:true, job:{id, kind, status:"running", missionId, requestedAt},
    deduplicated, nextAction}` with **no `ok` flag**. The background work reuses that same pipeline
    in a fresh detached async-local frame with its own Tower instance and AbortController.
    `(kind, missionId, inputDigest)` is the idempotence key: repeating the same call while that job
    is still `running` returns the same job with `deduplicated:true` and starts nothing; a matching
    row that has already settled never blocks a fresh call, which mints the next job id. At most
    one `merge` job per repository and one repository-code job across `verify`/`test`/`complete`
    per mission may be active. A conflicting async call, or a synchronous call of the held kind or
    mission, is refused with the new catalogued `job-active` error naming the holder in its message
    and `details.holder`; jobs are not queued. A synchronous call with no active holder behaves
    exactly as before.
  - **Durable job rows and notices; crash reconciliation, not execution resume (#259, #260,
    #262).** The optional root `jobs` array and monotonic `jobSeq` live in state v5. A row records
    `id` (`job-<n>`, never reused), `kind` (`merge|verify|test|complete`), `status` (`running` then
    one terminal `completed|failed|cancelled|unknown`), `missionId`, the captured submitting
    `agentId`/`agentName`, `inputDigest`, timestamps, `host:{pid, boot}`, bounded `result`/`error`
    summaries, `noticeId` and `notifiedAt`. Each repository retains the newest 100 terminal or
    `unknown` rows; `running` rows are never pruned. Result and error summaries are capped at 8 KiB
    with a deterministic `… [truncated]` marker; full evidence stays in the existing merge and
    mission records. A background failure settles `failed` with `result:null` and the underlying
    catalogued code and message in `error.code`/`error.message`; it is not thrown as a tool error
    and changes no mission status. Settlement is one first-wins state transaction that writes the
    terminal row and exactly one durable `tower-jobs` inbox notice from the synthetic sender to
    the captured submitting owner (the root `tower` or a child roster address), recording its id as
    `noticeId`; the terminal transaction itself never wakes and leaves `notifiedAt:null`. A late or
    duplicate settlement cannot overwrite a terminal row or append a second notice; a notice-store
    failure leaves the terminal row with `noticeId:null`. The notice is the durable signal, is
    visible to `tower_inbox`, reuses the existing unread counts and acknowledgement rules, and an
    unread notice still blocks `tower_complete`. **Nothing resumes after a crash, DSH quit or
    reload.** A `running` row is trusted only while `host.pid` is alive and `host.boot` equals the
    current plugin instance's boot id. At the first authorized, non-cancelled mutating tool call of
    a new process or in-process HMR reload, untrusted `running` rows are rewritten once to
    `unknown` under the state lock, each with one `job.settled` automatic event and durable
    `tower-jobs` notice; the terminal write leaves `notifiedAt:null`. After the lock is released,
    the running instance makes the standard at-most-one best-effort wake attempt for the captured
    owner still live in the registry (ADR 0025). Pure reads (including `tower_inspect`; only a complete `preflight` still appends its
    documented `gate.aggregate` activity row), denied calls and already-cancelled calls never
    reconcile. `tower_recover`'s lock-record repairs (`clear-stale-lock`, `clear-workspace-lock`)
    skip that pre-handler reconciliation so the tool itself can observe and move the lock it is
    recovering. Until an authorized mutation runs, reads truthfully show the raw persisted
    `running` rows. A failed reconciliation is retried on a later authorized mutation. Crash
    reconciliation is record-only durability: a new call re-runs the work and mints a new job.
  - **Settlement wake is best effort; the owner decision on turn interrupt (#262, updated by
    ADR 0025 #357).** Only after the terminal row, its `job.settled` automatic event and durable
    notice have committed **and** the Tower state lock is released does the running instance make
    at most one best-effort wake attempt, for every actual terminal outcome: `completed`, `failed`,
    `cancelled` and the reconciled `unknown`. A duplicate or late settlement makes no new attempt;
    teardown, a disposed runtime, an absent/cold owner or an unavailable agents service makes
    none and leaves the notice as the durable signal. Settlement re-resolves the captured
    `agentId` through the installed Host's optional `ctx.get('agents')?.get(ownerId)` registry;
    Tower adds no injected dependency and does not use `subagents.sendMessage`, broadcast, a
    cold-session resume or a root proxy for an absent child. A live `idle` owner receives
    `followup`, which starts a new turn; any other live status is busy and receives `steer`, which
    delivers the notice into the current turn without opening a second concurrent turn. There is
    no `inject` path. The `user/message` carries
    `source:{kind:"tower-jobs", form:"notice", summary}` and its text names only the job id, kind,
    status, mission id and notice id. `notifiedAt` is only an attempt timestamp written by one
    short best-effort second transaction after `followup`/`steer` was actually invoked
    (`attempted:true`, including a contained throw recorded as skipped); it does not prove a turn
    started, the message was admitted or a model replied. A skipped lookup, teardown, a disposed
    runtime or notice-unavailable settlement leaves it `null`; marker-write failure leaves the
    durable event/notice authoritative. A throw reading status or invoking `followup`/`steer` is
    contained and recorded once (`wake-threw`). There is no retry, retry queue or new config key.
    By owner
    decision a `merge` job is **not** tied to its submitting turn's signal and survives a turn
    interrupt; `verify`, `test` and `complete` jobs are linked to the submitting turn's signal and
    are cancelled with it. Cancellation happens only at explicit boundaries: no new command, test
    receipt or red proof begins after an abort is observed, already committed receipts/red proofs
    stay real evidence and are never rolled back, a `cancelled` job has `result:null` and never
    claims a pass, and a completion whose state write already durably landed stays `completed`
    and still wakes. The full contract is in the
    [tools reference](../reference/tools.md#durable-jobs-259-adr-0013) and the
    [operations runbook](../operations/runbook.md#a-wake-that-does-not-answer).
  - **Live verification scope: what the installed-host probe did and did not show.** The release
    lead's recorded go/no-go probe on the real installed Desktop Host `0.3.0-rc.3` for candidate
    `e2f6824` was **GO for the observed idle-root, completed-merge path**: the root submitted
    `tower_merge({missionId:"M299", async:true})` and received the accepted `job-1` handle
    (`running`, no `ok`); root turn 376 ended normally at `2026-12-18T02:51:32.964Z`; the job
    settled `completed` at `02:52:13.485Z` and merged M299 at
    `62cb05c15c9d1b40fd570baaf3fa0cae5ba6cf6b` with durable `tower-jobs` notice `msg-206`; the
    best-effort wake recorded `notifiedAt`; and the root automatically started turn 377 at
    `02:52:13.591Z` with `user/message` at `02:52:13.727Z` whose source was
    `{kind:"tower-jobs", form:"notice", summary:"job job-1 completed (merge) for mission M299;
    notice msg-206"}` — with no human input. That live probe did **not** exercise the busy-owner
    `inject` path, a wake for a `failed` job, live `cancelled`/`unknown` or reconciliation paths,
    live HMR/disposal or the notice-only cold/restart path; those rely on fake-Host unit tests,
    real async-tool integration tests or reason-verified static coverage, not on live
    observation. After a DSH quit, HMR reload, closed session or naturally disposed child, only
    the durable inbox notice remains and waits for the next turn: no cold session is resumed.
- **2.11.5 → 2.12.0 — minor release, no migration required**: the state schema stays v5 and no
  existing state field changes, so no state edit or migration is needed. The config surface grows
  from 63 keys in 18 sections to **67 keys in 19 sections** by adding the optional tuning section
  `perf` (`syncP99TargetMs` default `1000`, `asyncAcceptanceP99TargetMs` default `200`,
  `ciCoarseCeilingMs` default `30000`, `baselineRegressionTolerancePct` default `200`, with
  natural-number bounds `1..600000` and `0..1000` where applicable); existing keys and defaults are
  unchanged. The registered tool count stays 23, the visible component surface stays 13 and the
  blocker and error-code registries stay 40 and 46. The supported host pin remains DSH
  `0.3.0-rc.2` (Node.js `>=24.9`). Restart DSH or reinstall the plugin to load the regenerated
  descriptions and docs, and refresh the page if you use the UI. Behaviour to know about:
  - **Benchmark harness and dual performance gate (#347, #348).** `npm run bench:tools` is a
    developer-only harness: it drives the real registered handlers over the six-fixture matrix
    (`small`, `medium`, `large`, `many-worktree`, `large-diff`, `injected-slow-disk`) with the
    `diagnostics.timing` envelope and emits a report plus a stable baseline projection. It is not
    in the shipped npm package and does not run in `npm test` or `npm run check`. The separate
    `perf` CI job runs the harness at the committed configuration and then
    `node scripts/perf-gate.mjs --report <report> --record-latest`.
  - **Gate thresholds and waivers (#348).** The gate enforces a coarse absolute p99 ceiling
    (`perf.ciCoarseCeilingMs`, default `30000 ms`) and a relative regression against the committed
    baseline (`perf.baselineRegressionTolerancePct`, default `200`). For a positive tolerance a
    row fails only on a **sustained** slowdown: measured p99 **and** median p50 must each exceed
    `allowed = baseline + max(baseline × pct / 100, 50 ms)` computed from the matching baseline
    statistic, so the fixed **50 ms absolute noise floor** keeps single-digit-ms shared-runner
    jitter from being a false regression - a lone p99 spike passes and is named in an ignored
    `[tail-spike]` note - while a genuine jump still fails. Tolerance `0` is strict (any p99
    increase fails, no floor, no median bound), and a zero baseline with any positive measurement
    is a regression. A breach fails unless the invocation explicitly references a named, dated,
    exact-scope waiver in `scripts/perf-waivers.json` (currently empty), `--waivers <path>`, or the
    CI `PERF_WAIVER_IDS` variable; expired, malformed, blanket or unreferenced records suppress
    nothing. The gate is not the 300 ms #349 optimization target and does not assert a wall-clock
    p99 on shared runners.
  - **Doctor latency row and report provenance (#348).** `tower_inspect` `doctor` gains an advisory
    `perf-latency` row that reads at most 512 KiB of the latest recorded report
    (`<git-common-dir>/dsh-tower/perf-latest.json`) and reports `pass` or `warn` only — it never
    changes the doctor's `ok`. Missing, empty, oversized, malformed or provenance-less reports are
    honest `warn`s, never passes. `--record-latest` copies a report once its schema and version
    parse, even for diagnosis of breaching or malformed rows and unusable provenance; the gate
    explicitly refuses a report without a usable full `meta.source.commit` and ISO-8601
    `meta.generatedAt`.
  - **Sync fast path and bounded views (#349).** Repository, worktree, ref, range and state
    snapshots are cached against validated filesystem/revision fingerprints and invalidated when
    those facts change; the activity tail is read in bounded newest-first windows across rotated
    segments instead of parsing the whole log; `tower_inspect` `diff` and `doctor` share a 10,000 ms
    read budget and report `truncated`, `degraded` or `budgetExceeded` only when they degrade, with
    normal result shapes unchanged. Read paths still write no state, board or locks (preflight
    keeps its documented one `gate.aggregate` activity row), and no tool becomes asynchronous in
    this release. Measured before/after numbers, remaining targets and the 90-row committed baseline
    are in `docs/operations/perf-349.md` and ADR 0017.
- **2.11.4 → 2.11.5 — patch release, no migration required**: the state schema stays v5; the config surface is
  unchanged (63 keys in 18 sections), the registered tool count stays 23, the component surface is unchanged and the
  blocker registry stays 40 codes, so no config or state edit is needed and a state written before 2.11.5 loads
  without a migration. The supported host pin remains DSH `0.3.0-rc.2` (and Node.js `>=24.9`); `0.2.2-rc.5` stays
  an older verified COMPATIBILITY row, not the pin. Restart DSH (or reload/reinstall the plugin) so the host picks up
  the new tool descriptions and schemas, and refresh the page if you use the UI. All new state fields are additive
  and optional. Behaviour to know about:
  - **Pending widen requests and one-call `resolveWiden` (#251).** A worker can ask for a wider fence on its own
    build or artifact mission with `tower_mission({ id, request: { scope, reason, allowMissingScope? } })`, and the
    assigned reviewer can attach the same `request` to its `tower_review` verdict so the request lands in the same
    revision as the verdict. The request is validated before it is written (scope shape, non-empty `reason`,
    directory expansion and tracked-file presence unless `allowMissingScope:true`) and stored as pending
    (`wreq-<mission>-<n>`) in the bounded `mission.widenRequests` ledger: at most 50 records per mission, resolved
    records pruned oldest first, pending records never dropped, and a full pending ledger refuses another request.
    It changes no scope, generation, status, deferral or owner; it writes one revision and one `mission` activity
    row and notifies the `tower` inbox naming the request id. While a request is pending, the worker's attempts to
    use `scope`, `widen`, `deferred` or `resolveWiden` are refused with that request id. The tower resolves it
    atomically with `tower_mission({ id, resolveWiden: { requestId, approve, mode?, status?, dryRun? } })`
    (tower-only, single-mission, not combinable with other updates). `approve:false` records `declined` with
    `resolvedAt`, `resolvedBy` and `outcome:{decision:"declined", scopeChanged:false}` and touches no scope,
    generation, status or neighbour. `approve:true` applies the requested paths (a full list adds paths and keeps
    the current scope; `{add, remove}` gives both sides explicitly), increments `scopeGeneration` once and keeps the
    mission status: planned stays planned, active stays active, completed stays completed (`status:"keepStatus"` is
    the default and only value). The default `mode:"defer-conflicts"` temporarily yields every conflicting
    planned/active/blocked path-owning neighbour and restores it in the same revision, leaving no deferral flag,
    `deferralsCreated` entry or restore call behind; `mode:"refuse"` names every conflict and refuses. Approval
    re-checks tracked-file presence unless the request carried `allowMissingScope:true`; an approval that relied on
    that flag appends one `scope.unverified` activity row naming only the paths it actually added. `dryRun:true`
    runs the same validation and returns the computed `outcome` and top-level fields without writing state, bumping
    the revision, queuing mail or appending activity. Unknown ids are refused naming the id; repeating the same
    decision on a resolved request is idempotent (no write, revision bump, message or activity), while a conflicting
    later decision is refused with the request id and current status. Approval and decline enqueue one result
    message from `tower` to the requester in the same transaction, so a bounded inbox wait wakes with the outcome.
  - **Additive scope, pending queue summary and bounded inbox wait (#251).** Direct tower `scope` edits accept the
    historical full array or `{ add?: string[], remove?: string[] }`. The additive form starts from the stored scope,
    removes exactly the named existing entries and appends only new `add` entries. Unknown keys, an empty object,
    `{add:[],remove:[]}`, a path in both lists, removing an absent entry or removing everything is refused with
    `invalid-argument` and no write. `add` entries get the usual directory expansion and tracked-file check
    (`allowMissingScope:true` accepts unverified ones); a planned mission stays planned, while an active or
    completed one widens. On a widen request a full array names paths to add on approval (the current scope is
    kept), while `{add, remove}` gives both sides explicitly. `tower_inspect({view:"status"})` adds top-level
    `pendingWidenRequests:{count, oldestAgeMs}` on the dashboard and single-mission replies (both 0 when empty), and
    status with `missionId` returns the mission's bounded request history in `detail.mission.widenRequests`.
    `tower_inbox` accepts optional integer `minWaitMs` (0–60000, default 0): when positive and the caller has no
    unread mail, it polls read-only without holding the state lock (about every 25 ms) until mail arrives or the
    timeout elapses. Every inbox reply now also carries `waitedMs` and `timedOut` (`timedOut` is `false` when mail
    arrived or no wait was requested). A timeout writes nothing; only returned messages are acknowledged as before.
    There are no new tools, config keys, error codes or blocker codes; `widenRequests` and `widenRequestSeq` are
    optional state-v5 additions on build and artifact missions (surveys do not carry them).
  - **Recorded worktree dependency links are verified by target (#345).** With `spawn.nodeModules:"link"`, doctor's
    `worktree-links` check now compares the link's canonical resolved target with the recorded `target` (case-folded
    on Windows). A mismatch is a `retargeted` warning naming the mission, recorded path, recorded target and actual
    target; an unavailable resolver or a failed resolution is an `unverifiable` warning (fail closed). The existing
    `dangling`, `missing`, `replaced` and `unrecorded` readings are unchanged; doctor never creates or removes a
    link. Teardown, residual settlement and provision rollback unlink a recorded link only while its canonical target
    still matches the recorded target; retargeted or unverifiable recorded links are kept in place and treated as
    unrecorded, so a checkout holding one is kept with the reason. Teardown also fails closed when top-level
    directory enumeration or `lstat` is unavailable or fails (other than `ENOENT`/`ENOTDIR`): it keeps the checkout
    and names the uninspectable entry or path instead of assuming there is no link, and residual settlement keeps
    unknown or uninspectable entries. The default stays `"none"`.

- **2.11.3 → 2.11.4 — patch release, no migration required**: the state schema stays v5; the config surface is
  unchanged (63 keys in 18 sections), the registered tool count stays 23 and the blocker registry stays 40 codes, so
  no config or state edit is needed and a state written before 2.11.4 loads without a migration. The supported host
  pin remains DSH `0.3.0-rc.2` (and Node.js `>=24.9`); `0.2.2-rc.5` stays an older verified COMPATIBILITY row, not
  the pin. Restart DSH (or reload/reinstall the plugin) so the host picks up the new tool descriptions and
  schemas, and refresh the page if you use the UI. All new state fields are additive and optional. Behaviour to
  know about:
  - **Cancelled Tower calls leave one activity record and a bounded per-mission count (#285).** Every cancelled
    call appends exactly one activity row `{at, type:"cancelled", tool, phase, elapsedMs, missionId?}`; it is
    activity only (no state lock, mission, receipt, roster or blocker write) and is not one of the registered
    process-local events. `missionId` comes from an explicit `missionId`/`mission_id`, plus a generic `id` only
    for tools whose `id` is a mission id — never from `tower_finding.id`, which is a finding id.
    `tower_inspect({view:"status"})` now adds `cancellationsLastHour` to every mission row and to
    `detail.mission`: the count of that mission's `cancelled` rows in the last hour. The count is bounded, not
    exhaustive — the nonzero path reads only the newest 500 activity rows, so older in-window cancellations can be
    missed. A cancelled `tower_send` keeps its pre-existing `{type:"send", outcome:"cancelled"}` row as well;
    that row is type `send` and is not counted.
  - **Red-proof receipts for regression tests (#342).** `tower_verify` accepts a check with
    `kind:"red"` and exactly one `tests/*.test.mjs` file. It runs the test at the mission tip and again in a clean
    temporary detached worktree of the mission base commit with the tip's copy of that file, under the same
    `timeoutMs` deadline and cancellation signal. A receipt is recorded only when the base run fails a named test
    point and the tip run passes: it is stored on `mission.redProofs` as `red-N` (bounded to 50 entries, with at
    most 20 bounded failing names and a one-line summary) while the test run also lands in `testRuns` with
    `kind:"red"`. A test that also passes at base is `not-red`; a load/import crash, zero-test run or timeout is
    `inconclusive`; neither records a receipt. `tower_verify` returns `redProofId` and `redProof`; the
    `tower_complete` check item accepts optional `redProofId`. An unknown, foreign or inadmissible `redProofId`
    is refused before any state write, while a stale-tip receipt is accepted as a citation and reported as
    inadmissible. `tower_complete` now also returns advisory `warnings` (`checks-unverified`,
    `red-proof-unverified`, `red-proof-inadmissible`), matching preflight; these are advice, never blocker codes.
  - **Findings carry provenance and can be closed when their fixing mission merges (#343).**
    `tower_finding report` records `by` and `reportedByRole` and defaults `missionId` to the calling mission
    when one owns the call (`reportedBy` stays for older readers). `tower_finding list` projects each row
    with `by`, `reportedByRole`, `fixedAt`, `fixCommit` and `resolvedBy` (`null` when absent or unfixed; `by` falls back to `reportedBy` first);
    `tower_finding read` returns the stored record itself, so an unfixed finding has no `fixedAt`,
    `fixCommit` or `resolvedBy` key and a legacy row keeps its original fields. `tower_finding list`
    accepts a `resolvedBy` filter. `tower_finding update` accepts optional `fixCommit` (7–40 hex characters, stored
    lowercase) and `resolvedBy` (a known mission id, active or archived) with `status:"fixed"`, or to backfill
    an already-fixed finding; reopening clears them. `tower_complete` accepts optional `resolves:["F…"]`
    (at most 100 ids): unknown ids are refused with `finding-not-found`, already-closed ones are reported and
    skipped, and the declared ids are stored on `completionReport.resolves`. Nothing closes at completion. When
    `tower_merge` records the mission merged — including landed reconciliation and the
    `record:{reason, commits}` path — one token-checked state write marks each still-open declared finding
    `fixed` with `fixCommit` (the merged commit), `resolvedBy` and `fixedAt`/`closedAt`, persists the
    `resolvedFindings` receipt on the mission, returns `resolvedFindings` in the merge reply and appends one
    `finding` activity row per newly closed finding. A refused or failed merge closes nothing. Doctor gains an
    advisory-only `findings` row for open/triaged high/critical findings that are stale for more than 14 days or
    claimed fixed by a merged mission; it never blocks a merge. The findings ledger is shown by
    `tower_finding` list/read and `tower_inspect({view:"status"})`; `tower_inspect({view:"findings"})` remains
    the review-findings projection and does not read the ledger.
  - **State-lock holds name the operation that held them (#303).** New `lock-holds.jsonl` samples add `op` and
    `phase` to the existing `at`/`ms`/`pid`; git mutex holds also carry `op` but stay out of the state-lock
    percentiles. The doctor `lock-holds` row now attributes its p95 when one operation owns every hold exactly at
    p95 and at least half of the p95 tail, e.g. `p95 22463ms held by tower_teardown (mutate) across 12 samples`;
    otherwise it says `no single operation dominates`, and legacy/unlabelled samples are never guessed at. No
    config key or state field changes.
  - **Recorded worktree dependency links are verified end to end (#284).** The opt-in
    `spawn.nodeModules:"link"` is unchanged and the default stays `"none"`. A retried spawn keeps the recorded
    junction only while that path is still a link resolving to the recorded baseline target; a vanished link is
    recreated and a foreign, replaced or dangling hand-made link is refused as occupied, never adopted. Doctor's
    `worktree-links` warning names the mission id and stale path. Teardown unlinks the junction at the
    recorded path (the target's contents survive) and keeps junctions at unrecorded paths; a junction at
    the recorded path that was swapped to another existing target is not yet detected by target and is
    unlinked as recorded (#345). No new config or state field.
  - **UI dock, mode chip and status strip use native interaction shapes (#256).** Refresh the page after
    upgrading. The dock hint and latest summary use native `Tooltip` behaviour; the summary opens a native modal
    details dialog with Copy summary and its success/error feedback shown inside the dialog (reset on
    close/reopen, focus returned to the trigger). The mode chip and unknown state are `PlanChip`-shaped buttons
    with hover tint and a focus-visible-only ring: the on-state chip offers a `×` action that copies
    `/tower off` (unknown copies `/tower`); it does not fabricate a Host mode change, since the Web bundle still
    has no Client RPC for that. Overlay toasts gain Copy and Dismiss actions. The interactive states live in the
    injected `dsh-tower-ui/dock-pill.css` sheet; the nine UI chunks, tool surface and config are unchanged. The
    client logic budget ceiling in ADR 0011 is now 2,600 lines (measured 2,578), a maintainer budget only.
  - **Uninstall guidance now states the verified route (#304).** Quit DSH, then run
    `dsh plugin --profile <profile> remove dsh-tower`: on throwaway profiles with `dsh-tower` 2.11.3 and the
    released DSH 0.3.0-rc.2 CLI this removed the dependency and `dsh.profile.bundles` entry, the installed
    package and its lockfile entries. Deleting the dependency by hand and running `pnpm install` leaves
    `dsh.profile.bundles` stale (DSH warns `dsh: skipping profile bundle "dsh-tower"`); see
    [Uninstall](#uninstall). The `remove_bundle` refusal while the Host plugin is loaded is source-confirmed
    only. This is documentation, not a runtime change.
  - **Agent-facing call shapes and Windows shell traps are documented (#313).** `docs/agents/workflow.md` now
    lists working `tower_spawn`, `tower_mission`, `tower_wait`, `tower_finding`, `tower_teardown` and
    `tower_review` call shapes with the reason each trap exists, plus one line per PowerShell/`gh` trap. No
    tool input or output changes.

- **2.11.2 → 2.11.3 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (63 keys in 18 sections) and the registered tool count stays 23, so no config or
  state edit is needed and a state written before 2.11.3 loads without a migration. The supported host
  remains DSH `0.3.0-rc.2`. Restart DSH (or reload/reinstall the plugin) so the host picks up the new
  schemas and the worker preset's added tool, and refresh the page if you use the UI. Behaviour to know
  about:
  - **The owning worker can record verification receipts (#252).** `tower_verify` is now authorized for
    role `worker` as well as `reviewer` and is mounted by the worker preset, which advertises one
    additional tool (the measured profile figures are in `docs/reference/surface-budget.md`), so a
    mission's owning worker can run the same fixed read-only whitelist (`tests`, `tsc`, one
    `shards` batch) its reviewer can and cite the returned `runId` in `tower_complete.checks`. Only
    the mission's owning worker or its assigned reviewer passes the mission-participation guard; the
    tool stays off the tower profile and the survey presets, and `tower_test` discovery is unchanged.
    Receipts now record provenance (`by`, `role`, `agentId`, and the full worktree HEAD as both
    `commit` and `tip`); the result row echoes `by`/`role`/`tip` and the top level carries
    `by`/`role`. Gate and preflight check resolutions name the source — `passed at <sha> (worker
    receipt by <name>)` or `(reviewer receipt by <name>)`, `failed at <sha> …` — and the new
    `inadmissible` state rejects a cited receipt that belongs to another mission, comes from a worker
    other than the owner, comes from any other role, or has only one of `by`/`role`. Legacy
    source-less receipts and `tower_test` discovery receipts (which carry no source) stay admissible,
    and an outside `record_check` run is unchanged. `checks-unverified` warnings remain advisory and
    never block a merge.
  - **`tower_wait({until:"verdict"})` waits for the watched reviewer's own round (#300).** The new mode
    is mission-only: pass `missionId`; an `agent` target is refused with `invalid-argument`. It
    returns `reached` only for a round attributable to the mission's newest reviewer activation (that
    roster row's own reviewer name, recorded at or after the activation started, not a `tower`
    break-glass round, and matching the row's recorded `reviewCommit` when it has one — legacy rows
    without `reviewCommit` fall back to reviewer identity plus activation time). It returns `died`
    when that reviewer ended without a round of its own (an attempt-ledger ending at or after the
    activation, or a terminal roster row; `stale` alone is not an ending and keeps waiting), and
    `timeout` with the usual bounded `last` observation plus `last.reviewer` (and `last.attempt`
    when known) while the reviewer is still live or before any reviewer was spawned. `reached` and
    `died` carry `detail` and no `last`; the verdict header is bounded (no findings, notes, checks or
    decision bodies). The other `until` modes are unchanged and a wait still writes nothing. Limits:
    only the newest reviewer activation is watched; another reviewer's round, a stale tip or a tower
    break-glass verdict never satisfies the wait; and a legacy roster row without `reviewCommit` cannot
    reject a same-name round from another tip recorded after activation.
  - **`tower_inspect` mission status detail defaults to bounded reviews (#250).**
    `tower_inspect({view:"status", missionId})` now defaults to `reviews:"verdicts"`: one small header
    per linked review row (`id`, `seq`, `round`, `status`, `mergeVerdict`, `reviewer`,
    `reviewerRole`, `reviewedCommit`, `at`), no `notes`/`findings`/`decision`/`checks` bodies,
    plus `detail.reviewCount` (the linked review rows loaded into the detail window, newest at most
    ten, not necessarily every historical round). `reviews:"none"` returns `reviews: []` with the
    same `reviewCount`. Any consumer that reads review bodies from the old reply must pass
    `reviews:"full"`, which restores the complete stored review rows and omits `reviewCount`. The
    new `detailFields` keeps exactly the named top-level keys of `detail` after projection and the
    turn/attempt enrichment (unknown keys are omitted); `fields` still projects only the `missions`
    rows. Both options are accepted on every view and ignored outside `status` with `missionId`. A
    `missionId` read enriches only that mission instead of assembling the whole index, while still
    returning the historical numeric `archivedMissions` and `archive` view from the compact archive
    index. `InspectInput` and `tower_inspect`'s description grow to advertise the new options (within
    the 300-character description budget); the measured profile figures are recorded in
    `docs/reference/surface-budget.md`.
  - **Preflight answers `partial` with the real deterministic verdict when activity observation is
    incomplete or spends its budget (#339).** The activity read is scoped to the mission's live roster parents and reads none
    when it has no live rows. When the catalog read times out, a parent is unread, or the observation
    phase exhausted the 60000 ms budget, preflight still returns `status:"partial"`, `partial:true`,
    `phase:"activity"`, and within a bounded 15000 ms grace (inside `tower_inspect`'s declared 90000 ms
    limit) the real `ok`, `blockers`, `order`, `cycle` (when the plan could be computed),
    `warnings`, `checks`, `branchTip`, `baseTip`, `changedFiles` and `review`, plus
    `unfinished`, `hint`, `elapsedMs` and `deadlineMs`. Only when the observation is incomplete (timed out or
    parents unread) does it set `liveness:"unproven"` and append a `liveness-unproven` warning; the
    unobserved catalog is passed as no parent proven `ok`, so live workers whose parent could not be
    read also carry the gate's `worker-status-unknown` blocker. A complete observation that merely
    overran the phase budget keeps its evidence usable and is still reported as partial, without the
    liveness-unproven marker.
    Limits: a partial result is never a clean verdict, writes no `gate.aggregate` row, and
    `tower_merge` re-evaluates the gate itself — do not treat `ok:true` on a partial reply as approval;
    when the state snapshot or plan did not finish, the checks/order/cycle it could not compute stay
    empty and are named in `unfinished`.
  - **`tower_verify` runs a real Node on Electron hosts and names failed tests (#325).** On an Electron
    host the Node-based checks (`tests`, `shards`, `tsc`) now resolve a plain `node`/`node.exe`
    from `PATH` (and the platform's common Node directories) instead of spawning the Electron executable;
    only when none is installed do they fall back to `process.execPath` with `ELECTRON_RUN_AS_NODE=1`.
    A plain Node host keeps `process.execPath`. Receipts now carry parsed per-test points
    `tests: [{name, ok, directive?}]` and the runner's executed `count`; at most 100 points are stored,
    with `testsTotal`/`testsTruncated` when truncated (failures are ordered first when the parsed list
    exceeds the window). A failing run's `summary` names the failing tests in a bounded
    `<failed> failed: <names> (+N more)` line instead of trailing assertion punctuation. If a plain
    Node is present on `PATH`, checks run on that interpreter rather than Electron's bundled Node.
  - **Surface sync and cleanup retries are maintainer/test tooling (#340, #341).**
    `scripts/surface-baseline.json` is the single stored source for the gated surface figures;
    `npm run surface:sync` regenerates the eight marked prose blocks in the READMEs and
    `docs/reference/surface-budget.md`, and `npm run surface:check` rejects any drift. This changes no
    runtime behaviour. `ENOTEMPTY` joins `EPERM`/`EBUSY`/`EACCES` in the bounded transient retry
    set of the test cleanup helper, with new deterministic tests; it is internal test tooling only.
- **2.11.1 → 2.11.2 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (63 keys in 18 sections) and the tool count stays 23, so no config or state edit
  is needed and a state written before 2.11.2 loads without a migration. The supported host floor moves
  to DSH `0.3.0-rc.2` (the follow-up ADR 0016 Q5 promised once 0.3.x was verified live);
  `0.2.2-rc.5` stays as an older verified row. Update the plugin (the upgrade script), restart DSH or
  reload the plugin, and refresh the page for the review-card change. Behaviour to know about:
  - **An ordinary ending is no longer recorded as a death (#333).** An attempt that ends with an
    ordinary `report` on a healthy terminal (`inactive`) row posts no `agent-died` inbox message and is
    not pending. A report that arrives on a reserved or active row first settles that row to `inactive`, so it
    is ordinary too. Only a report that leaves the row non-inactive (failed, missing, stale, interrupted or
    retired) or has no row, and any ending cause other than report, still posts exactly one message and stays
    pending until the target acknowledges it. Only legacy
    text-only report notifications still settle from the roster; ordinary mail that merely mentions
    `ended: report` stays pending. An agent-died/report message written by an earlier version now stays
    pending until read.
  - **The review card renders structured findings (#326).** A `tower_review` result whose `findings`
    is the structured array now shows one row per finding with its id, severity, status, location and
    requirement; legacy prose verdicts render as before. Refresh the page to load the new bundle.
  - **`upgrade-profile` heals itself (#328, #335).** It waits briefly for the install to become
    visible, appends to a folded `minimumReleaseAgeExclude` entry instead of corrupting it, and rolls
    the profile back when pnpm fails or the install cannot be verified (including a release-age policy refusal).
- **2.11.0 → 2.11.1 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (63 keys in 18 sections) and the tool count stays 23, so no config or state edit
  is needed and a state written before 2.11.1 loads without a migration. A restart (or a plugin
  reinstall) is needed to load the new bundle. One behaviour change and one new doctor row matter on
  DSH 0.3.x:
  - **A role child really gets only its allow-list (#F188).** On 0.3.0 every preset's
    `tools.restrict({ allow })` threw, because the list named `skill`, which 0.3.0 no longer
    registers; the preset policy swallowed the throw and the #164 ladder abstains for preset agents,
    so a role child received the whole registered surface. The preset allow-list is now narrowed to the
    host's restrictable names before it is installed (the dropped names are recorded), and the
    per-agent deny mask subtracts the preset's own allow list, so the shipped presets apply the same
    `tower-worker` / `tower-reviewer` / `tower-survey` / `tower-survey-sandbox` lists they always
    declared. On `0.2.2-rc.5` nothing changes: the host cannot enumerate names, the list is passed
    unchanged and the `{ when }` condition still decides exposure step by step.
  - **Doctor has a new `tool-masks` row.** It reports the last mask derivation — how many names were
    subtracted for which preset, which allow-list names had to be dropped, and whether a preset
    `restrict()` failed to install. It is read-only and warns only; a composition with no registered
    Tower tool passes unless a preset `restrict()` failed to install.
  - **0.3.0-rc.1 support is fixed but not live-verified.** Production verification is still
    `0.2.2-rc.5`; that is the verified floor and the pin in `scripts/mount-smoke/host.json`,
    `scripts/support.json` and the CI matrix. The 0.3.x fix is tracked in #329 and the pin moves only
    after a live mission and a UI card check pass there.
- **2.10.0 → 2.11.0 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (63 keys in 18 sections), the tool count stays 23 and the host floor stays
  `0.2.2-rc.5`, so no config or state edit is needed and a state written before 2.11.0 loads without a
  migration. A restart (or a plugin reinstall) is needed to load the new bundle. Two changes matter on
  a registry host (DSH 0.3.x):
  - **Tool exposure is a per-agent mask (#329, ADR 0016).** 0.3.x registers a tool from its single
    argument and silently drops the second `{ when }` Tower passes, so ADR 0009's step-time ladder
    stopped hiding anything there while registration and refusal kept working. Tower now keeps the
    registration and installs the same decision as one `agent.ctx.tools.restrict({ deny })` mask per
    live agent — for the agents that already exist when the plugin loads, on `agent/created`, and
    lifted on `agent/disposed` — so a tool a role may not use is absent from its list and from the
    prompt again. The mask is re-derived after a tower tool call and on the next `agent/pre-step`
    after a mode toggle; a mid-step change can leave one step on the previous mask. An empty mask
    installs nothing, the capability is detected rather than version-checked, and every failure
    leaves the surface open instead of hiding it. On `0.2.2-rc.5` the `{ when }` condition still
    decides exposure per step exactly as in 2.10.0, so the supported pin is unchanged.
  - **The mount probe reads the registry surface.** `npm run smoke:mount` reads `tools.getAll()` when
    the host has no root `schemas()` (PR #330), so it reports the real surface on 0.3.0-rc.1 instead
    of a false failure. The pin in `scripts/mount-smoke/host.json` stays at `0.2.2-rc.5` until a live
    mission and a UI card check pass on 0.3.x.
- **2.9.15 → 2.10.0 — minor release; review findings change shape**: the state schema stays v5, the
  config surface is unchanged (63 keys in 18 sections), the tool count stays 23 and the host floor stays
  `0.2.2-rc.5`, so no config edit is needed and a state written before 2.10.0 loads without a migration.
  The blocker registry gains the new merge blocker below, and a restart (or a plugin reinstall) is
  needed to load the new bundle. Two caller-visible contract changes and one informational change:
  - **Review findings are structured (#282, ADR 0014).** `tower_review.findings` is now an array of
    finding objects instead of a prose string. A new finding is
    `{ severity: "p1"|"p2"|"p3", requirement: "...", file?, line?, status?: "open" }`; Tower assigns
    its `id` (`F<mission>-<n>`) on acceptance. Closing a finding means sending the same `id` in a
    later round with `status: "fixed"`, or `"wontfix"` plus a `note`; a re-review must mention every
    still-open id of that mission, and omitting one is refused by id without writing a review. A
    `clean` verdict now means "every finding is fixed or wontfix"; a clean review with `findings: []`
    replaces the old `"none"` string, and a prose string is refused with `invalid-argument`. The prose
    rounds recorded before this release (ADR 0014 measured 134 rounds, 56 of whose prose was not
    `none`, when it was written) keep their prose and are shown as legacy: they close no finding id and name none, and a
    later structured round supersedes them. A legacy round that is still the mission's latest non-clean
    review keeps producing the generic `not-clean` blocker until a structured clean verdict replaces it. `tower_merge` refuses while a `p1` finding is open at the reviewed tip
    and names the ids. `tower_inspect({ view: "findings", missionId })` shows one row per id with the
    round it opened and the round it closed.
  - **A child's inbox note (#280, ADR 0015).** Every Tower tool result returned to a child (worker,
    reviewer, survey) now carries an optional `inbox` field when that child has unread mail:

    ```json
    "inbox": { "unread": 2, "latest": [
      { "from": "worker-m12", "subject": "handoff: the diff is on the branch", "at": 1797120030000,
        "broadcast": false },
      { "from": "tower", "subject": "steer: stop after the current file", "at": 1797120000000,
        "broadcast": false }
    ] }
    ```

    At most three entries, subject truncated to 60 characters, never a body. Read-only: only
    `tower_inbox` consumes mail, so the note never acknowledges on the child's behalf. Broadcasts to
    `all` count and are marked `broadcast: true`. The tower's own calls never carry it, and neither
    does a refused call.
  - **`tower_inspect` advertises six read-only views.** The sixth is `findings`; the description stays
    inside its 300-character budget and no input field was added, so no caller changes anything.
- **2.9.15 → 2.9.16 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (63 keys in 18 sections), the tool count stays 23 and the blocker registry stays
  39 codes, so no config or state edit is needed. The state shape does not change, and a state written
  before 2.9.16 loads without a migration. The host floor stays `0.2.2-rc.5`, and a restart (or a plugin
  reinstall) is needed to load the new bundle. Behaviour deltas a script could notice: `tower_interrupt`
  is bounded by its declared budget minus a lock cushion and answers `pending:true` with a receipt
  instead of being killed, and a catalog-gone row is retired as `retired:true` instead of being left
  `active` (#319); `tower_wait` retries a failed `state.json` read inside its budget, so an expired
  deadline answers `unknown` — a first read that reports `not-initialized` or `ENOENT` is terminal
  at once with `attempts:1` — and that answer carries `attempts` and `lastReason` (#315); a spawn
  cancelled while queued stops at its next liveness gate before writing state, and a cancel that lands
  after a lock is acquired releases the lock without running the critical section (#305); and
  `upgrade:profile` recovers once from a drifted foreign dependency with `--fix-lockfile`, printing the
  exact `minimumReleaseAgeExclude` line when pnpm refuses a version (#308).
- **2.9.14 → 2.9.15 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (63 keys in 18 sections) and the tool count stays 23, so no config or state edit
  is needed. An upgraded state may gain the optional receipt fields (`id`, `missionId`, `commit`,
  `recordedAt`) and `tasks[].status: "in_progress"`; both are additive, and a state written before
  2.9.15 loads without a migration. The host floor stays `0.2.2-rc.5`, and a restart (or a plugin
  reinstall) is needed to load the new bundle. Three behaviour deltas a script could notice: a
  test-class run that exits 0 without printing a runner summary is now `inconclusive` instead of
  `passed` (#320); `tower_complete` refuses with the new `tasks-in-progress` gate blocker while a task
  is `in_progress` (#268); and preflight resolves each declared check against the mission tip, so a
  receipt recorded at an older commit no longer corroborates it (#310).
- **2.9.13 → 2.9.14 — patch release, no migration required**: the state schema stays v5 and the config
  surface is unchanged (63 keys in 18 sections), so no config or state edit is needed. An upgraded state
  may gain the optional attempt fields (`at`, `resumable`, `remedy`, `partialOutputRef`) and
  `mission.rebase.conflict`; all are additive and optional, and a state written before 2.9.14 loads
  without a migration. The host floor stays `0.2.2-rc.5`, and a restart (or a plugin reinstall) is
  needed to load the new bundle.
  - **A dead child leaves a record (#265).** An attempt that ended unexpectedly carries `at` (the ending
    time), `resumable`, `remedy` and `partialOutputRef`; when the last worker of an active mission dies,
    the same state write marks the mission `blocked` with `worker-died`, and status, doctor and
    `tower_inspect` project it. doctor also gains the `dead-attempts-recovery` row.
  - **Observation reads are bounded and partial (#239).** Every activity observation goes through one
    bounded read with a 30 s whole-run deadline and a 20 s per-parent bound; a slow or unreadable
    catalog returns the results it did get and names the rest in `observation.unfinished` as
    `{parent,reason,elapsedMs}` instead of hanging the tool. The roster watchdog skips a pass that is
    already in flight, and doctor's new per-repository `catalog-observations` row reports the last
    completed pass.
  - **A live child that produces nothing is visible (#309).** Live worker rows carry the progress facts
    (edits, commits, last write, last event) and a `stalled`/`stalledAt` pair after 20 minutes without
    work; a row whose checkout cannot be read stays `progressUnknown`, and reviewer and survey rows are
    never sampled. A wake resets the commit counter, and a row that leaves the live set loses the
    verdict.
  - **`tower_rebase` judges the real tip and can finish a conflict (#311).** A mission branch moved
    outside Tower is answered as `externalTip` with both shas instead of `alreadyUpToDate`;
    `adoptTip:true` re-records the real tip and `externalTip:true` only reads the comparison. A
    conflicted replay records its paths and the base/ours/theirs shas, `continue:true` finishes it and
    `abort:true` restores the pre-rebase tip; `conflictResolved:true` means the replay was resolved by
    hand, so `reviewWaived` is `false` and the merge gate requires a new review. The four modes are
    mutually exclusive.
- **2.9.12 → 2.9.13 — patch release, no migration required**: the state schema stays v5 and the config
  surface is unchanged (63 keys in 18 sections), so no config or state edit is needed. An upgraded state
  may gain a `turns` array (the turn ledger); it is additive and optional, and a state written before
  2.9.13 loads without a migration. The host floor stays `0.2.2-rc.5`, and a restart (or a plugin
  reinstall) is needed to load the new bundle. The uninstall path was unverified when 2.9.13 shipped;
  see [Uninstall](#uninstall) for the CLI route verified for #304.
  - **A preflight has its own budget and may answer `partial` (#301).** `tower_inspect`'s preflight
    stops spending time at 60 s and returns `status:"partial"`, the checks it did not finish in
    `unfinished` and a `hint`, instead of being killed at the host's 120 s call limit with nothing to
    show. Pass `plan:false` to skip the resolution plan, or re-run once the slow check settles; a
    partial result is explicitly not a clean verdict. The tool's declared timeout drops from 120 s to
    90 s so the partial answer returns before the host stops the call.
  - **A send has a delivery bound (#296).** `tower_send` waits at most 20 s for the recipient's host to
    accept a message, then returns an honest receipt with `timedOut:true`: the message stays persisted
    in the inbox, the roster row is not repaired, and no wake is claimed. The send is recorded in the
    activity log, and the message is delivered on the recipient's next turn.
  - **The turn ledger is persistent (#295).** `tower_spawn` opens a turn, each successful wake opens
    one, `tower_complete` closes the turn it completed, and an explicit `tower_send` interrupt closes
    the turn it stopped; `tower_inspect`'s mission detail shows the newest three. The ledger is
    bounded, keeps an open turn as evidence, and needs no schema change.
  - **A zero-test run is no longer a pass (#279).** When a test-kind command exits 0 without running a
    test, `tower_test` and `tower_verify` record the test check as `ok:false` with `inconclusive:true`
    and a `reason` that starts "no tests ran"; the exit code and output tail are kept. TypeScript and
    documentation checks are unaffected.
  - **The inbox records an acknowledgement for direct messages (#253).** `tower_inbox` persists a real
    `ackAt` per reader in one lock write for the whole batch; a second `include_read` read returns the
    same timestamp and `unreadRemaining` 0. The payload adds `counts:{pending,deadLetter,total}`, and a
    direct message whose target row is retired, failed, missing or interrupted with no live
    replacement is marked `deadLetter`. A broadcast is recorded per reader in `readBy`/`readAt` only:
    `tower_inbox` acknowledges direct messages only, so a broadcast carries `ackAt: null` and no
    acknowledgement time.
  - **The profile upgrade has a command (#298).** `node scripts/upgrade-profile.mjs --profile <profile-dir>
    --version 2.9.13` prints the five steps and changes nothing; add `--apply` to back up both files,
    edit them, run `pnpm install --prefer-offline` and verify the installed version. The script ships
    inside 2.9.13, so the first upgrade can run the copy that arrived with the package:
    `node <profile-dir>/node_modules/dsh-tower/scripts/upgrade-profile.mjs --profile <profile-dir>
    --version 2.9.13 --apply`.
  - **Uninstall through the CLI, not `remove_bundle` (#304).** Quit DSH and run
    `dsh plugin --profile <profile> remove dsh-tower`; it removes the dependency, its `node_modules`
    entry and its `dsh.profile.bundles` selection without going through the running plugin manager. See
    [Uninstall](#uninstall).
- **2.9.11 → 2.9.12 — patch release, no migration required**: the state schema stays v5 and the config
  surface is unchanged (63 keys in 18 sections), so no config or state edit is needed. An upgraded
  state may gain an optional `attempts` array (the attempt ledger); it is additive and optional, like
  the roster fields the release reads. The host floor stays `0.2.2-rc.5`, and a restart (or a plugin
  reinstall) is needed to load the new bundle.
  - **A death has a cause and a ledger entry now (#265).** When a child disappears, Tower classifies
    the end (`crash`/signal, `timeout`, `quota`, `provider`, `cancelled`, `interrupted`, `report`) and
    writes it once under one state lock: the attempt's end, the roster transition, an activity line,
    and for an abnormal ending exactly one `agent-died` message to `tower`. Since #333 an ordinary
    `report` ending on a healthy terminal (`inactive`) row posts no `agent-died` message (an abnormal
    report and every other cause still do). Reporting the same attempt id again is a no-op, so
    `tower_inbox` is both the notification and the deduplication record. The ledger holds
    the newest 500 records and prunes only the oldest **ended** attempt — a `started` record is
    evidence and is never evicted. A catalog that still reports the child `running` keeps the attempt
    open (#287), so a `failed` row is bookkeeping, not proof of death.
  - **A new `worker-died` blocker (38 blocker codes).** When an authoritative sweep ends the last
    open attempt of a mission that is still `active`, the same state write marks it `blocked` with
    `worker-died`; its detail names the cause, the attempt id and the remedies. Recording a
    replacement worker clears the blocker in that spawn's state write (the manual route stays
    `tower_mission({clear_blockers:true})`), and a mission with another live worker is untouched.
  - **Roster and status rows now carry a liveness verdict (#287).** `live`, `quiet`, `gone` or
    `unknown`, each with the catalog fact it rests on. `quiet` means "not proven stopped and not
    proven running" — a working child that cannot be observed is quiet, **never** dead. The dispatch
    rules follow the same object: `tower_interrupt` interrupts `live`; for `quiet` it delivers the
    stop but records only the turn stop, never the terminal `interrupted` state and never an attempt
    close (the reply says the stop could not be confirmed); `gone` is an idempotent no-op; `unknown`
    refuses and writes nothing. `tower_spawn` refuses only `live`, requires `op:"takeover"` for
    `quiet`, and proceeds for `gone`/`unknown` with a note naming the verdict. `tower_teardown` keeps
    `live`/`quiet`/`unknown` and removes only `gone`.
  - **Every catalog read is bounded (#286).** A parent catalog read is capped at 20 s; adopt and the
    spawn pre-flight share the reader, and a timed-out parent is reported as
    `unavailable: observe-timeout` — never rewritten to an empty catalog. The roster watchdog pass is
    single-flight with a 180 s read-phase deadline, and the doctor's `observation` row reports a
    timed-out tick as `warn`, not healthy. Because `tower_init`'s adopt path counts the documented
    live-roster ceiling (64 parents × 20000 ms, serially), its declared `timeoutMs` moves from
    4080000 to **5360000**. That declaration is a bound at the live-roster ceiling: adopt reads every
    roster row's parent, retired rows included, so a wider roster can outlast it, though each read is still capped at
    20 s.
  - **Mutation replies are compact (#290/#292).** `tower_spawn`, `tower_mission`, `tower_teardown`
    and `tower_merge` reply with the changed facts by default; `full:true` returns the previous full
    objects. An `actor` passed as the bare string `"tower"` is normalised to `{name:"tower",
    role:"tower"}` instead of failing an authorization error; any other string is refused with the
    expected shape.
  - **A stale-base refusal now separates "behind" from "landed" (#291).** A branch the base does not
    contain is still a `stale-base` blocker with the `tower_rebase` step; when the base already
    contains the branch tip, the same code carries `details.landed:true` and the resolution plan asks
    for `tower_merge({missionId, record:{reason, commits}})`, because a rebase can only answer
    `alreadyMerged`.
  - **The Chinese 2.9.10 note was corrected (#288).** It now says the config surface moved from 60
    keys / 16 sections to 62 keys / 17 sections, matching the English page.
- **2.9.10 → 2.9.11 — patch release, no migration required**: the state schema stays v5, the config surface gains one
  section: diagnostics.timing (62 → 63 keys in 17 → 18 sections; default off), the host floor stays `0.2.2-rc.5`, and there is no
  migration step.
  - **The Tower Codex import format is gone.** `tower_import` now accepts only dsh-tower's own
    legacy DSH state file; a Tower Codex snapshot is refused with `invalid-argument` naming the last
    release that could still read it (`<= 2.9.10`), and nothing is written: no snapshot, no
    `legacy/` directory, no state change. Import such a snapshot before upgrading, or run `2.9.10`
    once to migrate it. A state document that already recorded a Tower Codex snapshot still loads —
    `legacySnapshots`/`legacyMaps` stay opaque and no schema version moved.
  - **Every Tower call now declares a timeout and honours cancellation.** `ToolDefinition.timeoutMs`
    is declared per tool, budgets are derived from your configured `merge`/`tests`/`spawn` windows
    plus the locks the path takes, and aborting a call returns the catalogued `cancelled` error
    (retryable) with the phase that was running. A cancelled `tower_merge` carries the merge facts
    (`mergeLanded` and the tip) only when its merge child process was killed
    (`phase:'git'`); a cancel while it waits for the git mutex or a state lock
    reports the phase alone. A cancel observed at a phase boundary
    writes nothing; one that lands between acquiring a lock and the critical-section callback
    releases the lock without running the callback and writes nothing (#305).
  - **The outer ceilings are declared per tool.** Each value is the internal budget of the longest
    path through that tool plus a 60 s slack; you do not tune it. The config windows above still set
    the real budget, and the declaration only bounds a Host timeout policy — a call stopped by it is
    reported by the Host as `TOOL_TIMEOUT`, never as a half-written result.

  | Tool | Declared `timeoutMs` |
  |---|---|
  | `tower_merge` | 3960000 |
  | `tower_spawn` | 2460000 |
  | `tower_complete` | 1980000 |
  | `tower_test` | 1920000 |
  | `tower_wait` | 660000 |
  | `tower_verify` | 6660000 |
  | `tower_init` | 4080000 |
  | `tower_review` | 4140000 |
  | `tower_rebase` | 2220000 |
  | `tower_teardown` | 4200000 |
  | every other tool | 120000 |

  - **A foreign workspace lock denies only the orchestration rows.** A session blocked only because
    another session holds the workspace lock keeps the session-local tools that cannot corrupt Tower
    state (`todo_write`, `create_goal`, `get_goal`, `update_goal`) and loses only the orchestration
    rows. The refusal names the holder, its root and its lock start (the recorded `since`; an older
    record without one shows its last heartbeat labelled `last active`, never as a start time), and
    prints the branch only while the holder's mode entry is live in this process. The remedy is
    executable as written: run `/tower off` in the holding session, or clear the record with
    `tower_recover` (`action: "clear-workspace-lock"`, `confirm: "CLEAR_WORKSPACE_LOCK"`) only when
    the recorded PID is provably dead or the torn record is past its grace period, then retry. A live
    foreign holder is never taken over, and an unreadable lock still fails closed.
  - **`tower_test` discovery has one run budget.** `tests.timeoutMs` is now the budget for the whole
    discovery run (not per command); commands the budget did not reach are reported as not started
    rather than silently skipped.

- **2.9.9 → 2.9.10 — patch release, no migration required**: the state schema stays v5, the config
  surface gains exactly two tuning keys (`lockHolds.maxBytes`, `lockHolds.retention`), 60 → 62 keys
  in 16 → 17 sections, the host floor stays `0.2.2-rc.5`, and there is no migration step. The base
  anchor (`baseCommit`, optional `baseTag`) is written by the next `tower_init`; a same-name
  reanchor backfills it for an existing state, so nothing an operator configured has to move.
  - **`spawn.preflightTimeoutMs` now defaults to 180000 (was 30000).** One catalog read validates a
    parent against its whole session log, which takes tens of seconds on a large Host, so the old
    default made a takeover time out on a healthy machine. A fresh spawn reads no catalog at all. An
    observe-phase timeout now says the read was the slow part and offers "retry or raise the budget"
    instead of suggesting the subagents service be enabled.
  - **`tower_merge` can record a landing that already happened.** `{record: {reason, commits?}}`
    succeeds only when the branch tip's content is in the base already (an ancestor, or an equivalent
    patch per `git cherry`), and writes `mergedCommit`, `landedBasis` and an activity line. Use it
    when work was merged by hand, cherry-picked, or reviewed before the tip moved; the new
    `landed-unrecorded` blocker names it. `tower_init({reanchor:true})` and `tower_teardown` use the
    same landing test, so a landed-but-unrecorded mission no longer blocks reanchor and its worktree
    is kept until the landing is recorded.
  - **`tower_send({interrupt:true})` is turn-level now.** It marks the turn (`turnInterruptedAt`,
    `turnInterruptReason`) and leaves the roster row live, so a redirected worker can still
    `tower_complete`; only `tower_interrupt` writes the terminal `interrupted` state. A stopped agent
    that accepts a wake has its row reconciled back to `active`, and an unreadable catalog makes
    `wake:true` refuse with a reason instead of claiming a wake that may not have happened.
  - **`tower_teardown` keeps more, on purpose.** When the subagent catalog cannot be read, a checkout
    whose row is still `reserved`/`active` is kept with a reason naming the row state and the failed
    read; leftover sweep removes only empty directories or those holding nothing but dependency
    links, and never follows a link out of the worktree root.
  - **`lockHolds` bounds `dsh-tower/lock-holds.jsonl`.** Rotation defaults to 4 MiB per file with 5
    kept segments; set `lockHolds.maxBytes: 0` to keep the previous unbounded behaviour. The doctor
    row samples the newest files within a 64 KiB budget and still reports the segment byte totals.
  - **A deleted release branch no longer breaks the recorded base.** Resolution order is
    `refs/heads/<base>` → the recorded `baseCommit` → `refs/tags/<baseTag>` →
    `refs/remotes/origin/<base>`, the source is reported in blockers and footprints, and `tower_init`
    refuses a reanchor that cannot resolve the name (rather than dropping the anchor). Prefer
    reanchoring at the landing commit while the branch still exists.
- **2.9.7 → 2.9.8 — patch release, no migration required**: the state schema stays v5, the config
  surface grows by exactly one tuning key (`spawn.nodeModules`), 58 → 59 keys in the same 16
  sections, the host floor stays `0.2.2-rc.5`, and there is no migration step. Existing mission
  records and roster rows stay valid: the new fields (`worktree.nodeModulesLink`, `failureReason`,
  `previousOutcome`, `lastObservedAt`) are simply absent until they are written, and a config that
  never mentions `spawn.nodeModules` keeps the `none` default. Nothing an operator configured needs
  to move:
  - **`tower_plan` and `tower_spawn` refuse a checkout that is not the recorded base.** Both tools
    compare the live HEAD with `state.base` before writing any state or starting any agent and throw
    `[tower:base-mismatch]` when they differ (another branch, or a detached HEAD). The error names
    both sides and the two remedies: check out the recorded base, or — when this checkout really is
    the intended base and no mission is in flight — run
    `tower_init({base:"<branch>", reanchor:true})`. `tower_inspect`'s `status` view shows base and
    head with a warning. A refused call writes no state, so a workflow that used to plan on the
    wrong branch and only fail at merge time now fails immediately.
  - **`tower_send` still does not interrupt by default.** Nothing changed here since 2.9.7: a plain
    send steers a running recipient, `interrupt: true` is tower-only, and `wake: true` starts a turn
    for a stopped agent. Re-stated because 2.9.8 adds tools next to it.
  - **`tower_test` and `tower_verify` timeouts now kill the whole process tree.** A timed-out run
    reports `status: "timeout"` and no descendant survives the kill: the ordering is
    `taskkill /pid <pid> /T /F` **before** any direct kill on Windows (negating the child first makes
    taskkill exit 128 without enumerating descendants); on POSIX the process table is read
    (`ps -A -o pid=,ppid=`) **before** any signal so the transitive descendants are known, then the
    process group is killed and each collected descendant is signalled. The group kill alone is not
    enough: a descendant spawned with `detached: true` calls `setsid(2)` and lands in a new session
    *and* group, so it would outlive the kill.
    Both adapters share `adapters/process-tree.js`, so a timeout can no longer leave `node --test`'s
    per-file children holding the capture pipes.
  - **`spawn.nodeModules` defaults to `none`.** A spawned worktree has no `node_modules` unless the
    mission is started with `spawn.nodeModules: "link"`, which creates `<worktree>/node_modules` as a
    junction to the baseline checkout and records `{target, path, createdAt}`; teardown unlinks the
    junction at that recorded path (the target's contents survive), but that does not by itself prove Tower
    created the link — a hand-made junction swapped in at the recorded path is still unlinked (see the
    #345 note under 2.11.4). A missing link target refuses the spawn instead of silently
    producing an empty directory. Existing missions are unaffected; nothing is linked retroactively.
  - **Large `tower_mission` calls can be batched atomically.** `missions[]` (per-item fields) or the
    lifecycle shorthand `ids[]` apply in one state lock with one revision; `atomic` defaults to
    `true`, so an invalid item rolls the whole batch back. `atomic: false` applies in order and
    reports per item. A single call that used to be a loop of calls is now one revision — useful if
    you poll `state.json` revision numbers or filter `tower_inspect` by `sinceRevision`.
  - **`tower_wait` is new, and `tower_verify` is new and reviewer-only.** `tower_wait` is the one
    bounded blocking reach (`missionId` or `agent`, `until`, `timeoutMs` 1000–600000): it never holds
    the state lock and never writes state, so a script that polled in a loop can now make one call.
    `tower_verify` runs a fixed read-only whitelist (chosen `tests/*.test.mjs` files, `tsc --noEmit`,
    or one shard batch) in the mission worktree and records each result as a citable `runId`. The
    reviewer preset mounts it; tower and worker sessions do not. A reviewer session that needs the
    worktree's dependencies must be spawned with `spawn.nodeModules: "link"`.
  - **`tower_plan` gained `dry_run` and `key`, `tower_mission` gained `task_add`.** `dry_run: true`
    reports the whole validation result (`wouldBeId`, resolved deps, overlaps, every problem) without
    writing state; a plan-local `key` lets one call's `deps` name missions it is creating. `task_add`
    appends up to 20 tasks without reordering existing indexes.
  - **`tower_complete` checks can cite a `runId`, `tower_init({op:"adopt"})` reports residue.**
    The runId must exist in the mission's `testRuns`; a `command`/`exitCode` claim that no recorded
    run corroborates is preflight's advisory `checks-unverified` warning, never a blocker. `adopt`
    additionally classifies every non-terminal mission worktree as `dirty`, `clean`, `unmerged`,
    `missing`, `external` or `unknown` with a `suggestedAction`, and never repairs anything.
  - **`release-notes` rejects bad arguments, and empty review-checkout shells are swept.** The
    release-notes script refuses a repeated `--since`, an unknown flag, an invalid version, a
    `since >= version` pair or an empty window with exit code 2. Teardown and doctor now clean up
    checkout directories whose contents were removed (which `git worktree list` no longer reports)
    without recursing, and distinguish a genuinely empty root from one holding a foreign worktree.
  - **No migration step.** The state schema stays v5 and the config sits at 59 keys in 16 sections.
    The host floor is unchanged at `0.2.2-rc.5`. Update the plugin and **restart DSH**; refresh or
    restart the DSH UI to load the client bundle.

- **2.9.6 → 2.9.7 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (58 keys in 16 sections), the host floor stays `0.2.2-rc.5`, and there is no
  migration step. Existing mission records remain valid: the new `deferred` flag is simply absent
  until it is set. Nothing an operator configured needs to move:
  - **Scope entries must name tracked paths.** `tower_plan` now validates every scope entry with
    `git ls-files` before the existing directory expansion. The directories are collected first so
    the validator can recognise them, and directory-shaped entries are still stored expanded. An
    entry whose territory has tracked files but which matches none of them is refused with
    `invalid-argument`; the message names the
    first failing entry, the nearest existing prefix and up to five candidates, and
    `details.problems` lists each entry. `**`, `.`, directory-shaped entries, a future tree with no
    tracked files yet and root-level literals remain legal. Pass `allowMissingScope: true` when the
    mission will create a new path; the flag is input-only (never stored) and records one
    `scope.unverified` activity entry.
  - **A planned mission can edit its own scope without starting it.** `tower_mission({scope})` on a
    `planned` mission replaces the fence, increments `scopeGeneration` and keeps it `planned`; it
    does not start the mission. It bypasses only the status rule that otherwise limits scope patches
    to active/completed missions, not the widen-overlap gate: a new fence that overlaps another
    owning mission that is not terminal, paused or `deferred` is still refused, and the refusal
    names the overlap and suggests an explicit ordering. Active and completed missions keep the
    widening semantics (expand and start). The `allowMissingScope` hatch now also works here and on
    a later widen, and a widen refusal points at it instead of suggesting a plan-only workaround.
  - **`deferred` steps a mission out of the ordering.** tower-only `deferred: true` on a planned or
    active build/artifact mission removes it from the widen-overlap check until `deferred: false`;
    it is persisted on the mission and shown in `tower_inspect`'s mission summary. A planned mission
    can also move to `paused` with an explicit `pause_cause`, and back to `planned` without an
    authorization reference (only `→ active` consults `mode.requireResumeAuthorization`).
  - **A broad plan warns instead of surprising later.** Creating a mission whose scope is `**` while
    other owning planned/active non-deferred missions exist returns a non-blocking `broad-scope`
    warning naming those mission ids and suggesting plan-last, `deferred` or pause. The code is part
    of the stable blocker registry, and each warning row renders its own paragraph in the generated
    reference.
  - **`tower_send` no longer interrupts by default.** A plain send steers a running recipient
    without ending its turn; `interrupt: true` is still tower-only and records a roster interrupt.
    `wake: true` starts a turn for a stopped agent: the message is persisted first, an unresumable
    target returns the new `agent-not-resumable` error with a next step, and an unreadable activity
    catalog is never reported as a wake. Each delivery result carries
    `{target, pushed, interrupted, woke}`, plus a `reason` when there is something to report.
  - **No migration step.** The state schema stays v5 and the config stays at 58 keys in 16 sections.
    The host floor is unchanged at `0.2.2-rc.5`. Update the plugin and **restart DSH**; refresh or
    restart the DSH UI to load the client bundle.

- **2.9.5 → 2.9.6 — patch release, no migration required**: the state schema stays v5, the config
  surface is unchanged (58 keys in 16 sections), and there is no migration step. Nothing an operator
  configured needs to move:
  - **The host floor moves to DSH `0.2.2-rc.5`.** Update DSH to `0.2.2-rc.5` or newer before you
    update Tower; rc.1/rc.2 still work through the legacy spawn contract, but the published floor and
    the tested build are rc.5. `npm run support:check` keeps the package engines, mount pin, live CI
    matrix and the newest compatibility row in agreement.
  - **Teardown is harder to surprise.** Removing a mission worktree now retries `EPERM`/`EBUSY`/
    `EACCES` up to three times and reports the attempts instead of failing on the first transient
    error. `tower_teardown` with `dry_run` also previews which due missions would be archived, and an
    `exclude` id that matches no mission is reported as a `keep` decision instead of being ignored.
  - **Waiting-to-teardown state is visible.** The doctor view reports how many terminal mission
    worktrees are still waiting for teardown; it does not delete anything automatically and adds no
    config key.
  - **The orphan sweep is opt-in.** `tower_teardown({orphans:true})` removes clean checkouts under
    the worktree root that no mission, sandbox or review row references; dirty checkouts are kept,
    the main checkout and every recorded path are protected, and a dry run only previews. Normal
    teardown never touches them. `create_worktree` stays available in Tower mode, and unrecorded
    external checkouts now show up in the doctor view instead of disappearing.
  - **New doctor advisories and a deny page.** `worktrees-orphans` and `foreign-capabilities` list
    what Tower sees but does not own, with the recorded stance and remedy; the new "denied
    capabilities and replacements" page records what each denied or warned capability costs and what
    replaces it. No setting changed.
  - **Native UI chrome.** Tool cards regain the native file link, image preview, inspect entry and
    expand/collapse (with a scroll region instead of a six-row cut); the Tower overlay uses the
    native toast position and tokens, and the composer chip shares the native `StatsPills` base.
    The client bundle is loaded at DSH startup, so **refresh or restart DSH** after updating to load
    the new one.
  - **No new config key, no new state field.** The state schema stays v5 and the config stays at 58
    keys in 16 sections. Update the plugin and **restart DSH**.

- **2.9.4 → 2.9.5 — patch release, no migration required**: the config surface is unchanged (58 keys in
  16 sections), the state schema stays v5, and the DSH floor stays `0.2.2-rc.3`. Nothing an operator
  configured needs to move:
  - **A torn workspace lock can be repaired from the tool path.** A killed session can leave a
    half-written `<git-common-dir>/dsh-tower/tower.lock`. That unreadable record used to refuse every
    Tower tool — including `tower_recover` — with `[tower:workspace-busy]`, so the session could not
    recover itself. Parseable records keep their exact previous behaviour; `tower_recover` now runs
    despite the workspace gate, its `status` action reports the `workspaceLock` record (path, bytes,
    mtime, holder, and torn/unreadable state), and the new `action: "clear-workspace-lock"` needs
    `confirm: "CLEAR_WORKSPACE_LOCK"` and renames the record to `tower.lock.recovered-<timestamp>` — it
    never deletes it.
  - **A torn record must be 30 seconds old.** The next acquisition auto-reclaims an empty,
    whitespace-only or unparseable record only once its mtime is older than the 30 s torn grace window,
    then retries the exclusive create once. Anything written more recently still refuses.
  - **The refusal names the file.** The `workspace-busy` message now includes the lock path, its byte
    count and its mtime, so a stale record is distinguishable from another live session.
  - **No new config key and no migration.** The schema stays v5, the config keys stay at 58, and the
    confirmation literal is domain vocabulary rather than a setting. Update the plugin and **restart
    DSH**.

- **2.9.3 → 2.9.4 — patch release, no migration required**: the config surface is unchanged (58 keys in
  16 sections) and the state schema stays v5. Nothing an operator configured needs to move:
  - **Pure client-UI change.** No tool schema, output or wire format moved, no config key or state field
    was added, and the same nine `dsh-tower-ui` chunks ship. The Tower tool cards now use the host's own
    process row when collapsed and its generic io-card surface when expanded; the Tower-mode blocked
    tool rows are the same native row, with a localized tool name and "Unavailable in Tower mode", and the
    explanation (Reason / Next step) lives in the expanded body instead of a hand-drawn card. The raw
    host denial sentence is no longer visible copy.
  - **Restart or refresh DSH.** The Host plugin is unchanged, but the Web client keeps the bundle it
    loaded: restart DSH (or refresh the page) to pick up the new client chunks.
  - No state or config migration is required. Update the plugin and **restart DSH**.

- **2.9.2 → 2.9.3 — patch release, no migration required**: the config surface is unchanged (58 keys in
  16 sections) and the state schema stays v5. Nothing an operator configured needs to move:
  - **No UI, tool or wire-format change.** The client size budget now ratchets client *logic* separately
    from the bilingual translation catalogue, and the catalogue has its own data guards (en/zh key-set
    parity, a 133-key floor and 260-key ceiling, 240-character values, no executable code). The same nine
    chunks ship, the loader is untouched, and every tool schema and output is unchanged; this is an
    internal budget decision recorded in ADR 0011.
  - **Windows test runs are load-insensitive.** The exclusive lock-record create retries only the
    transient `EPERM`/`EBUSY`/`EACCES` sharing errors within a 1.5 s budget (`EEXIST` is still never
    retried), and the heartbeat/merge tests now wait on observable state instead of a fixed wall clock.
    A slow host no longer turns untouched test files red.
  - **Developers have an optional bounded runner.** `npm run test:shards` runs exactly
    `tests/*.test.mjs` in sequential batches of 25 (`node scripts/test-shards.mjs --size 10` for a busier
    host). It is a local convenience for constrained machines, not a new requirement: CI keeps running
    `npm run check`, which runs `npm test`.
  - No state or config migration is required. Update the plugin and **restart DSH**.

- **2.9.1 → 2.9.2 — patch release, no migration required**: the config surface is unchanged (58 keys in
  16 sections) and the state schema stays v5. What an operator will observe:
  - **Plan scopes cover their subtree.** A bare directory entry, or one with a trailing separator, now
    expands to its subtree in `tower_plan` (and in a `tower_mission` scope widening): `docs/guide/` is
    stored as `docs/guide/**`, and `.` becomes the whole tree (`**`). Globs, files and unknown paths keep
    their literal spelling, and a scope already stored on a mission is never rewritten.
  - **Worker staleness is judged on sustained evidence.** `spawn.staleMs` now defaults to 30000 and the
    bundled patch sets the same 30 s window. The watchdog marks an absence only after two consecutive
    misses spanning twice the window, and an empty or unreadable parent catalog proves nothing. A worker
    whose own `tower_complete` reaches the host is revived inside the completion transaction and recorded
    as `completed (self-report)`; every other terminal state is still refused.
  - **`tower_init({op: "adopt"})` does not retire on an empty catalog.** Only a non-empty
    `listDescendants` answer is evidence of absence; rows under an empty or failing parent are reported
    in the new `unjudged` list with the `parentStatus` reason, and their observation counters are left
    untouched. `retire_missing` keeps its meaning for an authoritative catalog.
  - **`tower_recover` also recovers the state-commit mutex.** `status` and `clear-stale-lock` inspect
    `state.commit.lock` as well as the state lock, return `commitBackup`, refuse a record that changed
    after it was read, and with `force` clear the commit mutex before moving the state lock. An unreadable
    record is reported as `{unreadable: true, path, error}` and renamed to a backup, never deleted.
  - **Host version sources have an explicit trust order.** Non-empty `DSH_VERSION`, `DSH_HOST_VERSION`
    and `npm_config_dsh_version` come first; then the first readable `package.json` under
    `DSH_INSTALL_DIR`/its parent and the corresponding `app.asar.unpacked` copies; then a mounted
    service; last, a profile-installed dependency as a labelled non-authoritative hint. A parent package
    can no longer stand in for the package `DSH_INSTALL_DIR` names, and a profile hit is always a warning,
    never a pass.
  - **The published type surface is checked for real.** `types:check` now runs
    `types:check:declarations` against `types/index.d.ts` with `skipLibCheck: false`. `TowerConfig` now
    resolves to the actual config type instead of `any`, so a consumer may see stricter, correct types.
  - No state or config migration is required. Update the plugin and **restart DSH**.

- **2.9.0 → 2.9.1 — patch release, no migration required**: the config surface is unchanged (58 keys in
  16 sections) and the state schema stays v5. The only state-shape change is the optional
  `reservationId` on the roster row a spawn reserves; a 2.9.0 reader ignores it, so rolling back is
  safe. What a caller of the tools can observe:
  - `tower_spawn` output: `worktree` is still required but may now be `null`. A survey spawn creates
    no branch worktree, so it reports `null` instead of failing output validation after the worker has
    already started. Branch worktrees keep `{path, branch, baseCommit}`.
  - `tower_teardown` / `tower_inspect` with `view: "doctor"`: a terminal mission whose checkout was
    deleted outside Tower is no longer an unrecoverable row. `tower_teardown` records
    `worktreeRemovedAt` and returns `repaired: true` with the reason `worktree directory was already
    gone; the removal was recorded`; the doctor downgrades that case in the `worktrees` check to an
    advisory warn (a missing worktree of a live mission still fails, a dirty worktree still warns) and
    counts the removals it has recorded.
  - Host version: the desktop build is now recognized from the `package.json` under `DSH_INSTALL_DIR`
    (or its parent), so 0.2.2-rc.3 reports as verified without hand-setting a version environment
    variable. When no source answers, the detail lists every source that was probed.
  - Windows line endings: Git write commands run with `core.autocrlf=false`, so a user-level
    `core.autocrlf=true` can no longer make Tower's own checkout look like an out-of-scope change; read
    commands such as `status`/`diff` keep the ambient setting.
  - Failed spawns: a stalled `reserved` roster row (`agentId: null`) is reaped after a 60 s grace
    window in two phases, and each reservation carries its own `reservationId`, so a stale sweep never
    retires a row another spawn is using. If a one-shot review checkout cannot be removed, the row is
    kept: the spawn precheck fails with its checkout path and a remedy, and `tower_init({op:"adopt"})`
    reports it in the `unreaped` list.
  - No configuration key changed. Update the plugin and restart DSH; nothing else to migrate.

<!-- tower-retired-names:begin 2.9.0-migration -->
<!-- tower-surface-history 2026-11-12: the 2.9.0 migration note states that release's counts, not today's -->
- **2.8.0 → 2.9.0 (#163, #176, #160, #164, #162, #159, #161) — consolidated tool surface**: the
  build surface drops from 29 tools to 21 (16 tools in the default profile). The five read-only
  tools (`tower_status`, `tower_roster`, `tower_diff`, `tower_preflight`, `tower_doctor`) are now
  the `status`, `roster`, `diff`, `preflight` and `doctor` views of `tower_inspect`;
  `tower_control`, `tower_adopt`, `tower_findings`, `tower_import_legacy` and `tower_legacy_map`
  fold into `tower_mode`, `tower_init({op:"adopt"})`, `tower_finding`,
  `tower_import({op:"snapshot"})` and `tower_import({op:"map"})`. Old names written in
  `mode.denyTools` are still accepted and rewritten to their replacements, while direct calls
  return an actionable unknown-tool error. The tower session now exposes tools by role and phase
  (mode off: `tower_mode` only; idle: plus `tower_init`; active: the 14 default admission tools),
  the worker/reviewer/survey presets get their own allow-lists, and `tower_complete`/`tower_review`
  are hidden from the tower session. `/tasks` adds a read-only roster panel. Tower and a live Ralph
  loop are mutually exclusive per repository: `/ralph` is shadowed while Tower mode is active,
  Ralph round agents are refused, and `mode.ralphPolicy` (`stop`, the default, or `refuse`) decides
  whether entry stops and records the loop or rejects with the reason. The third mission shape
  `artifact` replaces review with human acceptance recorded through the DSH approval channel. The
  state schema stays v5, the config surface grows from 57 to 58 keys in 16 sections, and the error
  catalogue grows to 42 codes (35 blocker codes).
<!-- tower-retired-names:end 2.9.0-migration -->

- **2.8.0 → 2.9.0 — DSH 0.2.2-rc.3 host contract**: rc.3 removed `subagents.list()` and changed
  `startActivation` to take flat fields, so 2.8.0 failed to spawn on the upgraded host
  (`subagents.list is not a function`; the old nested request also left `spec.parent` undefined).
  2.9.0 detects the contract at runtime in `app/host-contract.js`: rc.1/rc.2 keep the nested
  request, rc.3 receives the flat spec with the live parent agent, prompt array and the caller's
  signal. Provider resolution tries `spawn.provider`, then `getProvider("spawn")`, then the legacy
  list, and otherwise fails with an actionable message naming `spawn.provider`. No state or config
  migration is required; update the plugin and **restart DSH**. rc.3 is the verified build.
- **2.8.0 — bounded activity log**: two optional tuning keys were added under `activity`:
  `activity.maxBytes` (default 4 MiB, `0` disables rotation) and `activity.retention` (default 5
  segments, range 1–100). The defaults preserve the previous unbounded behavior only up to the byte
  limit; once the live log would exceed it, Tower rotates to `activity.jsonl.1`, shifts older segments
  and deletes those beyond the retention window before appending. Existing logs are not rewritten on
  upgrade, and no state migration is required. The config surface grows from 55 to 57 keys and from
  15 to 16 sections.
- **2.7.1 → 2.8.0 (#M71) — supported runtime floor is Node.js 24.9+ and DSH 0.2.2-rc.1**: DSH
  0.2.2-rc.1 declares `engines.node >=24.9.0`, so Tower publishes the same floor in its package
  engines and the package-lock root. `scripts/support.json` is the single manifest: the mount-smoke
  host pin, the live CI matrix and the newest COMPATIBILITY row must agree with it, and `npm run
  support:check` (part of `npm run check`) fails on any disagreement. There is no state or config
  migration; upgrade Node to 24.9+ before installing 2.8.0, and restart DSH after the upgrade.
- **2.7.0 → 2.8.0 (#M66) — `review.requireReview` is removed**: the one-release boolean alias
  introduced in 2.6.0 no longer exists. `review.mode` (`off`, `optional` or `required`) is the only
  review policy key; a profile or repository config that still writes `review.requireReview` is
  rejected as `config-unknown-key` with a dated note that names `review.mode` and the mapping
  (`true` → `required`, `false` → `optional`) as the remedy. The three modes resolve exactly as
  before, so there is no state or review-policy migration; the config key count drops 56 → 55.
  Saving from the plugin page writes only `review.mode`, and the doctor now reports a profile that
  never pinned `review.mode` instead of normalizing an alias.
- **2.6.0 → 2.7.0 (#148/#149) — mission shapes, survey tasks, and state schema v5**: a completed
  survey is a read of a commit, not a write of a branch. `tower_plan({kind:"survey"})` records
  `readCommit` and `readDirty`, creates no branch or worktree, and completes only while HEAD and the
  tracked-file status still match that read. The optional `survey.sandbox: "detached"` mode gives a
  writable inspection a disposable worktree pinned to the same commit. `tower-survey` is an optional
  component row; survey presets are read-only by default, and surveys do not count against
  `spawn.maxLiveWorkers`.
  - **State migration is automatic and one-way.** The first write after upgrading migrates
    `state.json` from v3 to v5 in one step, writes `state.json.v3.bak` first, advances `revision`
    once, and logs `state.migrated` with steps v3→v4 and v4→v5. Legacy survey rows gain
    `readCommit`/`readDirty` (anchored at `state.base` when the old row never started), and build
    rows are stamped `kind:"build"`. Read-only loads migrate in memory without rewriting the file.
    A newer document is still refused with `state-version-unsupported` and never downgraded.
  - **Config key count 57 → 56.** `tests.autoChecks` is gone; test evidence is now the
    `mission.testRuns` receipt read by `domain/evidence.js`. A config that still writes the key is
    rejected as `config-unknown-key` with this note; there is no replacement switch.
  - **`blocked` is derived.** Write `status:"blocked"` through `tower_mission` is refused; use
    `blocker` to report and `clear_blockers` to resolve. Batch statuses are canonical
    `open → closed|abandoned`; an expired foreign lease requires explicit `force` to recover.
  - **Survey actions are explicit.** `tower_merge`, `tower_rebase`, `tower_inspect` with `view: "preflight"`, and
    `tower_inspect` with `view: "diff"` refuse surveys with `invalid-transition`; a completed survey is terminal for
    planning, archive, dependency satisfaction, and reanchor. `tower_complete` accepts an optional
    structured `result` (`paths`, `symbols`, `notes`, `plan`) for surveys only.
  - Reviewers are now spawned into a detached checkout bound to the recorded commit; a verdict is
    tied to that commit, and teardown cleans the checkout. Existing build workflows are unchanged.
  - No npm dist-tag or review-policy change is required. Restart DSH after upgrading.
- **2.5.0 → 2.6.0 (#M39/#M40) — review modes replace the boolean**: the review policy is one
  tri-state control on the Plugins page in the `dsh-tower` configuration section, and the config key
  is `review.mode`: `off`, `optional` (the default) or `required`.
  - `off` is supported and documented: `tower_review` is not registered, reviewer spawn is refused,
    and the merge gate ignores review.
  - `optional` keeps `tower_review` but never blocks a merge.
  - `required` keeps the merge gate: a completed mission needs a clean review bound to the branch tip
    (the existing per-mission exemption still applies).
  `review.requireReview` is a deprecated one-release alias: `true` resolves to `required`, `false`
  to `optional`, and leaving it unset means `optional`. A `true` next to an explicit non-`required`
  mode is rejected with `config-invalid`; `false` never overrides an explicit mode. Saving from the
  plugin page always writes `review.mode` and normalizes the alias to `false`. The policy is not a
  component row and there are no mutually exclusive review rows: `preset-tower-reviewer` remains an
  optional capability the policy may leave unused. The row may be off while `review.mode` is `off`
  or `optional`; when `review.mode` is `required` and the reviewer row is off, planning and mode
  entry refuse the combination with an explanatory `preset-missing` error.
  A profile that starts with the policy `off` never registered `tower_review`; switching to
  `optional` or `required` changes the merge gate immediately, but the tool appears only after a DSH
  restart (or a profile reload), and the plugin page states that after such a save.
  Upgrade: replace `review.requireReview: true|false` with `review.mode: required|optional`. The
  alias was accepted for one release only and is removed in 2.8.0 (see the 2.7.0 → 2.8.0 note); a
  config that keeps it is rejected rather than silently resolved. No state migration.

- **2.4.2 → 2.5.0 (#131/#133/#135/#136/#142)**: three component-shaped config
  keys are gone — `tests.enabled`, `docs.board`, and `archive.enabled`. The
  `tower-tests`, `tower-board`, and `tower-archive` component rows are the only
  switches. A profile or repository config that still writes any of these keys is
  rejected as `config-unknown-key` with an upgrade note and the host stops
  mounting, so delete the key and enable or disable the row in the plugin page
  instead. `docs.boardLocation` and `archive.afterDays`/`archive.maxMissions`
  remain tuning keys. With `tower-tests` off there is no `tower_test` tool and no
  receipt, which also means `gates.requireTests` cannot be satisfied: planning and
  mode entry refuse that combination, and the merge gate's `tests-missing` blocker
  names the disabled row and the fix. `tower_test` no longer reports "not
  configured" for a component cause; it reports `disabled by component
  tower-tests` with the remedy.
  Two more runtime rules became explicit: a config that sets `spawn.requireLease`
  while the `tower-leases` row is off is refused up front with `config-invalid`
  naming the row and both remedies (previously every spawn failed at `lease-busy`
  advising an unregistered `tower_resource`), and `/tower` re-validates the runtime
  preconditions only when it enters the mode, so `/tower off` and a forwarded
  `/tower <text>` keep working while an unrelated row is disabled. No state
  migration; see [component rows and messages](quickstart.md#component-rows-runtime-preconditions-and-message-language).

- **state schema v1 → v2 (unreleased)**: `state.json` migrates automatically. The first **write** after
  upgrading keeps a `state.json.v1.bak` backup, advances `revision` once, and appends
  `state.migrated {from,to}` to `activity.jsonl`; read-only tools keep reading a v1 file without
  rewriting it. `tower_inspect` with `view: "doctor"` reports the on-disk version and the pending migration. A file written by
  a newer plugin is refused with `[tower:state-version-unsupported]` and is never rewritten or
  downgraded; a migration that throws reports `[tower:state-migration-failed]` and leaves the original
  file byte-identical.

- **state schema v2 → v3 (unreleased, #90)**: scope matching follows the checkout's filesystem. The
  migration backfills `caseInsensitive: null` ("not detected"); a migration never reads the filesystem,
  so the first `tower_init` after upgrading probes the checkout once and records `true`/`false`. Until
  then the safe `case-sensitive` comparison applies, and `tower_inspect` with `view: "doctor"` reports the unknown mode as a
  `warn` (`case-mode`). On a case-insensitive checkout, `src/Api/**` and `src/api/**` then count as
  overlapping and case-only mismatches are no longer refused by the out-of-scope gate. Stored scope
  strings are never rewritten: the board keeps showing what the operator typed.

- **2.3.0 → 2.4.0 (unreleased)**: the single `tower-bundle` group row is gone. `cordis.patch.yml`
  now ships the mandatory `tower` host anchor (the Host plugin and the worker preset are its internal
  sections) plus individually switchable top-level rows: `tower-skills`, `tower-batch`, `tower-import`,
  `tower-leases`, `tower-tests`, `tower-hmr` (shipped off) and `preset-tower-reviewer` (conditional on
  the review policy, today `review.mode`). The `tools` config group and `dev.hotReload` were removed: a
  profile that still carries them is now rejected as an unknown key (`config-unknown-key`) and the host stops
  mounting until they are deleted, so no silent no-op switch remains. Move each capability to its row
  in the plugin page instead; `tower-hmr` ships off, so `tower_reload` and `/tower reload` are reported
  as "disabled by component tower-hmr" until you enable it for a linked dev profile. `tower_inspect` with `view: "doctor"` and
  `tower_recover` are registered for every configuration and need no key. The reviewer row may be off
  while the policy is `off` or `optional`; with `review.mode:required`, planning and mode entry refuse
  the combination with an explanatory error. No state migration is needed.

- **2.0.4 → 2.1.0-beta.1**: no config migration; the state file migrates automatically (v1/v2 → v3) as
  described above. This is a **pre-release** published on the
  `next` dist-tag, so `latest` still resolves to 2.0.4 — install it with
  `dsh plugin --profile web add dsh-tower@next` (or the exact version). The runtime behavior is
  unchanged; the release carries the delivery gate (mount smoke in CI, `npm run release:check`, the
  evidence conventions and the tracker policy) rather than tool changes. These docs merge before the
  human publish step: `next` only resolves to 2.1.0-beta.1 after the [release checklist](release.md)
  runs `npm publish --tag next`, and `latest` stays on 2.0.4 until a stable release.
- **2.0.3 → 2.0.4**: no state/config migration. This is a security-hardening and integrity release
  (authorization, merge SHA binding, dirty-worktree completion, stale-lock recovery, limited test/git
  process environment, `tower_recover`, UI 0.2.2). Review the review policy (`review.mode`; the
  deprecated `review.requireReview` alias was removed in 2.8.0), `tests.admission` and worker tool
  permissions against your
  threat model after upgrading.
- **2.0.1 → 2.0.3**: no state migration. Independent review became **optional by default** in 2.0.3
  (today's `review.mode:optional`); set `review.mode:required` to keep the old review-gated merges.
  2.0.1 added
  `tower_batch` `abandon`, accepted merged members in batch close, made doctor skip torn-down worktrees,
  and fixed terminal-mission spawn/preflight edge cases. The optional `ui-bundle` 0.2.1 adds the
  persistent Tower-mode chip and mode-aware denied-tool rows.
- **1.x → 2.0 (released)**: no state migration is needed (`schemaVersion` stays 1; new fields are
  optional). Behavior changes to review: `mode.denyTools` now also denies `workflow`, `ralph`, `subagent`,
  `subagent_fork`, `wait_agent` and `team_task_list` while Tower mode is active (override with an explicit
  list); `spawn.maxLiveWorkers` defaults to 4; `mode.workspaceLock` is off in the code default and on in
  the bundled patch. Workers can no longer complete/abandon/scope a mission directly — use
  `tower_complete`. New tools: `tower_interrupt`, and `tower_reload` when HMR is available. Restart DSH
  once after upgrading; see [hot reload](hot-reload.md).
- **1.3 → 1.4**: no state migration is needed. New: repository-level config
  (`<git-common-dir>/dsh-tower/config.json`), stable `[tower:<code>]` tool errors, the findings
  ledger (now `tower_finding`), and `id`/`missionId` + snake/camel input aliases. Existing calls
  keep working; restart DSH to load the new tool surface (the findings ledger and the newer output
  schemas).
- **1.2 → 1.3**: reviewers moved from the shared `tower-worker` preset to the new read-only
  `tower-reviewer` preset. Reinstall/restart so both preset rows exist. `tower_spawn role=reviewer`
  now requires the mission to be `completed`.
- **1.1 → 1.2**: merge failures gained `merge-hook-failed`, `cleanup` and reconciliation behavior; no
  state migration is needed.
- **1.0 → 1.1**: package name changed from `@local/dsh-tower` to `dsh-tower`. Remove the old bundle
  (`remove_bundle` with `@local/dsh-tower`) and install `dsh-tower`.

## 3.0 upgrade note: Tower-owned forge and PR landing (#266, ADR 0020)

- **Default unchanged.** Existing repositories and missions keep branch landing. `forge.provider` defaults to `none`, `landing.default` to `branch`, `landing.mergeMethod` to `merge`, `forge.remote` to `origin`. No provider configured means branch-only; forge-by-default is off. Legacy missions without `landing` read as `branch`; state schema stays v5 and old states load without migration.
- **New optional config keys** (this wave added four keys in two sections: `forge` and `landing`; the final 3.0.0-rc.1 surface is **78 config keys in 24 sections**): `forge.provider`, `forge.remote`, `landing.default`, `landing.mergeMethod`. There is **no token key** and `forge.token`/`landing.tokens` are rejected as unknown keys. To enable PR landing, configure `forge.provider:"github"`, point `forge.remote` at a credential-free GitHub URL, and authenticate through the Host credential service's `GITHUB_TOKEN` reference or `gh auth login`; then plan with `landing:"pr"` or set repository `landing.default:"pr"`. Missing provider, remote, adapter, credential or review gate refuses PR planning with `forge-unavailable`; Tower never half-lands or falls back automatically.
- **New `tower_script` methods** (this wave added four; the final 3.0.0-rc.1 facade has **64 methods**): `landing.status` (read, all roles), `landing.open`, `landing.sync`, `landing.land` (tower-only synchronous actions; not default-async). No new tool is registered; `tower_mode`, `tower_reload` and the three-tool build surface are unchanged. `mission.update` accepts optional `landing: "branch" | "pr"` only while a mission is `planned`, `paused` or `blocked` and before any PR/intent exists; landing edits are tower-only (workers/surveys get `not-authorized` before any preflight or write). Pure-forge PR planning refusal throws `forge-unavailable` with aggregated `details.problems`/next action and forge class; mixed non-forge plan errors stay aggregated `invalid-argument` with the forge row preserved. `mission.merge` stays one of the four default-async methods and now routes PR-mode missions through the forge inside the existing durable merge job.
- **PR mode is stricter, not looser.** Build missions in PR mode require a clean Tower review with `merge` recommendation bound to the PR head even when `review.mode` is `optional`; artifacts keep their head-bound human acceptance. The provider merge is sent with the accepted `headSha`; squash/rebase land a provider commit that Tower records as `mergedCommit` with `landingOrigin:"pr-tower"`. External or human merges reconcile to `merged` with `landingOrigin:"pr-external"` and are never double-merged. Closed-unmerged PRs record `closed` + `pr-closed` without marking the mission merged.
- **New state fields (additive optional):** `mission.landing`, `mission.pr`, `mission.landingOrigin`, root `forgeIntent`/`forgeSeq`. New explicit automatic events: `tower.mission.pr-opened`, `tower.mission.pr-merged`, `tower.mission.pr-stale`, `tower.mission.pr-closed` (one durable notice each, one best-effort wake through existing routing). New stable error `forge-unavailable` and merge blocker codes `forge-unavailable`, `unauthenticated`, `unreachable`, `stale-head`, `protected`, `method-not-allowed`, `pr-closed`, `forge-intent-pending` (final counts: 60 tool error codes, 48 blocker codes; 9 automatic event sources and 16 typed event names).
- **Raw experimental forge plugin:** Tower now owns a gated path, but the foreign plugin remains `warn+allow` and is reported by doctor without being auto-disabled. Keep it unmounted during Tower PR runs (or land through one path at a time) so raw forge tools cannot become an unguarded second bypass.
- **Optional live smoke:** `tests/forge-github-adapter.test.mjs` skips the live GitHub check cleanly unless `TOWER_FORGE_LIVE` is exactly `1` and `GITHUB_TOKEN` is set; when those enable it, `TOWER_FORGE_LIVE_REPO=owner/repo` is required and asserted. Default tests use fake fetch, a fake gh binary and a fake provider over a local bare remote, never the network. The candidate package version is **3.0.0-rc.6** (pre-release on `next`, not stable 3.0.0). See [forge.md](../reference/forge.md).

## Uninstall

Quit DSH, then remove the package from the profile with the DSH CLI:

```bash
dsh plugin --profile <profile> remove dsh-tower
```

This route was verified live against throwaway profiles with `dsh-tower` 2.11.3 on the DSH 0.3.0-rc.2
CLI shipped with Desktop (bundled pnpm 11.28.5): the command exited 0, removed `dsh-tower` from
`dependencies` and from `dsh.profile.bundles` in `<profile>/package.json`, deleted
`<profile>/node_modules/dsh-tower`, and left `pnpm-lock.yaml` without any `dsh-tower` entry. A
`dsh-tower@…` item already present under `minimumReleaseAgeExclude` in `<profile>/pnpm-workspace.yaml`
is left in place and is harmless. Start DSH again after the command finishes.

The package-manager equivalent — deleting the `dsh-tower` dependency from `<profile>/package.json` and
running `pnpm install --prefer-offline` in the profile — also removes `node_modules/dsh-tower` and its
lockfile entries, but it does not edit `dsh.profile.bundles`. Until that entry is deleted too, DSH warns
`dsh: skipping profile bundle "dsh-tower"` when composing the profile. The CLI command performs both
edits.

Do not uninstall with `plugin_manager({ action: "remove_bundle", target: "dsh-tower" })` while the Host
plugin is loaded. On 2.9.12 that call refused with `bundle-in-use`: the check reads the live loader, and
the `tower-host` row it means is neither listed by `list_plugins` nor addressable by `set_plugin`; a
subsequent `install_bundle` then reported `already-installed`. The installed DSH 0.3.0-rc.2 plugin
manager still contains this refusal path in `removeBundle`, which throws `bundle-in-use` when a
contributed row still has a live loader entry.

Mission state under `<git-common-dir>/dsh-tower/` and worktrees under
`<checkout parent>/.dsh-tower-worktrees/` are left in place; remove them manually only after no mission
is active.
