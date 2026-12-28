# Surface budget

The plugin measures its user-facing surface in four numbers: **config leaf keys**,
**config sections**, **registered tools**, and **visible component rows**. The
committed baseline is [`scripts/surface-baseline.json`](../../scripts/surface-baseline.json);
the brakes are `npm run surface:check` for the first three and
`npm run docs:check:components` for the component count; the decision records are
[ADR 0004](../adr/0004-surface-budget.md),
[ADR 0005](../adr/0005-component-surface.md) and
[ADR 0007](../adr/0007-bounded-activity-log-rotation.md). Two per-profile axes
sit on top of the counts: the #163 name/input-byte profiles and the #164
role × phase byte ladder ([ADR 0009](../adr/0009-role-phase-exposure.md)),
both gated by `npm run surface:check`.

Decision date: 2026-11-12

Every key and tool is classified here so "why is this here" has an answer that a
check can read. `core` is a behavioural or safety contract, `tuning` is a safe
default a user may want to change, and `niche` was added for one workflow and
must carry a removal note for the next minor. A live key or tool missing from
these tables fails `npm run surface:check`.

A second axis asks who may turn a key off. It is generated from
[`scripts/component-surface.json`](../../scripts/component-surface.json) into
[component-surface.md](component-surface.md): every key is `core`,
`optional-component`, `optional-config` or `forbidden-to-disable`. A boolean (or a
recorded non-boolean behaviour knob) cannot stay `optional-config` without a dated
tuning-only exemption. Both the component count and the config-key count are
baselined two-way: an increase or a contraction needs a dated decision
(`npm run docs:check:components`, [ADR 0005](../adr/0005-component-surface.md)).
Every decision on those two surfaces must carry a real `date` (`YYYY-MM-DD`); a
from/to record without one fails the brake even when it reaches the committed
count.
The same source of truth records
the `gateableTools` allowlist; it is empty since #122, so a future
`tools.expose*` route to any tool is refused before it can remove a review,
merge or host tool.

<!-- tower-surface-history 2026-10-23: the 2.3.0 baseline correction, when only the define() path was counted -->

The 2.3.0 baseline counted 27 tools because it recorded only the `define()` path.
`tower_mode` is registered directly by `index.js` — one of the two direct
registrations that were uncounted at 2.3.0, the other being `tower_control`,
which #163 Phase 4 folded into `tower_mode` — so the 2.3.0 shipped surface was
always 29. The 27 → 29 step is an explicit
*measurement correction* with a reason and date in
[`scripts/surface-baseline.json`](../../scripts/surface-baseline.json) (see
[ADR 0004](../adr/0004-surface-budget.md)), not surface growth; a later count
change still needs an ADR or a provably matching deletion.

The tool count is the **build** surface, not one profile's mounted subset (#121):
the recorder includes every live model-facing tool this build can register: the
shipped default profile mounts `tower_script` and direct `tower_mode` (2), and
the optional `tower-hmr` row adds direct `tower_reload`, so the all-on build
surface is 3. The `doctor` check reports that full build count and names the
mounted subset through `components`; the mount smoke asserts the shipped
profile's 2 loaded tools and pins 3 for the all-rows-on surface. Legacy
`tools/*.js` modules are internal facade handlers and are not registered tools.

## Per-profile surfaces (#163)

The build count is not the whole bill. The tower profile, the worker preset and
the reviewer preset each mount a different subset, and each pays that subset's
advertised input-schema bytes on every request — the `repoRoot` field repeated
on every tool is the biggest item. `scripts/surface-baseline.json` therefore
also carries a `profiles` block: `tools` (mounted tool count) and `inputBytes`
(UTF-8 bytes of the advertised `parameters` JSON) for `tower`, `worker` and
`reviewer`. `npm run surface:check` prints all three lines.

These numbers are **two-way**: both a consolidation (shrink) and a regression
(growth) change the committed value, and any change needs a dated decision
record (`date: "YYYY-MM-DD"`) in the same file. Unlike `configKeys` and
`components`, a profile decision needs no ADR or deletion evidence — the dated
phase commit that records the consolidation is the evidence. The worker and
reviewer counts come from the same allow-lists their presets install: the
lists live in `domain/exposure.js` (`PRESET_ALLOWS`) and are re-exported by
`host/tool-profiles.js` for the role predicates, so `worker.js` /
`reviewer.js`, the authorization kernel and this gate all read one table.

<!-- tower-surface-history 2026-11-12: #163 Phase 1+2 removed the repeated repoRoot field and the 21 server-side-only alias fields -->

#163 Phase 1+2 shrank the advertised schemas without changing the tool count:
removing the repeated `repoRoot` field and the 21 alias fields took the tower
profile from 17,008 to 13,287 input bytes, the worker from 8,159 to 6,465, and
the reviewer from 5,871 to 4,661. Every such contraction is a dated decision in
[`scripts/surface-baseline.json`](../../scripts/surface-baseline.json); a later
growth past the committed value fails `npm run surface:check` the same way.

<!-- tower-surface-history 2026-11-12: #163 Phase 3 folded the five read-only views into `tower_inspect` -->

#163 Phase 3 folded the five read-only views (`status`, `roster`, `diff`,
`preflight`, `doctor`) into one `tower_inspect` tool: the build surface went
29 → 25, the tower profile 23 → 19 tools (12,895 input bytes), the worker
8 → 7 tools (6,348 bytes) and the reviewer 7 → 6 tools (4,544 bytes). The
worker and reviewer allow-lists name `tower_inspect` exactly once (it serves
their status and diff views), which is why their count drops by one rather
than five. The removed tools are recorded as a dated decision on the `tools`
surface and a dated decision per profile metric.

<!-- tower-surface-history 2026-11-12: #163 Phase 4 folded the four same-resource tool pairs -->

#163 Phase 4 folded four same-resource pairs: `init`+`adopt`,
`finding`+`findings`, `mode`+`control`, and `import_legacy`+`legacy_map`. The
build surface went 25 → 21, the tower profile 19 → 16 tools (12,921 input
bytes), the worker 7 → 6 tools (6,175 bytes) and the reviewer 6 → 5 tools
(4,371 bytes). The tower profile's bytes rise by 26 rather than falling:
`tower_mode` now advertises the read plus the write fields and the takeover
audit reference, which is larger than the old read-only schema it absorbed.
The tool count still falls by three there; that is a dated decision, not an
exemption from the two-way rule.

<!-- tower-surface-history 2026-11-12: #163 Phase 5 moved the role-owned tools out of the tower profile -->

