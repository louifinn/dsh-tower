# Tower-owned forge and PR landing (#266, ADR 0020)

Tower can land a mission through a pull request while keeping the same review,
acceptance, dependency and evidence gates as local `--no-ff` merges. The forge
implementation lives inside Tower (`domain/forge/**`, `adapters/forge-github.js`,
`app/forge-*.js`); it does not depend on the experimental DSH forge packages.
**Branch landing stays the default and forge-by-default is off.**

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `forge.provider` | `none` | `none` keeps branch-only behaviour. `github` enables Tower's GitHub adapter (REST when a token resolves, otherwise `gh api` with the gh CLI's own auth). |
| `forge.remote` | `origin` | Git remote pushed by PR landing. Its configured URL must be a credential-free GitHub `owner/repo` URL (`https://github.com/o/r.git`, `git@github.com:o/r.git`, `ssh://git@github.com/o/r`). URLs carrying userinfo are refused and never echoed. |
| `landing.default` | `branch` | Repository default applied to newly planned missions that omit `landing`. Any `pr` value or explicit PR selection is probed up front and refused when prerequisites are missing. Existing missions keep their stored mode. |
| `landing.mergeMethod` | `merge` | `merge`, `squash` or `rebase`, sent to the provider with the accepted head SHA. |

**No token or credential is a config key.** `TOKEN`, `credentials` or similar keys
are unknown keys and fail `config-unknown-key`. On every request the adapter resolves the
fixed internal credential reference `GITHUB_TOKEN` (not a configurable key) in this order:

1. If the optional Host Cordis service is available as `ctx.get('credentials')` and has a
   `resolve` function, call `resolve('GITHUB_TOKEN')`. A returned non-empty string `value`
   authenticates that one REST request (`Authorization: Bearer`). If that service's
   `resolve` throws, the request fails closed as `unauthenticated`; Tower does not fall
   back to the environment or `gh` in that case.
2. If no usable token was returned (the service is absent or unreadable at composition,
   has no `resolve` function, or returns `undefined`/a blank value), read the Host process
   environment variable `process.env.GITHUB_TOKEN`. Tests may inject `env`; there is no
   Tower config key for a token or for the environment-variable name.
3. If the token is still empty, probe `gh auth status`. When that succeeds, requests go
   through `gh api` authenticated by the `gh` CLI's own credential store; a missing `gh`
   binary or failed CLI auth yields `unauthenticated`.

The resolved token is used for that request only and is never cached on the adapter.
Tokens are never stored in state, activity, blockers, argv or logs; error text and details
pass through redaction that strips token shapes, bearer headers and URL userinfo.

## Per-mission landing mode

A build or artifact mission may carry `landing: "branch" | "pr"`.

- `mission.plan` applies repo `landing.default` when `landing` is omitted. An
  omitted branch default stays absent on the stored mission (legacy byte shape);
  explicit or resolved `pr` is stored on the mission.
- A survey reads a commit and cannot select a landing mode.
- `landing` is a **tower-only edit** on `mission.update` (single form, bulk
  `missions[]`, and `tower_script` `mission.update`): a worker gets
  `not-authorized` before any provider/credential/review preflight or write, so
  it cannot switch `pr → branch` to drop PR-mode forced review or `branch → pr`
  to force later review/forge/push.
- `mission.update({ missionId, landing })` edits the mode only while the mission
  is not in progress: `planned`, `paused` or `blocked`, and only before any PR
  identity or forge intent exists. `active`, `completed`, `merged` and `abandoned`
  are refused (`invalid-transition`). Switching to `pr` runs the same up-front
  probe as planning; switching back to `branch` is an explicit choice, never an
  automatic fallback.
- PR mode always requires Tower's review gate for build missions, even when
  `review.mode` is `optional`. Planning/editing to `pr` is refused when
  `review.mode:off` or `reviewPolicy:"none"` would bypass the review, and the
  merge gate enforces a clean `merge` verdict at the PR head. Artifact missions
  keep their human acceptance gate bound to the same head SHA.

