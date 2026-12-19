# 2.x delivery roadmap

Status: approved by the Tower owner on 2026-12-17; revised on 2026-12-19 after
2.14.0 shipped, the triage of #357–#361, and the #278 tracking amendment.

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

## Next 2.x

| Version | Theme | Ordered work | Entry gate and exit condition |
|---|---|---|---|
| **2.15.0** (scheduled 2026-12-19; ADR 0023) | DSH Go native adaptation (read-only) | **#360**: accepted ADR 0023 → `dshGo` manifest (`minApp` 2.1.0) and packaging → optional `ctx.dshGo` bridge readers for one strip, one overview panel and one open-panel action → selected `dsh-go/view` tool cards → docs, release, and market check | **Entry:** answered by the owner on 2026-12-19 — read-only native adaptation first, Host/Web tools and settings stay authoritative, `minApp` 2.1.0, protocol and fake-bridge acceptance with live evidence pending. **Exit:** manifest validates against the published schema; fake-bridge tests cover strip, panel, tool cards, read-only data, locale, refresh and fallback; DSH desktop smoke and suites pass; no live DSH Go 2.1.0 evidence is claimed until observed on a real host. |

#360 is additive 2.x work and is **not** part of the 3.0.0 breaking program.
Routine maintenance is not a release theme: **#355** (`ready-for-agent`, docs)
may ship with the next 2.x release. **#361** was triaged as already fixed
test-only on `main` in `244070e` (2.14.0) and closed; the nightly workflow
opens a fresh issue on its next failing scheduled run.

## 3.0.0 program (owner-authorized; amended 2026-12-19)

3.0.0 is the deliberate breaking release tracked by **#278**. Its 2026-12-19
amendment adds **#357, #358 and #359** to the program, moves the host floor to
**DSH 0.3.0-rc.2+** (a hard `ctx.ptcRuntime` dependency, with no fallback to
the old Tower tools), and records the new breaking deliverable: `tower_script`
plus the tower-only direct tools `tower_mode` and `tower_reload`, replacing the
other Tower tools with no legacy facade and deleting `tower_wait`. The #278
body's deliverable table, release plan, prerequisites, ordering and exit
criteria still need to be updated to match that amendment.

### Deliverables

| Kind | Issue | Decision of record |
|---|---|---|
| Breaking contract | **#357** | Wait/async/event redesign: no waits, watches or polling; finite system-owned automatic events; only the four existing job-backed methods default async in `tower_script`; job read API; read-then-ack inbox |
| Breaking facade | **#358** | Replace the tool surface with `tower_script` (strict `resource.verb` methods, one ACL matrix, isolated PTC runtime, bounded calls/time/output), plus `tower_mode` and `tower_reload` |
| Breaking configuration | **#359** | Profile model pool/routing: `spawn.models` aliases, defaults, limited direct fallback, model provenance, `rule.set` with human approval by default; remove old `spawn.*Model` keys with an explicit migration error |
| Feature | **#263** | Async mission-DAG scheduler with live hot editing — ADR 0018 |
| Feature | **#266** | Tower-owned forge layer and first-class PR landing mode — ADR 0020 |
| Feature | **#267** | Plan auto review, default off, with a human revise loop — ADR 0021 |
| Breaking baseline | **#274** | Strict workspace identity: the session cwd is the Tower repository root |
| Breaking baseline | **#275** | `autoGitInit` only at the session cwd and only after explicit human authorization |
| Breaking merge | **#276** | Merge Tower UI into the `dsh-tower` bundle; no separate plugin |
| Breaking cleanup | **#277** | Remove the explicit `repoRoot` parameter everywhere |
| Tracking | **#278** | The 3.0.0 program of record, as amended on 2026-12-19 |

### Readiness and gates

- **#274–#277 and #278** are covered by the owner's 3.0.0 breaking-change
  authorization and carry `ready-for-agent`.
- **#263, #266 and #267** have accepted ADRs (0018, 0020, 0021) and carry
  `ready-for-agent`. Their 2026-12-19 supplements on the issues record the
  facade interfaces each feature must add when it lands: resource-verb reads
  and mutations instead of `tower_inspect` view enums, no `tower_wait`, and
  only explicitly added events in the finite catalog. #358 does not pre-build
  those feature interfaces.
- **#357, #358 and #359** have a closed design grilling recorded in their
  2026-12-19 close-out comments, but no accepted ADR in `docs/adr/` yet.
  Triage therefore records them as `ready-for-human`, in milestone 3.0.0:
  each needs its accepted durable ADR and an owner-approved implementation
  slot before an implementation mission starts.

### Proposed order inside 3.0.0

1. **Close the design record.** Accept durable ADRs for #357, #358 and #359
   and update #278's body, release plan, host-floor statement and exit
   criteria for the amendment. No implementation of the new three starts
   before this.
2. **Breaking baseline.** Land #274/#275/#277 first (strict cwd identity,
   authorized `autoGitInit`, no `repoRoot`), then the #357 contract with the
   #358 facade: `tower_script`, `tower_mode`, `tower_reload`, removal of
   `tower_wait` and the old tool layer, and the hard DSH 0.3.0-rc.2+ /
   `ctx.ptcRuntime` floor with a clear startup/doctor failure and no fallback.
3. **Routing and UI.** #359 lands on the #358 facade and removes the old
   per-role model keys with an explicit migration error. #276 merges the UI
   into the main bundle and keeps only the one-version legacy warning window.
4. **Features on the new contract.** #267 plan review and #263 scheduler land
   together on one plan-revision contract: human revise uses #263's hot-edit
   transaction, and plan review runs before the first spawn of a revision.
   #266 forge/PR lands in parallel once #277/#358 are in, with per-mission
   `landing: branch | pr`, explicit PR events/reads and no auto-merge bypass.
   Scheduler orchestration calls internal domain/job/event services directly,
   never `tower_script`. Only `verify.run`, `test.run`, `mission.complete` and
   `mission.merge` default async; any other async conversion still needs a
   #272 optimization dossier and an independent adversarial verdict.

**Release plan:** `3.0.0-rc.1 → rc.2 → soak → 3.0.0`. The tracking record's
exit criteria remain gating: every prerequisite closed, no P1 regressions
during soak, breaking migrations documented in both upgrade guides and
CHANGELOG, docs/ADRs/generated references/component surface updated, and the
host-floor and support records aligned with DSH 0.3.0-rc.2+.

## Not scheduled as independent work

**#235** remains `ready-for-human` in the 3.0.0 milestone. It is not a
separate 2.x feature; the #278 record expects the linked-worktree resolution
gap to settle when #274's cwd-only repository identity and common-dir checks
land. Its external reporter should be updated with the outcome then.

## Review point

Re-check this schedule after each release and after any design close-out.
Moving an issue between versions, changing the version boundary from 2.x to
3.0, or starting implementation of an item marked `ready-for-human` requires
the owner's approval.
