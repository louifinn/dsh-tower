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
| `composer.strip` | `tower-strip` | One status line above the composer, at most 24 Unicode code points, which opens `tower-overview` when tapped. |
| `panels` | `tower-overview` | The read-only Tower overview panel, placed in `session.tab` and `chat.panel`. |

All manifest text is bilingual Chinese/English. The manifest declares no `wants`, `assets` or extra capabilities.

## What renders

- **Strip**: `Tower 开启 · 2 任务线` / `Tower on · 2 missions` (zero missions: `Tower 开启 · 无任务线` / `Tower on · no missions`); `Tower 关闭` / `Tower off`; `Tower 不可用` / `Tower unavailable`. Counts above 999 render as `999+`, and the line never exceeds 24 code points. The tone is `good` while active and `muted` otherwise; the icon is `tool`.
- **Panel**: a localized headline (`Tower 已开启` / `Tower is on`, off, or unavailable), metrics for missions, in-progress tasks, executing missions and done missions, then a bounded list of up to 20 recent missions. Each row shows `id · title`, a localized status / execution / kind line plus the owner when present, and task counts, safely clipped by Unicode code points. Off and unavailable states render an em dash for metric values and an empty list; an active empty state shows real zero totals and an empty list.

Chinese is selected when the App locale starts with `zh`; every other locale deterministically falls back to English.

## Data source, scope and refresh

Data comes only from the existing read-only `towerUi` Host service (`domain/tower-ui-projection.js`, ADR 0022). The bridge resolves `ctx.get('towerUi')` lazily and calls `snapshot({ sessionId, limit: 20 }, signal)` using only the subscription's own `scope.sessionId`; a missing session never reads another session or repository. No Tower state file, activity log, lock or mode store is opened, and no write or action API is called.

The first read starts as soon as a panel or strip data callback subscribes and its model is emitted when that read settles. While subscribed, a fixed two-second interval re-reads without overlapping an in-flight read, and data is emitted only when the complete serialized payload changed. Cancelling a subscription or disposing the plugin clears the timer, aborts the in-flight read through an `AbortSignal` and discards late results. No new configuration key, state-schema field, event or component is introduced.

Budgets: the panel data model stays within 32 KiB; the static v1 view stays within 32 KiB, 120 components and depth 8; strip text stays within 24 code points. Every visible failure — a missing `towerUi` service, a rejected snapshot read or a malformed snapshot — degrades to the explicit unavailable model instead of throwing through the bridge.

## Read-only scope and omissions for 2.15.0

This adaptation is read-only. It never toggles Tower mode or ownership, answers reviews, spawns workers, merges or edits settings. Host tools and configuration, and the DSH Web UI, remain the authority for those actions.

Deliberately not part of this manifest and bridge slice: mode switches or any write action, native settings, denied-tool rows, transient overlays or toasts, turn notes, message/session actions and composer tools. Native tool cards for selected Tower tools are a separate workstream and have no manifest slot here.

## Verification boundary

No local DSH Go 2.1.0 runtime was available for this change. The manifest and view were validated against the published protocol schemas; the data/view builders and optional bridge lifecycle are covered by deterministic builder and fake-bridge tests; the existing DSH Web plugin suites must remain green. Live rendering and interaction on DSH Go 2.1.0 stay pending until observed on a real host and are not claimed by this page.
