# ADR 0036: Bounded auto-rework, auto-merge, and release preparation

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #427, #466, #471

> Accepted by the Tower owner on 2027-01-02. Nothing in this record is implemented
> in Tower 3.0.0-rc.6 (base `1af65045`): the scheduler does not auto-rework,
> `scheduler.autoMerge` defaults to false, there is no CI wait, no repair
> mission, no delivery grant, and no release-intent automation.

## Context

In 3.0.0-rc.6 a non-clean review sets the mission back to active, but the
scheduler explicitly never loops on review findings; worker death pauses the
mission without retry; reviewer death is a durable hold; `autoMerge` defaults to
false; merge never waits for GitHub CI; a post-merge failure has no automatic
repair path; release preparation is a manual checklist whose only human step is
`npm publish`. The #443 wave shows the cost: the lead merged manually and the
root fixed post-merge problems by hand.

## Decision

### Bounded auto-rework

- Auto-rework applies only to a non-clean `fix-then-merge` verdict whose open
  findings are all fixable within the current scope (p1/p2/p3 alike). `hold`,
  security/permission/secret/Legal issues, owner approval/waiver/acceptance,
  requirement or acceptance changes, scope expansion, and failures that cannot
  be attributed to the branch stop and escalate. A clean verdict with
  `fix-then-merge` or `hold` has no structured finding to fix and escalates.
  Unclear attribution goes to a bounded integrator investigation first.
- Rework uses the same mission with a new attempt and a new worker, keeping the
  branch and worktree. The old worker is not woken or resumed; its context and
  evidence stay as history.
- The scheduler mechanically projects the structured findings into the new
  attempt's task: original task + reviewed tip + all open findings (id, severity,
  file/line, requirement). Only attribution, splitting or approach needs the
  event-scoped integrator.
- Budget: at most 2 automatic rework attempts per mission per wave (worker-death
  replacements count). There is no token, request, wall-clock or wave-total
  budget (#471). Reopening the same finding, the same failure at the same
  location, a reviewer replacement dying again, or the plan's mission deadline
  triggers escalation. A dead reviewer may be replaced once by a fresh
  independent reviewer on the same tip.
- Escalation includes the #427 package: mission/attempt history, reviewed tip
  and branch, open findings, attempts and results, last failing gate, the exact
  escalation rule, optional actions (add attempts, manual takeover, shrink
  scope, abandon) and the authoritative state from which the scheduler resumes.

### Auto-merge and delivery closure

- An owner-origin **delivery grant** (recorded when a wave/spec is authorized)
  lists the mission scope, allowed actions (branch/PR, automatic merge after a
  clean review and green gates/checks, push, cleanup, release preparation) and
  an optional version/release intent. Without a grant the node waits at
  `merge-awaiting-human`. Root, integrator and scheduler cannot grant it.
- Auto-merge happens only when the review is clean + `merge` on the **exact
  current HEAD**, every existing required gate/check is green, no owner gate is
  pending, and the delivery grant covers the action. `autoMerge` runs the same
  merge command and gate; it is not a new gate or a bypass.
- Pending CI is waited on by a background job (bounded, not by a foreground
  turn). A product/test failure attributable to the branch becomes a new repair
  attempt under #427. An infrastructure/load flake may re-run the failed job at
  most once on the same PR and same HEAD, with evidence; no test or gate may be
  changed to make it green. Unknown attribution is investigated or escalated.
- A post-merge failure on the base branch pauses further landing and creates a
  new linked repair mission (new worker, new review, new HEAD). Root does not
  fix it; an old review is never reused.
- Pushing/mainline work uses PR mode; automatic merge uses a merge commit
  (`--no-ff`), preserving the reviewed branch tip and tree. Squash/rebase never
  rewrite a reviewed HEAD; any HEAD change requires a new review. Final tree
  must equal the reviewed tip tree.
- PR evidence: the four-line PR body (failure mode → change → missing-test
  failure → blast radius) + issue/spec links + reviewed tip SHA, review verdict,
  required-check receipts, test/mount evidence; produced by worker/integrator,
  not by chat.
- Cleanup: after a merge record and with no live owner, delete the merged
  feature branch (safe `-d` or equivalent forge operation); a release branch may
  be deleted after a successful publish and tag; tags are never auto-deleted;
  live/unknown worktrees are never touched. Reanchor/base updates may be
  recorded automatically, but rebasing an existing branch requires a new
  attempt and review.

### Release preparation

- Started only by an explicit owner **release intent** (in the delivery grant
  or separately), not by every approved wave. It waits until the intent's scope
  is landed and no unresolved P0/P1 or blocking revision remains.
- The owner decides version class and mode under ADR 0024 (no tag-only
  releases). The owner may pre-authorize "next patch/minor or next RC"; the
  exact version is then computed and prepared. Major/breaking, the first 3.0
  stable promotion, RC→stable, and channel switches (next↔latest) need explicit
  owner approval each time.
- Automatic preparation: version, CHANGELOG, COMPATIBILITY (measured evidence
  only), upgrade/migration notes, generated references, support manifest, pack,
  all gates and generated-doc checks, property tests, sharded tests, real mount
  smoke, release evidence, cumulative release notes; open the release PR and
  merge it after a clean review and green gates under this grant. Workers do
  the work; root does not write it.
- The flow stops at **merged and ready to publish**: `npm publish` and 2FA are
  always the owner's. Order: publish succeeds → verify dist-tags → annotated tag
  → tag CI → GitHub Release (prerelease/next or stable/latest per ADR 0024). A
  failed publish leaves no tag. Tag/GitHub Release mechanical completion may run
  in the background when the release intent pre-authorized it; otherwise the
  owner does it. Failure holds and escalates with the #432/#474 exception
  package. No automatic rollback.

## Consequences

- Owner only supplies the grant/intent and the non-delegable actions; automatic
  progress stays inside existing gates.
- CI waiting and re-run tracking need a durable background job; the root never
  polls.
- The PR/forge path needs a required Tower review check on the protected branch
  and the branch protection stays in force (including for admins).
- Only attempt-count limits bound rework; no token/wall-clock budget exists.

## Rejected alternatives

- **Infinite or repeated automatic retries** — no bound; attempt count and
  semantic escalation rules bound it.
- **Waking the old worker to continue** — stale context conflicts with new
  findings; a new attempt is used.
- **Auto-merge without an owner delivery grant** — owner authorization is
  required.
- **Squash/rebase of a reviewed HEAD** — invalidates the reviewed tip; merge
  commit is used.
- **Automatic `npm publish`/2FA** — owner-only, non-delegable.
- **Publishing with a failing gate or reusing an old review** — no bypass.
- **Automatic rollback** — repair mission; the owner decides release recovery.
- **Token/request/wall-clock budgets** — explicitly not adopted (#471).
