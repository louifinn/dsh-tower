# ADR 0026: `tower_script` replaces the model-facing Tower tool list

- Status: Accepted
- Date: 2026-12-20
- Deciders: Tower owner (accepted 2026-12-20 after grilling; design close-out on #358)
- Ref: #358, #263, #266, #267, #278, #357, #359
- Implementation: M323 (2026-12-21) delivered the facade; M326 (scheduler and plan auto-review,
  7 methods) and M327 (forge/landing, 4 methods) completed it. `domain/facade/acl.js` is the one
  **64-method** matrix shipped in 3.0.0-rc.1 (it began as the 53-method M323 matrix);
  `host/facade-runtime.js` is the single dispatcher; `adapters/ptc-vm.js` is Tower's isolated
  `node:vm` PTC provider with `codeGeneration: {strings:false,wasm:false}` and the ADR budgets.
  Installed Host 0.3.0-rc.4 provider evidence: `@deepseek-ai/dsh-ptc-runtime` exports the abstract
  `PtcRuntime` Cordis `Service` named `ptcRuntime` with `language`, `isolation`, `programFormat`,
  `timeout`, `executionInstructions`, `resolve(request)` and `run(spec)`; the bundled
  `@deepseek-ai/dsh-ptc-runtime-node` has `executionMode: vm-script` and `disableNodeApi: true`.
  Its flat binding namespaces cannot express nested `tower.*` generated per role, so the documented
  provider seam requires the Host service for the hard floor and uses Tower's own VM runtime for
  nested bindings. Scheduler (#263), plan auto-review (#267) and forge/PR landing (#266) are
  implemented and delivered only through this matrix (see the implementation notes in ADR 0018,
  ADR 0021 and ADR 0020); `domain/facade/boundary.js` records the implemented slots.
  M327 (#266, ADR 0020, 2026-12-21) implemented the forge slot: `landing.status`
  (read, all roles), `landing.open`, `landing.sync`, `landing.land` (tower-only
  synchronous actions; not default-async) and optional `mission.update.landing`.
  There is no dedicated forge tool, the four default-async methods are unchanged,
  and `mission.merge` routes PR-mode missions through the existing durable merge
  job. M326 added `mission.planDag`, `mission.schedulerStatus`, `mission.hotEdit`,
  `mission.pauseScheduler`, `mission.resumeScheduler`, `mission.requestPlanReview`
  and human-gated `mission.revisePlan`. Decisions above are unchanged.

## Context

Tower's 2.15.0 surface is 23 tools (18 default-on plus five optional subsystem
tools); even after role × phase exposure a tower session carries 15 tool
definitions and roughly 36.5 KB of prose schemas, a worker 7, a reviewer 6 and a
survey 5. Many model steps are round trips that copy IDs between separate calls.
The #358 discussion asked whether a scripted orchestration facade similar to
Kimi Code's TowerExec was worth exploring. The owner chose the replacement
direction during grilling, paired with ADR 0025 (no waits; async job contract)
and ADR 0027 (model pool and routing).

A scheduler (#263) and a scripted facade solve different halves of the same
problem: the scheduler owns automatic advancement; the facade is the sole
model-facing interface. They must share one state machine, one ACL and one set
of gates rather than drifting into parallel orchestration paths.

## Decision

### Replacement, not co-existence

- The model-facing Tower tool list is replaced by one script tool,
  `tower_script`, plus two tower-only direct tools: `tower_mode` (mode entry,
  exit and takeover) and `tower_reload` (still under the optional `tower-hmr`
  component row).
- All former tools map into the facade as `resource.verb` methods. The other
  optional subsystem tools are methods too: `batch.*`, `import.*`, `lease.*`
  (formerly `tower_resource`) and `test.*`. No legacy tool layer is kept for
  compatibility; this is a 3.0.0 breaking change.
- `tower_script` is exposed to all five roles — tower, worker, reviewer,
  survey and survey-sandbox — with methods filtered by the role ACL.
  `survey-sandbox` is an independent Tower ACL role with the same initial
  permissions as `survey`. `tower_mode` and `tower_reload` remain tower-only.
- Host floor: **DSH 0.3.0-rc.2+**, with a hard dependency on the Host's PTC
  runtime (`ctx.ptcRuntime` / the isolated `ptcRuntime` provider seam). A
  missing or unsupported Host fails clearly at startup and in doctor; there is
  no fallback to the old Tower tools. #278 records the floor and exit criteria.
- Repository identity is cwd-only (#274 / #277): there is no `repoRoot` at tool
  or method level. `tower_script` binds the session cwd repository and asserts
  identity. `repo.init` follows #275 (auto-git-init only for the cwd and only
  with explicit human authorization).

### Script runtime and limits

- Tower owns an isolated PTC provider runtime, following the `isolate('ptcRuntime')`
  pattern: VM-backed execution mode with `disableNodeApi: true`, and only the
  generated `tower.*` host bindings injected. No Node API, imports, fetch,
  require or filesystem API is exposed by the runtime; ECMAScript, timers,
  console, inspect and Image remain per PTC. This is not a security boundary:
  file access still follows Host sandbox policy, and PTC itself imposes no
  network policy.
- Budgets: at most 64 `tower.*` calls per script; default timeout 60 s and
  maximum 120 s; output at most 12,000 characters and 500 lines; `code` at
  most 12,000 characters and 500 lines. No sleep or polling; only immediate
  calls. Over-limit execution is interrupted.
- Input is `tower_script({ code, timeoutMs? })`: timeout 1–120 s, default 60 s,
  no `repoRoot` (and no other repo selector).

### API: one global object, resource.verb namespaces

- One global `tower` object; namespaces use singular resource names and
  camelCase parameters (not the old snake_case tool arguments):
  `repo`, `mission`, `agent`, `inbox`, `review`, `finding`, `verify`, `test`,
  `job`, `lock`, `rule`; optional components add `batch`, `lease`, `import`.
- Methods:
  - `repo.init`, `repo.adopt`, `repo.status`, `repo.gate`, `repo.doctor`,
    `repo.teardown`;
  - `mission.plan`, `mission.list`, `mission.get`, `mission.update`,
    `mission.updateMany`, `mission.accept`, `mission.complete`, `mission.diff`,
    `mission.preflight`, `mission.findings`, `mission.requestWiden`,
    `mission.resolveWiden`, `mission.foldNotes`, `mission.merge`,
    `mission.rebase`;
  - `agent.spawn`, `agent.takeover`, `agent.roster`, `agent.get`,
    `agent.transcript`, `agent.send`, `agent.interrupt`;
  - `inbox.list`, `inbox.ack`; `review.submit`; `finding.report`,
    `finding.list`, `finding.update`;
  - `verify.run`, `verify.record`; `test.run`; `job.list`, `job.get`;
  - `lock.status`, `lock.clearStale`, `lock.clearWorkspace`; `rule.set`;
  - optional: `batch.status`, `batch.create`, `batch.close`, `batch.abandon`;
    `lease.status`, `lease.acquire`, `lease.release`; `import.snapshot`,
    `import.map`, `import.status`.
- Inputs are fully rewritten in camelCase. Old `op` multiplexers, bulk
  shorthand and historical aliases are removed; schemas are strict. `inherit`
  is reserved and cannot be a real alias. `mission.findings` returns review
  findings; `finding.*` is the reported-findings ledger. `review.submit` keeps
  an optional `request` field so a widen request stays atomic with the verdict.
  `mission.update` is single-target; `mission.updateMany` is the atomic
  multi-target form.
- `agent.send`'s delivery-preemption flag is named `preempt`: it interrupts
  the recipient's in-flight turn so the message takes effect, never stops the
  agent, and does not write a roster `interrupted` state. `agent.interrupt`
  remains the lifecycle stop. `wake` stays on `agent.send`. (This replaces the
  old `tower_send` `interrupt` flag; the automatic wake from ADR 0025 is an
  internal delivery, not a caller option.)
- Return contract: reads return structured objects; actions return
  `{ ok, output, fields, detached? }`. Operational/business refusals are
  `ok: false` without throwing; parameter, schema and read failures throw.
  Only the four job-backed methods (`verify.run`, `test.run`,
  `mission.complete`, `mission.merge`) default async; their accepted handle is
  `{ ok: true, detached: true, fields: { jobId } }`, and `async: false` gives
  the synchronous result. Other async migration requires the #272 dossier and
  an independent adversarial verdict. Job details are read through
  `job.list`/`job.get`.
- Human-gated operations remain explicit synchronous exceptions:
  `mission.accept`, `rule.set`, and `repo.init` when auto-git-init needs #275
  authorization; the direct `tower_mode` takeover behaves this way already.
  Missing answer/approval channel or refused policy returns
  `approval-unavailable`; there is no automatic acceptance. Scripts never poll
  or sleep.
- `inbox.list` is a pure read; `inbox.ack` explicitly acknowledges; an
  unacknowledged message still blocks completion.

### One ACL matrix and one enforcement path

- A single method ACL matrix (read/write/action/admin plus allowed roles) is
  the source for enforcement, per-role `tower.*` bindings and generated
  documentation. Each role gets a Proxy exposing only its allowed methods;
  disallowed or unknown calls fail with stable `not-authorized` /
  `unknown-method` codes before reaching a handler.
- The tower role can call every method, still subject to per-call ownership and
  state checks. Operational reads are available to all roles:
  `repo.status`/`gate`/`doctor`, `mission.list`/`get`/`diff`/`preflight`/
  `findings`, `agent.roster`/`get`/`transcript`, `inbox.list`,
  `finding.list`. `lock.status`, `batch.status`, `lease.status` and
  `import.status` are tower-only. `job.list`/`get` are tower or the job owner.
- Workers get own-mission update/requestWiden/complete plus `verify.run`,
  finding writes, `agent.send` and `inbox.ack`. Reviewers get `verify.run`,
  `review.submit`, finding writes, `agent.send` and `inbox.ack`. Survey and
  survey-sandbox get own-mission update/requestWiden/complete, finding writes
  and `inbox.ack`.
- `verify.record` is tower + owning worker + assigned reviewer only, with
  mission ownership/assignment checks (the old unrestricted `record_check`
  access is closed).
- Admin/global methods are tower-only: `repo` setup/teardown,
  `mission.plan`/`updateMany`/`accept`/`foldNotes`/`resolveWiden`/`merge`/
  `rebase`, `agent.spawn`/`takeover`/`interrupt`, `test.run`, `lock.clear*`,
  batch/lease writes, `import.snapshot`/`map`, `rule.set`. The `preempt`
  option is tower-only.

### Shared boundary with the scheduler (#263 × #358) — required

This contract is part of the accepted design, not advisory:

- `tower_script` is the **sole model-facing** DAG plan and scheduler entry.
  Model reads, hot edits and control go through `resource.verb` methods; there
  is no dedicated plan/scheduler tool. Only `tower_mode` and `tower_reload`
  remain direct tools.
- The scheduler engine calls internal `domain/jobs/events` directly and never
  goes through `tower_script`.
- Scripts cannot bypass ownership, CAS, ACL or gates. Events wake the model;
  scripts do not poll. `tower_wait` is removed (ADR 0025).
- When the scheduler default is enabled, automatic advancement belongs to the
  scheduler. Direct script actions remain explicit manual/override paths under
  the same state revision/CAS/ACL rules.
- Both paths share `state.json` plan graph, revision and gates. Development may
  be staged, but ADR updates, review and final acceptance are joint; neither
  lands or closes the other as an unrelated standalone feature. Add
  cross-cutting tests for CAS/editability, a single execution authority,
  no-polling wakeups, role ACL, gates, and internal-vs-model separation.

### Interfaces owned by other ADRs

Interfaces required by #263, #266 and #267 are not pre-built here; each feature
adds its `resource.verb` methods and fields when implemented. Model routing and
model-pool config belong to ADR 0027; wait/job/event rules belong to ADR 0025.
#278 records this facade, the floor change and the migration.

## Consequences

- The model-facing surface is one tool schema plus generated method docs;
  method documentation and bindings derive from the same ACL matrix, so a role
  sees only callable methods. Surface baselines, role×phase exposure, presets,
  skills and greetings must be rewritten together for 3.0.0.
- Scripts can batch reads and orchestration and print a compact distilled
  result; raw calls and payloads stay inside the runtime. This is not a
  security sandbox, so explicit limits and VM API flags are mandatory.
- No old tool aliases survive. 3.0.0 release notes must enumerate the mapping
  from every old tool to its `resource.verb` form, flag renames (`preempt`,
  camelCase, strict schemas), default-async methods and removed waits.
- The isolated PTC runtime must be verified on DSH 0.3.0-rc.2+; missing
  `ctx.ptcRuntime` fails doctor/startup with a clear remedy rather than
  silently reverting to the old surface.

## Rejected alternatives

- **Keep the old tools beside `tower_script`.** Rejected: two model-facing
  paths double the schema, ACL, exposure and test surface and keep the token
  cost the change exists to remove.
- **A facade over reads only.** Rejected: partial coverage leaves mixed tool
  and script orchestration, and the role ACL would not be one matrix.
- **Host-generic programmatic tool calling only.** Rejected for this step:
  Tower needs its own isolated PTC provider bindings, typed method metadata and
  role ACL; the Host seam supplies execution, not the Tower API.
- **Polling or waits inside scripts.** Rejected by ADR 0025; the VM has no
  sleep binding and work settles through automatic events.
- **Building scheduler/forge/plan-review interfaces into the facade now.**
  Rejected: each feature owns its methods under its own ADR; this ADR only
  fixes the facade, ACL, runtime and shared boundary so they plug in without a
  second entry point.