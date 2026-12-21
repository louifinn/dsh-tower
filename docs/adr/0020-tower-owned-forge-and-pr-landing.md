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

## Implementation notes (2026-12-21): M327 (#266)

Decisions above are unchanged; this note records how they were realized.

- **Ownership and layout.** `domain/forge/model.js` is the provider-neutral
  vocabulary, URL/branch/identity validation, five-class failure classifier,
  redaction and normalized observation; `domain/forge/state.js` is the pure
  additive-state contract (`forgeStateError`, `pullRequestRecordProblem`,
  `forgeIntentProblem`, validated PR/record/intent transforms and the landing
  editability rule); `domain/forge/events.js` holds the explicit PR automatic
  event descriptors/notices; `domain/forge/doctor.js` is the read-only doctor
  projection. `adapters/forge-github.js` is the dependency-free GitHub adapter
  (Node fetch REST with per-call credential resolution, plus `gh api` fallback
  through a quoted, injection-safe process boundary with a new justified
  architecture waiver). No `dsh-*` runtime dependency was added and the
  experimental forge package is untouched. `app/forge-{support,open,sync,merge}.js`
  own locks/state/provider orchestration; `app/merge.js` routes PR-mode missions
  to the same merge use case while branch landing is byte-for-byte unchanged.
- **Credentials.** The adapter resolves `GITHUB_TOKEN` per request through the
  optional Host Cordis service obtained with `ctx.get('credentials')`; when the
  service is absent it uses only the configured `GITHUB_TOKEN` environment
  reference or the `gh` CLI's own store. No token is cached on the adapter or
  written to config, prompts, state, activity, blockers or argv. Error messages,
  structured details and source text are redacted (token shapes, bearer/basic
  headers, URL userinfo, credential-named detail keys).
- **Landing mode and up-front refusal.** Schema v5 adds optional `mission.landing`,
  `mission.pr`, `mission.landingOrigin`, root `forgeIntent`/`forgeSeq` and config
  sections `forge {provider, remote}` + `landing {default, mergeMethod}`
  (78 keys / 24 sections; tools stay 3). Repository `landing.default` fills an
  omitted plan-time choice only for newly planned branch-owning missions; legacy
  omitted missions and omitted branch defaults keep the old mission byte shape.
  `mission.update` edits landing only while `planned`/`paused`/`blocked` and
  before any PR/intent exists, and landing edits are tower-only: a worker (or
  other non-tower actor) is refused `not-authorized` before any provider /
  credential / review preflight or write, so it cannot flip `pr↔branch` to drop
  PR-mode forced review or force later push. Missing provider/remote/adapter/
  credential or an unusable review gate refuses planning or editing with
  `forge-unavailable` and writes nothing; there is no automatic fallback. A
  pure-forge `mission.plan` refusal throws `forge-unavailable` retaining the
  aggregated problems, per-problem forge class/code, `nextAction` and
  `details.class`; mixed non-forge plan problems stay aggregated
  `invalid-argument` with the forge row and class still in `details.problems`.
  PR mode forces Tower's review
  gate for build missions regardless of `review.mode`/`reviewPolicy:"none"`;
  artifacts keep their head-bound acceptance. The provider is never called from
  a read path: `landing.status` is pure persisted-state observation.
- **Facade and jobs.** The one `domain/facade/acl.js` matrix adds exactly
  `landing.status` (read, all roles), `landing.open`, `landing.sync` and
  `landing.land` (tower-only actions, synchronous, not default-async). There is
  no dedicated forge tool, component row or new default-async method; the four
  adjudicated async defaults are unchanged. `mission.merge` for a PR-mode mission
  enters the existing durable `merge` job and settles through the existing
  `job.settled` notice/wake path; `landing.land` shares the same internal use
  case and the plan auto-review gate. The scheduler `autoMerge` calls the same
  internal merge and never bypasses the gate. The public TypeBox contracts
  `PlanInput.missions[]` and `MissionInput` (`missionFields` for single and bulk
  items) declare optional `landing: "branch" | "pr"`; `tools/mission.js`
  forwards single-form `landing` and `normalizeMissionBatch` admits it with the
  same up-front preflight in single, bulk and `tower_script` paths (rework).
