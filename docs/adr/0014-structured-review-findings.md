# ADR 0014: Structured review findings

- Status: Accepted
- Date: 2026-12-13
- Deciders: Tower owner (accepted 2026-12-13); proposed by the lead from issue #282
- Ref: #282, #314, #221

## Context

A review verdict has two halves: the machine-readable pair the merge gate reads (`status`,
`mergeVerdict`) and a prose `findings` string that nothing consults. That was deliberate — findings
are for a human — but it means the next round cannot tell whether it closed the last one's items.
Reviewers who do write numbered findings (R233, R234) write them into the same string, and the tower
then restates them by hand in the next brief.

The store shows the size of the gap: 134 review rounds, 56 of them with non-"none" findings, 24
mentioning a P1 — all prose. `domain/gate.js:340-354` never reads `findings`; `review.js:85` says so
in a comment. #314 (2.9.15) refused array payloads because the store coerced them into a
comma-joined run-on string, which made the refusal correct for that storage and wrong as a design.

`notes` (#221) is the non-blocking channel and must stay separate: notes are advisory, findings are
the reviewer's required answer to the diff.

## Decision

`tower_review.findings` becomes an array of objects; the prose string is retired for new rounds.

```json
"findings": [
  { "id": "F7-2", "severity": "p1", "file": "tools/wait.js", "line": 146,
    "requirement": "a first not-initialized read is terminal",
    "status": "open", "note": null }
]
```

1. **Tower assigns ids.** The next review of mission `M` receives `F<M>-<n>`, monotonically increasing
   across the mission's rounds. A reviewer never invents an id; it copies one from the briefing or the
   projection. This removes collisions and makes omission detectable.
2. **Closure is explicit.** Every id still `open` from an earlier round must appear in the new review
   with a status. An omitted id is refused by id (`invalid-argument`, naming it) and no review is
   written. `status: "clean"` requires every finding to be `fixed` or `wontfix`; a non-clean verdict
   carries at least one `open` finding. `wontfix` requires a `note`.
3. **The merge gate names ids.** `tower_merge` refuses while any `p1` is `open` at the reviewed tip,
   naming the ids. `p2` keeps today's behaviour — a non-clean review already blocks through
   `not-clean`; the new blocker only makes the reason legible instead of "round 3 is p2".
4. **Legacy rounds stay prose.** The 56 existing strings are marked `findingsLegacy` when read,
   rendered as prose in projections, and never block. No synthetic ids are backfilled: inventing ids
   for text nobody can close would manufacture permanent debt.
5. **Projection.** `tower_inspect({ view: "findings", missionId })` returns one row per id: severity,
   file, line, round opened, round closed, status.
6. **The author cannot close its own finding.** The tower may refuse a merge; it may not mark a
   reviewer's finding `fixed`. Only a later review closes it. A reviewer marking `fixed` without
   evidence is visible in the projection; the lead's re-review is the control.

#314's refusal text is superseded in the same release: arrays of the old shape are refused with the
structured example, and the "must be a string" rule is retired.

**Addendum 2026-12-14 (#326).** The `tower_review` card now renders the structured
`review.findings` array it already receives: one compact row per finding
(`<id> [<severity>/<status>] <file>:<line> — <requirement>`, with localized severity/status
labels and a shortened note suffix when present), open findings warn-toned and `fixed`/`wontfix`
rows ordinary; legacy prose strings keep their existing first-line rendering (the `none`/empty
skip included), and malformed entries are skipped or use `?` placeholders. This is a client
rendering change only — the status of this ADR, the recorded payload shape and the advertised tool
surface are unchanged.

## Consequences

- A re-review's input grows by one line per open finding, and the tool description grows by the
  example. The advertised surface moves and `scripts/surface-baseline.json` takes a dated decision.
- Briefs must carry the open ids; the reviewer skill and both `tools.md` files must teach the shape.
- Legacy rounds remain readable forever; nothing migrates them into the new shape implicitly.
- A clean verdict now means "every finding closed", which is a stronger claim than the old
  `findings: "none"` and is exactly the claim the gate needs.
- Two failure modes stay possible and are accepted: a reviewer under-reporting severity, and a
  reviewer closing a finding without evidence. Neither is machine-checkable; both are visible.

## Rejected alternatives

- **Keep prose, add a second structured field.** Two channels for one verdict: reviewers would fill
  one and ignore the other, and the gate would still be blind.
- **Reviewer-supplied ids.** Free-form ids collide across rounds and cannot be referenced reliably;
  omission detection needs a namespace the tower controls.
- **Backfill the 56 legacy rounds.** Nothing can verify a backfilled `fixed`, so every synthetic id
  would be a finding in limbo.
- **Let `tower_merge` close findings.** It would let the author's side close the reviewer's item;
  the gate's job is to refuse, not to adjudicate.
