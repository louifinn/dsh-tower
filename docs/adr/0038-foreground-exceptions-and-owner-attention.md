# ADR 0038: Foreground exceptions, attention, and owner presentation

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #432, #474

> Accepted by the Tower owner on 2027-01-02. Nothing in this record is
> implemented in Tower 3.0.0-rc.6 (base `1af65045`): attention exists only as
> `needsHuman`/holds/events for the model, inbox is read by root, and there is
> no exception record, digest, badge or non-waking notification.

## Context

In 3.0.0-rc.6 `scheduler.needsHuman` (cap 50), holds (200), events (200) and
`state.messages` (unbounded) are readable only by the model; the owner sees them
only if root calls `inbox.list`. Synchronous `userQuestions` gates hold the
foreground section and stop scheduler ticks while waiting; the plan-review
dialog is detached but requires a live owner session. Neither DSH Web nor DSH
Go has an inbox/exception view, badge or notification; the DSH Go slots expose a
read-only panel and a `drawer.sessionBadge`, not a notification API.

## Decision

- **Owner-only decisions**: initial authorization (goal, acceptance, scope,
  risk boundary, budget, unattended delivery grant) and changes to those
  boundaries; owner gates and exceptions (`npm publish`/2FA, branch protection,
  external credentials, final acceptance, waivers, `ownerEmergencyGrant`);
  security/legal/irreversible/data-loss exceptions; pure human preference.
- **Root-decidable**: ordinary exceptions inside an owner-approved policy
  (choosing a repair/scheduling path inside approved options/budget/scope,
  priority, pausing/resuming nodes, when to escalate), recorded with
  principal=root and its basis. Root may not implement, expand scope or
  acceptance, self-approve owner-only gates, or record itself as owner
  authorization.
- **Automatic background**: bounded auto-rework, clean+merge under a grant,
  cleanup/reconciliation, ordinary status notices.
- **Urgency and blocking**: immediate (security/credentials/irreversible or
  destructive, an owner gate blocking all safe progress, owner-requested) tries
  to wake a live root; ordinary blocks only the affected mission/chain and its
  downstream while independent nodes continue; low/FYI enters the digest/inbox
  without waking. Blocking scope is the minimum necessary (node → mission →
  chain → whole wave only for wave-level authorization/security/release). A plan
  revision gate blocks only that revision. Non-urgent exceptions of the same
  kind are merged into one digest; each decision is still recorded and
  authorized individually. No polling.
- **Exception record**: every exception is one durable record (id, type, scope,
  urgency, options, #427 escalation package, requester, status
  open/answered/cancelled), deduplicated by key, never auto-expired or
  auto-approved. Delivery = durable record + one inbox notice + at most one
  best-effort wake. Unconfirmed delivery is marked unverified; no retry and no
  cold wake.
- **Response**: bound to the record id and principal; only an owner-origin
  channel (userQuestions/`human.answer`/owner action) satisfies an owner-only
  gate; root cannot record or approve on the owner's behalf. The answer writes
  authoritative state; only the affected node/subtree resumes from the current
  state via scheduler/integrator, not from chat memory. Acceptance/scope changes
  go to a new plan revision/attempt; attempt-limit changes follow #471.
- **Asynchronous owner questions**: owner-decision questions must not occupy
  the foreground section; they are detached and non-blocking, with automatic
  writes and independent work continuing while waiting. The detached plan
  review is the template. Owner-only actions (publish/2FA, etc.) are prepared
  to an executable state and handed back to the owner.
- **Coexistence and authority**: only owner-origin messages/approvals are
  authorization; `tower-events`/`tower-jobs` notices and system prompts are
  information, not instructions. Root cannot fabricate owner decisions; owner
  turns complete first and background notices queue until the owner turn ends
  (no steer/interrupt of a human turn). Background-triggered root turns count
  in FNDOT (ADR 0039). An exception record carries its system source and id;
  root answers through a recorded action.
- **Foreground idle**: a registered live root with no active turn (and no
  in-progress owner wait). The owner may leave; workers, reviewers and the
  scheduler continue. Idle is not cold and not process exit. Owner waiting is
  reported separately as decision latency. A cold/absent root keeps durable
  notices but gets no wake and the scheduler does not tick — a Host limitation
  this contract does not promise to overcome; acceptance uses a live idle root.
- **Presentation**: the durable exception record is the single source of truth;
  every view is a projection showing the same id/state/options, and answers
  write the same owner-origin record. Default entry points: a pending/exceptions
  view in the DSH Web Tower section and the DSH Go Tower panel (list, detail,
  answer button); offline, a state-dir `exceptions.md`/digest. Session
  inbox/root summaries remain but are not the default.
- **Content and frequency**: each item shows id, type, scope, urgency, status,
  opened/age, blocking scope, options, escalation package, impact, requester,
  last update; full package expandable. Group by urgency → wave → mission;
  sort by urgency then opened time; resolved/cancelled collapsed by default.
  Urgent items notify immediately; others are pulled when the owner next opens
  the panel/session, plus one non-blocking digest at natural boundaries (wave
  completion, release handoff). No timed periodic digest. Open items are never
  evicted by a cap; resolved/cancelled items are archived with the wave.
- **Non-waking surfaces and Host contract**: no OS push/email dependency. In-app
  non-waking surfaces first: Web Tower section, Go panel/`drawer.sessionBadge`/
  overview count — no model turn, no live root needed. True push (when the app
  is closed) needs a new Host/App contract: an owner-attention channel
  independent of model turns, delivering durable record ids with read/ack,
  decoupled from root liveness (G3, separate from #425 H2/H4). Answering in a
  panel needs an owner-origin write path without a model turn (G4), aligned
  with #473's Go write controls.
- **Urgent reminders**: only the "immediate" class; dedupe by exception id, one
  notification per state change, no periodic re-notification; quiet hours,
  read/ack and cancellation settings are owner-only (profile-level owner
  preference); default no quiet hours. Cross-device: exception and read/ack
  state live only in Tower state; one answer updates all views.
- Does not change the #432 record/answer protocol; no auto-approval; panel/digest
  reads are not root turns and do not count as FNDOT; no model polling.

## Consequences

- Owner sees exceptions without a root turn; the root's inbox is no longer the
  only path.
- Web/Go views and an owner-origin answer path are needed (P2, with G3/G4/G7).
- A live root is still required for a wake; cold root remains a Host gap.

## Rejected alternatives

- **Synchronous `userQuestions` waiting for the owner** — holds the foreground
  section and stops scheduler writes.
- **Assume a non-waking notification UI exists** — it does not; the in-app
  projection is the first step and a Host contract is a separate gap.
- **Let root answer or record owner decisions** — defeats owner-origin.
- **Auto-expire or auto-approve exceptions** — decisions must be made, not
  assumed.
- **Timed periodic digests** — noise; pull plus natural-boundary digest.
- **Per-device ack state** — one authoritative state in Tower.