- **Idempotent lifecycle and durability.** `landing.open` commits an `open`
  intent before any push/provider call, serialises forge mutations on the
  repository git mutex, reconciles `findByHead`/`ls-remote` before acting, pushes
  only an absent remote ref at the recorded tip while opening, refuses a moved
  remote branch as `stale-head` without force-pushing, and reconciles create
  collisions or lost responses by `findByHead`; retries/concurrent calls yield
  exactly one PR. Identity `{provider,repo,number,url,headSha,baseRef}` (plus
  state/checks/stale observation) is persisted once and emits
  `tower.mission.pr-opened` once. **Rework (lead review):** repeating
  `landing.open` for an already-open PR is not an unconditional no-op. Tower
  observes the PR first: merged/closed PRs reconcile their terminal state and
  are never pushed; an open PR compares the current local mission tip with the
  remote branch head and pushes non-force only when the local tip descends from
  (or equals) the remote head. Equal remote tip is a no-op when the observation
  is unchanged, otherwise the observation is reconciled into state. A successful
  fast-forward push keeps the same PR number/identity, re-reads provider
  readiness and reconciles head/checks into `mission.pr` under a short lock
  without emitting `pr-opened`; `acceptedHeadOf` stays the previously reviewed or
  accepted tip, so a new unreviewed B records stale `{acceptedSha, landedSha}`
  and emits `pr-stale` once until a clean review at B. Remote-ahead/diverged
  branches and a non-force push rejected as non-fast-forward after a race
  (re-read actual remote head) return retryable `stale-head` naming both full
  SHAs with state, activity and remote refs untouched. An open PR whose remote
  head ref is missing refuses with retryable `stale-head` (`details.remoteSha:
  null`, local tip named, `retryable:true`), never runs the ancestor probe or
  pushes/recreates the branch, performs no post-push provider refresh, and
  leaves state, activity and the absent remote ref untouched. A pending merge
  intent refuses refresh with `forge-intent-pending`.
  Merge commits a `merge` intent with expected head SHA and method before calling
  `merge({method, headSha})`; transient/unknown `unreachable` outcomes retain the
  intent so refresh/retry reconciles provider state before any resubmission.
  The intent write is a revision CAS against the exact state on which the gate
  and provider observation were evaluated: a mismatch records no intent, never
  calls `provider.merge` with the stale gate, and returns retryable `stale-base`
  naming the gate and current revisions so the next call re-evaluates the full
  gate and observation from fresh state.
  Read-only provider probes retry only transient `unreachable` classes; create
  and merge mutations are never blindly retried. `recorded merge` not landing
  commit is written for squash/rebase; `landingOrigin:"pr-tower"` is recorded.
- **Head guard, failure classes and reconciliation.** `stale-head` names both
  full accepted/landed SHAs in the blocker detail and `details`, records
  `mission.pr.stale` and emits `tower.mission.pr-stale` once per accepted/landed
  pair; local review drift keeps the existing `tip-moved` blocker. `protected`
  covers draft/blocked checks/branch protection/mergeability, `method-not-allowed`
  names supported methods, `unauthenticated`/`unreachable` carry remedies and
  never mark merged. External/human merges reconcile through `landing.sync` (or
  a merge call) to `merged` with the provider commit, `mergedBy` and
  `landingOrigin:"pr-external"`, clearing forge/local merge intents and emitting
  `tower.mission.pr-merged` once; already merged missions never call merge again.
  A **closed-unmerged** PR is reconciled honestly as `pr.state:"closed"`, clears
  intents, emits `tower.mission.pr-closed` once and returns `pr-closed` without
  marking the mission merged or falling back; the "or closed" shorthand in
  decision item 6 is read as merged-hence-closed. This deliberate truthfulness
  boundary is documented in `docs/reference/forge.md`.
- **Events, observability, deny relationship.** The finite automatic catalog
  gained source `forge` with exactly `tower.mission.pr-opened`, `pr-merged`,
  `pr-stale`, `pr-closed` (tower relationship, one durable notice, existing
  best-effort wake, PR-identity or SHA-pair dedupe); no generic stream exists.
  Mission summaries/detail/board carry landing/PR facts and `landing.status`
  exposes them; doctor adds a `forge` row/report only when forge/PR state is
  active (unbound PR-mode missions, externally merged PRs, moved-head missions,
  pending intent). The experimental raw forge plugin remains `warn+allow` and is
  reported without being auto-disabled; `docs/reference/deny.md` explains that
  Tower's gated path is separate from the raw tools, so it must stay unmounted
  during Tower PR runs or only one path may be used at a time.
- **Surface/contracts/evidence.** Config keys 74 → 78, sections 22 → 24, facade
  methods 60 → 64, blocker codes 40 → 48, error codes 59 → 60, automatic events
  12 → 16; tools 3, components 12 and process-local events 28 stayed unchanged.
  The package version stayed 2.16.0 during implementation on the
  development branch and is released as **3.0.0-rc.1** (pre-release on `next`,
  not stable 3.0.0). Generated config/facade/events/blockers/errors/types/
  components references, surface baseline and classification, CHANGELOG
  Unreleased, EN/ZH quickstart/upgrade/reference/config/forge docs and pack
  manifest were updated. Evidence: `tests/forge-domain.test.mjs`,
  `tests/forge-github-adapter.test.mjs`, `tests/forge-landing-e2e.test.mjs`,
  `tests/forge-facade.test.mjs`; the optional live GitHub smoke is skipped
  unless explicitly gated by credentials. Live GitHub branch-protection/checks/
  push-auth combinations remain release-environment verification, not
  claimed as network-verified here.