Up-front refusal uses error code `forge-unavailable` for missing provider, remote,
adapter, credential (`unauthenticated` class) or review gate and writes no
mission, intent or PR identity. For `mission.plan`, a failure set containing
only `kind:"forge"` problems throws `forge-unavailable` while retaining every
aggregated problem, the per-problem forge `class`/`code` and `nextAction`; the
error's `details.class` is that forge class (for example `unauthenticated` or
`unreachable`, or `forge-unavailable` for a plain prerequisite miss). A plan
that also has non-forge problems stays the aggregated `invalid-argument` error,
with the forge problem row and its class still present in `details.problems`.
`mission.update`/`mission.updateMany` switching to `pr` use `forge-unavailable`
directly; a worker's landing edit is refused earlier as `not-authorized`.

## `tower_script` methods only

There is no dedicated forge or landing tool. The one ACL matrix exposes:

| Method | Access / roles | Behaviour |
|---|---|---|
| `tower.landing.status({ missionId })` | `read`, all roles | Pure persisted-state read: landing mode, PR identity `{provider, repo, number, url, headSha, baseRef}`, checks, stale record, landing origin, merged commit and pending intent. Never calls the provider or reads a credential. |
| `tower.landing.open({ missionId, title?, body? })` | `action`, tower only | Idempotent push + find-or-create PR. Returns `{ok:true, opened, pr, message}` as the action's `fields`. |
| `tower.landing.sync({ missionId })` | `action`, tower only | Refresh the recorded PR from the provider: checks/head, external or human merges, closed PRs, moved heads; clears a merge intent whose provider observation is still open. |
| `tower.landing.land({ missionId })` | `action`, tower only | Shared Tower gate + head-SHA-guarded provider merge. Refuses branch-mode missions (use `mission.merge`). |
| `tower.mission.merge({ missionId })` | existing `mission.merge` | For a PR-mode mission, routes to the same landing use case inside the existing durable `merge` job (default async, `async:false` synchronous), so settlement notices/wakes are unchanged. |

`landing.status` is a pure read; the three actions are synchronous. The four
default-async methods stay exactly `verify.run`, `test.run`, `mission.complete`
and `mission.merge`; none of the landing methods accepts `async` or `repoRoot`.
The scheduler's `autoMerge` calls the same internal merge use case and never
bypasses the gate. State mutations from landing actions remain explicit manual
operations under the one revision/CAS state lock; `landing.land` also passes the
plan auto-review gate like `mission.merge`.

## Identity, write-ahead intents and idempotency

State adds optional fields on schema v5 (no migration; legacy documents load):

- `mission.landing`: `"branch" | "pr"`.
- `mission.pr`: validated `{ provider, repo, number, url, headSha, baseRef, ... }`
  plus `headRef`, `state` (`open|merged|closed`), `draft`, `mergeable`,
  `mergeableState`, `mergeReady`, `protectedReason`, `checks {total,passing,failing,pending,state}`,
  `mergeMethods`, `mergedCommit`, `mergedAt`, `mergedBy`, `stale {acceptedSha,landedSha,at}`,
  observation timestamps. URLs must be credential-free `https://github.com/<repo>/pull/<n>`
  matching `repo` and `number`; SHAs are 40 lowercase hex; branch refs are validated.
- `mission.landingOrigin`: `pr-tower` or `pr-external` once merged through a PR.
- Root `forgeIntent` (single in-flight write-ahead intent `{id, op:"open"|"merge", missionId, provider, repo, remote, headRef, baseRef, localTip, expectedHeadSha?, method?, prNumber?, startedAt}`) and `forgeSeq`.

Opening a PR:

1. Probe prerequisites/auth and resolve the configured remote URL to `owner/repo`.
2. Under the repository git mutex and a short state lock, commit `forgeIntent {op:"open"}` before any push or provider call.
3. Reconcile an existing intent: `findByHead(repo, headRef, baseRef)` first; `ls-remote` decides whether the branch is already on the remote at the recorded tip. A moved remote branch is refused as `stale-head` (no force-push); a moved local tip is never silently pushed.
4. Push `mission.worktree.branch` to the configured remote only when absent, then `createChangeRequest`. A create collision (`already exists`) or a lost response is reconciled by `findByHead` before any resubmission, so retries, transient failures and concurrent calls create exactly one PR. One repository-level git mutex serialises forge mutations.
5. Persist the validated identity, clear the intent and emit `tower.mission.pr-opened` in the same state write. Repeating `landing.open` never creates a second PR or emits `pr-opened` again; for an already-open PR it safely refreshes the branch head as described next.

