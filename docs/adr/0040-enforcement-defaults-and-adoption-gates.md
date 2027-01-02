# ADR 0040: Enforcement, defaults, and adoption gates

- Date: 2027-01-02
- Status: Accepted
- Deciders: Tower owner (accepted 2027-01-02); drafted from wayfinder #424
- Refs: #424, #467

> Accepted by the Tower owner on 2027-01-02. Nothing in this record is
> implemented in Tower 3.0.0-rc.6 (base `1af65045`): root can call every tower
> method and turn mode off; `autoMerge` defaults to false; there is no dogfood
> harness, invariant CI, kill switch or release-intent automation; the
> `/implement-spec` skill ends at a PR; cold root does not resume.

## Context

Tower's philosophy (root only authorizes/routes/reports; the background
delivers) is currently carried by prompts and convention. In rc.6 the root is
`towerAgentId` with all 71 facade methods, including spawn, takeover, merge,
hotEdit, pause/resume, lock clear, teardown and tower break-glass review. Host
session logs are not read by Tower, git identity and the `gh` token are shared,
Tower state is untracked, and branch protection has no Tower review check.
Nothing mechanically prevents root from implementing or merging.

## Decision

- **Four enforcement layers** (the first two are the hard mechanism; prompts
  are education):
  1. **Tower state/actor refusal**: the six principals of ADR 0034; owner-origin
     gates; root execution-class actions refused; scheduler the only normal
     driver; integrator bounded; reviewer never reviews its own work (tower
     break-glass self-review removed or owner-authorized only); completion only
     by the attempt that did the work; bookkeeping-only workers refused.
  2. **Capability removal (Host)**: root session tools restricted via Host
     `tools.restrict`/`guard` to remove shell/file-write/edit/apply_patch; the
     owner sets `mode.allowAgentControl:false` so the model cannot turn mode
     off; root holds no merge/push/publish credential. Host has the tool
     restriction primitives (Tower already uses them for its presets), but
     per-agent credential isolation is not documented — the minimal Host
     contract is root-session tool allow-list + role credential isolation +
     readable root tool/turn attribution (G1). Until then, shell misuse cannot
     be claimed to be blocked.
  3. **Repository/CI hard gates**: main requires a Tower review status bound to
     the PR head (G5), protection rules, merges only through the Tower gate; no
     unreviewed HEAD, no direct push, no force/admin bypass (except explicit
     owner actions); unreviewed branches never auto-merge.
  4. **Detection (defence in depth, not the main line)**: root violation
     records, FNDOT, unreviewed-HEAD/landing audit, doctor/CI reconciliation;
     git author and shared tokens are not reliable proof.
- **Defaults**: enforcement is always on; there is no "optional autonomy
  mode"; `scheduler.enabled` stays true; within an owner delivery grant,
  auto-rework/recovery (within #427), auto-merge (clean + green + CI wait +
  repair), and safe cleanup are on; release preparation is on only under an
  explicit release intent; the owner may explicitly tighten/disable via a
  per-repo kill switch; root cannot change it.
- **Entry point**: `/implement-spec` in this repository becomes enqueue-and-
  return: validate owner authorization + delivery grant (+ release intent),
  create the durable plan/wave, return immediately. Root does not implement,
  spawn workers or act as merger at the entry point; scheduler/integrator do
  the work. The skill is external, so the repository needs its own enqueue
  instruction/skill or a workflow-doc change.
