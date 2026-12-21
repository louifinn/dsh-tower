# ADR 0027: A profile-owned model pool with per-role defaults and per-spawn overrides

- Status: Accepted
- Date: 2026-12-20
- Deciders: Tower owner (accepted 2026-12-20 after grilling; design close-out on #359)
- Ref: #359, #357, #358, #278
- M323 boundary note (2026-12-21): the facade reserves `inherit` and implements the human-gated
  `rule.set` method plus only the minimal profile keys `spawn.rule {enabled,text,requireApproval}`
  and `spawn.agentCanEditRule` needed to gate it. The model pool/routing keys, per-spawn `model`,
  alias validation, fallback and context injection remain M324 work; decisions above are unchanged.

## Context

Tower 2.15.0 routes models through three optional single-route config keys:
`spawn.workerModel`, `spawn.reviewerModel` and `spawn.surveyModel`, each a
`{provider?, model?, reasoningEffort?, maxTokens?}` object. `resolveRoleSpawn`
maps role and shape to those slots and `buildAgentOptions` passes the result to
the subagent registry. There is no named pool, no per-spawn override, no
audit of the actual provider/model, and no fallback when a selected route is
unavailable or over quota. The owner chose a model pool and richer routing
during grilling of #359, paired with the facade in ADR 0026 and the no-wait /
async rules in ADR 0025.

## Decision

### Configuration ownership and shape

- `spawn.models` is a **profile-only** object mapping `alias` to:
  `{ provider, model, description?, reasoningEffort?, maxTokens?, fallback?: [alias...] }`.
  `provider` and `model` are required; `description`, `reasoningEffort`,
  `maxTokens` and `fallback` are optional; unknown keys are rejected;
  `inherit` is reserved and cannot be an alias.
- The profile owns `spawn.models`, `spawn.defaults`, `spawn.followMain`,
  `spawn.rule` and `spawn.agentCanEditRule`. Repository
  `dsh-tower/config.json` may only select `spawn.defaults.{worker,reviewer,survey}`
  (an alias or `inherit`) for this model-routing surface. A repository cannot
  define models, rules or permissions. Other repository config keys are not
  restricted by this decision.
- `spawn.defaults.{worker,reviewer,survey}` are alias names or `inherit`; an
  omitted default inherits the parent model. The reviewer default inherits the
  tower's current model unless configured. `spawn.followMain` defaults false;
  when true it exposes the reserved `inherit` choice as a candidate/context
  entry. `inherit` is accepted in defaults and per-spawn model, never as a
  real alias.
- Per-spawn `model` exists only on `agent.spawn` and `agent.takeover`
  (alias or `inherit`); no other method takes it; `mission.plan` never binds a
  model.
- 3.0.0 removes `spawn.workerModel`, `spawn.reviewerModel` and
  `spawn.surveyModel`. A config containing one fails with an explicit
  migration error pointing at `spawn.models` + `spawn.defaults`; there is no
  silent fallback.

### Resolution, validation and fallback

- Host facts checked for DSH 0.3.0-rc.2: `ctx.llm` exposes the model catalog and
  `subagentModelSelection` is plugin-readable. When
  `subagentModelSelection.enabled` is true and allowed routes are non-empty,
  every pool alias and default must lie inside the Host allowed set. Violations
  are reported at config load/save and in doctor, and rejected at spawn.
- The Host `defaultModel` is not used by Tower.
- Catalog checks are best-effort (the catalog is advisory and adapters may
  accept unlisted models). Validate at load/save and in doctor when possible;
  spawn is authoritative. Unknown or unavailable models yield stable error
  codes naming the alias and remedy.
- Fallback is a direct ordered list per alias. It is not recursively expanded;
  candidates are deduplicated, and at most four candidates including the
  primary alias are allowed. Every candidate must exist in the pool and satisfy
  the Host allowed routes. Fallback triggers only on spawn-time model
  resolution/route/pre-start errors; argument, ACL and domain validation
  failures never trigger fallback. Every attempt and failure code is recorded;
  the final error includes all attempts. A started agent is never switched.
- Actual model recording: every spawn records the requested alias and source
  (`default`, `override` or `fallback`), the resolved provider/model/
  reasoningEffort/maxTokens, fallback attempts and errors, and the outcome. The
  actual provider/model are written to the roster and the mission's latest
  assignment, and exposed through inspection/activity. Old state without those
  fields reads as unknown.

### Context injection and rule editing

- Current alias names, descriptions and reasoning-effort values, plus the
  enabled rule text, are injected into runtime context (outside the method
  schema); the `tower_script` schema stays stable and changes take effect on
  the next request.
- `spawn.rule` is profile-global `{ enabled: false, text: "" }` plus an approval
  toggle (`requireApproval: true` by default). `spawn.agentCanEditRule` defaults
  false. Only the tower role may call `rule.set`, only when
  `agentCanEditRule` is true, and only to change `text` — never `enabled`,
  permissions or other config. With `requireApproval: true` the call requires
  human approval through the Host channel; the profile may turn that approval
  off. Every change is audited by Tower (actor, source, old/new text or hash,
  time, approval).
- Persistence is through Host config APIs rather than editing profile YAML
  directly: `ctx.configEditor.edit(...)` or
  `ctx.settings.mutate('tower-host', ..., expectedRevision)`. Mark
  `spawn.rule.text` with `.volatile()` so settings update in place without a
  plugin remount; read it through the live config/runtimeConfig for the next
  request. Rule text is injected with interpolation disabled.
- Approval channels require an open turn/answerer and can reject delegated
  child contexts; missing or policy-blocked approval returns
  `approval-unavailable` and no config change. Host config/settings APIs do not
  carry actor/audit; Tower records actor/source/old-new/hash/time/approval in
  its own activity/audit. Manual Plugins-page edits cannot be reliably
  attributed and are observed, not claimed as audited. This minimal path needs
  no DSH host change; stronger cross-config approval/audit guarantees would.

## Consequences

- Operators can offer a controlled set of named model choices with descriptions
  while keeping model definitions, rules and permissions in the profile.
  Teams may choose per-repository defaults without being able to inject
  arbitrary model IDs or prompts.
- Spawning becomes more complex: resolution, fallback attempts and actual-model
  recording cross config validation, Host catalog checks, spawn prechecks,
  roster/mission schema (additive optional fields) and inspection/activity
  contracts. Tests must cover fallback limits, membership allowed-routes,
  exclude-validation from fallback, no switching after start, legacy config
  errors, record/read of unknown for old rows, volatile rule reads and
  approval-unavailable.
- Context injection of aliases/rule adds runtime context bytes; keep it
  bounded and revise surface-budget estimates when implementing.
- Config keys change (session config has new keys and removes old ones);
  documentation config counts, generated references, doctor and migration notes
  must be updated together in the 3.0.0 implementation.

## Implementation evidence (2026-12-21): M324 on installed DSH 0.3.0-rc.4

The installed Host 0.3.0-rc.4 packages were inspected read-only for this implementation. The
`dsh-tool-subagent` package registers a Cordis `Service` named `subagentModelSelection`
(`SubagentModelSelectionConfig`, `lib/model-selection-settings.js`) whose settings are volatile
`enabled`, `allowedModels` and `defaultModel`; `allowedRoutes()` samples the live values, returns
`undefined` while disabled, and validates/returns a detached non-empty allowed list when enabled,
while `defaultRoute()`/`defaultModel` is a separate inheritance override. The `dsh-llm` package exposes
`ctx.llm.listProviders(): LlmProviderInfo[]` (sync, registered routes), `listModels(provider):
Promise<LlmModelInfo[]>` (advisory adapter catalog; core routing accepts unlisted ids) and
`resolveModelInfo(provider, model, signal)`. Tower reads only `allowedRoutes()` and the advisory
catalog; it never calls `defaultRoute()` or reads `defaultModel`. No Host change was required.

Tower implementation: pure `domain/routing/model-pool.js` (profile/repository validation, defaults,
direct candidate planning, allowed-route membership), `domain/routing/fallback.js` (failure
classification, attempt bookkeeping, cross-attempt error), `domain/routing/provenance.js` (strict
optional assignment validation, unknown/recorded inspection views, bounded secret sanitization),
`domain/routing/context.js` (bounded literal runtime-context renderer), Host adapters
`host/model-routing.js` and `host/doctor-model-routing.js`, activation loop `app/spawn-routing.js`,
and provenance/audit wiring in `app/spawn-support.js`, `app/spawn.js`, `app/spawn-context.js`,
`domain/collab/spawn.js`, `domain/summary.js`, `domain/read/views.js`, `tools/views/roster.js` and
`host/facade-rule.js`. Tests: `tests/model-routing.test.mjs`,
`tests/model-routing-facade.test.mjs`, `tests/model-routing-doctor.test.mjs` plus the updated config,
component, type-surface and facade-contract suites. Decisions above are unchanged.

## R421 rework evidence (round 1, five P2 findings + notes)

- **Failed inherit persistence.** `recordFailedAttempt` now copies
  `candidate.inherited === true`; a failed planned inherit candidate is a valid
  `inherited:true` assignment with null provider/model and a recorded attempt
  code. Pure and real-facade tests cover rc.4 `MODEL_UNAVAILABLE` pre-start
  failure and verify roster/mission persistence reads recorded, not unknown.
- **Effective child options.** Installed DSH 0.3.0-rc.4 `child-agent.ts`
  `parentAgentOptionsForDelegation`/`resolveChildAgentOptions` and
  `dsh-agent` `Model.current()` show that `current()` carries only
  provider/model/reasoningEffort while parent `options.maxTokens` is a created
  option. `readInheritedParentRoute` now retains that maxTokens even when
  `current()` decides the route. `resolveEffectiveChildRoute` mirrors the Host
  merge for started provenance: `inherit` gets parent route/effort/maxTokens;
  an alias keeps parent maxTokens unless it overrides it, keeps parent effort
  only when provider/model is unchanged and it names no effort, and explicit
  alias effort/maxTokens override both. Tests cover every branch using the
  reported parent `{p,m,high,4096}` shape.
- **Positive non-route classification.** Pure `classifyActivationFailure`
  classifies against installed rc.4 `SubagentErrorCode` and
  `LLM_FAILURE_CODES`, not default-allow regexes. Only explicit model/route/
  provider/quota/availability codes may advance. Real
  `UNSUPPORTED_CAPABILITY` ("does not support the \"agentOptions\" capability"),
  `CONTINUATION_UNAVAILABLE`, `UNAUTHORIZED` and other typed validation/
  admission/argument failures never advance and keep their own code end to
  end; typed Host non-route failures are surfaced as a Tower refusal with the
  same code and original Host cause. Untyped errors need a positive route-like
  message or fail closed.
- **Fail-closed invalid selection.** Installed rc.4 `allowedRoutes()` throws
  `SubagentError` code `INVALID_MODEL_SELECTION_SETTINGS` for enabled empty,
  malformed or duplicate `allowedModels`, and `startActivation` does not
  recheck it. `readHostModelSelection` now returns `mode:"invalid"` for any
  error from a present policy service or malformed/empty/duplicate live list,
  while only a genuinely absent service is `unavailable` and a valid disabled
  setting is `disabled`. Stable `model-selection-invalid` fails config load,
  repository resolution/open, real spawn before activation, and doctor.
- **Heading honesty.** With `followMain:false` the runtime-context heading
  names only configured pool aliases; tests assert the whole rendered context
  contains no `inherit` mention, and `followMain:true` exposes both heading
  choice and `- inherit` entry.
- **Notes.** Warm in-place resume with an explicit differing `spawnModel` keeps
  its prior assignment and adds `modelWarning` to the receipt/spawn summary.
  `approval-unavailable`/`approval-declined` catalogue descriptions now cover
  `rule.set` and artifact acceptance, with generated references updated.

## Rejected alternatives

- **Keep only the three per-role routes permanently.** Rejected: it gives no
  named choices, no description/rule guidance, no per-spawn selection, no
  audit of actual model and no controlled fallback.
- **A Host-global model pool owned by Tower.** Rejected: model providers and
  credentials are Host concerns; Tower stores only aliases that reference Host
  providers/models and defers final authority to Host resolution at spawn.
- **Recursive fallback chains.** Rejected: unordered/deep chains are hard to
  audit and can loop; a bounded direct list with at most four candidates is
  predictable and testable.
- **Silently mapping old role model keys onto the pool.** Rejected: it hides
  which default/provider semantics changed; a migration error naming the new
  keys is clearer.
- **Agent-editable rule by default or self-granting permissions.** Rejected:
  writes to Tower's own operating rule are an escalation surface; only the
  tower role, with `agentCanEditRule`, optional human approval, text-only edits
  and audit.
- **Direct profile YAML writes for rule text.** Rejected: bypasses Host config
  validation and reload semantics; use the Host settings/config APIs with
  `.volatile()` and live reads.