**Refreshing an already-open PR (`landing.open`).** A PR opened at commit A can be brought up to a new mission tip B without leaving Tower or recreating the PR:

- The call observes the recorded PR first. If it is **merged or closed**, Tower reconciles that terminal provider state (merged with the proper landing origin, or the closed/`pr-closed` refusal) and **never pushes**.
- For an open PR, Tower keeps the same identity/number/URL and compares the local mission tip with the remote branch head (`ls-remote`). If the remote is already at the local tip, nothing is pushed: an unchanged observation is an idempotent no-op with no state write or new event; a changed provider observation is reconciled into state.
- Tower confirms the local tip **descends from** the remote head (`git merge-base --is-ancestor`) before pushing. If local is ahead, it performs a normal **non-force** push of the mission branch, then reads the provider observation again and reconciles it into `mission.pr` under a short state lock (same PR number, no new `pr-opened`). Checks/head update and `acceptedHeadOf` semantics are preserved: a previously accepted review/acceptance at A stays the accepted head, so the new tip B is recorded as stale `{acceptedSha: A, landedSha: B}` and one `tower.mission.pr-stale` is emitted for that pair.
- The refresh does **not** bypass the merge gate: before a clean review at B, `landing.land`/`mission.merge` refuses with `stale-head` (and the existing local `tip-moved` when applicable); after a clean review at B the accepted head becomes B, stale clears and the head-SHA-guarded merge sends `expectedHeadSha: B`.
- If the remote is ahead or diverged (or its commit is not an ancestor/not present locally), `landing.open` makes no push and returns an actionable retryable `stale-head` blocker naming both full SHAs (`details {localTip, remoteSha, acceptedSha: localTip, landedSha: remoteSha, retryable: true}`). The same refusal happens if a non-force push is rejected as non-fast-forward because the remote moved between the check and the push; Tower re-reads the remote head and names the actual racing SHA. In every refusal case state, activity and the remote ref are left untouched; reconcile the remote commits locally (for example rebase/merge and re-review), then retry `landing.open`.
- If the recorded PR is open but its **remote head ref is missing**, `landing.open` refuses with a retryable `stale-head` blocker (`details {localTip, remoteSha: null, acceptedSha: localTip, landedSha: null, retryable: true}`), names the local tip and missing remote branch, and does not run the ancestor probe, push/recreate the branch, refresh provider state after observation or touch state/activity/remote refs. Restore the missing remote branch outside this refresh (or otherwise reconcile it), then retry `landing.open`.
- `landing.open` refuses with `forge-intent-pending` while a merge intent is pending for that mission, so a head refresh never races unreconciled merge state.

Merging a PR:

1. Reconcile any pending intent first: a merged provider observation records the landing; an open observation means the previous attempt did not land and clears the intent before a freshly guarded attempt.
2. Read provider readiness (bounded read retry only for transient `unreachable` reads) and evaluate Tower's gate with PR semantics: completion/tasks/blockers, scope, dependencies, tests gates, review or acceptance bound to the local branch tip; local-target checks (`base-wrong-branch`, `base-dirty`, `stale-base` ancestry) belong to the local merge path only.
3. Head-SHA guard: the accepted SHA (latest reviewed commit or artifact acceptance tip, else the recorded PR head) must equal the provider head. A moved head returns blocker code/class `stale-head` whose detail and `details {acceptedSha, landedSha}` name both full SHAs, records `mission.pr.stale`, and emits `tower.mission.pr-stale` once per accepted/landed pair. Local branch drift after review still emits the existing `tip-moved` blocker; both may appear together.
4. Provider readiness maps to `protected`: draft, blocked required reviews/checks, `behind`, conflicts, or `mergeReady !== true`; the blocker carries check counts/reason and remedy, and no merge call is made. A configured method absent from the repository's supported methods is `method-not-allowed` with the available list.
5. Under a short state lock commit `forgeIntent {op:"merge", expectedHeadSha, method, prNumber}` together with refreshed checks, then call `merge({repo, number, method, headSha})`. `merge` maps GitHub's `merge`/`squash`/`rebase`. The provider's landed commit is recorded as `mission.mergedCommit` and `mission.pr.mergedCommit` — for squash/rebase this differs from the reviewed head — with `landingOrigin:"pr-tower"`, `status:"merged"`, cleared intents and one `tower.mission.pr-merged` event. A second call returns `alreadyMerged` without calling the provider again. The intent write is a compare-and-set against the exact state revision on which the gate and provider observation were evaluated: if state has advanced meanwhile (for example a late review, hold or blocker landed), Tower records no intent, never calls `provider.merge` with the old gate, and returns a retryable `stale-base` blocker naming both revisions (`details {expectedRevision, actualRevision, retryable}`); the next call re-evaluates the full gate and provider observation from fresh state.

