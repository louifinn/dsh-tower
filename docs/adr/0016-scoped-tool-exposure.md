# ADR 0016: Tool exposure on a registry host is a per-agent restriction

- Date: 2026-12-14
- Status: Accepted
- Deciders: Tower owner (accepted 2026-12-14); proposed after the 0.3.0-rc.1 compatibility probe (#329)
- Ref: #329, #280, #282

## Context

ADR 0009 made exposure a role × phase gate evaluated on a step-time condition: every tower tool is
registered once with `ctx.tools.register(definition, { when })`, and the host resolves that predicate
once per model step, freezing the admitted set for the step. The gate only subtracts, fails open, and
hides a tool the same way a missing tool is hidden — `UNKNOWN_TOOL`, not a refusal.

DSH 0.3.0 replaced the tool-executor interface with Native and PTC registries, and the release notes
say custom plugins must migrate. The relevant surface is `@deepseek-ai/dsh-tools@0.3.0-rc.1`:
`register(tool)` takes one parameter (`lib/index.js:477`), and nothing in `dsh-tools`,
`dsh-agent-loop` or `dsh-agent-tool-presentation` reads a `when` field or a second argument. The
condition Tower still passes is neither refused nor honoured — it is silently dropped.

Measured on 2026-12-14: a real mount on 0.3.0-rc.1 loads `18 of 18 tower tools, 3 skills, 4 presets,
/tower present, 1 bundle row` (the probe needed `getAll()` instead of the removed `schemas()`; fixed
in PR #330). So registration survives; visibility does not. Handlers still call `authorizeCall`, so a
forbidden actor is refused with `not-authorized` — what breaks is the guarantee that a tool its role
may not use is absent from the model's list and from the system prompt.

The registry itself offers the replacement. Registrations belong to the calling scope and reach the
root that scope selects (`lib/types/index.d.ts:36-97`); `restrict({ allow, deny })` masks inherited
tools for one scope and returns the disposer that lifts it (`lib/index.js:573-585`). Host plugins
already gate this way: `dsh-agent-team` subscribes to `agent/created` (`lib/index.js:764`), and other
components install per-agent masks with `masks.set(agent, agent.ctx.tools.restrict({ deny: … }))`
(`dsh-agent-tool-presentation/lib/index.js:2544`, `:2693`). `agent/disposed` (`dsh-agent-team`,
`:168`) is the matching teardown event.

## Decision

1. **Keep the registration as it is.** Each tool stays registered once in the plugin's scope, and the
   `{ when }` argument stays — a host that honours it keeps ADR 0009's step-time semantics, and a host
   that ignores it loses nothing.
2. **Add one mask per live agent on a registry host.** On `agent/created`, compute the names the agent
   may see from the same facts the gate reads (preset role, Tower mode, state existence), then call
   `agent.ctx.tools.restrict({ deny: everyTowerToolName − allowed })` and keep the disposer; dispose it
   on `agent/disposed`.
3. **The mask is a cache of the same decision, not a second policy.** When a fact the gate reads
   changes — `tower_mode` is toggled, the state file appears — the mask is disposed and recomputed, so
   the 0.3.0 surface converges on the next recomputation instead of drifting.
4. **Fail open, as ADR 0009 does.** If the facts cannot be read, or the API is missing, install no mask
   and keep the unconditional surface.
5. **Detect the capability, not the version.** Install a mask only when
   `typeof agent.ctx?.tools?.restrict === 'function'`; never branch on a host version string.

### Owner decisions (2026-12-14)

The five questions below were answered by the owner on the draft, all following the recommendation:

1. **Fidelity (Q1).** A per-agent mask that converges on the next fact change is accepted. Exposure
   stays step-time only on 0.2.x; on 0.3.x a mid-step change may leave one step with the previous
   mask, and the next recomputation fixes it.
2. **Denied set (Q2).** Strict: `everyTowerToolName − allowed`. Only the full subtraction reproduces
   "absent from the list and from the prompt".
3. **Unscoped surface (Q3).** The L1 ladder keeps deciding what the unscoped layer registers; preset
   roles get masks on top of it.
4. **Resume (Q4).** Install masks for `ctx.agents.list()` at subscription time, then follow
   `agent/created` and `agent/disposed`.
5. **Release vehicle (Q5).** The mask code ships in 2.11.0 with the pin still at `0.2.2-rc.5`; the pin
   moves in a follow-up patch once a live mission and a UI card check pass on 0.3.x.

## Consequences

- On 0.2.x the step-time predicate stays the gate. On 0.3.x an agent sees exactly the tools its role
  may use; a denied tool does not appear in the model list, and its guidance section does not render
  (`guidanceText` filters the section by the scope's registrations, `lib/index.js:508-515`).
- Refusal remains the only authority: the mask subtracts visibility and grants nothing.
- One `agent/created` subscription and one effect per live agent. A recomputation costs one pass over
  the registered tower names (23 today), and only on a fact change.
- Fidelity is coarser than a step-time predicate. A fact change that lands mid-step can leave that step
  with the previous mask — acceptable on 0.3.x and recorded here so a later reader does not mistake it
  for a bug. On 0.2.x ADR 0009's per-step freeze still holds.
- The pin in `scripts/mount-smoke/host.json` stays `0.2.2-rc.5` until a live mission (spawn, briefing,
  interrupt, teardown) and a UI card check pass on 0.3.x.

## Rejected alternatives

- **Accept visibility and keep refusal (option 1 of #329).** The cheapest path, but it gives up the
  property ADR 0009 exists for: a hidden tool leaks nothing. Every registered tool would appear to
  every agent, including the module rows a profile has switched off.
- **Register one variant per role.** Registrations belong to the plugin's scope, not to an agent's, so
  the plugin would need one context per agent to do this; the scope mask is the API offered instead.
- **Install a filtering root registry.** A root registry is selected by the agent tree (`setRoot`), and
  a plugin does not own the root. Depending on one would break the moment another plugin selects a root.
- **Wait and stay on 0.2.2.** The host is already published as `next`; the migration cost only grows,
  and the mask work is small compared with keeping two registration models alive indefinitely.
- **Reimplement the gate as an `execute`-time check.** That is refusal, not hiding — exactly the
  distinction the first alternative gives up, and it would leave the prompt listing a tool the role
  cannot call.

## Open questions for the owner

Q1 (fidelity). Is the per-agent mask with recomputation acceptable on 0.3.x, or must exposure stay
exactly step-time there too — which would mean re-installing masks before every step instead of on fact
changes? *Recommended: accept the coarser fidelity, because a fact change is rare and the next step
recomputes anyway.*

Q2 (denied set). The current contract is an allow-list per role (`roleAllowsTool`) plus the phase
ladder for the host session. The mask is a deny-list of every other tower name. Should the deny set be
`allTowerTools − allowed` (strict) or only the tools whose guidance leaks a capability? *Recommended:
strict — it is the only shape that reproduces "absent from the list".*

Q3 (unscoped surface). The host session itself is not an agent with a Tower preset (`domain/exposure.js`
L1 ladder). On 0.3.x, does the unscoped layer need its own mask, or is the ladder only meaningful for
agents? *Recommended: keep the ladder on the unscoped layer by registering only the ladder-admitted
tools there, and mask per agent for preset roles.*

Q4 (resume). An agent resumed from a stored session may exist before Tower's subscription is installed.
Should the mask also be applied on `agent/resumed` (if the host emits it) and at subscription time to
every live agent? *Recommended: yes — install at subscription time for `ctx.agents.list()` results, then
follow the events.*

Q5 (release vehicle). Ship this in 2.11.0 with the pin still at 0.2.2-rc.5, then move the pin in a
follow-up patch once the live checks pass? *Recommended: yes — the mask code ships dark on 0.2.2 while
the pin bump waits for evidence.*

## Amendment: one allow-list, narrowed where it is applied (F188)

The decision above assumed the preset standing scope installs `restrict({ allow })`, so the per-agent
mask only had to subtract the #163 role-owned names and whatever the #164 ladder reported. The live
0.3.0 host showed the first half fails for a mundane reason:

- `tools.restrict({ allow })` throws when one name is not a restrictable inherited tool:
  `tools.restrict() names unknown inherited tools "skill"; known inherited tools: …` (`dsh-tools`
  0.3.0 `restrict()` validates `allow` against `this.names(scope).restrictable`).
- `skill` is not a tool on 0.3.0 (M253 measured 36 non-tower tools, none named `skill`) and every
  shipped allow-list names it, so every preset's `restrict({ allow })` threw. The preset policy has
  always caught and ignored that throw (ADR 0009 fail-open; the `catch` now lives in
  `applyPresetAllow` in `host/tool-profiles.js`), so the restriction was never installed and a
  `tower-survey` child kept all 37 tower tools.
- #164's ladder abstains for preset agents by design, and the role contract owns only three names
  (`tower_complete`, `tower_review`, `tower_verify`), so nothing else subtracted anything.

The amendment keeps the mechanism and fixes the two layers that can see the list:

1. **The preset narrows its own list before it restricts it.** `narrowPresetAllow(preset, restrictable)`
   (`domain/exposure.js`) filters `PRESET_ALLOWS[preset]` to `tools.names(ctx).restrictable`, and
   `applyPresetAllow(ctx, preset)` (`host/tool-profiles.js`) installs the narrowed list. One retired name
   can no longer drop the whole mask; the dropped names go to a bounded ledger (8 rows) that the
   `tool-masks` doctor row prints. A host without `names()` (the 0.2.x API) receives the list unchanged,
   a host without `restrict` stays a no-op, and an empty restrictable surface installs nothing (an empty
   `allow` would hide every tool).
2. **The mask on the agent's own scope subtracts the same list**,
   `deny = towerNames − (presetAllow(preset) ∩ roleAllowsTool ∩ exposed)`, so a preset row that fails,
   is skipped, or is not mounted still cannot leave a preset child with the whole surface. `presetAllow`
   reads the child session header's `agentPreset` and, when a header was never stamped, the
   `agentPresets` service's projection. A preset Tower does not ship (a configurable id) has no list, so
   the mask falls back to the role contract and the ladder — the pre-amendment behaviour. Intersecting
   instead of replacing keeps a narrower contract authoritative: an allow-list that admitted
   `tower_complete` still cannot widen the reviewer role.

Each mask derivation attempt is remembered too (20 entries) and reported read-only by the same
`tool-masks` row: a pass names how many agents carry a mask and what the last attempt subtracted; a
warn names the preset agents whose mask subtracted nothing, which is exactly the #F188 state. A host
without a scoped `tools.restrict` records `missing-api` and stays a pass — the 0.2.x `{ when }` surface
and the preset plugins govern there.

Still open: the preset policies keep swallowing restriction errors on purpose (ADR 0009 fail-open), so
a *different* future rejection — a name `names()` does not list, a host that rejects the filter shape —
still fails open. It is no longer silent: `applyPresetAllow` records the throw in the bounded failure
ledger and the `tool-masks` row names the preset and the reason. The two ledgers are what make a failure
visible; they are not a guarantee that it cannot happen.

## Addendum (2026-12-14): rc.2 preset-scope native tools (F189, #336)

The F188 amendment above narrowed each preset list to `names().restrictable`, which held on
0.3.0-rc.1 because the native tools were registered in the global layer. 0.3.0-rc.2 broke that
assumption. Its Web bundle disables the host-plane `tool-fs`, `tool-fs-search`, `tool-pwsh` and
`tool-skill` rows and the agent-preset registry mounts the providers inside each preset's own scope
(`createScope` → `mountPreset`). `tools.register()` therefore records `read`, `write`, `edit`, `glob`,
`grep` and `pwsh` as the preset scope's OWN layer. `ToolsService.names(scope)` builds `restrictable`
from the global and inherited layers only — own registrations are in `known`, never in `restrictable` —
and `names()` / `names(ctx)` called through the plugin ctx are unscoped global reads (the private
`names(scope)` method expects the dsh-scope key, which a ctx proxy is not). A real rc.2 package probe
reproduced the live symptom: `restrict({ allow: ['read', …] })` throws `unknown inherited tool "read"`
from the preset scope, while narrowing to the global restrictable set left only `tower_*` names in
`allow` and hid every native tool from a survey child.

The chosen mechanism is a host-shape choice made from what the registry reports, still without a
version check:

1. **Read the real scope.** `applyPresetAllow(ctx, preset)` finds the dsh-scope tag on the scoped ctx
   (a module-private symbol on its prototype chain; dsh-tower does not depend on dsh-scope) and also
   reads `names(scopeKey)` and `getAll(scopeKey)`. The offered namespace is the union of
   `getAll()`, `getAll(ctx)` and the scope-keyed read; fake hosts that expose only some of these are
   handled too.
2. **Keep the allow mask where it is expressible.** If restrictable covers the preset's live declared
   names — rc.1, or any host exposing them globally — `planPresetMask` returns the same narrowed
   `allow` list as before, dropping only genuinely missing names. A host with a null/absent namespace
   keeps the legacy full list; an actually empty restrictable surface with no offered namespace still
   installs nothing (the F188 pin).
3. **Invert the mask on rc.2.** When the host offers a namespace and a declared non-retired name is
   missing from `restrictable`, `allow` cannot express it (`deny` accepts any name). The plan becomes
   `restrict({ deny: offered − intendedAllow })`, installed on the preset ctx exactly where the allow
   restriction lived. A declared native name is never in that deny set, so it stays visible whether its
   provider registered before or after the policy row (EntryTree rows start concurrently); global
   non-allowed Tower tools such as `tower_spawn`, `tower_merge`, `tower_send`, `tower_review` and
   `tower_verify` are denied to every child below the preset. The agent-scope mask from the F188
   amendment is unchanged and keeps subtracting the Tower names by its own strict deny set.
4. **`skill` stays retired.** No rc.1 or rc.2 provider offers it, it is never added to `allow` or
   resurrected by the inversion, and the drop ledger still records it (the pure
   `narrowPresetAllow(preset, restrictable)` keeps its F188 contract for callers and tests).
5. **Doctor must not bless a dropped live tool.** Each drop-ledger row now carries `offered`, the
   subset of dropped names the host actually offered. `tool-masks` remains a `pass` for retired
   unknowns such as `skill`, but warns — naming the preset and the offered names — when an offered
   declared name was dropped, even if every live agent mask looks healthy. The rc.2 inversion itself
   drops no offered name, so the live rc.2 row passes with the native tools visible; the warning is the
   regression guard for any future host shape that still loses one.

Tests: `tests/preset-allow-rc2.test.mjs` pins all four shipped presets against an rc.2-shaped registry
(offered via `getAll`, `getAll(ctx)` or visible-only, plus late registration), the pure plan, the doctor
offer-drop warning, and a real `@deepseek-ai/dsh-tools@0.3.0-rc.2` + `dsh-scope@0.3.0-rc.2` + Cordis
probe that skips cleanly when those packages are absent. No host pin moved (#329 remains open).

## Addendum (2026-12-14, R321 F256-1): late-registered preset-scope tools

The rc.2 addendum above chose the inverted mask from the offered namespace read once when the preset
policy row ran. R321 showed that snapshot is not enough: installed
`@deepseek-ai/dsh-tool-fs@0.3.0-rc.2` defaults `applyPatch = config.applyPatch ?? config.edit` to true
and registers `apply_patch` alongside `read`/`write`/`edit`, and registers `read_image` through
`ctx.inject(['attachments'])`; tower-worker and tower-survey-sandbox mount the policy row before the
fs row with write/edit/readImage enabled, and no shipped preset declares `apply_patch` or
`read_image`. A name absent from the frozen offered snapshot was neither allowed nor denied, so a
child agent inherited it visible.

This addendum refines items 1 and 3 above without changing the accepted decision (status stays
Accepted; the F188 agent-scope mask and Q1/Q2/Q5 are untouched):

1. **First install uses the whole name picture.** The inverted deny set is
   `(getAll() ∪ getAll(ctx) ∪ getAll(scopeKey) ∪ names(...).known ∪ names(...).restrictable) − intendedAllow`
   minus the reserved `run_code`. On rc.2 `names(scopeKey).known` includes the preset scope's own
   registrations, so names registered before the policy row are denied from the start even if an
   offered read is partial. The three `names` reads are unscoped/ctx/scope-keyed like the offered
   reads; `known` and `restrictable` only enrich the deny shape and never flip a host without a
   readable `getAll()` from allow to deny. `@deepseek-ai/dsh-tool-registry-ptc`'s `getAll()` returns
   only its `run_code` entry regardless of scope, but `names(scope).known` walks the registry layers
   independently of the selected root, so the union still makes deny non-empty in a Tower composition
   (the undeclared Tower names, then any late fs registration). A PTC-only root is therefore covered
   by the same mask rather than by a special case, and the probe pins that shape.
2. **Late registrations extend the mask.** After installing the deny mask (and even when the initial
   deny set is empty) `applyPresetAllow` subscribes to the host's `tools/change` event on the preset
   ctx — `ToolsService` emits it from `notifyChange` on every layer append and restriction change.
   The listener is guarded by `typeof ctx.on === 'function'` and its disposer is tied to the plugin
   lifecycle through `ctx.effect` when present (Cordis already owns `ctx.on` on the plugin fiber).
   On each event the handler recomputes the offered∪known∪restrictable union and `planPresetMask`; if
   the new deny list contains names not already denied it installs an additive
   `restrict({ deny: [new names] })` and updates the returned `deny` ledger (and `applied` when the
   first real install happens late). Nothing new is a no-op. Our own `restrict` call emits
   `tools/change` synchronously; a depth guard makes that re-entrant pass a no-op and the newly
   denied names are recorded before the call (rolled back if it throws), so the handler performs at
   most one extension per burst. A throw anywhere in the handler is caught and recorded in the same
   bounded `ALLOW_FAILURES` shape as the first install (`{ at, preset, reason }`, at most 8 entries
   of 300 characters), which the `tool-masks` doctor row already renders as a warning; it never
   escapes into the host's `emit` or the agent loop. A failed extension is not recorded as denied, so
   a later event may retry it.

Tests add fake rc.2 registries that tag the preset ctx with the dsh-scope symbol, emit `tools/change`
on every registration and restriction, and model the real read shapes (`getAll(scopeKey)` only sees
the preset's own layer; no-arg/ctx reads see globals; a partial globals-only offered read fed by
`names(scopeKey).known`; a PTC-root-like registry whose `getAll()` returns only `run_code`). They pin
late `read`/`write`/`edit` staying visible while undeclared `apply_patch`/`read_image` end up denied
for tower-worker and tower-survey-sandbox, the bounded restrict/event count (no endless recursion),
lifecycle disposal, a late refresh failure surfacing through the ledger and doctor row, and a real
`@deepseek-ai/dsh-tools@0.3.0-rc.2` probe extended with the late undeclared fs names and a PTC-like
root. The rc.2 packages remain a probe optional dependency; no host pin moved.

## Addendum (2026-12-15): Q5 follow-up landed

Q5's follow-up landed: the supported host pin moved to `0.3.0-rc.2` in 2.11.2 after the live
verification on 0.3.x. The owner decisions above did not change.
