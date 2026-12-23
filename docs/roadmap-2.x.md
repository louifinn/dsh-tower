# 2.x delivery roadmap

Status: approved by the Tower owner on 2026-12-17; revised on 2026-12-19 after
2.14.0 shipped, the triage of #357–#361, and the #278 tracking amendment;
revised again on 2026-12-20 after the owner's release-policy adjudication
(ADR 0024) and the #263 × #358 shared boundary contract; the durable design ADRs
for #357, #358 and #359 (ADRs 0025–0027) were accepted on 2026-12-20.

This page records the **2.x** schedule and its hand-off into the approved
3.0.0 program. It is a scheduling record, not a new contract: each release
still ships through its missions, reviews, release gates, and upgrade notes.
Moving work between versions, or changing the boundary between 2.x and 3.0,
requires the owner's approval.

## Delivered in the 2.x train

| Version | Theme | Work shipped | Status |
|---|---|---|---|
| **2.12.0** | Latency measurement and sync fast path | **#347** benchmark harness, **#348** `perf` config / doctor report / dual CI gate, **#349** sync fast path for hot tools and bounded diff/doctor | Released 2026-12-17; #347–#349 closed |
| **2.13.0** | Durable jobs and wakeups | **#272** optimization dossier and verdict, **#259** durable job ledger and optional async merge, **#260** async verify/test/complete discovery with turn-bound cancellation, **#262** real idle-root settlement wake | Released 2026-12-18; #259, #260, #262, #272 closed |
| **2.14.0** | Execution continuity and native session panel | **#264** worker context reuse, checkpoints, and bounded Tower-authored summary; **#269** read-only `towerUi` projection over Gateway plus the Tower section inside the native session panel | Released 2026-12-19; #264 and #269 closed |
| **2.15.0** | DSH Go read-only native adaptation | **#360** (ADR 0023): `dshGo` manifest, optional `ctx.dshGo` bridge, one strip, one overview panel, one open action and `dsh-go/view` cards reading the existing `towerUi` projection | Released 2026-12-19; #360 closed. Live DSH Go 2.1.0 rendering evidence is pending, not claimed |

## Final planned 2.x minor: **2.16.0**

The owner decided on 2026-12-20 that **2.16.0 is the final planned 2.x minor**
and that all five remaining 2.x issues ship in it:

| Order | Issue | Scope in this release |
|---|---|---|
| 1 | **#365** triage first | Confirm what the Host can expose for inference/retry health; then implement the bounded visibility or the documented boundary accordingly |
| 2 | **#366** | Release-evidence and COMPATIBILITY-row gate: placeholder rejection, structured count/property checks, tamper tests |
| 3 | **#367** | Correct ADR 0023's “at most 50 mission rows” to the code's 20 and add a curated numeric-drift convention or gate |
| 4 | **#355** | Document that PowerShell `npm run <script> -- <flags>` is an npm argv trap; use direct `node scripts/...` |
| 5 | **#368** | Compact read replies: doctor compact summary and `tower_finding` list projection without requiring new expansion modes |
| 6 | **#365** implementation | Only the scope that triage accepts; no speculative Host behavior |
| 7 | **2.16.0 release prep** | Version, cumulative notes, compatibility evidence, upgrade notes, full gates, real mount smoke and offline suite |

The internal order is part of the owner's 2026-12-20 ruling. #366 must be in
place before the 2.16.0 release-prep verification, so 2.16.0 itself runs under
the new evidence checks.

### After 2.16.0: 2.x features frozen

- No 2.17 feature wave is planned. After 2.16.0 ships, the remaining **#357,
  #358 and #359** work belongs to 3.0.0 only; it must not ship in a 2.x minor.
- `latest` remains on **2.16.0** while 3.0.0 RCs ship to `next`. If a critical
  fix is ever required for the 2.x line, it is a **2.16.x** repair cut from
  the `v2.16.0` tag; ordinary 2.x feature work is not restarted.
