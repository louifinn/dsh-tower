# ADR 0034: Unattended delivery: principals, ownership, and the root-agent boundary

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #465, #426, #437, #467

> Accepted by the Tower owner on 2027-01-02. Nothing in this record is implemented
> in Tower 3.0.0-rc.6 (base `1af65045`), except the ownership/fencing machinery
> from #437 and #444–#455. The six-principal authorization model, owner-origin
> gates, root restrictions, `integrator`, and `ownerEmergencyGrant` are not
> implemented.

## Context

Tower 3.0.0-rc.6 has only the `tower`, `worker`, `reviewer` and survey access
classes. The root/foreground agent is `state.towerAgentId`, and `tower_script`
exposes all 71 tower methods to it: spawn, takeover, merge, hotEdit, pause/resume,
interrupt, lock clear, teardown, and tower break-glass review submission. There
is no owner principal, no owner-origin gate, no `integrator`, and no
`ownerEmergencyGrant`. Git identity and the `gh` token are shared, and Tower
does not record root turns or tool use.

The #443 wave is the practical counterexample: the lead wrote post-merge fixes
and committed them to the delivery branch (#462), then spawned a bookkeeping-only
worker to obtain a completion record (#463). The mechanism did not prevent
either.

## Decision

- **Six principals**: `owner` (the human), `root` (foreground agent),
  `scheduler` (deterministic background automation), `integrator` (bounded
  semantic coordinator), `worker`, `reviewer`. Security and audit records bind
  the principal kind with the session/agent identity, mission/attempt, and any
  applicable grant or decision reference.
- **Root boundary**: in the normal path root only clarifies intent, obtains
  owner authorization, defines/adjusts the plan DAG, acceptance, priorities and
  budgets, routes work, makes ordinary exception decisions within delegated
  policy, reports to the owner, writes GitHub decision records, and does
  bounded read-only fact checks. Multi-file investigation, running tests,
  diagnosing failures and other long-lived work is dispatched to a worker.
  Execution-class actions (spawn/wake/takeover/merge/hotEdit content/complete/
  approve/lock clear/force teardown) are refused to root.
- **Authorship**: any change entering a version-controlled delivery branch is
  attributed to the real author of a mission attempt — product code, tests,
  harness, docs/ADR, manifest and CI config alike. Post-merge fixes need a new
  linked repair mission. Bookkeeping-only completion is eliminated; whoever
  performs the implementation completes it.
- **Scheduler and integrator**: the deterministic scheduler performs mechanical
  transitions inside approved policy. Semantic judgment (failure attribution,
  repair scope, splitting a repair mission, escalation) is performed by a
  bounded, event-scoped, replayable `integrator` attempt with a task, budget
  and expiry. `integrator` may investigate via read-only workers and dispatch
  replacement/repair workers within the approved scope and budget; it may not
  edit implementation files, expand acceptance, change the version, grant
  itself authority, waive a gate, make an owner-only approval, or answer a
  human decision gate.
- **Owner-only gates**: owner authorization, acceptance, waivers, version and
  release decisions, branch-protection changes and emergency grants require an
  approval originating from the owner. Root cannot satisfy such a gate on the
  owner's behalf or record it as if the owner had approved.
- **Owner emergency grant**: the owner may explicitly authorize root to
  implement one incident, binding a mission, change scope and expiry. The grant
  is owner-origin, recorded, revocable, ends at handoff/completion or expiry,
  and marks the work with `ownerEmergencyGrant` provenance. It does not count
  as unattended success and does not waive independent review, tests or any
  existing gate; root cannot approve its own change.
- **Ownership and handoff** (#437/#444–#455): the scheduler owns plan nodes by
  default; each attempt has a durable owner/source and handoff history;
  explicit takeover transfers only the affected node; unknown liveness retains
  ownership and never causes a duplicate spawn; fence precedes cancel; first
  terminal write wins; manual failure requires an explicit return-for-retry or
  release-without-retry choice; completion returns control automatically.
- **Independent review**: reviewer and author remain separate. Every new HEAD
  needs review against that tip; no small-change exemption. History is not
  rewritten; PR #458's unreviewed final increments need independent review or a
  scoped owner waiver before merge (#462).

## Consequences

- Root loses routine low-level admin ability; authorization tables, state
  records and the facade ACL must carry the six principals and owner-origin
  provenance.
- A Host tool allow-list and role credential isolation are needed to block
  root shell misuse; until then enforcement relies on the Tower state machine
  and the CI/repo gates (ADR 0040).
- The ownership model already shipped in 3.0.0-rc.6; this record extends it
  with authorization and root boundaries.
- Emergency work remains possible but is explicit, scoped, expiring and
  visible as root work.

## Rejected alternatives

- **Allow root small changes without an owner grant** — no small-change
  exemption; the #443 wave shows the drift it invites.
- **Use a bookkeeping-only worker to record completion** — fabricates
  `completionReport.by`; eliminated.
- **Let root self-approve or record owner decisions** — defeats the owner-only
  gate; owner-origin is required.
- **Make `integrator` a second root agent** — it may not implement or expand
  scope; semantic routing is bounded and event-scoped.
- **Rewrite already-merged history** — the policy applies to new work and to
  remaining unreviewed increments, not to rewriting the past.
- **Treat unknown liveness as death and respawn** — duplicates live attempts;
  ownership is retained and attention is raised instead.
