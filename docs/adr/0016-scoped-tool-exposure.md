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