- **#235** is not a separate 2.16 or 3.0 fix. After **#274** and **#277** are
  implemented, released and actually verified, comment on #235 with the real
  outcome, then close it as resolved by the new contract or no longer
  supported under strict cwd-only identity.

## 3.0.0 program (owner-authorized; amended 2026-12-19; confirmed 2026-12-20)

3.0.0 is the deliberate breaking release tracked by **#278**. Its 2026-12-19
amendment adds **#357, #358 and #359** to the program, moves the host floor to
**DSH 0.3.0-rc.2+** (a hard `ctx.ptcRuntime` dependency, with no fallback to
the old Tower tools), and records the new breaking deliverable: `tower_script`
plus the tower-only direct tools `tower_mode` and `tower_reload`, replacing the
other Tower tools with no legacy facade and deleting `tower_wait`. The #278
body's deliverable table, release plan, prerequisites, ordering and exit
criteria still need to be updated to match that amendment and the 2026-12-20
decisions before implementation starts.

### Deliverables

| Kind | Issue | Decision of record |
|---|---|---|
| Breaking contract | **#357** | Wait/async/event redesign: no waits, watches or polling; finite system-owned automatic events; only the four existing job-backed methods default async in `tower_script`; job read API; read-then-ack inbox |
| Breaking facade | **#358** | Replace the tool surface with `tower_script` (strict `resource.verb` methods, one ACL matrix, isolated PTC runtime, bounded calls/time/output), plus `tower_mode` and `tower_reload` |
| Breaking configuration | **#359** | Profile model pool/routing: `spawn.models` aliases, defaults, limited direct fallback, model provenance, `rule.set` with human approval by default; remove old `spawn.*Model` keys with an explicit migration error |
| Feature | **#263** | Async mission-DAG scheduler with live hot editing — ADR 0018, plus the 2026-12-20 #263 × #358 boundary amendment below |
| Feature | **#266** | Tower-owned forge layer and first-class PR landing mode — ADR 0020 |
| Feature | **#267** | Plan auto review, default off, with a human revise loop — ADR 0021 |
| Breaking baseline | **#274** | Strict workspace identity: the session cwd is the Tower repository root |
| Breaking baseline | **#275** | `autoGitInit` only at the session cwd and only after explicit human authorization |
| Breaking merge | **#276** | Merge Tower UI into the `dsh-tower` bundle; no separate plugin |
| Breaking cleanup | **#277** | Remove the explicit `repoRoot` parameter everywhere |
| Tracking | **#278** | The 3.0.0 program of record; close only after 3.0.0 stable is published and verified |

### Shared #263 × #358 boundary (required, not advisory)

The owner's 2026-12-19 comment cross-posted to #263 and #358 is part of the
3.0.0 design contract. Neither issue is a standalone feature:

