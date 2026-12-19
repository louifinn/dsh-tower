# ADR 0023: Read-only native adaptation for DSH Go

- Status: Accepted
- Date: 2026-12-19
- Deciders: Tower owner (accepted 2026-12-19 after grilling); proposed by the Tower lead
- Ref: #360, #269, #278

## Context

DSH Go hosts draw plugins through the native protocol rather than through the
DSH Web client. A plugin declares a `dshGo` block in its `package.json`
(manifest schema version 1, `minApp` semver, a `contributes` object referencing
surfaces and locale strings), and may optionally call the host-injected
`ctx.dshGo` service from its Node half. The app never runs plugin code: the
plugin supplies JSON component views and data callbacks, and the bridge diffs
and throttles the data it sends. Hosts without the bridge ignore the manifest
and keep the ordinary Web plugin behavior; a bridge that is present but does
not meet the manifest's `minApp` hides only the native contribution.

At the start of the 2.15.0 decision, Tower 2.14.0 already exposes the native
session-panel read model (#269) and a bounded read-only `towerUi` Host service
over the authoritative state. Tower has no `dshGo` manifest, no optional
`ctx.dshGo` registration, and no `dsh-go/view` tool-card metadata. DSH Web
remains the full interactive client; DSH Go 2.1.0 is not installed on the
maintainer's local engine, so live DSH Go rendering could not be observed
when this decision was made. The protocol schemas and public documentation
were the available authority.

## Decision

**Ship a read-only DSH Go native adaptation in 2.15.0**, additively inside the
ordinary `dsh-tower` package, and do not claim live DSH Go 2.1.0 evidence until
a real host has rendered it.

### Manifest and surfaces

`package.json` gains a `dshGo` manifest (`v: 1`, `minApp: "2.1.0"`) with
bilingual Chinese/English strings. It contributes:

- one composer strip (`id: "tower-strip"`) whose one-line text of at most
  <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const -->
  characters reports whether Tower is on for the current scope, or unavailable;
  the strip opens the panel below;
- one `tower-overview` panel, placed in the native session panel tabs and chat
  panels; its view is a v1 component tree with a read-only headline, summary
  values and a bounded mission list that adapts to each locale; and
- one composer action (`id: "tower-open"`) that opens the same panel through a
  static `open` effect. No effect invokes a Tower command or changes state.

All visible strings have Chinese and English values. Native IDs and labels
stay within the published manifest bounds (24-character display names and
strip fallback, 16-character panel titles, 10-character action labels, a
16 KiB manifest). No new slot family, HTML, CSS, or client script is shipped
to DSH Go. Tool cards are the remaining native surface.

### Bridge registration and data authority

The plugin registers native surfaces only from an optional
`ctx.inject(['dshGo'], ...)` callback. `dshGo` is never added to the top-level
`inject` list, so a Web host or a host without the bridge loads the package
exactly as before and registers no native callbacks. Registration is
disposable through the plugin lifecycle.

Every native view reads the existing bounded `towerUi` Host service/projection
(ADR 0022 / #269). The plugin does not open a second state reader, does not
read conversation history, and never writes `state.json`, activity, locks,
roster or mode. A missing/uninitialized tower state, a session that cannot be
resolved, or Tower mode being off becomes an explicit empty/unavailable view;
one failed read never throws through the bridge. Data callbacks emit an
initial bounded snapshot and then only bounded refreshes (every
<!-- tower-const:DSH_GO_REFRESH_INTERVAL_MS -->2000<!-- /tower-const --> ms,
about two seconds apart, plus the platform's own throttling) while subscribed;
cancellation and plugin disposal stop the refresh. The bridge requests the
projection's bounded snapshot with limit
<!-- tower-const:DSH_GO_SNAPSHOT_LIMIT -->20<!-- /tower-const --> mission rows,
and the overview builder renders at most
<!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const --> mission rows in
the panel's list; the bridge's own 32 KiB cap is never approached. No new config
key, state schema field, event or component row is introduced.

### Tool cards

The Host adds optional `dsh-go/view` presentation metadata to selected
high-value Tower tools: `tower_mode`, `tower_init`, `tower_inspect`,
`tower_plan`, `tower_spawn`, `tower_mission`, `tower_review`, `tower_verify`,
`tower_test`, `tower_complete`, `tower_merge` and `tower_wait`. Each card is a
pure, bounded summary of the tool's ordinary result (for example a mode badge,
a mission status, a verdict, or a completed/merged receipt) built by a small
domain helper and attached without changing the tool's output schema or Web
renderer. A card builder catches its own errors, refuses non-object/oversized
results, stays within the 8 KiB card cap and returns no view on failure so the
host falls back to its generic row. Other Tower tools keep the generic native
row. Web hosts ignore the extra metadata, and tools without it behave as
today.

### Settings and write actions

Read-only native adaptation is the whole 2.15.0 scope. Native surfaces do not
toggle Tower mode, answer reviews, spawn, merge, approve or configure
anything; the DSH host's existing tool/config surfaces and the Web UI remain
the authority for those actions. A future native write/settings surface needs
a new owner decision and an ADR amendment, not an extension of this manifest.

### Verification boundary

Acceptance for 2.15.0 is: the manifest validates against the published DSH Go
manifest schema; fake-bridge tests cover registration presence and absence,
strip/panel payloads and bounds, locale, read-only behavior, bounded refresh,
cancellation/disposal and failure fallback; tool-card builders have fixtures
for every selected tool plus tampered/oversized/error cases; and the ordinary
DSH desktop smoke and offline suites still pass. The published protocol and
docs are the compatibility oracle. Live DSH Go 2.1.0 evidence is explicitly
**pending**: no release note, compatibility row or issue comment may describe
the adapter as live-verified until it is observed in a real DSH Go 2.1.0 host.
The owner accepted this boundary for 2.15.0 rather than blocking the release
on unavailable local DSH Go hardware.

## Consequences

- Web users and bridge-less hosts see no behavior change: no top-level
  injection, no extra client chunk, no state/config/event change, and the
  existing `ui-bundle` logic budget is untouched.
- DSH Go gets an honest read-only presence: a mode strip, an overview panel
  and rich cards where a result has a useful summary, with native fallback for
  everything else.
- New code lives behind optional host seams and is covered by unit/fake-bridge
  tests; the verification gap remains real and visible in release evidence and
  roadmap status.
- `scripts/pack-manifest.txt`, generated tool references (if the card
  metadata touches the published tool declarations), `types` coverage and the
  ordinary docs/pack gates must be regenerated with the code.

## Rejected alternatives

- **Duplicate the state reader or conversation parser in the native bridge.**
  Rejected: two authorities drift, bypass mode/session resolution and risk
  writes; the existing `towerUi` projection already provides the bounded
  read-only model.
- **Ship write controls and native settings first.** Rejected by the owner for
  2.15.0: those require a larger trusted-effect and error-recovery design, and
  existing Host/Web controls already work. Read-only adaptation is the safe
  first surface.
- **Require `dshGo` in the top-level inject list or register unconditionally.**
  Rejected: that would break Web and hosts without the bridge on activation,
  violating the additive requirement.
- **Block the release on live DSH Go 2.1.0 evidence.** Rejected by the owner
  for this release because no local DSH Go runtime is available; the risk is
  recorded as pending validation and is not hidden behind a live claim.
- **Expose a custom HTML/CSS page or a separate client bundle for DSH Go.**
  Rejected: DSH Go renders only its native JSON components and theme; custom
  markup would not match native layout and would not be portable.
- **Card data loaded from arbitrary files or full command output.** Rejected:
  card metadata is a bounded projection of the already-returned result, with
  size/error fallbacks and no new I/O.
