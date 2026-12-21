# ADR 0025: Automatic events replace wait surfaces

- Status: Accepted
- Date: 2026-12-20
- Deciders: Tower owner (accepted 2026-12-20 after grilling; design close-out on #357)
- Ref: #357, #272, #358, #359, #263, #278

## Context

By 2.15.0 Tower exposes synchronous orchestration tools, bounded polling through
`tower_wait`, opt-in background jobs from 2.13.0 (#259/#260/#262/#272), and a
durable job notice plus one best-effort owner wake. Yet a caller that wants to
observe a reviewer verdict, a dying worker, a settlement or a mission transition
must still keep its own turn open or poll state. The #357 discussion asked how
to remove that non-essential blocking throughout Tower; its exploratory
`watches` registry and subscription-shaped proposals were superseded by the
owner's design close-out after grilling with #358 and #359.

3.0.0 replaces the model-facing tool list with `tower_script` (ADR 0026) and
lets an external scheduler own model-facing advancement (ADR 0018). Both need
one unambiguous waiting model: no faces that sleep or poll, and one automatic
event stream that wakes the right owner after durable state has changed.

## Decision

### No wait surfaces

- Remove `tower_wait`. Remove `tower_inbox.minWaitMs` and
  `agent.spawn.wait`. Spawn returns after recording the activation; its later
  completion is delivered through automatic events.
- Scripts cannot sleep, poll or wait: neither the model-facing facade nor its
  bindings expose a wait/sleep/subscription primitive.
- There is no watch registry, no `watches` or `watchSeq` state, no subscription
  API, and no general any-change event. The exploratory watch proposal in the
  #357 issue body is not adopted.

### Automatic events: a finite system-owned catalog

Only these system events are emitted automatically:

1. job settlement;
2. subagent settlement;
3. review verdict;
4. mission key transitions — only `completed`, `merged`, `blocked` and
   `abandoned`; `paused`, planned-to-active, notes, tasks and scope changes do
   not emit automatic events;
5. agent inactive/died;
6. human answers.

M327 (#266, ADR 0020) amends this finite catalog with one explicit source,
`forge`, and four typed PR lifecycle facts: `tower.mission.pr-opened`,
`tower.mission.pr-merged`, `tower.mission.pr-stale` and
`tower.mission.pr-closed`. They are addressed to the tower by relationship, use
PR identity (or the accepted/landed SHA pair for stale) as their dedupe key,
commit one durable notice in the same state write and use the same single
best-effort wake path. Reads, refreshes that change nothing, provider failures
and ordinary landing-mode edits emit none; there is no general PR/any-change
stream. Scheduler/plan-review sources (`plan.review.verdict`,
`scheduler.attention`) were added by M326 under ADR 0018/0021.

Recipients are derived from relationships rather than subscriptions:

- a job settles for its submitting owner;
- a subagent settles for its parent;
- a review verdict goes to the mission's tower/owner;
- a mission or agent state event goes to the relevant tower/worker;
- a human answer goes to the questioner.

Each event is one durable inbox notice plus one best-effort wake attempt. The
wake uses the live agents registry: idle owners are woken with a next-turn
message (`followup`); busy owners receive the notice through `steer` (not a new
turn); an absent or cold session keeps the durable unread notice only and is
never resumed automatically. There is no retry loop for wake attempts. The
delivery is at-least-once at the notice level and each settlement is recorded
once.

### Inbox acknowledgement

`inbox.list` is a pure read. `inbox.ack` explicitly acknowledges messages.
Unacknowledged messages still block completion. These are methods on the
`tower_script` facade (ADR 0026).

### Async and job contract

- Only the four methods that already own the durable job layer —
  `verify.run`, `test.run`, `mission.complete` and `mission.merge` — are async
  by default in `tower_script`. `async: false` returns the synchronous result.
  Every other method is a synchronous fast path by default; converting another
  method to async requires a #272 optimization dossier, an independent
  adversarial verdict, and its own accepted ADR.
- A default-async method returns the accepted handle
  `{ ok: true, detached: true, fields: { jobId } }`. The caller reads details
  through `job.get`; completion arrives through automatic events and notices.
- Boundary: parameter, schema, unknown-method and method-ACL errors throw before
  acceptance (whole-script protocol); business/gate refusals return `ok: false`
  and create no job (on the `async: false` path as well). After acceptance,
  failures are recorded on the job and delivered through its event/notice
  rather than thrown into a script that has already returned.
- `job.list` returns bounded summaries with optional `status`, `kind` and
  `missionId` filters and `limit`/`offset` pagination (default 20, maximum 100,
  with total and next offset). `job.get` returns the complete bounded record
  including result, error and attempts. Reads are restricted to the tower or
  the job owner. Settlement preserves the existing one-notice and one
  best-effort wake rule.

### Human-confirmed synchronous exceptions

Some human gates remain explicit synchronous exceptions:
`mission.accept`, `rule.set`, `repo.init` when `autoGitInit` requires the #275
authorization, and the direct `tower_mode` takeover. There is no generic
pending/resume API in the Host; adding another non-blocking human gate needs a
separate design and state machine. Missing approval channel/answerer or a policy
that refuses approval returns `approval-unavailable`; there is no automatic
acceptance. These exceptions do not reintroduce polling or wait APIs.

### Cross references and migrations

- `tower_wait` is removed and cannot be used by #263's scheduler or any
  wait-based scheduling path. `tower_inspect` view spellings are replaced by
  `resource.verb` methods (ADR 0026).
- Job read access, script defaults and `tower_wait` removal are breaking 3.0.0
  surface changes. No implementation starts before the accepted 3.0.0 ADR set
  is complete and #278 is updated (ADR 0024).

## Consequences

- A caller releases its turn after submitting long work; a later durable
  settlement or state event wakes the right live owner once, with the notice
  already in the inbox. No caller-owned polling loop is needed.
- A cold/disposed owner receives an unread notice on its next turn instead of
  an automatic resume.
- Wake delivery is best-effort and drained by the owner; it is not a delivery
  guarantee. The notice itself is durable with the state write.
- Mission pause, planned-to-active transitions and ordinary edits are observed
  through normal reads, deliberately not through automatic events. This keeps
  the event catalog finite and prevents self-sustaining wake loops.
- Tests must prove the absence of wait surfaces, the closed event catalog, the
  relationship routing, one notice per event, one wake attempt, and that busy
  owners receive `steer` without a second concurrent turn. Script-facing tests
  run through `tower_script` once ADR 0026 is implemented.

## Rejected alternatives

- **Keep `tower_wait` and add `watches`.** Rejected: passive waits would gain
  their own state machine, retention, cancellation surface and subscription
  API; they would duplicate notices and scheduling and still leave callers on
  the wrong side of a turn boundary.
- **Subscription/any-change streams.** Rejected: unbounded event surfaces
  invite polling loops, noise and loops between scripting agents. The finite
  catalog plus relationship routing covers supervision needs.
- **Async by default for every method.** Rejected: only methods with measured
  long sync paths may default async; the #272 gate exists to prove that first.
- **Wake retries or cold-session resume.** Rejected: a notice is durable and
  readable later; automatic resume of cold sessions spends resources without
  the owner present and risks repeated wake storms.
- **Generic pending human gates.** Rejected: the Host has no generic resume
  primitive; inventing one inside Tower would create a second hidden state
  machine. Keep the four explicit gates synchronous and fail with
  `approval-unavailable` when the approval cannot be collected.