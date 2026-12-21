# DSH Go read-only native surfaces

[中文](../zh/reference/dsh-go.md)

Status: the 2.15.0 read-only adaptation ([ADR 0023](../adr/0023-dsh-go-native-read-only-adaptation.md), #360). The published protocol schemas and deterministic fake-bridge tests are the compatibility authority. Live rendering on DSH Go 2.1.0 is **not yet verified**.

## Install and run

The native surfaces ship inside the ordinary `dsh-tower` package; there is no second package to install. Install and enable `dsh-tower` in DSH Go as an ordinary bundle, restart DSH Go, and confirm that the host exposes the optional `dshGo` bridge. DSH Go 2.1.0 is the target minimum App version (`dshGo.minApp: "2.1.0"`).

On a host without the `dshGo` bridge, including DSH Web, the plugin loads exactly as before: the optional `ctx.inject(['dshGo'], ...)` callback never runs and no native surface is registered. On a DSH Go App older than 2.1.0 the native contribution is hidden while the ordinary plugin stays usable.

## Manifest contributions

`package.json.dshGo` (protocol v1) declares one entry per surface:

| Contribution | Id | Behaviour |
|---|---|---|
| `composer.actions` | `tower-open` | A static `open` effect to `panel:tower-overview`; the App executes it locally and never invokes a handler or a Tower command. |
| `composer.strip` | `tower-strip` | One status line above the composer, at most <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> Unicode code points, which opens `tower-overview` when tapped. |
| `panels` | `tower-overview` | The read-only Tower overview panel, placed in `session.tab` and `chat.panel`. |

All manifest text is bilingual Chinese/English. The manifest declares no `wants`, `assets` or extra capabilities.

## What renders

- **Strip**: `Tower 开启 · 2 任务线` / `Tower on · 2 missions` (zero missions: `Tower 开启 · 无任务线` / `Tower on · no missions`); `Tower 关闭` / `Tower off`; `Tower 不可用` / `Tower unavailable`. Counts above 999 render as `999+`, and the line never exceeds <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> code points. The tone is `good` while active and `muted` otherwise; the icon is `tool`.
- **Panel**: a localized headline (`Tower 已开启` / `Tower is on`, off, or unavailable), metrics for missions, in-progress tasks, executing missions and done missions, then a bounded list of up to <!-- tower-const:DSH_GO_MAX_MISSIONS -->20<!-- /tower-const --> recent missions. Each row shows `id · title`, a localized status / execution / kind line plus the owner when present, and task counts, safely clipped by Unicode code points. Off and unavailable states render an em dash for metric values and an empty list; an active empty state shows real zero totals and an empty list.

Chinese is selected when the App locale starts with `zh`; every other locale deterministically falls back to English.

## Native tool cards

The live 3.0 tools attach read-only native cards through `output.presentationMeta(args, value)` returning `{ "dsh-go/view": <view> }`: `tower_mode` keeps its session card, and `tower_script` has a bounded ok/error/detached/output-preview card that never includes script code or raw error detail. Optional `tower_reload` stays on the generic row. The historical 2.x builders (`tower_init`, `tower_inspect`, `tower_plan`, `tower_spawn`, `tower_mission`, `tower_review`, `tower_verify`, `tower_test`, `tower_complete`, `tower_merge`) remain pure fixture projections in the card module for rendering old recorded results, but those removed tools are never registered (ADR 0025/0026). The card metadata has no manifest entry and is independent of `ctx.dshGo`: DSH Go reads it from the result, while DSH Web ignores it and keeps its generic rendering.

Each card is a pure, deterministic summary of the already-returned result (mode/version, created/reanchored status, a view name and counts, mission status or verdict, abbreviated commit, receipt counts, bounded finding ids, wait status and elapsed time, and so on). Builders never read files, environment, Tower state or logs, never mutate arguments or the result, and never include instructions, prompts, raw output, git patches, prose findings, report bodies, absolute filesystem paths, tokens or secrets. Unknown, malformed, throwing or unrepresentable result shapes produce no view, so the App falls back to its generic tool row; a builder failure never reaches the tool call.

Tool-card bounds follow the published protocol: at most 8 KiB (8192 UTF-8 bytes) of view JSON, at most 40 component nodes and at most 6 component levels, using only read-only v1 components (root `stack` with a short title, a metric `row` and at most one small `keyValue` or `list` detail block). Cards have no actions, buttons, options, inputs, data bindings, HTML, CSS or client code.

`presentationMeta(args, value)` has no locale parameter, so card titles and metric labels use language-neutral field keys, IDs, booleans, numbers and short technical literals (for example `mode`, `status`, `ok`, `mergedCommit`, `role`, `checks`). Prose localization remains in the manifest, composer strip and overview panel described above; cards do not invent translated sentences inside tool results. Tool output schemas and Web renderers are unchanged by the card metadata.

## Data source, scope and refresh

Data comes only from the existing read-only `towerUi` Host service (`domain/tower-ui-projection.js`, ADR 0022). The bridge resolves `ctx.get('towerUi')` lazily and calls `snapshot({ sessionId, limit }, signal)` with limit <!-- tower-const:DSH_GO_SNAPSHOT_LIMIT -->20<!-- /tower-const --> using only the subscription's own `scope.sessionId`; a missing session never reads another session or repository. No Tower state file, activity log, lock or mode store is opened, and no write or action API is called.

The first read starts as soon as a panel or strip data callback subscribes and its model is emitted when that read settles. While subscribed, a fixed interval of <!-- tower-const:DSH_GO_REFRESH_INTERVAL_MS -->2000<!-- /tower-const --> ms (two seconds) re-reads without overlapping an in-flight read, and data is emitted only when the complete serialized payload changed. Cancelling a subscription or disposing the plugin clears the timer, aborts the in-flight read through an `AbortSignal` and discards late results. No new configuration key, state-schema field, event or component is introduced.

Budgets: the panel data model stays within 32 KiB; the static v1 view stays within 32 KiB, <!-- tower-const:DSH_GO_OVERVIEW_MAX_NODES -->120<!-- /tower-const --> components and depth <!-- tower-const:DSH_GO_OVERVIEW_MAX_DEPTH -->8<!-- /tower-const -->; strip text stays within <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> code points. Every visible failure — a missing `towerUi` service, a rejected snapshot read or a malformed snapshot — degrades to the explicit unavailable model instead of throwing through the bridge.

## Read-only scope and omissions for 2.15.0

This adaptation is read-only. It never toggles Tower mode or ownership, answers reviews, spawns workers, merges or edits settings. Host tools and configuration, and the DSH Web UI, remain the authority for those actions.

Deliberately not part of this manifest and bridge slice: mode switches or any write action, native settings, denied-tool rows, transient overlays or toasts, turn notes, message/session actions and composer tools. Native tool cards for selected Tower tools are delivered through `output.presentationMeta` (see above) and have no manifest slot or bridge registration.

## Verification boundary

No local DSH Go 2.1.0 runtime was available for this change. The manifest and view were validated against the published protocol schemas; the data/view builders and optional bridge lifecycle are covered by deterministic builder and fake-bridge tests; the existing DSH Web plugin suites must remain green. Live rendering and interaction on DSH Go 2.1.0 stay pending until observed on a real host and are not claimed by this page.
