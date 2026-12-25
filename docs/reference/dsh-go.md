# DSH Go native surfaces

[中文](../zh/reference/dsh-go.md)

Status: the read-only adaptation ([ADR 0023](../adr/0023-dsh-go-native-read-only-adaptation.md), #360) shipped in 2.15.0 and is present in 3.0.0-rc.1. It is live-verified on a real DSH Go App **2.3.3** build **12231739**, bridge **0.5.0**, engine DSH **0.3.0-rc.2** (Node 24.22.3), with `dsh-tower@3.0.0-rc.1` installed: the read-only surfaces render. The desktop rc.3 release does not change these App facts and was not phone-tested. The published protocol schemas and deterministic fake-bridge tests remain the deterministic compatibility authority. The accepted [ADR 0030](../adr/0030-dsh-go-native-controls-and-settings.md) defines native write controls and a dedicated settings panel; those are **not implemented** and no write is claimed here. A follow-up device pass on 2026-12-25 verified callback scope binding, bound view-v2 form controls, two composer-action entry points, handler-returned panel navigation and Host settings read/single-field write; the evidence and its remaining limits are recorded below.

## Install and run

The native surfaces ship inside the ordinary `dsh-tower` package; there is no second package to install. Install and enable `dsh-tower` in DSH Go as an ordinary bundle, restart DSH Go, and confirm that the host exposes the optional `dshGo` bridge. The manifest target minimum App version is DSH Go 2.1.0 (`dshGo.minApp: "2.1.0"`). The real-device evidence below was recorded on App 2.3.3; the desktop 3.0.0-rc.3 release has not been phone-tested.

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

The live 3.0 tools attach read-only native cards through `output.presentationMeta(args, value)` returning `{ "dsh-go/view": <view> }`: `tower_mode` keeps its session card, and `tower_script` has a bounded ok/error/detached/output-preview card that never includes script code or raw error detail. Optional `tower_reload` stays on the generic row. Retired 2.x tool names are no longer card-rendering inputs: their builders and fixtures were removed (#391, ADR 0025/0026), and an unregistered tool name returns no view and no metadata. The card metadata has no manifest entry and is independent of `ctx.dshGo`: DSH Go reads it from the result, while DSH Web ignores it and keeps its generic rendering.

Each card is a pure, deterministic summary of the already-returned result: `tower_mode` summarizes mode, version, ownership/workspace state and denied-tool counts; `tower_script` summarizes ok/failed state, output length, detached state, error kind and a bounded output preview. Builders never read files, environment, Tower state or logs, never mutate arguments or the result, and never include instructions, prompts, script code, raw error details, git patches, prose findings, report bodies, absolute filesystem paths, tokens or secrets. Unknown, malformed, throwing or unrepresentable result shapes produce no view, so the App falls back to its generic tool row; a builder failure never reaches the tool call.

Tool-card bounds follow the published protocol: at most 8 KiB (8192 UTF-8 bytes) of view JSON, at most 40 component nodes and at most 6 component levels, using only read-only v1 components (root `stack` with a short title, a metric `row` and at most one small `keyValue` or `list` detail block). Cards have no actions, buttons, options, inputs, data bindings, HTML, CSS or client code.

`presentationMeta(args, value)` has no locale parameter, so card titles and metric labels use language-neutral field keys, IDs, booleans, numbers and short technical literals (for example `mode`, `pluginVersion`, `ok`, `chars`, `detached`, `error`, `output`). Prose localization remains in the manifest, composer strip and overview panel described above; cards do not invent translated sentences inside tool results. Tool output schemas and Web renderers are unchanged by the card metadata.

## Data source, scope and refresh

Data comes only from the existing read-only `towerUi` Host service (`domain/tower-ui-projection.js`, ADR 0022). The bridge resolves `ctx.get('towerUi')` lazily and calls `snapshot({ sessionId, limit }, signal)` with limit <!-- tower-const:DSH_GO_SNAPSHOT_LIMIT -->20<!-- /tower-const --> using only the subscription's own `scope.sessionId`; a missing session never reads another session or repository. No Tower state file, activity log, lock or mode store is opened, and no write or action API is called.

The first read starts as soon as a panel or strip data callback subscribes and its model is emitted when that read settles. While subscribed, a fixed interval of <!-- tower-const:DSH_GO_REFRESH_INTERVAL_MS -->2000<!-- /tower-const --> ms (two seconds) re-reads without overlapping an in-flight read, and data is emitted only when the complete serialized payload changed. Cancelling a subscription or disposing the plugin clears the timer, aborts the in-flight read through an `AbortSignal` and discards late results. No new configuration key, state-schema field, event or component is introduced.

Budgets: the panel data model stays within 32 KiB; the static v1 view stays within 32 KiB, <!-- tower-const:DSH_GO_OVERVIEW_MAX_NODES -->120<!-- /tower-const --> components and depth <!-- tower-const:DSH_GO_OVERVIEW_MAX_DEPTH -->8<!-- /tower-const -->; strip text stays within <!-- tower-const:DSH_GO_STRIP_MAX_CODE_POINTS -->24<!-- /tower-const --> code points. Every visible failure — a missing `towerUi` service, a rejected snapshot read or a malformed snapshot — degrades to the explicit unavailable model instead of throwing through the bridge.

## Read-only scope and omissions in the current release

The current release is read-only. It never toggles Tower mode or ownership, answers reviews, spawns workers, merges or edits settings. Host tools and configuration, and the DSH Web UI, remain the authority for those actions. `towerUi` is read-only and stays that way.

Deliberately not part of the current manifest and bridge slice: mode switches or any write action, native settings or a settings panel, denied-tool rows, transient overlays or toasts, turn notes, message/session actions and composer tools. The live native tool cards (`tower_mode`, `tower_script`) are delivered through `output.presentationMeta` (see above) and have no manifest slot or bridge registration.

The accepted [ADR 0030](../adr/0030-dsh-go-native-controls-and-settings.md) defines the first implementation slice: desired-state mode enter/leave on the overview panel and a dedicated `tower-settings` panel that edits seven allowlisted fields through the Host settings service. It is design-only and **not implemented**: no write control, settings handler, new manifest entry or settings form exists yet, and nothing in this page claims one is enabled. The 2026-12-25 follow-up probes confirmed the callback scope, bound view-v2 controls, two composer actions with distinct panels, handler-returned panel `open`, and Host settings read plus single-field write. Mode-button visibility while a panel stays open, the `refresh` effect, periodic refresh/rotation/background behavior, multi-field settings atomicity, rejected-CAS shape and the approval dialog remain unverified; the ADR records which first-slice limits those gaps impose.

## Real-device evidence (App 2.3.3)

Recorded on #371 with DSH Go App **2.3.3** build **12231739**, bridge **0.5.0**, engine DSH **0.3.0-rc.2** / Node **24.22.3**, locale zh-CN, `dsh-tower@3.0.0-rc.1`. The desktop 3.0.0-rc.3 release was not phone-tested; these are App 2.3.3 facts.

**Verified read-only behavior**

- The composer strip rendered the dynamic line `Tower 开启 · 2 任务线` with the `good` tone while active; tones render as distinct colors. It is hidden while a turn is generating and shares a rotating slot with other plugins' strips (three probe strips plus Tower rotated; a fourth never entered the rotation, so the observed cap is likely four and is not a promise). Tapping a strip that declares `panel` opens that panel; the Tower strip declares `tower-overview`.
- The `Tower 状态` composer capsule was visible in zh-CN while idle, hidden together with the strip while generating, and tapping it opened the Tower overview panel through the static `open` effect.
- `tower-overview` opened as a full-page panel with the mission-count metrics and mission rows. The owner-assisted pass also saw `chat.panel` render the inline panel from the Plugins capsule. The bounded 2 s refresh while state changes, rotation and background/leave behavior were not measured.
- Native `tower_mode` and `tower_script` cards rendered read-only language-neutral field summaries, including mode/version/denied/workspace fields and the bounded script output preview; non-card tools kept the generic native row, and no script code, secrets or absolute paths appeared in card bodies.

**Observed interaction limits and unverified items**

- Panel `actions` buttons, `options` selections and `confirm` payloads invoked handlers; `toast`, `insert` and the static manifest `open` worked. `command` had no effect from a panel callback. `copy`, `link`, `patch`, the `refresh` effect and delayed `pending` were not exercised, and no `userGesture` field was present in the observed callback payload. Follow-up probes confirmed both confirm outcomes (`confirmed:true` and `confirmed:false`) and handler-returned `open: 'panel:<id>'` navigation.
- The App advertises `settings.items` in its negotiated capabilities, but on 2.3.3 it is not an editable settings UI: the plugin detail settings page says settings are not supported there, and a disposable probe with three declared items rendered no controls and received no settings-data request in the real session. The generic plugin settings route is a dead end for Tower today.
- On 2026-12-25 the phone-side agent verified `(scope, event)` callback delivery with only `scope.sessionId` (equal to the opening session), locale present and no `userGesture`; `toggle`, `select` and `number` inside `<form>` rendered and submitted typed `data.*` values, including `false` and numbers. Inputs must be bound (`value: {}` plus a `bind` path) and the Host must push fresh settings through the panel `data` feed: with literal `value`, the reopened form kept showing the pre-write values. Host `ctx.get('settings')` exposes `describe()`/`mutate()`; `tower-host` appeared at revision 0 and a single volatile-field `set` from a panel callback advanced revisions and persisted in `cordis.patch.yml`. Writes outside a request context fail, and only `volatile()` fields are writable. Multi-field atomicity and a rejected-CAS shape were not exercised.
- Host-initiated `userQuestions` approval rendering, including declined or unavailable behavior, is still blocked/unverified. The overview panel's two-second refresh under changing state, rotation/background/leave behavior, the `refresh` effect and how an open panel's visible actions change as mode changes remain unmeasured. Other slots (`composer.tools`, `session.actions`, `message.actions`, `turn.note`, chat-page overlay, assets, denied-tool rows) are not enabled by the current release and remain candidates for later device evidence.
- The market path was not validated: during the report the App market listed `dsh-tower 2.12.0` without an adapted marker while the device ran `3.0.0-rc.1`. Market rollout remains tracked on #371.

No native write controls or settings panel exist in this release. ADR 0030 (Status: Accepted) defines them but does not implement them; approval-gated controls and other write actions remain unavailable natively until the gates in that ADR pass.

## Verification boundary

The published protocol schemas and deterministic builder/fake-bridge tests remain the authority for the read-only adaptation, and the existing DSH Web plugin suites must stay green. The real-device evidence above records only what was observed on App 2.3.3; unmeasured items — including bounded overview refresh, live action visibility while open, rotation/background/leave, the remaining omitted slots, multi-field settings atomicity, rejected-CAS shape and approval-dialog behavior — stay pending or blocked and are not claimed. Any implementation of accepted ADR 0030 must add its own pure, Host-action, settings, fake-bridge and real-device gate evidence before this page describes a write or settings control as enabled.
