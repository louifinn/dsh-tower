# ADR 0024: Stable sets, feature-complete release candidates, and issue-bearing releases

- Status: Accepted
- Date: 2026-12-20
- Deciders: Tower owner (accepted 2026-12-20 after grilling Q1–Q13); proposed by the Tower lead
- Ref: #278, #357, #358, #359, #263, #266, #267, #274–#277

## Context

The 2.x train had reached 2.15.0, and the open backlog split into five 2.x
follow-ups (#355, #365–#368), the authorized 3.0.0 breaking program (#357–#359,
#263, #266, #267, #274–#277 and tracking #278), and one parked reporter issue
(#235). Practice had diverged: stable releases sometimes used an annotated tag,
npm `latest` and a GitHub Release, the `next` dist-tag could lag, a historical
tag-only release left notes that had to roll forward, and the roadmap required
`rc.1 → rc.2 → soak → 3.0.0` without saying what an rc had to contain or when
soak could end. Without a policy, “tagged” could be mistaken for “released” and
an rc could be a partial preview instead of a shippable candidate.

The owner adjudicated the version boundary, release channels, rc policy,
issue-closure timing and finish line on 2026-12-20 (grilling Q1–Q13).

## Decision

### Stable and pre-release artifacts

- A **stable release** is the fixed three-piece set: an annotated Git tag
  `v<version>`, npm publish with `--tag latest` and `next` then pointing at the
  same version, and a GitHub Release marked Latest. CI and release evidence are
  required before calling it published.
- A **pre-release** is an annotated Git tag `v<version>-rc.N`, npm publish with
  `--tag next` (never `latest`), and a GitHub Release marked Pre-release
  (`--latest=false`) with cumulative notes. `latest` stays on the last stable
  version. There is no separate rc dist-tag.
- **No tag-only versions.** Every version that resolves an issue must complete
  npm publish and a GitHub Release; an issue is never closed by a tag alone.
- **No alpha line.** No alpha version, prerelease tag or alpha dist-tag is
  planned. The first external pre-release of 3.0.0 is a feature-complete
  `3.0.0-rc.1`; early implementation stays in branches, PRs and CI.

### Version boundaries and scope

1. **2.16.0 is the final planned 2.x minor** and contains all five remaining
   2.x issues: #355, #365, #366, #367 and #368. The agreed internal order is:
   triage #365 first; #366; #367; #355; #368; #365 implementation per triage;
   then 2.16.0 release preparation and full verification. #366 must be in place
   before 2.16.0 release preparation so it verifies this release itself.
2. **2.x features are frozen after 2.16.0.** `latest` remains 2.16.0 while the
   3.0.0 release-candidate line goes to `next`. Only a rare critical fix may be
   released as 2.16.x, cut from the `v2.16.0` tag; ordinary 2.x feature work
   does not resume.
3. **All remaining design and breaking work belongs to 3.0.0.** #357, #358 and
   #359 stay in 3.0.0 and do not enter 2.16.0. No 3.0.0 implementation mission
   starts until accepted ADRs for #357, #358 and #359 are in `docs/adr/` and
   the #278 body, host-floor statement and exit criteria are updated. That
   design-record gate is documentation only and may run alongside 2.16.0.
4. **3.0.0 implementation order:** after the ADR gate, land #274/#275/#277
   (strict cwd identity, human-authorized `autoGitInit`, no `repoRoot`); then
   #357 with the #358 `tower_script` facade, host floor DSH 0.3.0-rc.2+ and
   `ctx.ptcRuntime`; then #359 routing and #276 merged UI; then #267 plan
   review with #263 scheduler on one plan-revision contract, with #266 forge/PR
   in parallel once #277/#358 are in. #235 is not a separate work item: after
   #274 and #277 are released and verified, record the actual behavior outcome
   on #235 and close it as resolved by the new contract or no longer supported.

### Shared #263 × #358 boundary

The owner's 2026-12-19 boundary comment cross-posted to #263 and #358 is part
of the 3.0.0 contract. `tower_script` is the sole model-facing entry for DAG
plan and scheduler operations, while `tower_mode` and `tower_reload` remain the
only direct Tower tools. The scheduler engine calls internal domain/job/event
services directly and never `tower_script`; both reach the same command layer
and cannot bypass ownership, CAS/revision, ACL or gates. Events wake the model
through the durable job/wake/notice path; scripts do not poll and `tower_wait`
is removed. With the scheduler default enabled, automatic advancement belongs
to the scheduler; any direct script action is an explicit manual/override path
under the same CAS/revision/ACL rules. Both share one `state.json` plan graph,
revision and gates. Development may be staged, but ADR updates, review and
final acceptance are joint: neither may land or close as an unrelated
standalone feature, and cross-cutting tests cover CAS/editability, single
execution authority, no-polling wakeups, role ACL, gates and internal-vs-model
separation.

### 3.0.0 candidates, soak and closure

- **`3.0.0-rc.1` is feature-complete** and contains all ten implementation
  issues: #274, #275, #276, #277, #357, #358, #359, #263, #266 and #267.
- **`3.0.0-rc.2` is cut only when the published rc.1 needs changes.** There is
  no ceremonial rc.2 for unchanged code; successive change batches are rc.3,
  rc.4 and so on.
- The **last RC candidate** soaks for at least **72 hours** after publication.
  During that window: no new unresolved P0/P1 regressions; all gates green;
  real mount smoke and upgrade/migration paths verified. If any new RC is
  cut, the 72-hour clock restarts from that RC. Only then publish `3.0.0` as
  stable.
- **Issue closure follows the verified release that contains the fix.**
  2.16.0's five issues close after 2.16.0 is published and verified. 3.0.0
  implementation issues close after their containing rc/stable release has a
  green tag CI, npm publish and GitHub Release. #278 closes only after 3.0.0
  stable is published; #235 follows the #274/#277 verification above.

## Consequences

- `docs/roadmap-2.x.md` and `docs/guide/release.md` are the scheduling and
  operational summaries; this ADR is the decision record when they conflict.
- A stable release cannot be called complete while `next` still points at an
  older version, and a pre-release always leaves `latest` on the preceding
  stable release. The historical tag-only releases (2.1.1, 2.1.2 and similar)
  remain history only and are not a precedent.
- The `3.0.0` team pays for one early feature-complete candidate instead of
  distributing partial previews; bugs found after rc.1 are fixed in rc.2+ and
  restart the soak clock, so “rc” guarantees a whole candidate rather than a
  preview of an incomplete feature set.
- The #263/#358 boundary makes the scheduler and script facade a joint review
  unit: a standalone merge or closure of either is refused, even if their
  development branches are staged.
- Issue counts during a prerelease grow only for issues fixed in a published,
  verified release; the tracker remains an accurate statement of remaining
  published promises.

## Rejected alternatives

- **Tag a release and declare it done without npm/GitHub publication.** Rejected:
  tags alone are invisible to plugin consumers and package users; tag-only
  versions had already lost individual GitHub Releases and notes.
- **Use an alpha line or ad-hoc preview branches for 3.0.0 features.** Rejected:
  an incomplete preview invites migrations onto unstable interfaces; early
  work stays in branches/PR/CI until the first feature-complete rc.
- **Ship #357/#358/#359 in 2.16.0 or reopen a 2.x feature minor after 2.16.0.**
  Rejected: a breaking surface needs the 3.0.0 contract; 2.16.0 is the final
  planned 2.x minor and `latest` must remain stable while RCs go to `next`.
- **Close issues on merge to `main` or on tag creation.** Rejected: code can
  merge without shipping and a tag can exist before a successful publish;
  closure waits for a verified release.
- **Always cut rc.2 (or a later rc) regardless of changes.** Rejected: a
  ceremonial candidate with identical code provides no new evidence and
  confuses the soak record; a new rc is cut only when the candidate changes.
- **Let #263 and #358 land and be accepted independently.** Rejected by the
  shared boundary contract: the scheduler's only model-facing surface is the
  `tower_script` facade, and the facade cannot be complete without the
  scheduler's plan/scheduler methods and events.
- **Wait for a fixed calendar soak even when a release candidate is already
  proven clean.** Rejected: the 72-hour window is a minimum observation period
  tied to the candidate's publication, with concrete gate, smoke and
  migration conditions; there is no unconditional longer hold.
