# Tower UI (Web Client surfaces in the `dsh-tower` bundle)

Since **3.0.0 (#276, M325)** the Tower Web UI ships inside the main `dsh-tower` package as one root Client entry: `client.js` (review-policy settings section plus the UI registration/lifecycle) and its internal `client.*.js` chunks, which sit beside it at the package root because DSH resolves package-local chunks from `dirname(exports["./client"])`. The separate `dsh-tower-ui` package/bundle identity, its own version, its `ui-bundle/cordis.patch.yml` `tower-ui` row, `ui-bundle/index.js`, its icon and its package-locale meta are retired. `ui-bundle/` remains only the documentation directory (`ui-bundle/README.md`); there is no subpackage identity, export or loader row. The profile-only strict boolean `ui.enabled` (default `true`) is the single switch for every rendered Tower UI surface and its dictionary: `false` registers none of them while the review-policy settings form, config validation and every Host capability keep working. A legacy `dsh-tower-ui` module still registered beside 3.0 is detected so the root entry skips its own duplicate UI registration for the 3.0.x compatibility window; doctor's `legacy-ui-bundle` warning names the removal remedy.

The UI never mutates Tower state: the tool cards, dock, denied rows and overlay are derived from the conversation the user is already looking at, and since **#269 (ADR 0022)** the Tower section inside the native session panel reads only the Host's bounded read-only `towerUi` projection over the installed Connection RPC. There is no `host.call`, no iframe, and no import of Harness Client packages. The only DOM write is the guarded, tagged `<style>` injection the native static-bundle convention uses at chunk materialization (notification motion #196, tool-card controls #254/#255, dock-pill interaction states #256); the section adds no stylesheet and no DOM writes. It never reads or mutates app markup. Clipboard writes go through the native `primitives.writeClipboard` (or the async Clipboard API), never a DOM selection hack. The browser module-table words it resolves are `react` and the Web shell's `@deepseek-ai/dsh-client-ui-primitives` namespace — a static-table name declared in the root manifest's `dsh.client.external`, not an installed package.

There is no independent UI version: the UI is part of `dsh-tower` 3.0.0 (the workspace package version stays `2.16.0` until the release-prep version bump), and the former `dsh-tower-ui` 0.3.0 package/row identity is gone.

The feature set includes **#269** (the read-only Tower section inside the native 0.3.0 session-panel card: native header-owned fold and keyed `done/total` / in-progress actions, lazy mission/task `DisclosureRow` hierarchy, bounded polling and paging, honest loading/empty/error/stale/retry states, localized EN/ZH copy, no writes or browser persistence), **#11** (persistent, history-derived Tower-mode indicator in the composer dock), **#12** (mode-aware denied-tool rows), **#195** (native affordances on Tower tool cards), **#196** (native top-center toast overlay), **#197** (native `StatsPills` dock chip), **#256** (native Tooltip/dialog/PlanChip/Toast interaction shapes), **#326** (structured review findings rows) and **#276** (single root client entry, internal chunks, `ui.enabled`, legacy-row compatibility warning).

## What it registers

| Surface | Slot | Registration | Data source |
|---|---|---|---|
| Tower tool cards | `tool.call.toolview` (keyed, session) | 9 entries, one per `TOOL_NAMES` key in `client.helpers.js`: `tower_inspect` (status/roster/diff/preflight/findings/doctor/cleanup views; cleanup is the #406 read-only settings/inventory/advisory view with no dedicated card or badge), `tower_spawn`, `tower_mission`, `tower_complete`, `tower_review`, `tower_merge`, `tower_teardown`, `tower_interrupt`, `tower_batch` | The Chat tool-call tree's owner props: `toolName`, `phase` (`preparing` / `start` / `result`), `block` (streaming start block or settled `tool/result` block), `callId`, plus the native affine props the card wires one-for-one: `useDisclosure()` (`{ expanded, toggle }`), `openFile(path, { line }?)`, `inspect()`, `loadImage(attachment)`. The card renders the primitives `DisclosureRow`, so collapsed it is the host tool row; the other three props drive the file-link, inspect and image affordances documented below. |
| Composer dock | `conversation.composer.dock` (list, session) | `id: "tower-hint"`, `order: 6` | `useChat` standard selector hook (the durable Chat legacy slice). In Tower mode: a `Tower · on` `PlanChip`-style button. Otherwise, a Tower tool result: a `DialogPill`-style button opening the result details dialog. Otherwise: a `/tower` hint button. Every state keeps the native `StatsPills` pill geometry (#197) and adds native interaction shapes (#256): primitives `Tooltip` (top, portal, 200 ms, click/tap pin for the hint and chip), dialog button with a native `primitives.Modal` details panel plus Copy summary, and an honest copy-command action for the hint/chip. |
| Denied-tool rows | `tool.call.toolview` (keyed, session) | dynamic entries for the Tower-mode deny list, `priority: -10`, plus `update_goal`; each renders the primitives `DisclosureRow` with a friendly localized tool name and the M117 io-card explanation on expand | The same history-derived Tower mode. Registered only while the displayed session is in Tower mode and disposed when it leaves, so the native toolviews (priority 0) return. |
| Overlay status strip | `shell.overlay` (list, root) | `id: "tower-status-strip"`, `order: 20` | The overlay slot is root-scoped, so it receives no chat hooks. The chat-driven toolview components publish a start/result notice into a module-local observable that this entry injects as `useTowerNotice`; a single timer auto-dismisses it after 4.5 s and is disposed by `ctx.effect`. A notice is the native Toast action shape (#256): localized Copy and Dismiss buttons; Copy republishes a localized confirmation/failure and Dismiss clears the observable immediately. |
| Tower section (#269) | `conversation.session.panel.section` (list, session) | `id: "tower"`, `order: 150`, `locale: "dsh-tower"`, `label: () => t('section.title')` | Read-only `towerUi/snapshot` and `towerUi/taskDetail` over `ctx.get('connection').rpc.call('/api', ...)`; one bounded probe per mounted section, then single-flight 1,500 ms polling with an AbortController lifecycle while Tower mode is on. Returns `null` when the Host answers `active:false` (`mode-off` or `session-unavailable`); mission/task details load lazily on expansion; expansion state is in memory by mission id / task index only. |
| Tower section actions (#269) | `conversation.session.panel.section.actions` (keyed, session) | `key: "tower"`, `locale: "dsh-tower"` | Shares the section's per-session controller: renders trailing `done/total` workspace progress, the localized in-progress count when nonzero, and a short out-of-date tag on a stale retained view. It adds no heading, toggle or button; the native header owns the single fold. |
| Locale | Client locale service | namespace `dsh-tower` (`en`, `zh`), sharing the root review-policy settings strings | Bound `t` seats come from each registration's `locale` option; when `ui.enabled` is false only the settings strings are registered. |

The cards reuse the native row chrome instead of building their own: a collapsed Tower card is the host tool row (primitives icon, localized tool label, one-line headline, hover chevron), and the curated detail — mission status/counts, task checklist progress, blockers, roster live/stale counts, review verdict and its structured findings rows (id, severity/status, location, requirement, optional short note), merge/preflight state, and check/test evidence (exit codes included) — is rendered only while the row is expanded. All of it is rendered as React elements with inline styles; **theme references are restricted to `--dsw-alias-*` tokens plus the native non-alias tokens the host surfaces themselves use** (`--dsw-radius-lg`, `--dsw-radius-sm`, `--dsw-shadow-lv3`, `--dsw-font-markdown-code-block-small`), so light/dark and token renames degrade gracefully. The dynamic denied-tool rows follow the same contract: collapsed they are the native row (primitives icon, friendly localized name, the native 2 px separator dot and one warn-toned line), and the localized reason / next step exist only in the expanded io-card — the raw Host denial sentence is never rendered.

The `tower_review` card renders structured findings (#326): every usable object in the result's `review.findings` array is one compact row — `<id> [<severity>/<status>] <file>:<line> — <requirement>` — carrying the id, localized severity/status labels (`p1`/`p2`/`p3`; `open`/`fixed`/`wontfix`), the location when the finding names a file (`file:line`, `file` alone when no line is set, omitted when no file is set), the requirement, and a shortened `note` suffix when one is present (required for `wontfix`). Open rows carry the warning tone; `fixed` and `wontfix` rows are ordinary detail rows. Legacy rounds whose `findings` is still a prose string keep the first-line warning row and the `none`/empty skip unchanged. Malformed entries are skipped (non-objects, objects with neither a string id nor a string requirement) or degrade to `?` placeholders instead of throwing; the eight new labels live in `client.locales.js` under both `en` and `zh`. This is client-only: no tool description, schema, exported surface or host wire shape changed (#326; ADR 0014).

The overlay strip uses `role="status"` / `aria-live="polite"` and follows the native toast contract: fixed top-center (`top: 40px`), the toast radius/background/label tokens, the native 14 px/22 px type, `--dsw-shadow-lv3`, the native `min(640px, calc(100vw - 48px))` width, and the native 160 ms entry plus hold-then-fade motion. Its wrapper and banner surface stay `pointer-events: none` (click-through), while the localized Copy/Dismiss action buttons alone take the pointer and are keyboard focusable (#196/#256). It never sits over the composer and declares no `z-index` of its own — the shell overlay layer owns the stacking order.

## Source layout (#71, merged root entry #276)

The UI is split along the surfaces above. Root `client.js` is the one Client
entry for both the core review-policy settings section and the UI: it owns the
diagnostics seam, the registrations and the `ui.enabled`/legacy-module
lifecycle, and loads the internal chunks through the DSH client module system's
`require.async("./client.<surface>.js")` (bundles execute as classic scripts,
so the entry cannot require a sibling synchronously). Every chunk registers
through the same `window.__ModuleLoader__` surface as
`{ id: 'dsh-tower', chunk: 'client.<surface>.js', factory }` and receives the
shared helpers/styles/locales through the `env` the entry composes; no chunk
reaches the Host or another chunk. `client.locales.js` holds only the UI
dictionaries; `client.js` merges them with the review-policy settings
dictionary under the root `dsh-tower` locale namespace when the UI is enabled.

| File (root package) | Surface |
|---|---|
| `client.js` | single entry: diagnostics, module-table resolution (`react` + primitives), Core settings section, `ui.enabled` toggle / legacy duplicate suppression, the UI registrations including the native session-panel section and its keyed actions (#269) |
| `client.toolview.js` | toolview card: lifecycle + the native `DisclosureRow` card |
| `client.cards.js` | the per-tool card models behind the card |
| `client.dock.js` | composer dock: interactive hint, `PlanChip`-style mode/unknown buttons, `DialogPill`-style latest summary + native Modal details dialog |
| `client.mode.js` | history-derived mode model + observable, per-session snapshot persistence and tooltip formatting (#256 moved here to keep dock under 400 lines) |
| `client.denied.js` | mode-aware denied rows: native `DisclosureRow` + io-card explanation |
| `client.overlay.js` | transient `shell.overlay` status strip with native Toast-shaped Copy/Dismiss actions + notice store |
| `client.locales.js` | `en`/`zh` dictionaries and the `t`-seat helpers |
| `client.styles.js` | the `--dsw-alias-*` inline style table (including token-only section layout entries #269) plus three injected module stylesheets (toast motion, tool-card controls, dock-pill resting surfaces and interaction states #256); #269 adds no stylesheet |
| `client.helpers.js` | tool vocabulary + defensive payload helpers + native-clipboard helper (#256) + bounded read-only `towerUi` projection readers (#269) |
| `client.section.js` | **added by #269**: the native session-panel Tower section — per-session read-only controller (probe, single-flight polling, abort, paging, lazy mission/task detail, in-memory expansion), the native-`DisclosureRow` mission/task body and the keyed header progress actions |
| `ui-bundle/README.md` | this maintainer architecture record only; no package identity or client registration lives under `ui-bundle/` |

## Native tool-row contract

A keyed `tool.call.toolview` entry **replaces** the host's generic tool row, so a
Tower card cannot delegate its collapsed state to the host component — it must
render the same chrome itself. `client.js` therefore resolves the Web shell's
`@deepseek-ai/dsh-client-ui-primitives` namespace once through the module table
and hands it to the toolview chunk as `env.primitives`; the package declares the
specifier in `dsh.client.external` so the module graph treats it as a static
seed word rather than a package row to await.

`client.toolview.js` renders `primitives.DisclosureRow` with the host's own
contract: the `icon` comes from the primitives icon family, `title` is the
localized tool label, `running` follows `phase !== "result"`, `expandOnRowClick`
and `keepContentWhenOpen` are on, and `open`/`onToggle` come from the
`useDisclosure()` seat that the host passes to every keyed toolview. `open` is
`expanded && expandable`, and `expandable` is true only for a settled result
with curated detail rows, so a running row shows the native shimmer and no
chevron. The curated rows are passed as `children` and are computed only while
open, matching `DisclosureRow`'s `open && children` render rule. The outer
element carries only `data-tower-toolview` and `data-tower-phase`; no border,
background, card header, status dot, or layout lives outside the native
component.

If the shell does not expose the primitives word, the entry records the failure
in diagnostics and **skips the keyed toolview registrations entirely** — both
the Tower cards and the dynamic denied-tool rows — while the dock and overlay
still register, so the host renders its own native rows. A hand-built lookalike
is never the fallback.

The **expanded** body follows the same rule: it is the host's native generic
tool-result surface (`ToolRow.module.css` `ioCard`/`ioSection`/`ioLabel`/
`ioText`/`ioDivider`), reproduced token for token instead of approximated with
local colours or sizes. `client.styles.js` exposes `bodyWrap`, `ioCard`,
`ioSection`, `ioLabel`, `ioText`, `ioTextError` and `ioDivider`; `rowElement`
renders one `ioSection` per curated row (a localized `ioLabel` caption — the
localized tone word, or the neutral `card.detail` label — and an `ioText`
value), marks error values with `data-error`, and `client.toolview.js` puts an
`ioDivider` between adjacent sections. The surface tokens are:

| Element | Native rule (inline `client.styles.js` table, or the injected `dsh-tower/tool-card.css`) |
| --- | --- |
| `bodyWrap` | `display:flex; flex-direction:column` |
| `bodyScroll` | `max-height:260px; overflow-y:auto` (the host `bodyScroll` cap: the open body scrolls, it never truncates) |
| `ioCard` | `border:.5px solid var(--dsw-alias-border-l1); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-markdown-code-block); font:var(--dsw-font-markdown-code-block-small); flex-direction:column; margin:4px 0 4px 4px; display:flex` |
| `ioSection` | `grid-template-columns:max-content 1fr; align-items:baseline; column-gap:14px; max-height:150px; padding:12px 16px; display:grid; overflow-y:auto` |
| `ioLabel` | `color:var(--dsw-alias-label-caption); align-self:start; position:sticky; top:0` |
| `ioText` | `white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; min-width:0; color:var(--dsw-alias-label-secondary)` |
| `ioText[data-error]` | `color:var(--dsw-alias-state-error-primary)` |
| `ioDivider` | `background:var(--dsw-alias-border-l2); flex:none; height:.5px` |
| `fileLink` (#255) | injected stylesheet, scoped to `[data-tower-toolview] [data-tower-file]`: `padding:0; border:none; background:none; font:inherit; text-align:left; color:var(--dsw-alias-label-secondary); cursor:pointer; min-width:0; white-space:pre-wrap; word-break:break-word; overflow-wrap:anywhere; text-decoration:underline dotted; text-decoration-color:currentColor; text-decoration-thickness:1px; text-underline-offset:3px`; `@media (hover:hover)` hover colour `--dsw-alias-label-primary` + solid underline; `:focus-visible` native focus ring at `outline-offset:3px` |
| `inspectButton` (#254) | injected stylesheet, scoped to `[data-tower-toolview] [data-tower-inspect]`: `display:inline-flex; align-self:flex-start; align-items:center; gap:4px; margin:4px 0 2px 4px; padding:2px 8px; border:0.5px solid var(--dsw-alias-border-l3); border-radius:999px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:16px; cursor:pointer; opacity:0; transition:opacity 100ms ease`; revealed by `:focus-visible`, by `[data-tower-toolview]:hover`, and permanently under `@media (hover:none)` |
| `image` / `imageMeta` | `max-width:100%; max-height:240px; display:block; object-fit:contain` / `color:var(--dsw-alias-label-tertiary); overflow-wrap:anywhere` |

Client chrome must never invent a px font size or a hex/rgb colour. The
appearance text-size setting and the light/dark theme are driven by the native
`font` shorthand and the `--dsw-*` tokens, so a local `11px` or `#333` would
diverge from every native row exactly when the user changes those settings (and
would be the same bug the expanded card fixes). The dock pill therefore uses the
native anchor's `calc(var(--dsh-content-font-size-secondary, 13px) - 1px)` /
`calc(20px + var(--dsh-content-font-delta-secondary, 0px))` type expressions,
not a pinned 12 px. The two literal type scales are copied verbatim from native
shell surfaces, not chosen here: the notification surface's `14px`/`22px`
(`Toast.module.css`, fixed type in the shell) and the inspect pill's
`11px`/`16px` (`ToolRow.module.css` `.inspectButton`, also fixed). The
theme-token guard in `tests/ui-bundle.test.mjs` allows the `--dsw-alias-*`
family plus the native non-alias tokens those host surfaces use
(`--dsw-radius-lg`, `--dsw-radius-sm`, `--dsw-shadow-lv3`,
`--dsw-font-markdown-code-block-small`, `--dsw-focus-ring-width`,
`--dsw-focus-ring-color`). A dedicated expanded-surface test renders the open
card and asserts the exact inline rule set, the per-row
`ioSection`/`ioLabel`/`ioText` structure, `data-error` on error rows, an
`ioDivider` between adjacent sections, and that the collapsed row renders no
card at all. The two interactive rule sets are asserted separately against the
injected stylesheet text (#254/#255, below), because their declarations are not
inline.

### Owner props and the native affordances (#195)

The host's generic `ToolRow` exposes more than collapse/expand; a keyed card that
replaces it must keep those interactions. `client.toolview.js` reads the same
owner props and wires one affordance per prop — never a local lookalike:

| Owner prop | Affordance | Without the prop |
| --- | --- | --- |
| `useDisclosure()` | the native `DisclosureRow` row: `open`/`onToggle`, `aria-expanded`, keyboard activation. The body exists only while open | the card stays collapsed and inert |
| `openFile(path, options?)` | every value that is a repo path becomes the native `fileLink`: a dotted-underlined `<button>` that calls `openFile(path, { line }?)` (the native argument shape) and stops the click from also toggling the row. The native `ToolRow` name `onOpenFile` is accepted as the same prop when `openFile` is absent. Preflight lists **all** `changedFiles`, not a sample | the same value stays plain `ioText` — no dead link |
| `inspect()` | the native inspect pill after the open body (`tool.inspect` label, localized `aria-label` and tooltip, primitives inspect icon when seeded). A settled result with no curated rows is still expandable, so the raw payload stays reachable | no button is rendered and the row is not expandable for inspect alone |
| `loadImage(attachment)` | a result whose `content` declares `{ type: "image", attachment }` renders the image block: `<img alt=name>` through the loader (its optional `peek` supplies the first paint) plus the native meta line | a localized `card.imageUnavailable` warn row degrades the same block; the payload is never dumped as base64 text and the loader is never called for a result with no image part |

No curated row is dropped: `client.styles.js` adds the host's `bodyScroll`
(`max-height:260px; overflow-y:auto`) around the `ioCard`, so a card with more
rows than fit is reachable by scrolling instead of hidden behind a fixed count
(the old `slice(0, 6)` is gone; the 12-changed-file test asserts all 13 rows).
Values wrap with `overflow-wrap:anywhere`, so an unbroken path cannot widen the
card. The inspect pill and the image block are additions to the native io-card
surface, not a new local chrome layer; each degrades to localized text when the
owner does not provide its prop.

### Interactive control stylesheet (#254/#255)

The file-target button and the inspect pill carry interaction states —
`:hover`, `:focus-visible`, `@media (hover: hover)`, `@media (hover: none)` —
which an inline `style` object cannot express. That is the one layer split in
this bundle: the expanded row/body geometry stays in the inline `ST` table (the
native rule is itself inline), while the two controls' rule sets live in a
second injected module stylesheet, `dsh-tower/tool-card.css`, created by the
same `client.styles.js` factory helper as the #196 motion stylesheet. The
selectors are scoped to data attributes the rendered tree already owns —
`[data-tower-toolview] [data-tower-inspect]` and
`[data-tower-toolview] [data-tower-file]` — so no `className` plumbing or
lookalike class was added, and a rendered node without the attribute cannot be
reached (the tests pin the selector and the rendered attribute together).

The pill reproduces `ToolRow.module.css` `.inspectButton`: the native 11 px/16 px
type, pill geometry/border/token fill, `opacity:0` with the 100 ms opacity
transition, `:focus-visible` reveal, `[data-tower-toolview]:hover` reveal, and
the permanent `@media (hover: none)` fallback. The file target reproduces the
native `.fileLink`/`.path` affordances: dotted `currentColor` underline at
`text-decoration-thickness:1px` and the corrected `text-underline-offset:3px`
(the previous inline value had drifted to 2 px), a hover colour step, and the
native `:focus-visible` ring at `outline-offset:3px`. Both are injected as
`<style data-plugin="dsh-tower" data-plugin-css="dsh-tower/tool-card.css">`;
the helper returns early without a `document` (SSR/tests), is idempotent by
`data-plugin-css`, and both tags are owned by the bundle for unload cleanup.
Only the stylesheet defines the control declarations, so the tests read the
shipped CSS text with comments stripped and assert each clause; mutated-chunk
proofs rename the hover selector, slow the 100 ms transition and revert the
underline offset to 2 px, and each reddens the named assertion.

The mode-aware denied rows are part of the same contract. A denial result
renders the primitives `DisclosureRow`, not a local card: the leading icon is
the primitives checklist icon at the native 14 px slot, the title is a localized
friendly name (`deny.tool.*`, with the wire name as the fallback for unknown
tools), the collapsed line is the native 2 px separator dot plus the localized
"Unavailable in Tower mode" summary in the native warn token
(`--dsw-alias-state-warn-label`), and `running` follows `phase !== "result"`.
A settled denial is expandable; its body — built only while open — is one
`ioCard` with two `ioSection`s (`Reason` and `Next step`, localized copy) and an
`ioDivider` between them. The raw Host sentence (`tower mode: <tool> is disabled
while Tower mode is active …`) is used only to detect the denial and is never
rendered, and a mapped tool never shows its wire id. Ordinary results in those
shadowed slots keep the same native row with a localized outcome (`done`) and no
expansion; ordinary tool errors render the localized error summary with the
error token and the localized error line in a single-section io-card.
`client.styles.js` therefore carries no `denyCard`, `denyLabel` or `denyHint`;
only the native row and io-card tokens remain.

## Native notification surface (#196/#256)

`shell.overlay` renders inside the shell's overlay layer (`[data-shell-overlay]`,
`position:absolute; inset:0; z-index:20; pointer-events:none`), so the strip is
already above the chat and must not declare a stacking level. The old literal
`z-index: 9100` was the bug: the native toast only uses `z-index: 1100` because
it is body/portal-scoped, and the old strip sat bottom-center over the composer.
The strip now mirrors `Toast.module.css`:

| Element | Rule (CSS-in-JS in `client.styles.js`) |
| --- | --- |
| `stripWrap` | `position:fixed; top:40px; left:50%; transform:translateX(-50%); width:max-content; max-width:min(640px, calc(100vw - 48px)); pointer-events:none` — no `bottom`, no `z-index` |
| `stripCard` | `pointer-events:none; display:flex; align-items:center; gap:10px; max-width:100%; min-width:0; padding:12px 16px; border:none; border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-toast-bg); color:var(--dsw-alias-toast-label); font-size:14px; line-height:22px; box-shadow:var(--dsw-shadow-lv3); overflow:hidden` |
| `stripText` | `min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap` (the notice never widens the page) |
| `stripAction` (#256) | `pointer-events:auto; display:inline; padding:0; border:0; font:inherit; cursor:pointer; margin-inline:3px; white-space:nowrap` — the native Toast `.action` geometry and pointer ownership: the banner surface stays click-through and only the action text takes the pointer. When the dock-pill sheet is installed its resting `background:none; color:var(--dsw-alias-toast-action)` live in that sheet (not inline, so hover/focus can win); without a `document` the inline table keeps the same resting values as a fallback |

Motion lives in a module stylesheet, because inline styles cannot carry
`@keyframes` or `@media`: `.dsh-tower-status-strip` gets the native
`in .16s ease-out` entry plus the `fade 1s ease var(--dsh-toast-hold, 3s)
forwards` exit. Under `prefers-reduced-motion: reduce` the entry and its
translate are dropped and only the opacity fade remains — the native
`Toast.module.css` rule. Motion is decorative: the action buttons stay at full
opacity and remain keyboard reachable. The stylesheet is injected from the
`client.styles.js` factory as a
`<style data-plugin="dsh-tower" data-plugin-css="dsh-tower/status-strip.css">`
through the same `injectStyle` helper that adds the #254/#255 control sheet and
the #256 dock-pill interaction sheet. The helper returns early when
`typeof document === 'undefined'` and is idempotent by `data-plugin-css`. This
is the same static-bundle convention the shell's own chunks use (the Module
Loader has no `styles` service for factory bundles; that closure is only passed
to dynamic Cordis packages). Without a `document` (SSR/tests) all three sheets
are inert: the inline layout still renders (including the inline resting fallback
for the dock pills and toast actions) and no motion or interaction state is applied. The overlay layer's own z-index is the stacking decision; no local
level is needed or recorded.

### Toast actions (#256)

The installed primitives `Toast.tsx` renders inline `actions` as plain buttons
inside the click-through banner, each press owned by the caller. The hand-rolled
overlay strip keeps the #196 geometry/tokens/motion and adopts that same action
shape instead of swapping to `primitives.Toast` (which would replace the pinned
surface with a body-portaled `role="alert"`):

- **Copy** (`data-tower-action="copy"`, localized `strip.copy`): writes the
  rendered notice text through `helpers.copyText`, which prefers the native
  `primitives.writeClipboard` and falls back to the async Clipboard API. Success
  republishes a localized `strip.copiedNotice` toast; failure republishes
  `strip.copyFailed` with the error tone (`ok:false`). The timer is restarted by
  the normal `publishNotice` path.
- **Dismiss** (`data-tower-action="dismiss"`, localized `strip.dismiss`): clears
  the observable immediately (`overlay.setNotice(null)`) rather than waiting for
  the 4.5 s timer; the existing effect cleanup remains the safety net.

`role="status"`, `aria-live="polite"`, `aria-atomic="true"` and the main
notice text stay on the strip; the two actions are separate real `<button
type="button">` elements with their own localized accessible labels. Their
resting `background:none; color:var(--dsw-alias-toast-action)`, hover opacity
and focus-only `:focus-visible` ring live in the injected
`dsh-tower/dock-pill.css` sheet (the inline `stripAction` keeps those resting
values only as the no-document fallback).
## Composer dock pill (#197/#256)

#197 fixed the resting look of the hint, the latest-result summary and the mode
chip to the native `StatsPills` pill (`StatsPills.module.css`) instead of the
previous bordered 999 px chip. #256 keeps that resting appearance unchanged and
turns all three into real controls with the interaction shapes their native
counterparts use. The inline `ST` table owns the resting geometry and the inner
label hierarchy. When a `document` exists, the injected
`dsh-tower/dock-pill.css` also owns the buttons' resting `background` and
`color` as well as every hover/expanded/focus fill: non-important inline
`background`/`color` would out-rank those normal author rules (the R349 cascade
bug). Without a `document` the sheet is inert and the inline table carries the
same resting surface as a fallback:

| Rule | Value |
| --- | --- |
| box | `box-sizing:border-box; display:inline-flex; align-items:center; gap:6px; padding:1px 8px; max-width:100%; min-width:0` |
| surface (sheet-owned; inline fallback without a document) | `border:none; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-tertiary)` — declared by `dsh-tower/dock-pill.css` for `[data-tower-ui="dock-hint"]`, `[data-tower-ui="dock"]` and `[data-tower-ui="dock-mode"]` when injected, and inlined with the same values only when no `document` exists |
| type | `font:inherit; font-variant-numeric:tabular-nums; font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px)); white-space:nowrap` |
| rest glyph | the hint keeps `⌘`; the on-state mode chip keeps the 6 px success-tone dot (`data-tower-glyph="rest"`, never an icon at rest) with the PlanChip-sized inline-flex glyph slot whose action glyph (`data-tower-glyph="active"`, `×`) is hidden at rest and swapped in on hover or `:focus-visible`; the summary keeps its tool/secondary + text/tertiary hierarchy. The unknown-state chip keeps its 6 px idle-tone dot with no `data-tower-glyph` slot and no `×` swap. |
| interaction (#256) | injected `dsh-tower/dock-pill.css`, not inline, owns the resting `background:transparent;color:var(--dsw-alias-label-tertiary)` of all three pills and `cursor:pointer` on them, plus the states: the hint and summary take the native `button.pill:hover` fill `--dsw-alias-interactive-bg-hover` + `--dsw-alias-label-secondary` (the expanded summary at `[aria-expanded="true"]` keeps that fill); the mode chip takes the PlanChip hover tint `color-mix(in srgb,var(--dsw-alias-state-business-tertiary),var(--dsw-alias-state-business-primary) 6%)` + `--dsw-alias-label-secondary`, and the unknown-state chip shares that tint because it carries the same `data-tower-ui="dock-mode"`; all three pills take the native focus ring `outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px` only while `:focus-visible`. The PlanChip-style hover/focus rest-dot → `×` glyph swap applies to the on-state chip only; the unknown state keeps its idle dot with no glyph swap. Native Toast actions get their resting `background:none;color:var(--dsw-alias-toast-action)` from the same sheet, hover opacity and a focus-only ring; the dialog action (native `primitives.Button`) gets only the focus-only ring/radius. Every selector list is wrapped in `:is(...)` before `:focus-visible`, so each member is gated and no control is outlined at rest. |

A narrow composer width cannot wrap the row: the pill caps at `max-width:100%`
with `min-width:0`, the dot and tool label are `flex:none`, and the single
summary-text child owns `min-width:0; overflow:hidden; text-overflow:ellipsis;
white-space:nowrap`. The summary uses the same native type scale as its
`activity`/`usage` neighbours.

### Native interaction shapes (#256)

The contracts were read from the installed DSH client bundle sources:
`dsh-client-ui-chat/src/client/chat/StatsPills.tsx` (`PlainPill`,
`DialogPill`, `FULL_READING_TOOLTIP`), its `StatsPills.module.css` and
`stat-dialog.ts`/`.module.css`; `dsh-client-ui-plan/src/client/PlanModeControl.tsx`
and its module CSS; `dsh-client-ui-workspace/src/client/toast/Toast.tsx` for how
actions are passed to the primitives Toast; and the primitives
`Tooltip.tsx`, `Modal.tsx`, `Button.tsx`, `Toast.tsx`/`.module.css`,
`useModalLayer.ts`, `clipboard.ts`. The entry still resolves only `react` and
the declared `@deepseek-ai/dsh-client-ui-primitives` static-table word; it does
not invent a `react-dom` import. `createPortal`/`DialogPill` are internal to the
native packages, so the summary dialog uses the native `primitives.Modal`
portal instead of copy-pasting `DialogPill`; the strip keeps its #196 native
Toast styling and adopts the Toast action shape rather than using
`primitives.Toast` directly.

| Tower surface | Native counterpart | Tower shape (#256) |
| --- | --- | --- |
| Dock hint (`data-tower-ui="dock-hint"`) | `StatsPills` `PlainPill` + primitives `Tooltip` | A real `<button type="button">` with the localized `dock.hint.title` as its `aria-label`, wrapped in `primitives.Tooltip` with `{ side:'top', portal:true, delayMs:200, openOnClick:true }` and `onlyWhenClipped:false` (the hint is actionable copy, always shown). Hover/focus shows the native bubble; click or touch tap pins it (`openOnClick`) and the button's own `onClick` copies the `/tower` command to the clipboard and publishes the localized `strip.copiedCommand` / `strip.copyFailed` toast. No UA `title` attribute. |
| Latest summary (`data-tower-ui="dock"`) | `StatsPills` `DialogPill` + primitives `Tooltip`, `Modal`, `Button` | A real `<button type="button">` carrying `aria-haspopup="dialog"`, `aria-expanded`, and an `aria-label` equal to the full reading. The `Tooltip` uses `{ side:'top', portal:true, delayMs:200, onlyWhenClipped:true, disabled:open }` — the reading tooltip shows only while the pill is clipped and the dialog is closed, exactly like `FULL_READING_TOOLTIP`. Clicking toggles a details dialog rendered by the native `primitives.Modal`: portaled body dialog, `role="dialog"`, `aria-modal="true"`, localized title/close label, native Escape/outside-pointer close and focus trap, and focus return to the trigger (our close handler also explicitly refocuses the trigger). The body reuses the native stat-dialog detail grid (`<dl>`: Tool, Outcome when toned, Summary) inside the native Modal chrome; the footer is a native `primitives.Button` that copies the full reading; while the dialog stays open, the outcome is announced inside the dialog as a localized `role="status"` / `aria-live="polite"` line (`strip.copiedDetails` in the secondary tone on success, the error-toned `strip.copyFailed` on failure) so it remains readable above the Modal mask (the Tower strip paints in the shell overlay layer, beneath the Modal) and resets when the dialog closes or reopens. No strip notice is published underneath the open Modal. If the shell has no primitives word (`Modal` absent), the button degrades to copying the summary and publishing the strip toast instead of opening a fake dialog. |
| Mode chip / unknown (`data-tower-ui="dock-mode"`) | `PlanChip` in `PlanModeControl.tsx` | A real `<button type="button">` with `aria-label` equal to the localized actionable tooltip (the same string the native `Tooltip` shows with `{ side:'top', portal:true, delayMs:200, openOnClick:true }`, always shown), `aria-live="polite"`/`aria-atomic="true"`, and the injected hover tint and focus ring. The on-state chip renders the PlanChip-sized glyph slot and swaps its 6 px success-tone rest dot for the `×` action glyph on hover or `:focus-visible`; the unknown-state chip carries the same `data-tower-ui="dock-mode"` hover tint and focus ring but keeps its resting 6 px idle-tone dot with no `data-tower-glyph` slot and no `×` swap. The on-state `onClick` copies `/tower off`; the unknown-state button copies `/tower`; either publishes the localized toast confirmation. It never calls `inputActions.submit()`, never overwrites the composer draft and never pretends to toggle the Host stance (see the residual gap below). |
| Overlay strip actions (#196/#256) | primitives `Toast` `actions` / `onDone` | The strip stays the #196 native-toast surface; Copy and Dismiss are real localized `<button type="button">` actions inside it (see the notification section above). |

**Exit-click gap (deferred by #256).** The native `PlanChip` calls a host
`exitPlanMode` callback on click. Tower has no Host -> Client channel for the
stance, and the only standard composer affordance the bundle sees
(`inputActions.submit`) would submit and clobber the user's draft. The mode chip
is therefore a real, keyboard-focusable, hover/focus-responsive button whose
honest action copies the `/tower off` command the tooltip already asks the user
to run (the unknown chip copies `/tower`). Actually toggling Tower mode from the
chip needs a separately reviewed Host->Client path or a draft-safe input action;
it is not faked here. The Host `tower_mode` tool (`active: true|false` with a
non-empty reason, plus `authorization` when needed) remains the supported path.

**Stylesheet / props split.** `ST` in `client.styles.js` owns the static layout
and geometry: the #197 pill geometry, the mode glyph slot widths, the native
Toast action geometry and pointer ownership (`stripAction`), the stat-dialog
detail grid inside the Modal (`dialogDetails`/`dialogTerm`/`dialogValue`), and
the in-dialog copy status lines (`dialogNote`/`dialogNoteError`). When a
`document` exists, the third injected module stylesheet
`dsh-tower/dock-pill.css` owns the resting `background`/`color` of the pill
buttons and toast actions AND the stateful rules inline styles cannot express:
hover/expanded pill fills, `@media (hover: hover)` guards, `:focus-visible`
rings, the on-state mode glyph swap, and toast/dialog action hover and focus
states. The inline table deliberately omits `background`/`color` for those
controls while the sheet is installed (an inline declaration would beat the
sheet); without a `document` it falls back to the same resting values. Every
selector list in the sheet is wrapped in `:is(...)` before `:focus-visible`, so
the focus ring is painted only in the `:focus-visible` state for every member.
Its selectors are the rendered `data-tower-ui`, `aria-expanded`,
`data-tower-glyph` and `data-tower-action` attributes, so selector drift is
caught by tests. `client.dock.js` renders the controls (accessibility, click
handlers, Tooltip props, Modal props, in-dialog copy status) and
`client.mode.js` keeps mode persistence and tooltip formatting;
`client.helpers.js` carries the clipboard helper.

**Budget.** The client tier is gated by `scripts/architecture.mjs` like any other
source root: `client-no-node`, `client-size` (800-line ceiling for root
`client.js`; the internal chunks stay far below it) and `client-ambient`, each
with a seeded fixture in `tests/architecture.test.mjs`. Every internal chunk
stays at most 400 lines (including `client.locales.js`, ten chunks total) and
the split-size ratchet measures client **logic** — root `client.js` plus the
nine internal logic chunks (`client.*.js` excluding the translation catalogue
`client.locales.js`) — against the pre-split 1,980-line entry (#71): the
1,782-line floor is unchanged. ADR 0011's dated amendments record each
deliberate ceiling move: 2026-11-19 #195 (2,178 → 2,420), 2026-11-28 #254/#255
(stylesheet extraction), 2026-12-14 #326 (structured findings),
2026-12-15 #256 (native interaction shapes, R349 rework), 2026-12-18 #269
(owner-approved 2,600 → 3,300 and `client.section.js`) and **2026-12-21 #276
(the merged root entry moves the logic ceiling 3,300 → 3,600)**. Today's logic
total is **3,471** of the 3,600 ceiling (129 lines of headroom): `client.js`
792 (root entry: settings section + UI lifecycle), `client.cards.js` 400,
`client.denied.js` 204, `client.dock.js` 390, `client.helpers.js` 387,
`client.mode.js` 281, `client.overlay.js` 87, `client.section.js` 377,
`client.styles.js` 323, `client.toolview.js` 230. The ten-chunk list is the
real internal set, every chunk loaded once by root `client.js`; the old
`client.js` 391-line entry and `ui-bundle/index.js` 3-line Host stub
are retired. The catalogue is data, not logic: `tests/ui-bundle.test.mjs`
guards it with en/zh key-set parity, a 133-key floor and 260-key ceiling,
non-empty string values of at most 240 characters, and a
no-executable-construct check on the catalogue region. It holds **211 key
pairs** today (258 lines; longest value 162 characters). The budget test pins
`CEILING = 3600`, root `client.js <= 800`, and adds red mutation proofs for a
chunk over 400 lines, a root entry over 800, a logic total over 3,600, a
deleted chunk and an unloaded chunk. See
[ADR 0011](../docs/adr/0011-client-budget-covers-logic-not-locale-data.md).

## Native session-panel Tower section (#269, ADR 0022)

`client.section.js` is the read-only Tower section inside the native
DSH 0.3.0 session-panel card. It registers only
`conversation.session.panel.section` (`id: "tower"`, `order: 150` — after
Environment 0 and change requests 100, before the native activity budgets
200/300/400) and the keyed `conversation.session.panel.section.actions`
(`key: "tower"`). It never registers `conversation.chat.aside`, Environment or
activity rows, never clones the native panel and adds no config key.

**Native header owns the single fold.** The installed `SessionPanel.tsx`
already renders the `<section data-session-panel-section="tower">`, its title
button (`aria-expanded`, keyboard) and `.body`. The actions entry only fills
the trailing header area with `done/total` from the Host's workspace-wide
`totals`, the localized in-progress count when nonzero, and a short out-of-date
tag on a stale retained view. The body renders a plain `<div>` with native
`DisclosureRow` rows only — no second title card, heading shell, section or
toggle. Installed evidence (verified against 0.3.0-rc.4 sources) shows the
native default is expanded and that collapsing hides the mounted body with
`hidden` plus `.section[data-section-collapsed] > .body { display: none }`;
the section owner props are only `{presentation, dismissOverlay}`. The native
header is therefore the one global fold and collapsed rows are hidden by
native semantics rather than unmounted by Tower code.

**Data path and read-only safety.** The components call only
`connection.rpc.call('/api', 'towerUi/snapshot', { args: { request } }, signal)`
and `towerUi/taskDetail` from the merged M306 Host service, looking up
`ctx.get('connection')` lazily per controller so a host without the service
cannot break `apply()`. No Tower state/activity/lock write, tool call,
localStorage/sessionStorage/cookie, fetch, WebSocket or DOM write exists in the
new chunk (the only DOM write in the bundle remains the guarded style-tag
injection in `client.styles.js`). Raw RPC/host error text, codes and paths are
never rendered: any non-OK envelope or malformed projection becomes the
localized error state with retry. The M306 history-derived fallback was **not**
implemented; missing connection/RPC unavailability shows a localized
unavailable state with retry and never a fake-live history snapshot.

**States, hierarchy and lifecycle.**

- **Probe and mode gate.** Each mounted section/actions pair shares one
  per-`sessionId` controller. Its first bounded request is the mode check: an
  answer `active:false, available:false` with `reason:'mode-off'` or
  `'session-unavailable'` makes both components return `null`, clears the
  body so native CSS hides the section, cancels timers and sends no further
  request. A mode toggled while the same panel stays open is re-checked when
  the section remounts (reopen the panel or refresh).
- **Loading/empty/error/stale.** The initial probe renders a localized status
  (`role="status"`, `aria-live="polite"`). An active snapshot with no missions
  renders a localized empty status (keeping the native section visible) while
  the header still shows workspace totals. RPC or parse errors render a
  localized error with a retry button; stale occurs only when a refresh fails
  while earlier data exists: the previous rows stay, a localized banner with
  `role="status"` says the view is out of date and the actions show a short
  stale tag; the next successful refresh clears it. No stale copy claims data
  is live.
- **Polling and abort.** While active, the controller uses one recursive
  `setTimeout` every **1,500 ms** (inside the 1–2 s bound); the next timer is
  scheduled only after the current single-flight snapshot operation settles,
  so requests never overlap. One `AbortController` per mounted lifecycle owns
  every snapshot and detail request; the last component unmount aborts it,
  clears the timer, resets the in-memory state and drops the controller. Late
  settlements after abort/unmount are ignored quietly.
- **Paging.** `snapshot` requests use `limit: 40` (the M306 default, inside the
  1–100 accepted range). When `nextCursor` is present a localized native
  `Button` loads that cursor (`{sessionId, cursor, limit:40}`); loading shows a
  localized disabled button plus a status region, a page error keeps the
  loaded rows and expansion state and offers retry, and appending de-duplicates
  by mission id. A `cursorReset:true` response (or any revision change) replaces
  the list with the new revision's first page; workspace totals always come
  from the latest response's `totals` and are never computed from the page.
- **Lazy hierarchy.** After global expansion only one native `DisclosureRow` per
  mission shows its concise title, id, localized status, owner/unassigned,
  `tasks done/total` and the localized in-progress indicator. Expanding a
  mission (row click or keyboard Enter/Space on the native control) lazily
  calls `towerUi/taskDetail` with `{sessionId, missionId}` and renders bounded
  scope and blocker summaries (with localized truncation notices), a localized
  formatted `updatedAt` only when the projection carries one, and the mission's
  task rows. Task rows are nested native `DisclosureRow`s (indented by tokens)
  showing localized status + text; expanding one lazily calls `taskDetail` with
  `{sessionId, missionId, taskIndex}` and renders only the projection's real
  bounded fields: today `note`, with an honest `No note recorded` / `No more
  details are recorded for this task.` when absent. No evidence, checks,
  timestamps or blocker reasons are fabricated. `tasksTruncated` and bounded
  list truncation are shown only from M306's flags. Raw mission/review/notes
  objects and extra fields are dropped by the readers in `client.helpers.js`.
- **Memory-only expansion.** Expanded mission ids and `(missionId, taskIndex)`
  selections live in controller memory, never storage. Collapsing a mission
  hides its task rows but keeps task expansion and cached details; re-expanding
  restores them without a new request. A live update with the same revision
  keeps caches; a new revision clears detail caches, keeps expansion for ids
  still present, refetches only expanded missions/open tasks, prunes vanished
  missions/tasks from memory, and starts new missions/tasks collapsed. A page
  refresh resets everything. Row keys are stable mission id / mission+task
  index so React reuses the native row DOM and focus across live updates.
- **Accessibility and styles.** Mission/task rows are the native primitives
  `DisclosureRow` (`open`, `expandable`, `expandOnRowClick`, `onToggle`) giving
  real click/Enter/Space controls and native `aria-expanded`; native evidence
  shows this primitive (and the native section header) exposes no
  `id`/`aria-controls` forwarding, so #269 does not fork the control or add a
  fake attribute. Status banners use `role="status"`; errors use `role="alert"`
  with a localized retry. Layout uses only inline entries added to `ST` in
  `client.styles.js` (existing `--dsw-alias-*` tokens plus the allowed native
  radius/focus tokens), no new stylesheet, no animation, so reduced-motion
  behaviour is unchanged. Visible text, `aria-label`s and buttons all come
  from the root `dsh-tower` UI dictionary (EN/ZH parity; no raw tool ids or commands).
## Persistent Tower-mode indicator (#11)

Tower mode is a Host-side session stance and there is no Client RPC for it. The dock derives it from the durable session history that the Chat projection exposes in `useChat(snapshot.legacy)`:

- the `/tower on|off` command node (`kind: "command"`, `name: "tower"`, `args`, `outcome.kind`); bare `/tower` and `/tower <message>` mean "ensure on", while `/tower ack`, `/tower takeover [reason]`, `/tower reload` and `/tower base <branch>` operate on other state and leave the stance unchanged; a failed command is ignored;
- `tower_mode` results (`mode: "on" | "off" | "unknown"`, `deniedWhileActive`, `workspaceLock`, `lastChange`), including a write acknowledgement (`action: enter|exit|takeover`, `mode`, `changedBy`, `reason`); a `tower_control` result recorded before 2.9.0 is still read from older history.

The last recognized event wins. A page refresh re-derives the same stance from the loaded history; when that history window no longer contains a mode event, the dock falls back to a browser-local last-known value for the same session and labels it as such. An old value expires after seven days and never drives the denied-tool shadowing by itself.

While the mode is on the dock shows a `Tower · on` button styled like the native `PlanChip` (#256): `<button type="button">` with `aria-label` equal to the actionable tooltip text plus, when known, the repository basename, workspace-lock state (`held`/`free`), and who changed the mode last. The tooltip is the native primitives `Tooltip` (top, body portal, 200 ms, `openOnClick` pin) and the button also keeps `aria-live="polite"` / `aria-atomic="true"`. Hover and `:focus-visible` apply the injected focus ring/tint and, on this on-state chip only, swap the rest dot for the `×` action glyph; the unknown-state chip takes the same tint and focus ring but keeps its idle dot without `×`. Clicking is a real action, but it is **not a Host toggle**: it copies `/tower off` (the unknown-state chip copies `/tower`) and confirms through the overlay toast. The bundle itself does not change the stance (the model's supported path is the Host `tower_mode` tool with `active: true|false` and a non-empty `reason` — plus `authorization` for a takeover — when `allowAgentControl` is enabled); the residual exit-click difference from `PlanChip` is recorded above.

## Mode-aware denied-tool rows (#12)

The Host guard returns a plain tool error like `tower mode: <tool> is disabled while Tower mode is active; use the Tower tools or run /tower off`, or — for an agent in a repository whose workspace lock another Tower session holds — `tower mode: <tool> is disabled because this repository is under Tower mode (…); run /tower off in that session first, or /tower takeover <reason> here once it is gone`.

While the displayed session is in Tower mode the bundle dynamically registers `tool.call.toolview` entries for:

- `tower_mode.deniedWhileActive` when the latest `tower_mode` output lists it, otherwise the static mirror of `domain/deny-owners.js` `DEFAULT_DENY_TOOLS` — every tool the foreign orchestration owners register (`create_goal`, `get_goal`, `update_goal`, `interrupt_agent`, `list_agents`, `send_message`, `spawn_teammate`, `subagent`, `subagent_fork`, `team_task_create`, `team_task_get`, `team_task_list`, `team_task_update`, `todo_write`, `wait_agent`, `workflow`, `ralph`);
- `update_goal` also when an older `tower_mode` result (≤ 2.8.0, whose list omitted it) is the latest visible one.

Those entries register with `priority: -10`. The slot core renders the lowest priority for a key, so this shadows the native keyed views without replacing them; disposing the entries (mode off) restores the native views exactly. A denial result renders as a native `DisclosureRow`: friendly localized name, the warn-toned "Unavailable in Tower mode" collapsed line, and — on expand — the io-card explanation (localized reason and the `/tower off` next step). The raw Host denial sentence is detection input only and never appears in the tree. `update_goal` resume denials get the same row. A non-denial result that lands in one of those slots while the mode is on keeps the native row with the localized outcome rather than a hand-built card; ordinary tool errors are not misclassified as Tower-mode denials and render the localized error row with the error line in a one-section io-card.

## Accessibility and persisted state contract

The tool cards reuse the host's native `DisclosureRow`, so their keyboard and
ARIA behaviour is the host's rather than a second implementation; the dock and
overlay controls (#256) use native `<button>` semantics, the host's primitives
`Tooltip`/`Modal`/`Button`, and injected focus rings. The minimum contract is
deliberately small and test-enforced in `tests/ui-bundle.test.mjs`:

- **Dock hint**: a native `<button type="button" data-tower-ui="dock-hint">`
  (Tab focusable; Enter/Space activation is the browser's native button
  behavior) with `aria-label` equal to the localized `dock.hint.title` and no
  UA `title`. It is wrapped in the primitives `Tooltip` with `side:"top"`,
  `portal:true`, `delayMs:200`, `openOnClick:true` (hover/focus reading;
  click/tap pin) so touch and keyboard reach the same actionable copy. The
  click action copies `/tower` and publishes the localized toast confirmation.
- **Dock chip / unknown state**: two states of one native `<button type="button"
  data-tower-ui="dock-mode">` shape with implicit button role (no `role="status"`
  override), `aria-live="polite"`, `aria-atomic="true"`, and an `aria-label`
  carrying the same localized text as the native `Tooltip` (top, portal,
  200 ms, `openOnClick:true`; no `title` attribute). Both have a real click
  handler (`/tower off` when on, `/tower` when unknown), sheet-owned resting
  colors, the injected hover tint and a focus-only `:focus-visible` ring. The
  on-state chip renders the 6 px success-tone rest dot plus the PlanChip-sized
  action glyph and swaps to `×` on hover/`:focus-visible`; the unknown-state
  chip keeps its 6 px idle-tone dot, emits no `data-tower-glyph` slot and never
  swaps to `×`.
- **Dock summary**: a native `<button type="button" data-tower-ui="dock">`
  with `aria-haspopup="dialog"`, `aria-expanded` (toggled by the click), an
  `aria-label` equal to the full reading tooltip (top, portal, 200 ms,
  `onlyWhenClipped:true`, disabled while open), plus `aria-live="polite"` /
  `aria-atomic="true"`. Activating it opens the portaled native `primitives.Modal`
  dialog: `role="dialog"`, `aria-modal="true"`, localized `aria-label` title and
  close-button label, Escape and outside-pointer close routed to the same
  `onClose`, focus trapped inside and returned to the trigger on close (native
  `useModalLayer`, reinforced by our explicit trigger focus). The dialog's `<dl>`
  rows (Tool, Outcome when toned, Summary) use localized labels; its footer Copy
  summary button is a native primitives `Button` that fires a real clipboard
  write and, while the dialog remains open, reports the outcome inside the
  dialog as a visible status paragraph (`role="status"`, `aria-live="polite"`):
  `strip.copiedDetails` in the secondary tone on success, the error-toned
  `strip.copyFailed` on failure. That feedback sits above the Modal mask (the
  overlay strip layer cannot) and resets on close/reopen. A shell without the
  primitives word gets the plain button that copies the summary and publishes
  the strip toast instead of a dead dialog.
- **Tool cards**: the chrome is the native primitives `DisclosureRow` — same row
  geometry, icon, title shimmer and hover chevron as the host tool row. A
  settled card with curated detail expands on click, Enter or Space, with the
  `role="button"` / `aria-expanded` and focus ring that `DisclosureRow` owns;
  the expanded body exists only while open, and a running card is not
  expandable. Detail rows whose tone is error/warning/success carry
  `data-tower-tone`, `role="note"`, and an `aria-label` of the localized tone
  word plus the row text, so status is never conveyed by colour alone.
- **Denied-tool rows**: they inherit the same `DisclosureRow` button/ARIA
  contract; the warn summary is a real text node (not colour-only signalling),
  and the reason/next-step body exists only while open. A running blocked row
  is not expandable.
- **Overlay strip**: `role="status"`, `aria-live="polite"`,
  `aria-atomic="true"`, `aria-label` equal to the main notice text. The wrapper
  and banner surface are `pointer-events: none`; the two localized Copy/Dismiss
  buttons (`data-tower-action`, real `<button type="button">`, `aria-label`
  present) alone take `pointer-events: auto`, have hover/focus states from the
  injected sheet, and fire real actions (clipboard confirmation/failure toast;
  immediate observable dismissal).
- **Review-policy settings control** (root `client.js`, native radios): the
  section is a labelled group with a heading, the radiogroup is named by the
  heading and described by the intro, each input is labelled and described by
  its option spans, and the current/saved state is `role="status"` with
  `aria-live="polite"`/`aria-atomic="true"`. The restart note, inserted only
  after a save away from a profile that started with review off, is
  `role="note"` with `aria-live="polite"` and `aria-atomic="true"` so the
  dynamic insertion is announced instead of silently appearing beside the
  "Saved." status. Keyboard and focus behaviour is the browser's native radio
  group; nothing is implemented with a div that only looks interactive.
The dock stores a last-known mode per browser session. It validates the whole
snapshot before display (plain object, exact keys, boolean `on`, bounded text,
`denied` and `lock` shapes, a sane timestamp, and a 4 KiB raw cap) and discards
foreign, corrupt, stale or oversized values in a `try`/`catch`; storage failure
never breaks the dock, which then falls back to the history-derived model.

The client locale dictionary is gated in `tests/locale-copy.test.mjs`: the test
loads `client.locales.js` as a browser chunk, requires identical `en`/`zh` key
sets, and runs the shared copy gate for empty text, the glossary terms and
untranslated English. The banned config-key/tool-id/command/module rules are
not applied to this dictionary because a few tooltips intentionally quote
`/tower` and `tower_mode`.

## Verification status

Verified **statically** against the installed DSH client sources; the host builds a release actually
mounted are recorded in [COMPATIBILITY.md](../COMPATIBILITY.md) rather than repeated here:

- `tool.call.toolview`: declared by `@deepseek-ai/dsh-client-ui-tool` as `{ kind: "keyed", scope: "session" }`; the Chat tool-call tree dispatches with `entryKey = toolName` and passes `{ callId, toolName, ...call, openFile, cwd, home, loadImage, useDisclosure, inspect }`, where `call` is `{ phase, block }`. A keyed hit replaces the generic tool row; a miss falls back to it. The card consumes all four interaction props (`useDisclosure`, `openFile`, `loadImage`, `inspect`) one-for-one (#195).
- Native row chrome: the Web shell's static module table seeds `@deepseek-ai/dsh-client-ui-primitives`. Its `DisclosureRow` renders `open && children`, keeps `collapsedContent` when `keepContentWhenOpen`, and makes the header row a clickable/keyboard `button` when `expandable && expandOnRowClick`. The native `ToolRow` passes `open = expanded && expandable`, `expandOnRowClick: true`, `keepContentWhenOpen: true`, and `onToggle` from the same `useDisclosure()` seat; the Tower cards and the denied rows mirror that contract and reuse the primitives icon family instead of adding assets.
- `dsh.client.external`: an entry may be a package row or a static-table name that adds no module-graph edge and resolves straight from the seed table. `@deepseek-ai/dsh-client-ui-primitives` is declared that way; a shell without the word leaves the toolview registrations out (reported in diagnostics) and the host renders its native rows.
- Keyed priority/shadowing: the Client slot core (in the web shell bundle) allows a second keyed registration only at a different `priority` and resolves a key with the **lowest** priority first — `register at a different priority to shadow it (lowest renders)`. Native views use the default priority 0.
- `conversation.composer.dock`: declared by `@deepseek-ai/dsh-client-ui-conversation` as `{ kind: "list", scope: "session" }`, rendered as `div[data-composer-dock]`. Owner props are empty; session-scope standard props (including `useSession`, `useChat`, `useConversation`) are supplied by the renderer.
- `shell.overlay`: declared by `@deepseek-ai/dsh-client-ui-layout` as `{ kind: "list", scope: "root" }`, rendered inside `[data-shell-overlay]`. Root standard props are `useSessions`, `useSessionStatus`, `useWorkspaces`, `usePanelInfo` and keyed access hooks — **no chat hook**; hence the toolview-published notice design above.
- `/tower` history: DSH logs `command/run` with `{ name, args: parsed.rawInput, source }` and `command/done` with `{ kind, text }`, which the Chat command node exposes as `{ kind: "command", name, args, outcome }` in the legacy slice.
- Guard denial shape: the Host tools pipeline materializes a denial as `{ content: [{ type: "text", text: "Error: <reason>" }], isError: true, error: { message: <reason> } }`.
- Locale: `ctx.locale.register(ns, { en, zh })`, dictionaries are flat `key → template` maps with `{param}` interpolation; a slot declaration's `locale` option supplies the bound `t` seat.
- `conversation.session.panel.section` and `.section.actions` (#269): declared by the installed 0.3.0-rc.4 `@deepseek-ai/dsh-client-ui-session-panel` as `{ kind: "list", scope: "session" }` and `{ kind: "keyed", scope: "session" }`. `SessionPanel.tsx` renders the native header button with `aria-expanded`, `.body hidden`, and calls `renderSlot('conversation.session.panel.section', owner, { only: section.id })` plus the keyed actions with `{ entryKey: section.id }`. Installed `slots.ts` forwards only `presentation`/`dismissOverlay` from the panel owner and supplies session standard props including `sessionId`; there is no fold-state prop. The native default is expanded and a collapsed body stays mounted under `hidden` + the section-collapsed CSS rule. The native `DisclosureRow` prop contract is fixed without `id`/`aria-controls`; #269 therefore relies on its `aria-expanded`/keyboard control and the primitive's own conditional body.
- Read-only Host projection (#269): the merged M306 `towerUi` service is reached over the installed Connection raw unary RPC. `dsh-client-connection`'s `connection.rpc.call('/api', endpoint, { args: { request } }, signal)` returns the Gateway envelope `{ ok: true, value }` or `{ ok: false, error }`; the bundle resolves `ctx.get('connection')` lazily and reads only `towerUi/snapshot` and `towerUi/taskDetail`. Response shapes and bounds are pinned by `types/index.d.ts` `TowerUi*` and `docs/reference/tools.md` (default `limit` 40, 1–100 accepted; bounded scope/blockers; task rows limited to `index`, `text`, `status`, `note`; absent optional values `null`). Polling is 1,500 ms single-flight because raw unary calls carry no push invalidation.
- The bundle's `dsh.client.inject` orders activation after `ui-conversation` and `ui-tool`, the two packages that declare the slots it targets, and `dsh.client.external` names the primitives static-table word. `ctx.slots.inject` only installs a registration while its owner declaration exists; each injection is guarded and reported in diagnostics instead of crashing the whole Client half. The #269 section/actions injections use the same mechanism, so the native session-panel declaration appearing later still activates them, and a host without the declaration simply never mounts the section.

Automated offline coverage: `tests/ui-bundle.test.mjs` loads `client.js` through a fake `window.__ModuleLoader__` (and each split chunk through the same loader when the entry calls `require.async`), seeds a fake primitives namespace whose `DisclosureRow` renders `open && children` like the host's and whose `Tooltip`/`Modal`/`Button`/`writeClipboard` record or emulate the #256 interaction contract, asserts the 9 `TOOL_NAMES` keys / dock id / overlay id, en–zh dictionary parity, theme-token discipline, every file's loader format and the split-size budget, and renders every card plus the dock/overlay components with fake hooks. The #196/#197/#254/#255 contract tests pin the native notification surface (top-center at 40 px, toast tokens, 14 px/22 px type, the lv3 shadow, no local z-index), all three injected module stylesheets (the 160 ms entry / hold-then-fade motion with its reduced-motion branch, the tool-card controls, and the #256 dock-pill resting/hover/expanded/focus-only/glyph/action rules) with a single three-tag injection guard, the #254 inspect pill's native 11 px/16 px hover/focus/hover:none rule set and the #255 file target's dotted 1 px/3 px underline/focus-ring declarations (comments stripped, so a comment cannot satisfy a clause), the native `StatsPills` resting pill (hint, mode chip, latest summary, narrow-width single line) and seven mutated-chunk negative proofs that redden the named assertion when a token, the radius, the motion, the no-z-index rule, a control selector, the 100 ms reveal transition or the 3 px underline offset is reverted. The #256 tests add 9 tests (63 total): a stateful-hook fake drives real clicks through open/close/action states. They pin the hint as a keyboard-reachable button with the native `Tooltip` contract (top, portal, 200 ms, `openOnClick` pin, no `title`) and a copy action that publishes a toast; the mode chip/unknown state as `PlanChip`-style buttons with the hover tint and focus-only ring (the on-state chip swaps its rest dot for `×`; the unknown state keeps its idle dot with no glyph slot), honest `/tower off` or `/tower` copy actions, and failure feedback when the clipboard refuses; the summary as a `DialogPill`-style button (`aria-haspopup`, `aria-expanded`, clipped reading tooltip) that opens the native Modal dialog, renders localized Tool/Outcome/Summary rows, copies the full reading through its native Button action, keeps the dialog open while announcing success or error-toned failure in a visible `role="status"` in-dialog paragraph (never a toast hidden beneath the Modal), clears that feedback on close/reopen, closes through the Modal close control and returns focus to the trigger across repeated cycles; the toast Copy/Dismiss actions (republished confirmation, immediate dismissal, error-tone copy failure); and en/zh localized labels for every new interaction string. Twenty-four new mutated-chunk negative proofs: the 19 in the interaction-wiring proof remove each click handler, `aria-haspopup`/`aria-expanded`, Tooltip portal/openOnClick, in-dialog copy feedback/error tone/reset, dismiss, localized toast branch, hover fill, PlanChip hover tint, focus-ring offset or hover/focus glyph-swap rule; the 5 in the R349 cascade proof reintroduce inline pill/toast colors, drop the sheet's resting pill or toast-action rule, or ungate `:focus-visible` on a top-level comma list, and each requires the named assertion to redden. The R349 cascade-aware tests inject the shipped dock-pill sheet into a fake document, parse its rules and compute resting/hover/expanded/`:focus-visible` declarations against each rendered button's actual inline style (an inline declaration wins in the model, as in CSS): sheet-installed controls must carry no inline `background`/`color`/`outline`, resting/hover/expanded fills must resolve to the native tokens, and focus rings must appear only with `:focus-visible` for every pill, toast action and dialog action. The tool-card tests drive the host `useDisclosure()` seat: a collapsed card asserts `open: false` with no curated body, clicking the row routes through the supplied toggle, an expanded card renders the curated rows, and the expanded surface test pins the native io-card rule set, the per-row `ioSection`/`ioLabel`/`ioText` structure, `data-error` on error rows, an `ioDivider` between adjacent sections, and no card while collapsed. Every card keeps its `data-tower-*` attributes, and a shell without the primitives word registers no toolviews at all. The denied-row tests drive the same seat: collapsed they assert the native row (no card node), the warn summary and the friendly localized names for every default denied tool (no wire id, no raw Host sentence in visible copy); expanded they assert one io-card with exactly two reason/next-step ioSections and an ioDivider between them; running and ordinary-result/error fallbacks render the same native row, and an unknown tool keeps its own name. It also drives fake chat history through the dock to assert the hint, the on chip (including refresh re-derivation and per-session persistence), `tower_mode`/command updates, dynamic registration for default and configured deny lists, disposal on mode off, `update_goal`, and locale parity — no browser required. The #195 tests pin the four affordances and their absence: all 13 curated rows of a 12-file preflight inside the 260 px `bodyScroll`; file links only with `openFile` (native argument shape and click isolation); the inspect pill only with `inspect` (including a rows-free result); image preview through `loadImage` (peek first paint, pending loading text, missing-loader warning, and no loader call for a non-image result); and a mutated-chunk negative proof that deletes each wiring in turn and requires the named assertion to redden. `tests/locale-copy.test.mjs` (20 tests) also passes: the new copy uses interpolated commands and stays inside the existing `CLIENT_COMMAND_KEYS` allowlist.

The #269 tests add 12 offline cases (75 total in `ui-bundle.test.mjs`) driven through the real `apply()` registrations in `client.js`/`client.section.js`/`client.helpers.js`, a stateful fake React (with unmount), fake timers, fake primitives and a recording connection: registration of only the verified section + keyed actions and the label thunk; mode-off/session-unavailable one-probe then `null` with no timer; missing connection localized unavailable + retry without breaking existing registrations; loading → empty body with workspace totals and header progress; raw-host-string and malformed-envelope errors with retry; single-flight polling, stale retention/out-of-date banner without "live", recovery and abort/unmount cleanup; native `DisclosureRow` keyboard/click expansion, lazy mission/task `taskDetail` shapes and bounded fields, honest no-note/no-more-details copy, retained per-id/task expansion across collapse and revision refresh while new nodes start collapsed and vanished nodes/tasks are pruned; `nextCursor` paging with page loading/error/retry and `cursorReset` replacement without losing expansion; EN/ZH copy parity plus a rendered ZH empty state; read-only source/storage-trap checks; and budget red mutations (401-line chunk, 3,373 total, missing chunk, unloaded chunk, old 2,600 ceiling failing). A mutated-chunk proof changes the polling constant to 50 ms and the RPC namespace to a write-shaped endpoint, and both redden the named assertions.

Live/browser verification is **opt-in** (`tests/live/ui-slots.cjs`) because it needs an isolated profile with the bundle installed. From a teammate/subagent session the Client `Slots` inspect query times out by design (the page answers only the agent whose session it displays), so this phase did not run a live inspection; the source-level contract above is the evidence. When the script runs against an installed profile it binds a session with a bare `/tower` command and asserts, through the read-only `window.__TOWER_UI_DIAG__` report, that apply() ran without errors, that all 9 `TOOL_NAMES` toolview keys and the dock/overlay entries registered, that the dock outlet is visible, and — since the bind command turns the Host mode on — that the history-derived `Tower · on` chip rendered (#11). The chip can be inspected visually in the same run (`data-tower-ui="dock-mode"`).

## Tests

```powershell
# offline, no browser (root entry + internal chunks beside it)
node --check client.js
Get-ChildItem -Filter 'client*.js' | ForEach-Object { node --check $_.FullName }
node --test tests/ui-bundle.test.mjs

# opt-in live check (isolated profile only)
node tests/live/ui-slots.cjs
```

`tests/live/ui-slots.cjs` prints `SKIP` and exits 0 when `DSH_TEST_URL` (or Playwright) is missing; it never installs anything and never opens the desktop profile. Set `DSH_TEST_EXPECT_HINT=1` when the bundle is installed so a missing client module or missing dock entry fails instead of skipping the assertion, and `DSH_TEST_EXPECT_MODE=1` to require the history-derived `Tower · on` chip after the script's `/tower` bind step (otherwise that check is a warning, since the bind step is best-effort).

## Why it is part of the main bundle now (#276)

Since 3.0.0 the Web UI is not a separate optional bundle: it ships in the one
`dsh-tower` package/client entry and is controlled by the profile-only
`ui.enabled` config key (default `true`). Disabling it (`ui.enabled: false`)
registers no rendered Tower UI surface or UI dictionary entry while the Host
plugin, the review-policy settings form and every capability keep working. The
old `dsh-tower-ui` package/row and its own 0.3.0 version are retired; a legacy
profile still listing that separate row is warned by doctor's
`legacy-ui-bundle` row for the one-minor 3.0.x window (remove before 3.1.0),
and the root entry detects the still-registered legacy module id and skips its
own duplicate UI registration so the two can never double-register.

## Live verification (isolated profile only)

```text
# throwaway profile, not the desktop profile
dsh --profile towertest --from-default-profile web --dump-config
dsh plugin --profile towertest add <absolute path to this repository>
dsh --profile towertest --port 59001 --no-open
# open the tokenized URL printed at boot, then verify:
$env:DSH_TEST_URL='http://127.0.0.1:59001/?token=<token>'
$env:DSH_TEST_EXPECT_HINT='1'; node tests/live/ui-slots.cjs
```

From a session in that profile, `plugin_manager({ action: "install_bundle", target: "<absolute path to this repository>" })` performs the same add + enable. Do not install it into the live desktop profile without the user's explicit request.

## Removing the legacy separate package

If an older isolated profile still installs the retired separate UI package,
remove that package/row explicitly and reload/restart DSH (Tower never mutates
profile packages automatically):

```text
pnpm remove dsh-tower-ui
# or: dsh plugin --profile towertest remove dsh-tower-ui
```

If the old `tower-ui`/`dsh-tower-ui` row was hand-added to the profile patch,
delete that row too. A page refresh (or hard refresh) is enough to update the
Client half after a linked-directory change.

## Known limitations

- **The dock, mode chip and denied rows remain history-derived (no live Host stance).** They use the **loaded history window** of the displayed session. If the `/tower on` command (or a `tower_mode` result) sits outside that window, the dock falls back to the hint button and the mode-aware rows are not registered; a later `/tower`, `tower_mode`, or pre-2.9.0 control result corrects it. The dock summary is likewise the latest visible Tower tool result, not a dashboard, and does not poll. Only the #269 session-panel section consumes the read-only `towerUi` projection; the dock chip is unchanged.
- **#269 mode authority is the Host probe, not history.** Because the section is registered slot-globally for every session panel, its first bounded `towerUi/snapshot` call decides visibility per `sessionId`; a `mode-off`/`session-unavailable` answer returns `null` and stops polling. There is a short localized loading state until that first answer arrives, and a mode toggled while the same panel stays open is only picked up when the section remounts (reopen the panel or refresh the page), since a hidden controller deliberately performs no background polling.
- **#269 uses the native header as its only global fold.** Installed 0.3.0-rc.4 evidence: native sections default to expanded, the native body stays mounted under `hidden` while collapsed, and slot components cannot observe the native collapse state. Tower does not add a second fold or title card; collapsed rows are hidden (and unfocusable) by the native rule rather than unmounted from the DOM. For the same reason the native header/primitive controls expose `aria-expanded` and keyboard activation but no `aria-controls`/ids; #269 keeps the native controls instead of forking them.
- **#269 implements no history-derived fallback and no push stream.** On the supported 0.3.0-rc.4 Host the M306 read-only Remote is available, so a missing connection, unavailable projection or RPC/parse error is shown as a localized unavailable/error state with retry; an older history snapshot is never presented as live. Stale applies only to retained data from an earlier successful Host projection refresh, explicitly marked out of date. Updates come from bounded 1.5 s unary polling, not a Gateway push stream; the mode/denied dock behavior above is unaffected.
- **Line budget is a dated amendment.** The 3,600 logic ceiling (3,471 measured) applies from ADR 0011's 2026-12-21 #276 amendment for the merged root entry; the 400-line internal-chunk cap (locales included, ten chunks), 1,782 floor, root `client.js <= 800` architecture cap and locale data guards still bind. Offline tests use fake primitives/timers/React. A release-lead live check loaded a packed prior candidate into installed Desktop DSH `0.3.0-rc.4` and observed the section header/rows and an expanded M307 row in the real Web shell (see COMPATIBILITY); collapse/keyboard, task-detail expansion, paging and pixel-level visual parity remain unverified live.
- **Mode-driven registration is slot-global.** The dock follows the displayed session. While that session is in Tower mode, the denied-tool shadow entries also apply to other sessions' rows for those tools (they render the native fallback row); leaving the mode disposes them globally and restores the native views.
- **A custom `mode.denyTools` list needs a `tower_mode` result in the visible history.** The dock learns `deniedWhileActive` only from a `tower_mode` output; if the mode was inferred from `/tower on` alone (or the `tower_mode` result is outside the loaded window), the bundle shadows the default list instead, and a custom denied tool falls back to the native error row until a `tower_mode` output appears.
- **The on-chip copies the exit command instead of exiting (#256).** The on-state chip is now a real `PlanChip`-style button with hover/focus states and a rest-dot → `×` glyph swap (the unknown-state chip keeps its idle dot), but Tower has no Host→Client RPC for the stance and `inputActions.submit()` would submit and overwrite the composer draft. Its click therefore copies `/tower off` (unknown state: `/tower`) and shows a toast; it never silently toggles anything. Actual one-click exit needs a separately reviewed Host→Client path or draft-safe composer action; the Host `tower_mode` tool (a write with `active`) remains the model's supported path.
- **The overlay is root-scoped.** It cannot read chat state directly, so a result that lands while every Tower toolview is unmounted (for example the user switches sessions before the result renders) shows no strip. The strip's only actions are Copy (current notice text) and Dismiss (#256); it offers no Host action/undo of its own.
- **The summary details dialog is the native primitives `Modal`, not `DialogPill`'s anchored popover.** `DialogPill` is internal to the installed chat bundle and positions a `react-dom` `createPortal` panel with CSS anchor positioning; `react-dom` is not a static-table word this entry may require. The Tower dialog therefore uses the shell's exported native `Modal` primitives (body portal, `role="dialog"`, `aria-modal`, Escape/outside-pointer close, focus trap and focus return) with the native stat-dialog detail grid inside; the resting pill and Tooltip geometry still match #197/`StatsPills`. A shell without the primitives word degrades to a plain summary button that copies the reading rather than opening a dead dialog.
- **The overlay keeps its #196 hand-rolled native-toast surface rather than `primitives.Toast`.** That preserves the test-pinned status role, top-center offset, tokens and injected motion; #256 adds the primitives Toast's inline action shape (Copy/Dismiss) on top. The mode chip copies commands only while the async Clipboard API or native `primitives.writeClipboard` is available; otherwise the strip toast (or, for the summary Copy action, the visible in-dialog error line) announces the localized clipboard-unavailable failure.
- A tool result whose payload is not JSON (older/foreign shape) renders as a plain one-line summary rather than a card; errors render as a localized error row, with the error line in a one-section io-card on expand.
- **Image previews depend on the host `loadImage`.** A result that declares image content renders through the loader (with localized loading/failed text while it settles); a shell that does not pass `loadImage` gets the localized unavailable row instead of an image, and the bundle never inlines the attachment bytes.
- Client bundle updates are not auto-rebuilt: edit → reconcile/link → **refresh the page**. Profile patch or manifest changes may need a restart.
- `window.__TOWER_UI_DIAG__` is a read-only diagnostic seam for tests. It contains no session content — only plugin id/namespace (`dsh-tower`), applied flag, `ui.enabled`/legacy-UI state, slot/toolview names, current mode summary, dynamic deny keys, and guarded registration errors. There is no independent UI version field.