- **One model-facing entry.** `tower_script` is the sole model-facing entry for
  the DAG plan and scheduler operations: plan graph/revision, ready/blocked/
  running/queue/attempts, needs-human and scheduler status, and hot-edit/
  scheduler-control mutations (`add`, `remove`, `rewire`, `retitle`, `retask`,
  `pause`, `resume`, `defer`, etc.; final method names/schemas in #263) are
  `resource.verb` methods exposed only through `tower_script`. No dedicated
  plan or scheduler tool is added. `tower_mode` and `tower_reload` remain the
  only direct Tower tools.
- **One internal execution seam.** The scheduler engine calls internal Tower
  domain operations, the durable job layer and event/wake services directly
  and never invokes `tower_script`. `tower_script` uses the same command layer
  and cannot bypass scheduler ownership checks, CAS/revision validation, ACL
  or gates. There is one orchestration owner and no recursive model-script
  orchestration.
- **Events wake; scripts do not poll.** Scheduler progress, blocked/needs-human
  conditions and completion wake the model through the durable job/wake/notice
  path (#357 rules). The model reads authoritative state and edits the plan
  through `tower_script`; `tower_script` does not wait, sleep or poll and
  `tower_wait` is removed.
- **One execution authority.** With the scheduler default-enabled, automatic
  advancement (`spawn` → `review` → `merge` → `teardown`) belongs to the
  scheduler. Any direct script action exposed through `tower_script` (for
  example `agent.spawn`, `mission.merge`) must be reconciled as an explicit
  manual/override path under the same revision/CAS and ACL rules so it cannot
  race the scheduler, duplicate work or bypass a gate. Final method names and
  rules are settled jointly by #263 and #358 before implementation.
- **Shared state and gates.** Both use the same `state.json` plan
  graph/revision and scheduler state as the single source of truth; #263's
  review/acceptance/merge/human gates and #358's `resource.verb` ACL, stable
  error contract and async rules apply unchanged. Plan edits and scheduler
  controls follow #263's tower-only ACL and atomic base-revision validation.
- **Coupled 3.0.0 landing.** #358's direction D replaces the individual tools
  with `tower_script` plus `tower_mode`/`tower_reload` (no legacy layer, host
  floor DSH 0.3.0-rc.2+ / `ctx.ptcRuntime`). #263 cannot be completed without
  defining its model-facing methods under that facade, ACL, async and event
  rules, and #358 cannot be accepted as the complete 3.0.0 surface without
  #263's plan/scheduler reads, edits and events. Development may be staged,
  but ADR updates, review and final acceptance are joint; neither lands or
  closes as an unrelated standalone feature.

Cross-cutting tests must cover CAS/editability, single execution authority,
no-polling wakeups, role ACL, gates, and internal-vs-model separation.

### Readiness and gates

- **#274–#277 and #278** are covered by the owner's 3.0.0 breaking-change
  authorization and carry `ready-for-agent`.
- **#263, #266 and #267** have accepted ADRs (0018, 0020, 0021) and carry
  `ready-for-agent`. Their 2026-12-19 supplements on the issues record the
  facade interfaces each feature must add when it lands: resource-verb reads
  and mutations instead of `tower_inspect` view enums, no `tower_wait`, and
  only explicitly added events in the finite catalog. #358 does not pre-build
  those feature interfaces.
- **#357, #358 and #359** have accepted durable ADRs —
  **0025** (automatic events replace wait surfaces), **0026**
  (`tower_script` facade, including the shared #263 × #358 boundary above)
  and **0027** (profile-owned model pool and routing) — accepted by the
  Tower owner on 2026-12-20 after the design grilling recorded on the
  issues. They stay in milestone 3.0.0 and the owner approved the order in
  "Agreed order inside 3.0.0"; the design-record prerequisite is closed.

### Agreed order inside 3.0.0

1. **Design record closed (2026-12-20).** Durable ADRs **0025** (#357),
   **0026** (#358, including the shared #263 × #358 boundary above) and
   **0027** (#359) are accepted, and #278 records the 3.0.0 program, release
   plan, host floor and exit criteria. After the 2.16.0 wave lands, 3.0.0
   implementation follows the confirmed order below.
2. **Breaking baseline.** Land #274/#275/#277 first (strict cwd identity,
   authorized `autoGitInit`, no `repoRoot`), then the #357 contract with the
   #358 facade: `tower_script`, `tower_mode`, `tower_reload`, removal of
   `tower_wait` and the old tool layer, and the hard DSH 0.3.0-rc.2+ /
   `ctx.ptcRuntime` floor with a clear startup/doctor failure and no fallback.
   The #358 facade and #263 scheduler share one command layer and single
   execution authority; staging the work does not make either complete alone.
3. **Routing and UI.** #359 lands on the #358 facade and removes the old
   per-role model keys with an explicit migration error. #276 merges the UI
   into the main bundle and keeps only the one-version legacy warning window.
4. **Features on the new contract.** #267 plan review and #263 scheduler land
   together on one plan-revision contract: human revise uses #263's hot-edit
   transaction, plan review runs before the first spawn of a revision, and
   the joint #263 × #358 boundary is reviewed and accepted with both sides.
   #266 forge/PR lands in parallel once #277/#358 are in, with per-mission
   `landing: branch | pr`, explicit PR events/reads and no auto-merge bypass.
   Scheduler orchestration calls internal domain/job/event services directly,
   never `tower_script`; any direct `tower_script` execution is the explicit
   manual/override path under the same CAS/revision/ACL rules. Only
   `verify.run`, `test.run`, `mission.complete` and `mission.merge` default
   async; any other async conversion still needs a #272 optimization dossier
   and an independent adversarial verdict.

### 3.0.0 release plan (owner decision 2026-12-20)

- **`3.0.0-rc.1` is feature-complete** and contains all ten implementation
  issues: #274, #275, #276, #277, #357, #358, #359, #263, #266 and #267.
  There is no alpha line or alpha dist-tag.
- **Status (2026-12-22):** the published `3.0.0-rc.1` shell policy needed the
  #393 platform-aware preset-shell correction, so `3.0.0-rc.2` is prepared on
  the `release/3.0.0-rc.2` line with only that fix (Windows writable presets
  receive `pwsh`, POSIX receive `bash`; read-only presets stay shell-less; no
  data migration, surface counts or other rc.1 behavior change). The rc.2
  release preparation (version, notes, compatibility evidence, EN/ZH migration
  guides) is committed on the release branch. Publication to npm `next`, the
  annotated tag, tag CI and the GitHub Release have not happened for rc.2 at
  preparation time and are not claimed here; `latest` remains 2.16.0 until
  stable 3.0.0 ships.
- **Status (2026-12-24):** the rc.2 candidate needed three follow-up fixes,
  so `3.0.0-rc.3` is prepared on the `release/3.0.0-rc.3` line with only #395
  (completion clean check accepts only Tower's intact recorded `node_modules`
  link), #396 (worker briefings default to tip-bound verification receipts) and
  #398 (stress inventory validated before any child starts, missing files are
  configuration errors). State stays v5 and the surface counts are unchanged;
  there is no data migration. The rc.3 release preparation (version, notes,
  compatibility evidence, EN/ZH migration guides) is committed on the release
  branch. Publication to npm `next`, the annotated tag, tag CI and the GitHub
  Release have not happened for rc.3 at preparation time and are not claimed
  here; `latest` remains 2.16.0 until stable 3.0.0 ships.
- **`3.0.0-rc.2` corrects rc.1 and `3.0.0-rc.3` carries the #395/#396/#398
  fixes**; any further change batch is `rc.4` and so on. Cut a new RC only when
  the last candidate needs changes; do not cut a ceremonial RC when it has no
  changes.
- The **last RC candidate** soaks for at least **72 hours** after its npm
  publication: no new unresolved P0/P1 regressions, all gates green, real
  mount smoke and upgrade/migration tests verified. Any new RC restarts the
  72-hour clock. Only then publish **`3.0.0`** as stable.
- Implemented issues are closed **only after the release containing them is
  published and verified** (tag CI, npm publish, GitHub Release). `#278`
  closes only after `3.0.0` stable is published; `#235` closes after #274/#277
  are verified as described above.
- Exact release-channel artifacts, soak and closure rules are recorded in
  [ADR 0024](adr/0024-release-channels-and-issue-delivery.md).

## Release channels (owner decision 2026-12-20)

- **Stable release** is always the three-piece set: annotated tag
  `v<version>`, npm publish to `latest` (and `next` synced to the same
  version), and a GitHub Release marked **Latest** with cumulative notes.
- **Pre-release** is annotated tag `v<version>-rc.N`, npm publish to `next`
  (never `latest`), and a GitHub Release marked **pre-release** with
  `--latest=false` and cumulative notes. `latest` stays on the last stable
  (2.16.0 during the 3.0.0 RC line); no separate rc dist-tag and no alpha.
- **No tag-only issue-bearing versions.** Every version that resolves an issue
  must complete npm publish and GitHub Release; closing an issue on a tag
  without publication is not allowed.