Unknown outcomes and failures:

- **`unreachable`** (network, 5xx, rate limit after bounded read retry, malformed merge response): a mutating call keeps the `forgeIntent`; the next `landing.sync` or merge first reads the provider. If merged, Tower records `pr-tower` without resubmitting; if still open, the intent is reconciled/cleared before an explicit retry. Never blind retry of create or merge.
- **`unauthenticated`**, **`protected`**, **`method-not-allowed`**, **`stale-head`**: definitive refusals clear the intent, never mark the mission merged, and return actionable blockers with remedies. A stale-head response refreshes readiness to name the actual landed SHA and records the stale event.
- **Closed PR without merge** is reconciled honestly: `pr.state:"closed"`, intents cleared, one `tower.mission.pr-closed` event and blocker `pr-closed`. The mission is **not** marked merged and no branch fallback happens. Tower exposes no reopen method and `landing.open` refuses to replace or push the recorded closed PR; the supported recovery is to reopen that PR on GitHub (for example `gh pr reopen <number>`) and run `landing.sync` before retrying, or to abandon this mission and plan a new one.
- **External or human merge**: `landing.sync` (or a merge call) sees `merged` with no Tower merge intent and records the provider commit and `mergedBy` with `landingOrigin:"pr-external"`, clears forge/local merge intents, emits `tower.mission.pr-merged` once and marks the mission merged. Subsequent sync/merge calls return `alreadyMerged`; Tower never double-merges.

## Events

Automatic events (finite catalog, one durable notice plus one best-effort wake
through the existing delivery path, addressed to the tower by relationship):
`tower.mission.pr-opened`, `tower.mission.pr-merged`, `tower.mission.pr-stale`,
`tower.mission.pr-closed`. Dedupe keys use the PR identity (opened/merged/closed)
or the accepted+landed SHA pair (stale). There is no generic PR stream. A domain
`tower.mission.merged` event is still emitted after a merged write.

## Observability

`landing.status`, mission detail/status/board summaries carry `landing`,
`landingOrigin` and the public PR view (identity, head, checks, stale, merged
commit). `repo.doctor` adds a `forge` row only when forge/PR state is active and
always returns `forge {provider, remote, defaultLanding, mergeMethod, active,
recordedPrs, openPrs, unbound[], externallyMerged[], movedHead[], pendingIntent}`:
unbound PR-mode missions, externally merged PRs reconciled with `pr-external`,
and moved-head missions. `docs/reference/deny.md` records the relationship to the
experimental raw forge plugin: Tower owns the gated path; the foreign plugin is
reported (warn+allow) and never silently disabled, so keep it unmounted during
Tower PR runs or land through one path at a time.

## Provider port and GitHub adapter

`domain/forge/model.js` defines the normalized observation and failure
vocabulary; `adapters/forge-github.js` implements `capabilities`, `findByHead`,
`getChangeRequest`, `readiness` (PR + check-runs + repository merge methods),
`diff`, `fileText`, `createChangeRequest`, `updateChangeRequest`,
`closeChangeRequest`, `submitReview` and `merge`. Tests inject a fake provider
through `tower.deps.forge` or `options.forge`; branch mode never touches it.

Live GitHub semantics for push authentication depend on the configured git
credential helper or a `gh`-authenticated environment; the optional live smoke in
`tests/forge-github-adapter.test.mjs` is skipped cleanly unless `TOWER_FORGE_LIVE`
is exactly `1` and `GITHUB_TOKEN` is set; when those enable it,
`TOWER_FORGE_LIVE_REPO=owner/repo` is required and asserted (read-only call). The
fake-remote end-to-end suite covers push/open/merge/stale/external/closed
without network.
