# ADR 0035: Frozen attempt inputs and a static input contract

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #429, #430

> Accepted by the Tower owner on 2027-01-02. Nothing in this record is implemented
> in Tower 3.0.0-rc.6 (base `1af65045`). The rc.6 plan-attempt snapshot covers
> plan node fields only; the input manifest, required-reading receipts, and the
> structured plan fields described here are not implemented.

## Context

In 3.0.0-rc.6 a worker's initial prompt is built from the live mission and
`missionContext` at spawn; the plan-attempt `inputSnapshot` covers only plan
node fields (title, kind, scope, tasks, context, references, reviewPolicy,
deps, priority, …). It does not include config, model, role protocol, briefing
text, manual instructions, prior review/finding text or resolved dependency
results. The rendered briefing is not stored; only its length is returned.
There is no first-class instructions/acceptance/verify/required-reading field,
and `.git/brief-*` does not exist. A reviewer cannot reproduce exactly what a
worker saw.

## Decision

- **Authority layers** (higher wins): 1) Host/platform safety, role protocol
  and invariants, gates and review rules; 2) the frozen owner-authorized plan
  revision; 3) repository conventions and domain docs (AGENTS.md, CONTRIBUTING,
  ADRs, GLOSSARY, docs/agents); 4) effective mechanical config (review mode,
  preset/model, budgets, gates); 5) notes and optional references; 6) chats and
  messages not recorded in the plan. Lower layers cannot override higher ones;
  conflicts fail closed and escalate. Only the owner or an authorized plan edit
  can change requirements; workers propose and reviewers judge.
- **Binding contract vs reading**: role protocol and the mission contract
  (tasks, scope, acceptance, design constraints, verification, reviewPolicy,
  repository AGENTS chain) are injected into every attempt's prompt with a
  version header (planRevision, attemptId, inputDigest). Large required-reading
  materials (ADR, GLOSSARY, docs) are listed with frozen content digests;
  workers must open them and record a reading receipt (path + digest/version),
  and missing receipts fail completion/preflight. Optional references are
  listed without a receipt requirement. The list is system-built, not left to
  agent memory; missing/unreadable required files fail closed at attempt
  creation.
- **Frozen input manifest**: every attempt (scheduler, manual, rework, reviewer,
  plan review) freezes, at creation/claim and before Host start, an immutable
  manifest: planRevision + plan snapshot; role contract version/digest;
  effective config snapshot; repository convention and required-reading
  digests; rendered briefing digest and rebuildable snapshot (bounded, no
  secrets); this attempt's manual instructions; digests of referenced history
  (reviews/findings/completion report/dependency results). Reviewers also get
  reviewedCommit, diff fingerprint and the reviewed worker attempt identity.
  Actual delivery evidence (message/event id, time) is recorded; where the Host
  cannot prove injection, it is marked unverified.
- **Rendering and binding**: the briefing is a deterministic render of the
  frozen snapshot/manifest; in-flight attempts never change; any revision
  creates a new plan revision and a new attempt with its own snapshot. Review
  binds `(planRevision, inputDigest, reviewedCommit)`; an old verdict never
  covers a new revision or HEAD. Visibility: tower reads all; a worker reads
  its own; a reviewer reads its own and the reviewed worker's frozen input
  manifest (requirements/required-reading/digests only — no transcript or
  operator-private fields).
- **Plan data carries the contract**: detailed design constraints, required
  reading and acceptance/verification requirements become first-class structured
  plan-revision fields (tasks/scope/context/references/reviewPolicy remain and
  may carry content). They are versioned, editable by authorized hotEdit, enter
  the snapshot, and are visible to reviewers. `.git/brief-*` has no authority;
  temporary files are at most optional references and must be imported into the
  plan to bind.
- **No live contract update**: tasks, scope, acceptance, design constraints,
  required reading, role protocol and config are not updated in a running
  attempt; there is no append-only contract channel or mixed
  append/restart mode. `agent.send`/inbox/steer remain non-binding
  communication: a running attempt's messages are recorded as supplementary
  input (message id, sender role, time, summary; visible to tower and reviewer)
  and conflicts with the contract are reported. Unread direct mail still blocks
  completion. Changing the contract requires a new plan revision → new attempt;
  the old attempt is stopped/replaced through recorded ownership operations
  first. Checkpoint/warm resume stays within the same attempt and does not
  apply new input.
- **Drift and revocation**: required-reading digests are frozen at attempt
  creation; a missing/unreadable/mismatched file fails creation or escalates.
  If a file changes while an attempt runs, the frozen digest wins; a frozen
  copy is used where available, otherwise the attempt stops and escalates.
  Revoking/changing a required reading requires a new revision/attempt.
- **Host gaps**: no new Host contract request is made by this decision; H1–H5
  from #425 stay on record. A future addendum mechanism would require reopening
  this snapshot model, plus delivery/consumption confirmation and durable
  background (H3/H4) and verifiable cache telemetry (H5).

## Consequences

- Inputs become reproducible and auditable; reviewers can check the same
  requirements and digests the worker had.
- The manifest adds bounded state (no secrets, no transcripts); briefing text
  is reconstructable rather than stored raw.
- Active-node content edits remain refused; changing requirements costs a new
  attempt.
- Live updates are not available; messages cannot change the contract.

## Rejected alternatives

- **Append-only Steer or a mixed append/restart channel** — old instructions
  stay in the transcript, Host can only append user-role text, and it cannot
  safely rewrite system prompt or tools; rejected.
- **Rebuild the whole session for each change** — discards work and does not
  give a versioned input record; rejected.
- **Free-text briefs or `.git/brief-*` as the contract** — not versioned,
  not bound to evidence; rejected.
- **Rely on agents remembering to read required files** — the list and
  receipts are system-built; rejected.
- **Show the reviewer the worker transcript or chain-of-thought** — privacy and
  independence; rejected.
- **Let messages change scope or acceptance** — owner authorization is
  required; rejected.
