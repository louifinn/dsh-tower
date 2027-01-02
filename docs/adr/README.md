# Architecture decision records

An ADR is a dated record of a decision that is already load-bearing. It is not a
proposal: the status says whether the decision is accepted, and the rejected
alternatives exist so a future reader can see what was actually weighed.

The engineering principles that these records serve are in
[PRINCIPLES.md](../../PRINCIPLES.md). `npm run docs:check:philosophy` requires at
least three numbered ADRs, each with Context, Decision, Consequences, Rejected
alternatives, Date and Status.

| ADR | Decision | Date |
|---|---|---|
| [0001](0001-ports-adapters-as-data.md) | Ports and adapters are data, not a dependency-injection container | 2026-10-23 |
| [0002](0002-single-state-json.md) | One `state.json` is the mission persistence contract | 2026-10-23 |
| [0003](0003-allow-agent-control-default-true.md) | `allowAgentControl` defaults to `true` | 2026-10-23 |
| [0004](0004-surface-budget.md) | The concept surface is frozen by a committed baseline | 2026-10-23 |
| [0005](0005-component-surface.md) | Mandatory host plus individually toggleable optional component rows | 2026-10-23 |
| [0006](0006-mission-shapes.md) | Build and survey are separate mission shapes | 2026-11-10 |
| [0007](0007-bounded-activity-log-rotation.md) | The activity log is bounded by adapter-owned segment rotation | 2026-11-12 |
| [0008](0008-process-local-advisory-budgets.md) | Spawn backoff and send rate limits are process-local advisory budgets | 2026-11-12 |
| [0009](0009-role-phase-exposure.md) | Tool exposure is a role × phase gate on step-time conditions | 2026-11-12 |
| [0010](0010-tower-ralph-mutual-exclusion.md) | Tower and a Ralph loop are mutually exclusive per repository | 2026-11-12 |
| [0011](0011-client-budget-covers-logic-not-locale-data.md) | The client size ratchet covers logic; the locale catalogue gets data guards | 2026-11-18 |
| [0012](0012-bounded-wait-tool.md) | A bounded blocking wait is its own tool | 2026-11-21 |
| [0013](0013-durable-jobs-and-wakeups.md) | Durable jobs and wakeups for long-running tools | 2026-12-11 |
| [0014](0014-structured-review-findings.md) | Review findings carry ids, and closure is explicit | 2026-12-13 |
| [0015](0015-child-inbox-note.md) | A child's inbox note rides on its next tool result | 2026-12-13 |
| [0016](0016-scoped-tool-exposure.md) | On a registry host, exposure is a per-agent scope mask | 2026-12-14 |
| [0017](0017-latency-slos-and-perf-gate.md) | Latency SLOs, a fixture-matrix benchmark and a dual performance gate | 2026-12-16 |
| [0018](0018-autonomous-mission-dag-scheduler.md) | An autonomous mission-DAG scheduler with live hot editing | 2026-12-16 |
| [0019](0019-spawn-context-inheritance-and-checkpoints.md) | Spawn context inheritance and Tower-assigned checkpoints | 2026-12-16 |
| [0020](0020-tower-owned-forge-and-pr-landing.md) | A Tower-owned forge port and a first-class PR landing mode | 2026-12-16 |
| [0021](0021-plan-auto-review.md) | An adversarial plan auto-review with a human revise loop | 2026-12-16 |
| [0022](0022-tower-section-in-the-native-session-panel.md) | A Tower section inside the native session-panel card | 2026-12-16 |
| [0023](0023-dsh-go-native-read-only-adaptation.md) | Read-only native adaptation for DSH Go | 2026-12-19 |
| [0024](0024-release-channels-and-issue-delivery.md) | Stable sets, feature-complete release candidates, and issue-bearing releases | 2026-12-20 |
| [0025](0025-automatic-events-replace-wait-surfaces.md) | Automatic events replace wait surfaces | 2026-12-20 |
| [0026](0026-tower-script-facade.md) | `tower_script` replaces the model-facing Tower tool list | 2026-12-20 |
| [0027](0027-model-pool-and-routing.md) | A profile-owned model pool with per-role defaults and per-spawn overrides | 2026-12-20 |
| [0028](0028-cwd-only-workspace-identity.md) | Tower workspace identity is the canonical session cwd, with a recorded child common-dir exception | 2026-12-20 |
| [0029](0029-human-authorized-auto-git-init.md) | `autoGitInit` requires an explicit human `userQuestions` approval, a pending marker, and folds the record into optional `state.authorization` | 2026-12-21 |
| [0030](0030-dsh-go-native-controls-and-settings.md) | Accepted: stage DSH Go native write controls, starting with human-path mode enter/leave and a dedicated Host-settings panel | 2026-12-25 |
| [0031](0031-hot-edit-revisions-and-attempt-snapshots.md) | Accepted: hot edits create future plan revisions; attempts consume frozen snapshots and evidence stays bound to the executed input | 2026-12-28 |
| [0032](0032-execution-ownership-and-handoff.md) | Accepted: durable attempt ownership with scheduler default, explicit manual takeover, and explicit return to scheduler | 2026-12-28 |
| [0033](0033-durable-attempt-history-and-recovery.md) | Accepted: one durable authority for attempt history, fail-closed recovery, and role-separated audit visibility | 2026-12-28 |
| [0034](0034-principals-ownership-and-root-boundary.md) | Accepted: six principals, owner-origin gates, and the root-agent boundary | 2027-01-02 |
| [0035](0035-frozen-attempt-inputs-and-input-contract.md) | Accepted: frozen attempt input manifests and a static input contract | 2027-01-02 |
| [0036](0036-bounded-auto-rework-auto-merge-and-release-preparation.md) | Accepted: bounded auto-rework, auto-merge, and release preparation | 2027-01-02 |
| [0037](0037-safe-parallelism-and-landing-protocol.md) | Accepted: safe parallelism and the per-mission landing protocol | 2027-01-02 |
| [0038](0038-foreground-exceptions-and-owner-attention.md) | Accepted: foreground exceptions, owner attention, and presentation | 2027-01-02 |
| [0039](0039-foreground-occupancy-and-autonomy-measurement.md) | Accepted: FNDOT and autonomy measurement | 2027-01-02 |
| [0040](0040-enforcement-defaults-and-adoption-gates.md) | Accepted: enforcement layers, defaults, and adoption gates | 2027-01-02 |
| [0023](0023-dsh-go-native-read-only-adaptation.md) | Read-only DSH Go native adaptation behind an optional bridge | 2026-12-19 |
| [0024](0024-release-channels-and-issue-delivery.md) | Stable sets, feature-complete release candidates, and issue-bearing releases | 2026-12-20 |

## Template

```markdown
# NNNN — Decision title

- Date: YYYY-MM-DD
- Status: Proposed | Accepted | Superseded by NNNN
- Deciders: <who>

## Context

What forced the decision.

## Decision

What was decided, in one paragraph.

## Consequences

What becomes easier, what becomes harder, and what is now refused.

## Rejected alternatives

- **Alternative** — why it was not chosen.
```

## Non-goals

These records do not form an RFC queue, an architecture review board, or a
process for approving ordinary changes.

Unowned. This is a documentation convention, not a gate; nothing in CI blocks a
new ADR or rewards one.
