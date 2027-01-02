# ADR 0039: Measuring foreground non-decision occupancy and autonomy

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #428

> Accepted by the Tower owner on 2027-01-02. Nothing in this record is
> implemented in Tower 3.0.0-rc.6 (base `1af65045`): Tower records no root
> turns, reads no Host usage, has no metrics command, and the rc.4 numbers are
> not recomputable.

## Context

Tower state records child `turns` and `attempts` (both bounded), scheduler
records, reviews and mission timestamps, but not root/foreground turns or user
messages. Host session logs contain `turn/start`/`turn/end`, `time` per event,
`user/message.source.kind` and `assistant/message.usage`; Tower does not read
them. There is no metrics script or command. The rc.4 wave figures (21.49 h,
20.05 h, 17.65 h) exist only as summaries in #424/#423; raw state and Host
sessions are not retained. #423 (unclosed wake turns) and #461 (reviewer turns
recorded as died) remain open.

## Decision

- **Primary metric FNDOT** (foreground non-decision occupied time) = total
  duration of active root-session turns that are not decision or report. Only
  `turn/start`→`turn/end` counts. Root idle, shared process time, owner thinking
  and 2FA, and reading a report do not count.
- **Excluded and separately recorded**: owner-initiated turns that only produce
  decision/plan/approval output with no write side effect; necessary exception
  decision turns; final report turns; the in-turn interval waiting for an owner
  answer (owner decision latency). All other root turns count, including
  wake/status checks, routing, polling, CI watching, manual dispatch/rescue,
  bookkeeping and implementation. Any root turn with implementation/write side
  effects counts in FNDOT and is recorded separately as root overreach, except
  `ownerEmergencyGrant`.
- **Classification** is automatic and recomputable: Host
  `user/message.source.kind` plus Tower records (owner decision/exception/report
  output, implementation or state writes); no subjective content scoring. A
  mixed turn that cannot be sliced is counted whole (the owner-wait interval
  may be subtracted).
- **Unit**: primary metric aggregates by delivery wave (owner authorization /
  plan acceptance → merge + release preparation complete and final report
  sent, or explicit termination), with mission/turn breakdown. Owner decision
  latency and human pause are reported separately; full wall-clock and segments
  are reported too.
- **Secondary metrics**: wall-clock and segments; background active coverage =
  union of worker/reviewer/attempt active intervals ÷ wave wall-clock; average
  concurrency = sum of active attempt time ÷ wave wall-clock; scheduler-origin
  attempt ratio (from rc.6 `plan.attemptLog` owner/source, manual separate);
  human execution interventions by kind (set active, clear blocker, pause/
  resume, hotEdit, interrupt, direct spawn/wake, manual merge/teardown), separate
  from owner decisions; rework rounds/attempts; cost by role/model from Host
  usage (missing = unmeasured, never 0); cache hit rate = cacheRead ÷
  (input+cacheRead+cacheWrite); request count from step/assistant events.
- **Sources**: Host session logs are authoritative for root turn boundaries,
  trigger source and usage; Tower state is authoritative for waves, missions,
  attempts, reviews, scheduling and human changes; join by root sessionId and
  wave window.
- **New observations** (implementation requirements, not implemented here):
  root-session↔wave association; decision/exception/report records; owner-wait
  intervals; turn auto-classification; human intervention kinds; persistent,
  untruncated wave metrics (not limited by the 500-turn/200-event caps); a
  read-only metrics report command that recomputes the table. Host-side: a
  read-only per-session turn + usage export (or equivalent supported read); no
  change to Host semantics; missing fields stay gaps.
- **Unknowns**: unclosed/unknown turns (#423, #461) are marked unknown/lower
  bound and never backfilled; fix them before using the metric for acceptance.
- **Baseline**: the rc.4 figures remain a historical summary, not a baseline.
  After measurement lands, collect one complete, recomputable wave as B1; if
  the original rc.4 state + Host sessions are retrieved, recompute B0 with the
  same script. Comparisons require the same script, definition and wave shape.
- **Acceptance**: at least 2 consecutive real waves under the new mechanism plus
  fault injection (non-clean review, worker death, reviewer death, CI flake,
  restart) with FNDOT=0 (only decision/exception/report turns); zero human
  execution interventions on the clean path; no root write outside
  `ownerEmergencyGrant`; every state transition initiated by scheduler/
  integrator and recorded; no unreviewed HEAD and no gate bypass; background
  continues while root is idle or after restart; metrics recomputable. Secondary
  metrics are recorded without wall-clock thresholds. Any failure fails the
  trial: fall back to the human-gated path, open a defect, and do not "fix it
  by hand this once".

## Consequences

- FNDOT is the single primary measure; everything else is diagnostic.
- A Host usage/turn export and new durable records are prerequisites (G2).
- The rc.4 numbers cannot be used to claim improvement.

## Rejected alternatives

- **Count process liveness or idle time** — root can be idle while background
  works; only active turns count.
- **Score turns by subjective content** — automatic, recomputable
  classification is required.
- **Use the rc.4 hours as a baseline** — not recomputable.
- **Static wall-clock percentage thresholds** — no fixed threshold; failure of
  the invariants is the gate.