#163 Phase 5 kept the build surface at 21 but narrowed what the tower profile
mounts: `tower_complete` and `tower_review` are registered with a role
predicate and belong to the worker/survey and reviewer presets, so the tower
profile advertised 16 → 14 tools and 12,921 → 10,582 input bytes (both dated
decisions). The five subsystem rows (`tower-batch`, `tower-import`,
`tower-leases`, `tower-tests`, `tower-hmr`) ship `disabled: true`, so the
shipped profile mounted all of the 21 except those five rows at that point.
Closing a row is not a surface reduction: the tools stay in the build and
`tower_inspect`'s `doctor` view reports each one as off with its enable step. The
default tool list and the all-on list are documented in
[tools.md](tools.md#tool-sets).

<!-- tower-surface-history 2026-11-21: #201 added `tower_wait`, the one bounded blocking reach -->

#201 adds `tower_wait`, the one bounded blocking reach (#201, recorded in
[ADR 0012](../adr/0012-bounded-wait-tool.md)): the build surface moves 21 → 22
and the default profile gains that tool with it, but the mounted count is not a
tracked surface axis — no baseline ladder records it, so this page does not
restate it as a checked figure. The five default-off rows do not move, and the
tower profile advertises 15 tools / 15,379 B. The tool is
tower-only, so the worker (6 tools) and reviewer
(5 tools) tool counts do not move; their input schemas grew by the 211 bytes
#207 added to `tower_inspect`'s `agent`/`tail` descriptions. R185 then made the
`compact` key set explicit in the same schema, adding 116 bytes to every profile
that mounts `tower_inspect`: tower 15,379 B (was 15,263), worker 8,631 (was
8,515), reviewer 5,725 (was 5,609), `host:active` 20,229 (was 20,113), and the
four presets 10,609 / 7,342 / 9,424 / 9,424. The wait is pure
polling: it never holds the state lock, never writes state or activity, and
returns `reached`, `timeout` or `unknown` within a 1000–600000 ms bound
(default 30000). Per-agent progress (#207) rides the existing `tower_inspect`
`status`/`roster` views; no second read tool appears.

<!-- tower-surface-history 2026-11-22: M165 (#215/#216) added the bulk `tower_mission` form -->

M165 (#215/#216) added the bulk `tower_mission` form (a closed `missions[]`
array, the `ids` lifecycle shorthand and `atomic`): every profile that mounts
`tower_mission` grows by 2,887 input-schema bytes — tower 15 tools / 18,266 B,
worker 6 / 11,661 — and by 2,865 advertised bytes, so at that commit
`host:active` read 23,094 B, `preset:worker` 13,617 and
`preset:survey`/`preset:survey-sandbox` 12,432 each. Mode-off, idle and
`preset:reviewer` do not mount `tower_mission` and are unchanged; no tool count
moves. The two figures it moved (`tower` and `host:active`) are re-measured
again by #217/#218 and then by #219 below, which is why the ladder further down
reads 25,191 B.

<!-- tower-surface-history 2026-11-22: #217/#218 added the plan preview and worktree links; #219 re-measured both rungs afterwards -->

#217/#218 added `tower_plan`'s `dry_run` and plan-local `key` fields and
`spawn.nodeModules`: the two profiles that mount `tower_plan` and `tower_spawn`
grow by 605 advertised bytes each, so `tower` becomes 15 tools / 18,871 B input
schema and `host:active` 15 tools / 23,699 B, while `preset:worker` (13,617),
`preset:reviewer` (7,342) and the two survey presets (12,432 each) do not mount
either tool and stay put. The config surface grows by exactly one tuning key,
`spawn.nodeModules` (`none` default / `link`), 58 → 59 keys in the same 16
sections; no tool, section or component moves.

<!-- tower-surface-history 2026-11-22: #202 gave the reviewer `tower_verify`; the tower rung it quotes moved again with #217/#218 and #219 -->

#202 adds `tower_verify`, the reviewer's one verifiable read surface: a closed
whitelist of `{kind:"tests", files:["tests/*.test.mjs"]}`, `{kind:"tsc"}` and
`{kind:"shards", batch:N}` run in the mission worktree (never a shell, never a
caller-supplied command) with a recorded run per check. The build surface moves
22 → 23 and the reviewer allow-list gains the tool, so the reviewer profile
becomes 6 tools / 7,260 input bytes (was 5 / 5,725; `VerifyInput` is 1,535
bytes) and `preset:reviewer` 9,202 B (was 7,342). The tool is role-owned
(`tower_verify` is in `ROLE_TOOLS`), so the tower profile stays 15 tools /
18,871 B, the host ladder and every other preset are unchanged, and the shipped
profile now mounts 18 — a live measurement, not a ladder rung, because the
default-mounted count is not a tracked surface axis.

<!-- tower-surface-history 2026-11-22: #219's measured delta and the rungs it replaced; the ladder below states those same profiles live -->

#219 adds the single-form `widen` object to `tower_mission`
(`mode:"refuse"|"defer-conflicts"`, `restoreDeferrals`, `keepStatus`): it is
one nested object plus the repeated copy inside `properties.missions.items`, so
`MissionInput` grows by 1,492 bytes wherever `tower_mission` is mounted — the
`tower` profile becomes 15 tools / 20,363 B input schema (was 18,871) and the
`worker` preset 6 / 13,153 (was 11,661) — and every profile that mounts the
tool pays the same 1,492 advertised bytes: `host:active` reads 15 tools /
25,191 B (was 23,699), `preset:worker` 15,109 (was 13,617), and
`preset:survey`/`preset:survey-sandbox` 13,924 each (was 12,432). Mode-off,
idle and `preset:reviewer` do not mount `tower_mission` and are unchanged; no
tool count moves. The growth buys the one call that replaces the manual
bulk-defer choreography: without it every widen had to defer each planned
overlapping neighbour by hand, widen, then restore them one at a time, and a
completed receiver had to be pushed back to active before its reviewer could
spawn.

## Role × phase exposure (#164)

`tower_mode` is the only tool a host session advertises with Tower mode off.
The role × phase gate (`domain/exposure.js`, `host/exposure.js`) registers
every tool with a step-time `when` condition and subtracts the orchestration
schemas until the session enters a rung; the admitted set is frozen for the
step, so a hidden tool resolves exactly like a missing one. The ladder is:

<!-- tower-surface-sync:start surface-budget-ladder -->
- `off` — Tower mode off: `tower_mode` only, **846 B / 1 tool**.
- `idle` — mode on, no state for the repository: adds `tower_script`,
  **1,564 B / 2 tools**.
- `active` — mode on, state exists: the default host-admitted set, **1,564 B /
  2 tools** (the shipped default host-admitted `tower_mode` + `tower_script`;
  the optional direct `tower_reload` belongs to the shipped-off `tower-hmr` row).
<!-- tower-surface-sync:end surface-budget-ladder -->

<!-- tower-surface-sync:start surface-budget-build -->
The host ladder therefore measures the surface a session actually admits, not
the all-on build surface: with every optional capability row on the build is
**1,874 B / 3 tools**, and that figure is a build-surface statement, never a
session baseline.
<!-- tower-surface-sync:end surface-budget-build -->

Entering Tower mode and creating state are the only two transitions: a
mode-off session sees only `tower_mode`; entering mode adds the sole
orchestration schema `tower_script`, while state creation keeps that same
host-admitted prefix stable for its lifetime (the arithmetic is in
[ADR 0009](../adr/0009-role-phase-exposure.md)). The optional direct
`tower_reload` is active only in the all-on build/profile where `tower-hmr`
is enabled, never in the shipped default profile.

<!-- tower-surface-sync:start surface-budget-presets -->
Spawned role presets are not gated by the ladder: their `restrict` allow-list
is the contract; per-method role ownership is enforced inside the facade ACL.
Measured over the tower tools each preset advertises:
`preset:worker` **718 B / 1 tool**, `preset:reviewer` **718 B / 1 tool**,
`preset:survey` and `preset:survey-sandbox` **718 B / 1 tool** each (the
non-Tower names in their allow-lists are not part of this budget). The source
of truth for all four lists is `domain/exposure.js` (`PRESET_ALLOWS`), which
`host/tool-profiles.js` re-exports for the role predicates and the preset
modules import directly — one table, not a copy per consumer.
<!-- tower-surface-sync:end surface-budget-presets -->

#221 adds the review note channel without adding a tool: `tower_review` gains
an optional `notes` array (at most 10 short strings, and a note never carries a
verdict or gates a merge) and `tower_mission` an optional `fold_notes` boolean
(tower only, single form). `ReviewInput` grows by 341 advertised bytes and
`MissionInput` by 540, so every profile that mounts them was re-measured in the
ladder above. No tool count, config key, section or component
moves, and the reviewer preset is the one rung that pays for the review schema
without mounting `tower_mission`, so it takes the 341-byte increment alone.

<!-- tower-surface-history 2026-12-12: #310 binds check evidence to a commit; tower_mission gains record_check and preflight renders the per-check resolution -->

#310 binds check evidence to a commit: `tower_mission` gains the optional
`record_check` object (a declared `name`, an `ok` boolean, an optional 40-hex
`commit`, and a `detail` line) and preflight renders the per-check resolution
(`passed at <sha>`, `failed`, `no recorded run`, `no recorded run at <tip>`).
`MissionInput` grows by 1,596 advertised bytes, so the profiles that mount it
are re-measured: `tower` 15 tools / 25,511 B, `worker` 6 / 15,869 B,
`host:active` 30,333 B, `preset:worker` 17,839 B, and `preset:survey` /
`preset:survey-sandbox` 16,654 B each; the `reviewer` preset does not mount
`tower_mission` and stays 6 / 7,771 B. The all-on build surface grows by the
same 1,596 bytes, to 40,056 B. No tool count moves.

<!-- tower-surface-history 2026-12-12: #301/#310/#314 re-measured the profiles after tower_inspect's plan, tower_mission's record_check and the verdict findings shape -->

#301 added tower_inspect's optional `plan` boolean (170 advertised schema
bytes), #310 adds tower_mission's `record_check` object, and #314 (2026-12-12,
[ADR 0004](../adr/0004-surface-budget.md)) makes the verdict shape explicit in
`ReviewInput`: `findings` is one markdown string (an array is refused instead of
being stored as a comma-joined run-on) and `checks` is an array of non-empty
strings. Every profile that mounts one of those tools is re-measured: `tower`
15 tools / 25,511 B, `worker` 6 / 15,869 B, `reviewer` 6 / 7,864 B,
`host:active` 30,333 B, `preset:worker` 17,839 B, `preset:reviewer` 9,820 B,
and `preset:survey` / `preset:survey-sandbox` 16,654 B each. The all-on build
surface reaches 40,149 B. No tool count moves.