- **Root turn end and restart**: the end of a root turn is not task
  cancellation; while the root is live-idle the scheduler continues. A cold or
  absent root does not tick or resume and in-process jobs become unknown after
  restart. To promise "resume from authoritative state after restart", Host
  durable background/cold-root wake (#425 H2/H3/H4) is a P1 prerequisite.
  Until then only live-idle and resume-after-reopening-the-session are
  promised; this is not presented as unattended restart recovery.
- **Verifiable acceptance**: a real dogfood/integration trial — after the wave
  is accepted the root goes idle immediately; inject a non-clean finding,
  worker death, reviewer death, CI flake and process restart; assert root zero
  file writes/zero polling (FNDOT=0, only decision/exception/report turns), zero
  unreviewed HEAD, zero bookkeeping workers, zero self-review/self-approval,
  every rework/replacement/new review/repair is a new attempt, independent
  nodes continue, owner gates stop correctly, merge/push/release preparation
  reaches the stop point. The test must be red on the old code; an independent
  reviewer + CI + owner accept it; root does not self-certify.
- **Minimal first checks**: ACL/principal negative tests (root execution
  methods refused); root tool-surface test (no shell/write/merge credential);
  unreviewed-HEAD refusal and the required Tower review check; completion
  author binding; delivery-grant/owner-origin validation; the dogfood scenario;
  doctor rows for root violations/unreviewed HEAD/missing grants/ownership
  discrepancies; CI runs these invariants; the #428 metrics script reports
  FNDOT and violation counts.
- **Violations**: refusal (root execution actions, owner gates without
  owner-origin, merge without a grant, unreviewed HEAD, self-review/approval);
  gate/CI failure (unreviewed HEAD is not deliverable; landed unreviewed/root
  commits are flagged, pause landing for the affected wave, quarantined, owner
  decides; root does not fix); record+escalate (polling/busy-wait counts in
  FNDOT and escalates; bookkeeping-only completion refused; manual advances
  bypassing the scheduler recorded/refused; a serious violation — root code,
  unreviewed merge, self-approval — automatically pauses automation for that
  repo until the owner repairs and the trial passes again). Root misuse of
  owner credentials is a security incident (isolate/rotate/audit), not an
  ordinary break-glass.
- **Owner emergency grant**: as ADR 0034; it never turns off global enforcement.
- **Release/rollback**: enforcement is not controlled by an "autonomy mode"
  switch; automation is driven by the wave's delivery grant; rollout is
  per-repo (owner kill switch); the pilot enables only grant-bearing waves,
  and after acceptance this repo defaults to grant-driven while the owner may
  still opt out in a grant. Rollback triggers (serious invariant violation,
  dogfood failure, non-recomputable metrics, owner request) automatically
  pause automation for that repo (human-gated path; enforcement remains); the
  owner repairs and the trial must pass again; no automatic re-enable.
  Release preparation also stops on an intent/verification failure.
- **Cadence**: Phase 0 (before the next wave): fix the trial-relevant
  #459–#464 items and #469 (plus #473 on the Go path), implement the P1
  enforcement mechanisms with red-then-green tests; no "manual rescue" wave.
  Phase 1: real dogfood/pilot wave with a grant and fault injection, observe
  only; enforcement is on, other waves stay on the existing gate. Phase 2:
  two consecutive real waves + dogfood pass (FNDOT=0, no violations, no
  unreviewed HEAD, restart per Host contract) → this repo defaults to
  grant-driven; governance continues via the kill switch and #428 metrics.
  P1 list: principals/owner-origin, root tool/credential boundary, delivery
  grant, auto-rework/recovery, autoMerge + CI wait + unreviewed review check,
  repair mission, exception record/digest, FNDOT/violation metrics, #459–#464/
  #469 fixes, dogfood CI. P2: #474 summary presentation, full release
  preparation automation, Host cold restart. No "optional autonomy" layer
  that only an agent remembering to call it enables.

## Consequences

- Root's tool surface and mode control must change at the Host level (G1);
  until then the state machine and CI gates are the enforceable part.
- The pilot and dogfood gate are mandatory before default automation.
- The kill switch disables automation, never enforcement.

## Rejected alternatives

- **Optional autonomy mode or agent-remembered opt-in** — the philosophy would
  remain a slogan.
- **Rely on prompts or git-author detection** — shared identity and tokens make
  it unreliable; not the main line.
- **Use a global switch to turn enforcement off** — enforcement is always on;
  only automation is switchable.
- **Let manual rescue substitute for the mechanism** — the trial fails and the
  repo falls back to the human-gated path instead.
