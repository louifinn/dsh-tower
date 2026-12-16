# 2.x delivery roadmap

Status: approved by the Tower owner on 2026-12-17.

This page records the remaining **2.x** schedule after 2.11.5. It is a scheduling
record, not a new contract: each release still ships through its missions,
reviews, release gates, and upgrade notes.

## Scope

The 2.x release train covers these eight open issues:

| Version | Theme | Ordered work | Exit condition |
|---|---|---|---|
| **2.12.0** | Latency measurement and sync fast path | **#347** benchmark harness → **#348** `perf` config, doctor latency report, dual CI gate → **#349** sync fast path for hot read/write tools and bounded diff/doctor | A measured before/after on the fixture matrix; hot tools approach p99 ≤ 300 ms and pathological diff/doctor reads degrade explicitly; #347, #348, #349 close |
| **2.13.0** | Durable jobs and wakeups | **#259** merge: optimization dossier and independent `fully-optimized` verdict, then durable job and optional `async: true`; **#260** the same dossier-then-job path for verify/test/complete discovery; **#262** live-wake demonstration first (go/no-go), then dossier and settlement wake | Default synchronous responses stay unchanged; async acceptance p99 ≤ 200 ms; crash reconciliation and single-flight are tested; if the live wake fails on the supported host, stop and report instead of shipping a notice-only wake; #259, #260, #262 close and the umbrella #272 can close |
| **2.14.0** | Execution continuity and native session panel | Two independent tracks: **#264** (host capability probe → `worker:<name>` resume/fork and checkpoints → bounded `context: "tower"` summary) and **#269** (native session-panel extension evidence → read-only Host projection/Remote → Tower section inside the native card) | Both begin with a host-evidence probe; #269 reports evidence rather than replacing or forking the native card when no extension point exists; #264 may run as Phase 1 / Phase 2 missions; #264 and #269 close |

## Deferred to 3.0.0

The following issues are 3.0.0 deliverables under the #278 tracking record and
are deliberately not scheduled in 2.x:

- **Features:** #267 plan auto review, #263 async mission-DAG scheduler, #266
  Tower-owned forge layer and first-class PR landing.
- **Breaking baseline:** #274 strict workspace identity, #275 authorized
  `autoGitInit`, #276 merged Tower UI bundle, #277 remove the explicit
  `repoRoot` parameter.
- **Tracking:** #278.

## Not scheduled

**#235** remains `ready-for-human` awaiting a response from the external
reporter. **#272** is the latency-program umbrella and stays open until the
2.12.0 and 2.13.0 children are complete.

## Review point

Re-check this schedule after each minor release. Moving an issue between
versions, or changing the version boundary from 2.x to 3.0, requires the
owner's approval.