<!-- tower-surface-history 2026-12-12: #268 re-measured the profiles when task_start/task_stop landed; the live ladder above and the baseline block carry the current figures -->

#268 persists which task is in progress: `tower_mission` gains the optional
`task_start` and `task_stop` fields, and a task carries a fourth status,
`in_progress`, in the existing task array (state schema v5, no migration).
`MissionInput` grows by 884 advertised bytes, so the profiles that mount it are
re-measured: `tower` 15 tools / 26,395 B, `worker` 6 / 16,753 B, `host:active`
31,217 B, `preset:worker` 18,723 B, and `preset:survey` /
`preset:survey-sandbox` 17,538 B each; the `reviewer` preset does not mount
`tower_mission` and stays 6 / 7,864 B. The all-on build surface reaches 41,033 B.
No tool count moves.

#285 adds no advertised input-schema or description bytes. Recording each cancelled Tower call as one `cancelled` activity row and exposing the per-mission `cancellationsLastHour` count in the status projection are runtime activity/output behavior; the advertised surface measures `name`, `description` and `parameters` only. The baseline's `profileBytes.decisions` carries the dated no-op audit decision under [ADR 0004](../adr/0004-surface-budget.md).

<!-- tower-surface-sync:start surface-budget-exposure-gate -->
`scripts/surface-baseline.json` carries these as a top-level `profileBytes`
block, measured as the UTF-8 bytes of the advertised `name`, `description` and
`parameters` fields in fixed key order, over the surface each profile actually
sees: the host ladder over the default host-admitted session surface (the
2 default registered tools minus the #163/#202 role tools), the presets over
their allow-lists intersected with the mounted surface, all from the same
shipped-surface load `surface:check` already uses, and printed as the
`surface: profile bytes:` line. The all-on build surface and the default-mounted
count are stored top-level under `build` (`tools`, `bytes`, `mountedTools`) and
validated against the same live measurement; they are build-surface facts, not
session profiles. Any drift needs a dated decision in the `profileBytes` block
(or an updated `build` entry when the build figure moves); growth additionally
needs one that names an existing ADR under `docs/adr/` (`profile-bytes-growth`).
`tests/exposure.test.mjs` also enforces that every registered tool has a phase
row ("no implicit all"), that every legal mission transition's driving tool is
exposed to the profile that owns it, and that the host ladder stays on the
default host-admitted surface (2 tools / 1,564 B) rather than the 3-tool build
surface (review R103).
<!-- tower-surface-sync:end surface-budget-exposure-gate -->

#121 also shrank the config surface: the seven capability `tools.expose*` keys
and `dev.hotReload` became component rows, so config keys went 64 → 56 and
sections 15 → 14. Sections keep the ADR 0004 cheap-shrink rule. #136 shrank the
config keys once more, 56 → 55: `tests.enabled` was a second switch over the
`tower-tests` component row, so the row is now the only switch and the key is
gone (a config that still writes it fails with `config-unknown-key`). #133 and
#135 shrank it again, 55 → 53: `docs.board` and `archive.enabled` were the same
kind of second switch over the new `tower-board` and `tower-archive` rows, so
each row is now the only switch and both keys are gone (a config that still sets
either fails with `config-unknown-key`, and the upgrade note names the replacing
row).

Since #138 that 64 → 53 history is one dated decision in
[`scripts/surface-baseline.json`](../../scripts/surface-baseline.json), and the
config-key count is two-way: a later increase **or** decrease needs its own
decision naming an ADR, unlike sections and tools. The same wave makes the gate
import `OPERATIONAL_TOOLS` instead of scraping it, discover every shipped
`cordis.patch.yml` in both directions, review the non-boolean behaviour knobs
(`spawn.requireLease`, `tests.admission`, and now `review.mode`), and refuse a row
config outside its component's `allowedOverrides`.

#M39 grew the config surface by exactly one, 53 → 54: `review.mode`
(`off`/`optional`/`required`) is the review policy, and the deprecated
`review.requireReview` boolean stayed accepted for one release as a normalized
alias. It is not a fifth component row: `preset-tower-reviewer` remains a
capability row and `review.mode:off` simply leaves it unused (no `tower_review`,
no reviewer spawn, no review blockers). The dated decision records both the new
key and why the old boolean was not removed in the same release.

#M42 reclassifies the deprecated alias from `forbidden-to-disable` to `core` in
the component surface: it is policy configuration and a compatibility alias, not
a capability a row may switch. The policy is one tri-state control on the
plugin-page form, not a row and not one row per mode; the review gate in
`required` mode, its tip-bound evidence and the exemption path remain
non-disableable. The component and config-key counts do not move (11 visible
components, 54 keys).

#148/#149 grow the surface by exactly one key and one visible component,
recorded in [ADR 0006](../adr/0006-mission-shapes.md): config keys 54 → 55,
sections stay 14, components 11 → 12. A first cut of the shape work added three
keys and a `survey` section, then contracted 57 → 55 before release in a second
dated decision: a survey's preset is shape-owned
(`SHAPES.survey.spawn.defaultPreset`), so a `spawn.surveyPreset` key could only
disagree with the registry, and `survey.sandbox` advertised a placement W1 does
not implement. What remains is `spawn.surveyModel`, the optional model route for
survey workers (the survey row owns the capability, not the key name). The
`tower-survey` row is the switch: off means surveys cannot be planned and no
survey agent is dispatched; build missions are unaffected. No existing key
changed class.

#148 W2 implements the detached survey sandbox, so it restores exactly the
placement key that W1 correctly withheld: `survey.sandbox` (`none`|`detached`,
default `none`) returns as tuning, and `gates.requireFreshSurvey` (default
`false`) joins it as merge-gate strictness; config keys 55 → 57 and sections
14 → 15. It
is not a capability: the `tower-survey` row stays the single switch and the
sandbox preset is an internal child of it, so the visible component count does
not move (12). `spawn.surveyPreset` stays removed: the shape resolves the preset
from `survey.sandbox`, so the key could still only disagree with the registry.

#149 W4 contracts the config surface by one: config keys 57 → 56. `tests.autoChecks`
only chose whether a discovery projection was copied into the completion report,
and that copy was the second evidence shape the W4 audit removed. The receipt in
`mission.testRuns` is the one evidence record now, so the switch had no meaning
left; it is deleted rather than kept as a dead tuning key. Sections and the
visible component count do not move.

#M66 retires the alias itself: config keys 56 → 55. `review.requireReview` was
accepted for one release (#M39) and is now removed, so a config that still
writes it fails with `config-unknown-key` and a dated upgrade note naming
`review.mode` and the `true → required` / `false → optional` mapping. The
surviving key keeps the same three modes; the review gate, the reviewer preset
row and the exemption path are unchanged. The component surface drops the alias
row with it (55 classified config keys), while the visible component count
stays 12.

#M76 (W5-B) bounds the append-only activity log and grows the surface by exactly
two tuning keys and one section, recorded in
[ADR 0007](../adr/0007-bounded-activity-log-rotation.md): config keys 55 → 57,
sections 15 → 16, while the visible component count stays 12. The two keys,
`activity.maxBytes` (default 4 MiB, `0` disables) and `activity.retention`
(default 5 segments), are adapter policy: rotation is always on by default, the
live file is renamed to a numbered segment rather than truncated, and the
activity-tail reads behind `tower_inspect`'s `status` view (dashboard and mission detail)
follow the segments; `tower_complete` and `tower_inspect`'s `roster` view do not read the
activity log, while `tower_inspect`'s `doctor` view inspects every segment read-only for its
size accounting. No
capability row or tool appears or disappears, so neither the component nor the
tool count moves.

#224 recovers the lock-holds half of that same decision from the abandoned 2.9.9
mission branch and applies it to `lock-holds.jsonl`: config keys 60 → 62,
sections 16 → 17, while the visible component count stays 13, the tool count
stays 23 and every profile byte ladder is unchanged. The two keys,
`lockHolds.maxBytes` (default 4 MiB, `0` disables) and `lockHolds.retention`
(default 5 segments), are adapter policy in exactly the `activity.*` sense,
recorded in the same [ADR 0007](../adr/0007-bounded-activity-log-rotation.md):
the live file is renamed to a numbered segment rather than truncated, the
release path never fails because rotation failed, and the lock-holds doctor row
reads at most one bounded 64 KiB sample, newest files first (the live tail, then
the newest segments), instead of parsing the whole log. No capability row or
tool appears or disappears, so neither the component nor the tool count moves.

#271 grows the surface by exactly one tuning key and the section that holds it:
config keys 62 → 63, sections 17 → 18, while the visible component count stays
13, the tool count stays 23 and every profile ladder is unchanged. The key,
`diagnostics.timing` (boolean, default `false`), is the opt-in per-call timing
envelope: when it is on, every Tower tool result and every refused Tower call
carries `{ requestedAt, completedAt, durationMs }` in epoch milliseconds, and
the two mode guards name the same envelope in their denial reason. It adds no
tool, row, state field or activity record and is off by default, so the only
surface cost is the key and the section. Recorded as a growth decision in
[ADR 0004](../adr/0004-surface-budget.md).

#348 grows the surface by exactly four tuning keys and the section that holds them: config keys
63 → 67, sections 18 → 19, while the visible component count stays 13, the tool count stays 23 and
every profile ladder is unchanged. The keys are `perf.syncP99TargetMs` (natural, 1..600000, default
1000: advisory sync call p99 SLO target), `perf.asyncAcceptanceP99TargetMs` (natural, 1..600000,
default 200: advisory async acceptance target, reported as not applicable by the sync-only #347
harness), `perf.ciCoarseCeilingMs`
(natural, 1..600000, default 30000: coarse absolute ceiling of the dual CI gate. The
M291 baseline sizing row with worst p99 11,150 ms is **historical**, from the #348 decision time,
not the current committed baseline: the current `scripts/perf-baseline.json` is #417 baseline v2,
recaptured as coherent runner-class captures. The primary capture is the complete 84-row Linux CI
measurement on GitHub-hosted `ubuntu-latest` (`github-actions:ubuntu-latest:ubuntu-26:linux-x64:node24`,
clean source `7e321da`, `--reps 15 --warmup 2`, including the measured read-only `repo.cleanup` row),
with worst p99 276 ms, so 30,000 ms is about 108× that worst row. A separate complete local Windows
capture is stored explicitly in `additionalCaptures`, never spliced into or compared with the Linux
capture; same-class comparison only, and every row/capture carries runner-class provenance. The
earlier mixed-host 84-row baseline (Windows `15a23d2` plus separately recaptured Linux cleanup rows),
M323 recapture of 78 rows from `c3ef7d5` with worst p99 389 ms and the #349 90-row `dad096a`
direct-tool baseline with worst p99 252 ms are history only. The ceiling is a coarse catastrophic
bound, not the 300 ms Phase-1 goal or the 1000 ms sync target; `perf:gate` does not enforce 300 ms
and never scales the ceiling by runner load) and `perf.baselineRegressionTolerancePct`
(natural, 0..1000, default 200: relative regression tolerance against the same-runner-class
committed baseline capture; for a positive tolerance it also requires exceeding the fixed 50 ms
absolute noise floor for sub-noise baselines, `allowed = baseline + max(baseline × pct / 100,
50 ms)`, and the row's median p50 must exceed its own allowance too, so a single shared-runner spike
is reported as a `[tail-spike]` note while a sustained slowdown still breaches; a positive tolerance
explicitly scales allowances by the in-job timer reference sample when the runner is loaded, reported
as `[runner-load]`, without scaling the absolute ceiling; `0` stays strict, uses no floor, no median
bound and no load scaling).
They are tuning knobs read by the benchmark report consumer, the advisory doctor `perf-latency`
row and the standalone CI perf gate; none adds a tool, component row, state field or activity
record. Recorded as growth decisions in
[ADR 0017](../adr/0017-latency-slos-and-perf-gate.md).

## Config keys

| Key | Class | Note |
|---|---|---|
| `section` | core | Legacy alias for `mode.promptSection`; changes the Tower-mode prompt contract. |
| `allowAgentControl` | core | Legacy alias for `mode.allowAgentControl`; decides whether the model may toggle the mode. |
| `init.autoGitInit` | tuning | Repository bootstrap convenience; safe default is off. |
| `init.snapshotDirty` | tuning | Baseline snapshot convenience; tracks dirty state explicitly. |
| `init.autoExclude` | tuning | Keeps generated artifacts out of user dirt without touching `.gitignore`. |
| `mode.promptSection` | core | Replaces the whole Tower-mode prompt text. |
| `mode.sectionAppend` | tuning | Appends team conventions to the prompt. |
| `mode.allowAgentControl` | core | The human-owned-mode toggle described by ADR 0003. |
| `mode.autoPauseGoal` | core | Entering the mode pauses an active goal; exit never resumes it. |
| `mode.requireResumeAuthorization` | core | Guards resuming a user-paused mission. |
| `mode.requireHumanAckOnFirstEntry` | core | First entry can require an explicit human ack. |
| `mode.workspaceLock` | core | One Tower session per repository is a safety contract. |
| `mode.workspaceLockScope` | tuning | Chooses whether read-only tools skip the workspace lock. |
| `mode.planModePolicy` | core | Entering Tower mode either clears plan mode or refuses. |
| `mode.ralphPolicy` | core | Entering Tower mode with a live Ralph loop stops it (recording the release) or refuses the entry. |
| `mode.workspaceStaleMs` | tuning | Stale window for the advisory workspace lock. |
| `mode.heartbeatMs` | tuning | Heartbeat interval while the mode is on. |
| `mode.denyTools` | core | The denied-tool list is part of the mode guard. |
| `mode.storePath` | niche | Custom mode-store location added for one deployment workflow. Removal note: derive the path from `$DSH_HOME` in the next minor; no in-tree caller sets this key. |
| `mode.maxEntries` | tuning | Bounds the persisted mode store. |
| `mode.lockTimeoutMs` | tuning | Bounded wait for the cross-process state and mode locks. |
| `review.mode` | core | The review policy itself (`off`/`optional`/`required`); the only review policy key since 2.8.0. |
| `review.maxRoundsPerReviewer` | core | Caps review rounds; changes the review lifecycle. |
| `merge.timeoutMs` | tuning | Default merge timeout; a per-call value wins. |
| `merge.maxBufferBytes` | tuning | Captured merge output buffer. |
| `git.timeoutMs` | tuning | Default Git command timeout outside merge. |
| `worktrees.root` | tuning | Default worktree placement. |
| `worktrees.autoCleanup.enabled` | tuning | Nested `worktrees.autoCleanup` master switch for automatic cleanup policy (boolean, default true; #406/#403). False disables automatic cleanup only; explicit teardown, state commits, merges and the scheduler keep their existing behaviour. Not a component row. |
| `worktrees.autoCleanup.includeAbandoned` | tuning | Nested opt-in extension for abandoned missions' main worktrees and review checkouts (boolean, default false; #406/#403). Independent of the other four booleans and never required for survey sandboxes. Not a component row. |
| `worktrees.autoCleanup.includeSandboxes` | tuning | Nested category preference for finished surveys' disposable detached sandboxes (boolean, default true; #406/#403), independent of the other four booleans. Not a component row. |
| `worktrees.autoCleanup.includeReviewCheckouts` | tuning | Nested category preference for review checkouts still recorded on roster entries (boolean, default true; #406/#403), independent of the other four booleans. Not a component row. |
| `worktrees.autoCleanup.includeLeftovers` | tuning | Nested category preference for empty or Tower-link-only leftover directories under the worktree root (boolean, default true; #406/#403), independent of the other four booleans; unrecorded registered worktrees stay advisory only. Not a component row. |
| `spawn.workerPreset` | core | Chooses the tool surface a worker receives. |
| `spawn.models` | tuning | Profile-owned named model pool alias → `{provider, model, description?, reasoningEffort?, maxTokens?, fallback?}`; direct fallback is deduplicated, bounded to four candidates including the primary and never recursive. Governance stays elsewhere: a repository config cannot define models, and every alias must fit the live Host allowed routes (ADR 0027). |
| `spawn.defaults` | tuning | Profile-owned default selections `{worker, reviewer, survey}`, each a defined `spawn.models` alias or `inherit`; omitted inherits the parent/tower model. It is the only routing selection a repository config may set (ADR 0027). |
| `spawn.followMain` | tuning | Profile-only boolean (default false): when true, expose the reserved `inherit` choice in `tower_script` runtime context. `inherit` remains accepted in defaults and per-spawn `spawnModel` regardless (ADR 0027). |
| `survey.sandbox` | tuning | Placement only: shared read-only checkout (default) or a disposable detached sandbox. The tower-survey row is still the switch. |
| `spawn.reviewerPreset` | core | Chooses the read-only reviewer surface. |
| `spawn.maxDepth` | tuning | Subagent depth requested at spawn. |
| `spawn.provider` | tuning | Provider route for spawned agents. |
| `spawn.maxLiveWorkers` | core | Resource-safety cap on live workers. |
| `spawn.staleMs` | tuning | Roster staleness window before merge is blocked. |
| `spawn.maxWaitMs` | tuning | Retained for configuration compatibility only; accepted and validated but ignored since blocking spawn waits were removed in 3.0.0 (ADR 0025). |
| `spawn.preflightTimeoutMs` | tuning | One deadline for the whole `tower_spawn` pre-flight (queueing plus every read before the roster reservation); expiry refuses with `phase` and `elapsedMs`. |
| `spawn.requireLease` | niche | Advisory-lease gate added for one multi-agent workflow. Removal note: fold into `tower_resource` policy in the next minor unless a second workflow uses it. |
| `spawn.rule` | core | Profile-global operating rule `{enabled,text,requireApproval}`. Enabled text is injected literally into `tower_script` runtime context without interpolation; only the tower can edit `text` through the human-gated `rule.set` when `spawn.agentCanEditRule` is true. A repository config cannot define rules. Governance, not a component (ADR 0026/0027). |
| `spawn.agentCanEditRule` | core | Permission rule (default false): whether the tower role may call `rule.set` for text-only operating-rule edits. Profile-only; a repository config cannot set it. Never a capability switch or self-granted permission. |
| `spawn.nodeModules` | tuning | Dependency visibility for a spawned worktree: `none` (default) leaves it without `node_modules`; `link` creates `<worktree>/node_modules` as a junction to the baseline checkout's installed dependencies and records it so teardown only ever unlinks that link. Placement tuning, not a capability row; a missing target refuses the spawn. |
| `send.maxPerMinute` | tuning | Process-local advisory message rate limit; zero disables it. |
| `send.interruptDefault` | tuning | Default for the interrupt-before-deliver flag. |
| `tests.admission` | core | Chooses when repository code is executed. |
| `tests.timeoutMs` | tuning | Per-run discovery budget shared by every command in one discovery run. |
| `tests.maxBytes` | tuning | Captured discovery output cap. |
| `tests.allowPackageDiscovery` | core | Allows repository code to execute; a security contract. |
| `gates.requireChecks` | core | Requires completion evidence before merge. |
| `gates.requireTests` | core | Requires a test receipt before merge. |
| `gates.allowReviewExemption` | core | Allows a review exemption and its reason. |
| `gates.requireFreshSurvey` | core | Promotes the survey-stale dependency warning to a merge blocker; `false` keeps it advisory. |
| `gates.maxReportBytes` | tuning | Report size cap; the refusal itself is not configurable. |
| `docs.boardLocation` | tuning | Chooses where the board is written; whether it is written is the tower-board row. |
| `archive.afterDays` | tuning | Archive age threshold; archival itself is the tower-archive row. |
| `archive.maxMissions` | tuning | Hot terminal-mission cap. |
| `activity.maxBytes` | tuning | Rotates `activity.jsonl` at this size; `0` disables rotation. Enforced by the store adapter, not a capability switch. |
| `activity.retention` | tuning | Number of rotated activity segments kept; the newest history survives. |
| `lockHolds.maxBytes` | tuning | Rotates `lock-holds.jsonl` at this size; `0` keeps one unbounded file. Enforced by the store adapter, not a capability switch (#224). |
| `lockHolds.retention` | tuning | Number of rotated lock-holds segments kept; the newest history survives (#224). |
| `leases.ttlMs` | tuning | Default advisory lease lifetime. |
| `dev.reloadDelayMs` | tuning | Delay so a tool result is delivered before reload. |
| `dev.reloadRequiredIds` | niche | Loader ids added for one linked-profile development setup. Removal note: derive the required ids from the bundle manifest in the next minor. |
| `diagnostics.timing` | tuning | Opt-in per-call timing envelope: when on, tool results, refusals and guard denials carry `{ requestedAt, completedAt, durationMs }`. Off adds no field and nothing is persisted (#271). |
| `perf.syncP99TargetMs` | tuning | Advisory SLO target (default 1000, range 1..600000) for each synchronous call-SLO row's p99; compared by the benchmark report consumer and the doctor `perf-latency` row, never asserted as a hard shared-runner CI target (#348). |
| `perf.asyncAcceptanceP99TargetMs` | tuning | Advisory async acceptance SLO target (default 200, range 1..600000); validated and reported as not applicable because the #347 harness records only synchronous call rows and measures no async tool (async tools exist since 2.13.0). Async admission stays ADR 0013's gate, separate from this key (#348). |
| `perf.ciCoarseCeilingMs` | tuning | Coarse absolute p99 ceiling (default 30000, range 1..600000) enforced by the dual CI perf gate for catastrophic regressions; about 108× the 276 ms worst row (`many-worktree/tower_script[cleanup]`) of the committed baseline v2 primary Linux CI capture (84 coherent `tower_script` rows on GitHub-hosted `ubuntu-latest`, `ubuntu-26`, linux-x64, Node 24, clean source `7e321da`, `--reps 15 --warmup 2`). Baseline v2 names one coherent runner provenance per row/capture; a separate complete local Windows capture is kept in `additionalCaptures`, cross-class comparison is an explicit error, and mixed-host rows cannot be committed. The earlier mixed-host 84-row baseline, M323 `c3ef7d5` 78-row 389 ms recapture, #349 90-row `dad096a` 252 ms baseline and M291 11,150 ms sizing row are historical, not current; a breach fails unless an explicit dated waiver covers the exact row and class. Not the 300 ms target; the gate does not enforce that target or scale the ceiling by runner load (#348, #349 rework, #417). |
| `perf.baselineRegressionTolerancePct` | tuning | Allowed relative regression above the committed baseline (default 200, range 0..1000) before the dual CI perf gate fails; with a positive tolerance a row regresses only when measured p99 and median p50 each exceed allowed = baseline + max(baseline × pct / 100, 50 ms), so a lone p99 spike is an ignored `[tail-spike]` note (0 is strict p99 any-increase with no floor and no median bound), noise headroom for shared runners, separate from the SLO targets (#348, #349 rework F197, F199). |
| `ui.enabled` | tuning | Profile-only Web Client presentation switch (boolean, default true; #276, 3.0.0). False renders no Tower UI surface or UI dictionary entry while the review-policy settings form, config validation and every host capability keep working. It replaces the retired `tower-ui` component row as configuration, not as a capability row. |
| `scheduler.enabled` | tuning | Autonomous mission-DAG scheduler master switch (boolean, default true; ADR 0018, #263). Off disables only automatic advancement through internal services; direct manual `tower_script` paths, gates and the plan state remain. Not a capability row. |
| `scheduler.autoMerge` | tuning | Opt-in automatic merge after the existing gate passes (boolean, default false; ADR 0018). False surfaces a gate-clear mission as awaiting explicit merge; true calls the same internal gate and holds refusals, never bypassing review/acceptance/blockers. |
| `scheduler.fallbackIntervalMs` | tuning | Host-internal bounded fallback tick interval (natural 1000..3600000, default 30000); never a model-facing wait/poll/sleep surface. |
| `plan.autoReview` | tuning | Adversarial plan auto-review settings `{enabled, reviewerPreset, reviewerModel, maxRounds, timeoutMs, onReviewerError:"needs-human"}` (ADR 0021, #267). Default off: no plan/spawn behaviour change when off; when on it is a fail-closed review gate before the first spawn of each plan revision. Not a component row. |
| `forge.provider` | core | Tower-owned forge provider selection (`none` default = branch-only and forge off by default; `github` enables the built-in REST + gh CLI fallback adapter, ADR 0020/#266). Not a component row; holds no credential or token. |
| `forge.remote` | tuning | Git remote name pushed by PR landing (default `origin`); its configured URL must resolve to a credential-free GitHub `owner/repo`. |
| `landing.default` | core | Repository default landing mode for newly planned missions that omit `landing` (`branch` default; `pr` requires provider/remote/credential and the Tower review gate and refuses up front otherwise, never auto-falling back, ADR 0020/#266). Existing missions keep their stored mode. |
| `landing.mergeMethod` | tuning | PR landing provider merge method (`merge` default, `squash`, `rebase`); the forge records the provider landed commit with a head-SHA guard. Not a new capability row or tool. |

## Tools

Tools are `core` when the product does not work without them and `optional` when
a component row (`tower-batch`, `tower-import`, `tower-leases`, `tower-tests`,
`tower-hmr`), `mode.allowAgentControl`, or the dev mode can legitimately remove
them from the surface. `tower_inspect`'s `doctor` view and `tower_recover` are core: #122 made
them mandatory for every configuration.

| Tool | Class | Note |
|---|---|---|
| `tower_mode` | core | Reads the session stance; writes enter/leave/takeover with `active`; `mode.allowAgentControl:false` refuses writes (ADR 0003). Direct tower-only tool. |
| `tower_reload` | optional | Dev-only direct tower-only reload tool; component `tower-hmr` (shipped off). |
| `tower_script` | core | Sole model-facing orchestration entry for all five roles (ADR 0026): one strict `{code,timeoutMs?}` input; role-filtered `tower.*` methods are generated from the facade ACL matrix and documented in `tower-script.generated.md`. |

## Merged Web UI (#276, M325, 3.0.0)

The separate private `ui-bundle` package identity (`dsh-tower-ui`), its own version, its `cordis.patch.yml` row (`tower-ui`) and its package locale metadata are retired. The Web UI now ships inside the root `dsh-tower` bundle as one client entry; the internal chunks are not exported or counted as a component row. The component surface records `components` **13 → 12** (a dated contraction decision in `scripts/surface-baseline.json`) and the config surface adds one profile-only tuning key `ui.enabled` (boolean, default true) in its own `ui` section. This M325 step moved config keys **69 → 70** and sections **19 → 20**; the later scheduler/plan-review and forge/landing waves bring the final 3.0.0-rc.1 surface to **78 config keys / 24 sections**, **3 tools** (2 mounted by default), **64 `tower_script` methods** and **12 visible components**. The key `ui.enabled` is a presentation switch classified `optional-config` with a dated tuning-only exemption in `scripts/component-surface.json`; it removes no host tool, state, gate or capability, and the settings form stays available when it is false. A legacy profile that still lists the old separate UI bundle is warned by doctor for one minor compatibility window (3.0.x; remove before 3.1.0), and the root client ignores its own duplicate UI surfaces while the legacy module is registered so they can never double-register.

## Model pool routing and runtime context (#359, M324)

ADR 0027 replaces the removed `spawn.workerModel`, `spawn.reviewerModel` and
`spawn.surveyModel` keys with the profile-owned `spawn.models`, `spawn.defaults`
and `spawn.followMain` triple above. That is a neutral **three-for-three route
replacement**: the M324 step moved config keys **69 → 69** and left sections at
**19**. The earlier M323 facade step had already moved keys **67 → 69** by
adding the two rule/permission keys `spawn.rule` and `spawn.agentCanEditRule`;
the routing change did not replace those rule keys. After M324, the separate
M325 `ui.enabled` key moved keys **69 → 70** and sections **19 → 20**, the
scheduler/plan-review waves moved keys **70 → 74** and sections **20 → 22**,
and the forge/landing wave moved keys **74 → 78** and sections **22 → 24**,
bringing the final 3.0.0-rc.1 surface to **78 config keys / 24 sections**. The
advertised `tower_script` input schema is byte-identical (`{code, timeoutMs?}`,
931 schema bytes in the tower profile): per-spawn selection is a single optional
`spawnModel` field on `agent.spawn` and `agent.takeover` only, and no other
method or planned mission item accepts it.

The routing surface's only new prompt cost is live Host runtime context,
outside the method schema. On each request Tower contributes bounded current
alias names, descriptions and reasoning-effort values (at most 3,500 characters
for the pool section, including the reserved `inherit` entry only when
`spawn.followMain` is true) plus the enabled operating-rule text verbatim (at
most 12,000 characters); the rendered block is capped at 16,384 characters,
carries `interpolate: false`, stays stable in schema as config changes and
picks up volatile rule edits on the next request. Unknown or unavailable
routing and catalog facts never expand this budget.

## Non-goals

This is a measurement and a brake, not a cleanup epic. The numbers report the
surface; they do not decide which key is bad.

Enforced by: `scripts/surface-baseline.mjs` and `domain/surface.js`; tests in
`tests/surface.test.mjs`; gates: `npm run surface:check` and, for the component
axis, `npm run docs:check:components`.

## One stored source and `surface:sync` (#340)

`scripts/surface-baseline.json` is the only stored copy of the advertised surface
figures: the four counts under `surfaces`, the #163 name/byte profiles under
`profiles`, the #164 byte ladder under `profileBytes`, and the all-on build facts
under `build` (`tools`, `bytes`, `mountedTools`, plus the date of the entry).
`tests/surface.test.mjs` reads the baseline-owned counts and build facts from
that JSON at run time instead of keeping its own copies, and still measures the
live surface independently. The migration is not universal: other fixture suites
(authorization, cancellation, mount-smoke) still pin literals and must be updated
by hand when a surface count moves.

Eight derived prose blocks — the two role×phase paragraphs in
[README.md](../../README.md) and [README.en.md](../../README.en.md) and six
blocks in this page — sit between `tower-surface-sync:start <id>` and
`tower-surface-sync:end <id>` markers (HTML comments) and are generated from the
stored figures. Do not hand-edit a figure inside those markers: change the
baseline through the normal dated decision first, then run `npm run surface:sync`
to propagate the stored figures into every marked block. Other prose that quotes
live figures is hand-written and is not generated by sync; edit it yourself when
a count moves. The prose scan reads only the forms it recognizes on a single line
(see the scanned-spelling block below): a readable figure that disagrees with the
stored or live figures fails `npm run surface:check` and `npm run docs:check`.
Unrecognized counts stay outside that guard: the README tool-count headings are
checked only by `docs:check`'s separate heading rule, English phrases such as
"18 core tools" or "18 of those tools" are not read as figures, and the Chinese
default-profile counts ("默认 profile 实际注册 18 个", "只挂载其中 15 个") are
read by neither gate. Keep those hand-written lines current. Sync only rewrites
prose from the stored values; it never edits the baseline, measures a new value
or invents a dated decision. The mission that moves a figure still authors the
baseline entry and its dated decision, including a re-pinned `build` entry when
the build figure moves. The stored figures are also validated against the live
measurement, so a stale `build` or `profileBytes` entry is a gate finding even
before the docs are synced.

The prose-scan coverage is deliberately narrow: `npm run docs:check` (through
`scripts/check-docs.mjs`) scans every current-facing markdown page — the
`docs/**` tree except `docs/adr/`, the markdown `package.json` ships (the
READMEs, CONTRIBUTING, COMPATIBILITY, GLOSSARY, PRINCIPLES, SECURITY, the
`skills/*.md` briefings, `ui-bundle/README.md`) and `tests/README.md` — for
recognized tool totals and input-schema byte counts, and fails on a recognized
figure it cannot account for against
[`scripts/surface-baseline.json`](../../scripts/surface-baseline.json) plus the
live default-profile and all-rows-on counts. `npm run surface:check` runs the same
scan. `docs:check` additionally checks the README tool-count headings;
`surface:check` does not run that heading rule.

<!-- tower-surface-sync:start surface-budget-scanned-spelling -->
The scanned spelling is exact, because a prose gate is only honest about the forms
it actually reads. A byte count is read as the number, an optional thousands
separator, then `B`, `input bytes` or `bytes` (`1,874 B`, `931 input bytes`,
`386 bytes`). A tool total is read as `N tools`, `N mounted tools`, `N 个工具`
or `N-tool`, and as the verb-first `mounts N` / `mounted N` / `mounting N`,
`registers N` / `registered N` / `registering N` and `advertises N` /
`advertised N` / `advertising N`; those verbs are read as a
tool count in every inflection they take, because in these pages they never mean
anything else — a page that means something else by them fails and is reworded,
which is the safe direction. Numbers that only look like a figure are not figures
and stay unscanned: `45 tool error codes`, `45 个工具错误码`, `21 个工具形别名`,
`28/28`, and a bare Chinese `N 个` with no 工具 after it (`21 个之中`).
<!-- tower-surface-sync:end surface-budget-scanned-spelling -->

Two forms are deliberately outside the gate. `docs/adr/**` records what a
decision measured at the time and is never re-measured, so the ADRs' own
tool-count and byte figures — including their verb-first spelling — are not
scanned. And a figure wrapped across a line break is invisible, because the lexer
reads one line at a time: write a claim's figure on one line. A historical
measurement stays readable only behind a dated
`<!-- tower-surface-history YYYY-MM-DD: reason -->` marker whose figures are
recorded in the baseline; a fenced sample of tool output needs
`<!-- tower-surface-sample: reason -->`.

<!-- tower-surface-sync:start surface-budget-mounted-count -->
One count is recorded alongside the build surface: **how many tools the default
profile mounts**. `scripts/surface-baseline.json` stores it as `build.mountedTools`
and `npm run surface:check` compares it with the live measurement, so the one live
figure (`mounts 2`) is checked like any other. Where the count
matters, the derivation is also written out (`mounted all of the 3 except those
1 optional rows`), which is why the prose repeats it instead of hiding it.
<!-- tower-surface-sync:end surface-budget-mounted-count -->
