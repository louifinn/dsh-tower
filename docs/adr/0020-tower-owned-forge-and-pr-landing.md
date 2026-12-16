# ADR 0020: A Tower-owned forge port and a first-class PR landing mode

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-11-30); proposed by the Tower lead
- Ref: #266

## Context

Tower lands work only locally: `tower_merge` runs the local `git merge --no-ff`
under the gate and records `mergedCommit`. It does not push and has no remote
state. Teams on a PR-based workflow must either leave the protocol or run a
manual `gh` in a worker shell, outside the merge gate and outside Tower's
audit.

Forge is currently a separate experimental subsystem
(`dsh-experimental-forge`, `-forge-github`, `-forge-session`,
`client-ui-forge`), listed in `docs/reference/deny.md` as `warn+allow` with
coverage `none`: Tower has no change-request mode, neither owns nor feeds
forge, and cannot guarantee an external plugin that may disappear from the
host surface. Yet forge already has provider-neutral building blocks
(`findByHead`, readiness, diff, file text, checks, `markReady`, `merge` with a
head-SHA guard, optional review submission, adaptive polling). Tower state has
no PR identity and no rule for reconciling a PR merged outside Tower.

## Decision

Accepted by the Tower owner on 2026-12-16 after reading the complete draft; this record is the decision.

The owner's 2026-11-30 grilling decisions, combined with the proposed design in
#266, settle the contract as follows.

1. **Forge lives inside Tower behind a provider-neutral port.** `domain/forge`
   defines the port: repository/change-request identity, find by head,
   readiness, diff, file text, checks, create/update, merge with head SHA,
   review submission and capability probe. **The GitHub adapter ships first**,
   speaking provider REST with a `gh` CLI fallback; other providers follow.
   Tower takes no dependency on the experimental forge package.
2. **Credentials go through the DSH credential seam.** They are resolved there
   and are never copied into prompts or state.
3. **Landing mode is first-class.** Missions carry `landing: "branch" | "pr"`
   with a repository default; `branch` remains the default and selecting no
   provider leaves branch-only behaviour and forge-by-default off. PR mode is
   selected per mission at plan time, is editable only while the mission is not
   in progress, and the repository default fills an omitted choice.
4. **One gate, two landing paths.** The same blockers drive both modes. PR mode
   still requires Tower's review gate; after a clean verdict Tower merges
   through the forge with a head-SHA guard. A merge rejected because the head
   moved is a stale-head blocker naming the accepted and landed SHAs; existing
   tip-moved semantics still hold. Merge methods map (`merge`/`squash`/`rebase`)
   and a squash or rebase landing records the provider's landed commit and
   reconciles with Tower's branch tip. Branch-protection or required-check
   failures become blockers with a remedy, never silent failures.
5. **PR lifecycle in one identity.** PR mode pushes the mission branch to the
   configured remote and finds or creates exactly one PR idempotently
   (identity = head branch + base). State records `{provider, repo, number,
   url, headSha, baseRef}`. Review and acceptance remain bound to `headSha`.
   Contract tests against a fake provider cover open, merge, stale head and
   external merge; an optional gated live GitHub smoke exercises the adapter.
6. **External and human landings reconcile, never double-merge.** A PR merged
   outside Tower — including one merged by a human — or closed is detected by
   polling or refresh and reconciled like `reconcileAlreadyLanded`: Tower
   records the commit and landing origin, clears the merge intent and marks
   the mission `merged`. A human-merged PR is reconciled, never blocked.
7. **Durable job semantics.** Push/PR/merge operations are durable jobs
   (#259–#262): write-ahead intent, idempotency key, head guard, retry with
   backoff for transient network/auth classes, and reconciliation of an
   unknown outcome before any resubmission.
8. **Offline and authentication failures are explicit.** Classified failures
   (`unauthenticated`, `unreachable`, `stale-head`, `protected`,
   `method-not-allowed`) carry a next action. PR mode is refused up front when
   no provider/remote/credential is configured rather than failing halfway.
   Offline or remote errors fail closed with actionable blockers; falling back
   to branch mode is an explicit choice, never automatic.
9. **Observability and audit.** Mission detail and the board show PR identity,
   head SHA, checks and landing origin. Doctor lists unbound PRs, PRs merged
   outside Tower and missions whose PR head moved. Events include
   `tower.mission.pr-opened`, `pr-merged` and `pr-stale`. The landing origin
   and reconciled provider commit are recorded in activity and mission state.
10. **Rollout and surface.** No provider configured means branch mode only.
    New config keys (provider/remote, repository default landing mode, mode
    selection) are recorded in the surface baseline with the usual generated
    docs, CHANGELOG and an ADR update. This record itself must revisit the
    `forge` row in `docs/reference/deny.md` during implementation so the
    relationship between the raw forge tools and Tower's own landing path is
    explicit; a raw forge tool must not become an unguarded second bypass.

## Consequences

- Tower can push and open a PR as a first-class mission outcome, with
  review/acceptance bound to the PR head SHA; branch mode remains the default
  and keeps existing local-merge behaviour.
- Missions and state gain PR identity, landing mode, head SHA, merge method
  and landing-origin fields; schema/semantics and types grow accordingly.
- Network and provider errors become a new failure surface with explicit
  classes and remedies; "unknown outcome" reconciliation before resubmission is
  mandatory.
- Polling/refresh for external landings adds a provider-facing background path;
  the head-SHA guard prevents double merges.
- A dependency-free GitHub adapter (REST with `gh` fallback) is maintained by
  Tower; live smoke tests are optional and credential-gated.
- Acceptance: a PR-mode mission opens exactly one PR idempotently, merges only
  through the gate with a head-SHA guard, reconciles an externally merged PR
  without double-merging, and reports a stale head with both SHAs named.

## Rejected alternatives

- **Keep the experimental forge plugin.** No Tower state ownership, no
  reconciliation, warn-only, and the capability can disappear from the host
  surface.
- **Local merge plus a manual `gh` in a worker shell.** Outside the gate and
  audit — the exact failure the requirement removes.
- **Implement PR mode in CI.** No Tower mission/review/acceptance binding; two
  sources of truth.
- **Auto-fallback to branch mode when the remote or credentials fail.**
  Rejected: offline/remote errors fail closed with actionable blockers, and
  choosing branch mode is an explicit decision.
- **Block a human-merged PR.** Rejected: human landings are reconciled into
  `merged` with their landing origin, never treated as an error.
- **Let the raw forge tools remain an unguarded bypass once PR mode exists.**
  The deny/inventory relationship must be made explicit rather than leaving two
  uncoordinated forge paths.
