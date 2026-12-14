# Tower UI (optional Client bundle)

An **optional** Web Client bundle for the Host `dsh-tower` plugin. It never touches Tower state directly: everything it renders is derived from the conversation the user is already looking at, or from the tool results already in that conversation. There is no Host → Client remote channel, no `host.call`, no iframe, and no import of Harness Client packages. The only DOM write is the guarded, tagged `<style>` that the native static-bundle convention injects at chunk materialization for the notification motion rules (#196); it never reads or mutates app markup. The browser module-table words it resolves are `react` and the Web shell's `@deepseek-ai/dsh-client-ui-primitives` namespace — a static-table name declared in `dsh.client.external`, not an installed package.

Version: **0.2.2** (private, not published). The Host plugin version is unchanged.

This revision fixes GitHub **#11** (persistent, history-derived Tower-mode indicator in the composer dock), **#12** (mode-aware denied-tool rows: a native tool row with the localized explanation on expand), **#195** (Tower tool cards keep the native tool-row affordances: file links, inspect, image previews, and no fixed row-count truncation), **#196** (the `shell.overlay` strip is the native top-center toast surface, not a bottom-center card over the composer), and **#197** (the composer dock chip is the native `StatsPills` pill, not a bordered control-shaped pill).

## What it registers

| Surface | Slot | Registration | Data source |
|---|---|---|---|
| Tower tool cards | `tool.call.toolview` (keyed, session) | 9 entries, one per `TOOL_NAMES` key in `ui-bundle/client.helpers.js`: `tower_inspect` (status/roster/diff/preflight/findings/doctor views), `tower_spawn`, `tower_mission`, `tower_complete`, `tower_review`, `tower_merge`, `tower_teardown`, `tower_interrupt`, `tower_batch` | The Chat tool-call tree's owner props: `toolName`, `phase` (`preparing` / `start` / `result`), `block` (streaming start block or settled `tool/result` block), `callId`, plus the native affine props the card wires one-for-one: `useDisclosure()` (`{ expanded, toggle }`), `openFile(path, { line }?)`, `inspect()`, `loadImage(attachment)`. The card renders the primitives `DisclosureRow`, so collapsed it is the host tool row; the other three props drive the file-link, inspect and image affordances documented below. |
| Composer dock | `conversation.composer.dock` (list, session) | `id: "tower-hint"`, `order: 6` | `useChat` standard selector hook (the durable Chat legacy slice). In Tower mode: a `Tower · on` status label. Otherwise, a Tower tool result in the conversation: a compact latest-status line. Otherwise: the static `/tower` hint. Every state uses the native `StatsPills` pill geometry (#197): borderless, transparent, `--dsw-radius-sm`, the appearance-scaled caption type, a 6 px dot plus text. |
| Denied-tool rows | `tool.call.toolview` (keyed, session) | dynamic entries for the Tower-mode deny list, `priority: -10`, plus `update_goal`; each renders the primitives `DisclosureRow` with a friendly localized tool name and the M117 io-card explanation on expand | The same history-derived Tower mode. Registered only while the displayed session is in Tower mode and disposed when it leaves, so the native toolviews (priority 0) return. |
| Overlay status strip | `shell.overlay` (list, root) | `id: "tower-status-strip"`, `order: 20` | The overlay slot is root-scoped, so it receives no chat hooks. The chat-driven toolview components publish a start/result notice into a module-local observable that this entry injects as `useTowerNotice`; a single timer auto-dismisses it after 4.5 s and is disposed by `ctx.effect`. |
| Locale | Client locale service | namespace `tower-ui` (`en`, `zh`) | Bound `t` seats come from each registration's `locale` option. |

The cards reuse the native row chrome instead of building their own: a collapsed Tower card is the host tool row (primitives icon, localized tool label, one-line headline, hover chevron), and the curated detail — mission status/counts, task checklist progress, blockers, roster live/stale counts, review verdict and its structured findings rows (id, severity/status, location, requirement, optional short note), merge/preflight state, and check/test evidence (exit codes included) — is rendered only while the row is expanded. All of it is rendered as React elements with inline styles; **theme references are restricted to `--dsw-alias-*` tokens plus the native non-alias tokens the host surfaces themselves use** (`--dsw-radius-lg`, `--dsw-radius-sm`, `--dsw-shadow-lv3`, `--dsw-font-markdown-code-block-small`), so light/dark and token renames degrade gracefully. The dynamic denied-tool rows follow the same contract: collapsed they are the native row (primitives icon, friendly localized name, the native 2 px separator dot and one warn-toned line), and the localized reason / next step exist only in the expanded io-card — the raw Host denial sentence is never rendered.

The `tower_review` card renders structured findings (#326): every usable object in the result's `review.findings` array is one compact row — `<id> [<severity>/<status>] <file>:<line> — <requirement>` — carrying the id, localized severity/status labels (`p1`/`p2`/`p3`; `open`/`fixed`/`wontfix`), the location when the finding names a file (`file:line`, `file` alone when no line is set, omitted when no file is set), the requirement, and a shortened `note` suffix when one is present (required for `wontfix`). Open rows carry the warning tone; `fixed` and `wontfix` rows are ordinary detail rows. Legacy rounds whose `findings` is still a prose string keep the first-line warning row and the `none`/empty skip unchanged. Malformed entries are skipped (non-objects, objects with neither a string id nor a string requirement) or degrade to `?` placeholders instead of throwing; the eight new labels live in `client.locales.js` under both `en` and `zh`. This is client-only: no tool description, schema, exported surface or host wire shape changed (#326; ADR 0014).

The overlay strip is `pointer-events: none` end-to-end, uses `role="status"` / `aria-live="polite"`, and follows the native toast contract: fixed top-center (`top: 40px`), the toast radius/background/label tokens, the native 14 px/22 px type, `--dsw-shadow-lv3`, the native `min(640px, calc(100vw - 48px))` width, and the native 160 ms entry plus hold-then-fade motion. It never sits over the composer and declares no `z-index` of its own — the shell overlay layer owns the stacking order (#196).

## Source layout (#71)

The bundle is split along the surfaces above. `client.js` is the entry: it owns
the diagnostics seam and the registrations, and loads the package-local chunks
through the DSH client module system's `require.async("./client.<surface>.js")`
(bundles execute as classic scripts, so the entry cannot require a sibling
synchronously). Every chunk registers through the same `window.__ModuleLoader__`
surface as `{ id: 'dsh-tower-ui', chunk: 'client.<surface>.js', factory }` and
receives the shared helpers/styles/locales through the `env` the entry composes;
no chunk reaches the Host or another chunk.

| File | Surface |
|---|---|
| `client.js` | entry: diagnostics, module-table resolution (`react` + primitives), `apply`, the five registrations |
| `client.toolview.js` | toolview card: lifecycle + the native `DisclosureRow` card |
| `client.cards.js` | the per-tool card models behind the card |
| `client.dock.js` | composer dock: mode chip, unknown state, latest summary |
| `client.mode.js` | history-derived mode model + observable |
| `client.denied.js` | mode-aware denied rows: native `DisclosureRow` + io-card explanation |
| `client.overlay.js` | transient `shell.overlay` status strip + notice store |
| `client.locales.js` | `en`/`zh` dictionaries and the `t`-seat helpers |
| `client.styles.js` | the `--dsw-alias-*` inline style table (headline/summary helpers) |
| `client.helpers.js` | tool vocabulary + defensive payload helpers |
| `index.js` | Host half (empty `apply`) |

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

| Element | Native rule (inline `client.styles.js` table, or the injected `dsh-tower-ui/tool-card.css`) |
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
second injected module stylesheet, `dsh-tower-ui/tool-card.css`, created by the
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
`<style data-plugin="dsh-tower-ui" data-plugin-css="dsh-tower-ui/tool-card.css">`;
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

## Native notification surface (#196)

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

Motion lives in a module stylesheet, because inline styles cannot carry
`@keyframes` or `@media`: `.dsh-tower-status-strip` gets the native
`in .16s ease-out` entry plus the `fade 1s ease var(--dsh-toast-hold, 3s)
forwards` exit. Under `prefers-reduced-motion: reduce` the entry and its
translate are dropped and only the opacity fade remains — the native
`Toast.module.css` rule; the strip is not interactive, so nothing depends on the
motion. The stylesheet is injected from the `client.styles.js` factory as a
`<style data-plugin="dsh-tower-ui" data-plugin-css="dsh-tower-ui/status-strip.css">`
through the same `injectStyle` helper that adds the #254/#255 control sheet.
The helper returns early when `typeof document === 'undefined'` and is
idempotent by `data-plugin-css`. This is the same static-bundle convention the
shell's own chunks use (the Module Loader has no `styles` service for factory
bundles; that closure is only passed to dynamic Cordis packages). Without a
`document` (SSR/tests) both sheets are inert: the inline layout still renders
and no motion or control state is applied. The overlay layer's own z-index is
the stacking decision; no local level is needed or recorded.

## Composer dock pill (#197)

The dock is not a control: the mode chip, the latest-result summary and the
static hint are status labels. They all take the native `StatsPills` pill
(`StatsPills.module.css`) instead of the previous bordered 999 px chip:

| Rule | Value |
| --- | --- |
| box | `box-sizing:border-box; display:inline-flex; align-items:center; gap:6px; padding:1px 8px; max-width:100%; min-width:0` |
| surface | `border:none; background:0 0; border-radius:var(--dsw-radius-sm); color:var(--dsw-alias-label-tertiary)` |
| type | `font:inherit; font-variant-numeric:tabular-nums; font-size:calc(var(--dsh-content-font-size-secondary, 13px) - 1px); line-height:calc(20px + var(--dsh-content-font-delta-secondary, 0px)); white-space:nowrap` |
| status glyph | a 6 px tone dot (`dotStyle`), never an icon-button; the mode label keeps its success token, the summary keeps its tool/secondary + text/tertiary hierarchy |
| interaction | none: no click handler, no hover fill, no focus target. `--dsw-alias-interactive-bg-hover` is deliberately unused — the native hover rule applies only to a `button.pill`, and this surface stays a label. The tooltip carries the actionable hint. |

A narrow composer width cannot wrap the row: the pill caps at `max-width:100%`
with `min-width:0`, the dot and tool label are `flex:none`, and the single
summary-text child owns `min-width:0; overflow:hidden; text-overflow:ellipsis;
white-space:nowrap`. The summary uses the same native type scale as its
`activity`/`usage` neighbours.

The client tier is gated by `scripts/architecture.mjs` like any other source
root: `client-no-node` (no `node:*` imports; DOM globals are fine),
`client-size` (800-line ceiling per file) and `client-ambient` (no module-level
`let`; state lives in the `create*` closure), each with a seeded fixture in
`tests/architecture.test.mjs`. Every client source file stays under 400 lines
and the split-size ratchet measures client **logic** — the sum of
`ui-bundle/*.js` excluding the translation catalogue `client.locales.js` —
against the pre-split 1,980-line `client.js` (#71): the 1,782-line floor and the
400-line per-file target are unchanged, while ADR 0011's 2026-11-19 #195
amendment raised the ceiling from 2,178 to 2,420; the 2026-11-28 #254/#255
amendment records the stylesheet extraction, and the 2026-12-14 #326 amendment
records structured review findings rendering on the review card (today 2,396
logic lines, so 24 remain before the next deliberate budget decision; the new
branch fits under the unchanged cap with `client.cards.js` at 400 of its 400
lines). The catalogue is data, not logic: `tests/ui-bundle.test.mjs` guards it
with en/zh key-set parity, a 133-key floor and 260-key ceiling, non-empty
string values of at most 240 characters, and a no-executable-construct check on
the catalogue region (the catalogue holds 168 key pairs today, eight of them added by #326). See
[ADR 0011](../docs/adr/0011-client-budget-covers-logic-not-locale-data.md).

## Persistent Tower-mode indicator (#11)

Tower mode is a Host-side session stance and there is no Client RPC for it. The dock derives it from the durable session history that the Chat projection exposes in `useChat(snapshot.legacy)`:

- the `/tower on|off` command node (`kind: "command"`, `name: "tower"`, `args`, `outcome.kind`); bare `/tower` and `/tower <message>` mean "ensure on", while `/tower ack`, `/tower takeover [reason]`, `/tower reload` and `/tower base <branch>` operate on other state and leave the stance unchanged; a failed command is ignored;
- `tower_mode` results (`mode: "on" | "off" | "unknown"`, `deniedWhileActive`, `workspaceLock`, `lastChange`), including a write acknowledgement (`action: enter|exit|takeover`, `mode`, `changedBy`, `reason`); a `tower_control` result recorded before 2.9.0 is still read from older history.

The last recognized event wins. A page refresh re-derives the same stance from the loaded history; when that history window no longer contains a mode event, the dock falls back to a browser-local last-known value for the same session and labels it as such. An old value expires after seven days and never drives the denied-tool shadowing by itself.

While the mode is on the dock shows a `Tower · on` chip with `role="status"` / `aria-live="polite"`, and its tooltip carries the actionable hint plus, when known, the repository basename, workspace-lock state (`held`/`free`), and who changed the mode last. The chip is **deliberately non-interactive**: the only existing standard affordance is `inputActions.setDraft` + `inputActions.submit`, which submits the composer draft and would clobber what the user is typing. The tooltip tells the user to run `/tower off`; the bundle itself does not toggle the mode (the model's supported path is the Host `tower_mode` tool with `active: true|false` and a non-empty `reason` — plus `authorization` for a takeover — when `allowAgentControl` is enabled).

## Mode-aware denied-tool rows (#12)

The Host guard returns a plain tool error like `tower mode: <tool> is disabled while Tower mode is active; use the Tower tools or run /tower off`, or — for an agent in a repository whose workspace lock another Tower session holds — `tower mode: <tool> is disabled because this repository is under Tower mode (…); run /tower off in that session first, or /tower takeover <reason> here once it is gone`.

While the displayed session is in Tower mode the bundle dynamically registers `tool.call.toolview` entries for:

- `tower_mode.deniedWhileActive` when the latest `tower_mode` output lists it, otherwise the static mirror of `domain/deny-owners.js` `DEFAULT_DENY_TOOLS` — every tool the foreign orchestration owners register (`create_goal`, `get_goal`, `update_goal`, `interrupt_agent`, `list_agents`, `send_message`, `spawn_teammate`, `subagent`, `subagent_fork`, `team_task_create`, `team_task_get`, `team_task_list`, `team_task_update`, `todo_write`, `wait_agent`, `workflow`, `ralph`);
- `update_goal` also when an older `tower_mode` result (≤ 2.8.0, whose list omitted it) is the latest visible one.

Those entries register with `priority: -10`. The slot core renders the lowest priority for a key, so this shadows the native keyed views without replacing them; disposing the entries (mode off) restores the native views exactly. A denial result renders as a native `DisclosureRow`: friendly localized name, the warn-toned "Unavailable in Tower mode" collapsed line, and — on expand — the io-card explanation (localized reason and the `/tower off` next step). The raw Host denial sentence is detection input only and never appears in the tree. `update_goal` resume denials get the same row. A non-denial result that lands in one of those slots while the mode is on keeps the native row with the localized outcome rather than a hand-built card; ordinary tool errors are not misclassified as Tower-mode denials and render the localized error row with the error line in a one-section io-card.

## Accessibility and persisted state contract

The bundle is mostly a status surface; the tool cards reuse the host's native
disclosure row, so their keyboard and ARIA behaviour is the host's rather than a
second implementation. The rest is non-interactive, and the minimum contract is
deliberately small and test-enforced in `tests/ui-bundle.test.mjs`:

- **Dock chip / unknown state**: `role="status"`, `aria-live="polite"`,
  `aria-atomic="true"`, and an `aria-label` carrying the same text as the
  tooltip. The chip is non-interactive on purpose (see above), so it has no
  focus target and no click handler.
- **Dock summary**: `role="status"`, `aria-live="polite"`, `aria-atomic="true"`,
  and an `aria-label` with the tool label plus the localized summary text.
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
  `aria-atomic="true"`, `aria-label` equal to the notice text, and
  `pointer-events: none` end-to-end.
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
- The bundle's `dsh.client.inject` orders activation after `ui-conversation` and `ui-tool`, the two packages that declare the slots it targets, and `dsh.client.external` names the primitives static-table word. `ctx.slots.inject` only installs a registration while its owner declaration exists; each injection is guarded and reported in diagnostics instead of crashing the whole Client half.

Automated offline coverage: `tests/ui-bundle.test.mjs` loads `client.js` through a fake `window.__ModuleLoader__` (and each split chunk through the same loader when the entry calls `require.async`), seeds a fake primitives namespace whose `DisclosureRow` renders `open && children` like the host's, asserts the 9 `TOOL_NAMES` keys / dock id / overlay id, en–zh dictionary parity, theme-token discipline, every file's loader format and the split-size budget, and renders every card plus the dock/overlay components with fake hooks. The #196/#197/#254/#255 contract tests pin the native notification surface (top-center at 40 px, toast tokens, 14 px/22 px type, the lv3 shadow, no local z-index), the two injected module stylesheets (the 160 ms entry / hold-then-fade motion with its reduced-motion branch, and the tool-card controls) with a single two-tag injection guard, the #254 inspect pill's native 11 px/16 px hover/focus/hover:none rule set and the #255 file target's dotted 1 px/3 px underline/focus-ring declarations (comments stripped, so a comment cannot satisfy a clause), the native `StatsPills` dock pill (hint, mode chip, latest summary, narrow-width single line), and seven mutated-chunk negative proofs that redden the named assertion when a token, the radius, the motion, the no-z-index rule, a control selector, the 100 ms reveal transition or the 3 px underline offset is reverted. The tool-card tests drive the host `useDisclosure()` seat: a collapsed card asserts `open: false` with no curated body, clicking the row routes through the supplied toggle, an expanded card renders the curated rows, and the expanded surface test pins the native io-card rule set, the per-row `ioSection`/`ioLabel`/`ioText` structure, `data-error` on error rows, an `ioDivider` between adjacent sections, and no card while collapsed. Every card keeps its `data-tower-*` attributes, and a shell without the primitives word registers no toolviews at all. The denied-row tests drive the same seat: collapsed they assert the native row (no card node), the warn summary and the friendly localized names for every default denied tool (no wire id, no raw Host sentence in visible copy); expanded they assert one io-card with exactly two reason/next-step ioSections and an ioDivider between them; running and ordinary-result/error fallbacks render the same native row, and an unknown tool keeps its own name. It also drives fake chat history through the dock to assert the off hint, the on chip (including refresh re-derivation), `tower_mode`/command updates, dynamic registration for default and configured deny lists, disposal on mode off, `update_goal`, and locale parity — no browser required. The #195 tests pin the four affordances and their absence: all 13 curated rows of a 12-file preflight inside the 260 px `bodyScroll`; file links only with `openFile` (native argument shape and click isolation); the inspect pill only with `inspect` (including a rows-free result); image preview through `loadImage` (peek first paint, pending loading text, missing-loader warning, and no loader call for a non-image result); and a mutated-chunk negative proof that deletes each wiring in turn and requires the named assertion to redden.

Live/browser verification is **opt-in** (`tests/live/ui-slots.cjs`) because it needs an isolated profile with the bundle installed. From a teammate/subagent session the Client `Slots` inspect query times out by design (the page answers only the agent whose session it displays), so this phase did not run a live inspection; the source-level contract above is the evidence. When the script runs against an installed profile it binds a session with a bare `/tower` command and asserts, through the read-only `window.__TOWER_UI_DIAG__` report, that apply() ran without errors, that all 9 `TOOL_NAMES` toolview keys and the dock/overlay entries registered, that the dock outlet is visible, and — since the bind command turns the Host mode on — that the history-derived `Tower · on` chip rendered (#11). The chip can be inspected visually in the same run (`data-tower-ui="dock-mode"`).

## Tests

```powershell
# offline, no browser
node --check ui-bundle/client.js
Get-ChildItem ui-bundle -Filter 'client*.js' | ForEach-Object { node --check $_.FullName }
node --test tests/ui-bundle.test.mjs

# opt-in live check (isolated profile only)
node tests/live/ui-slots.cjs
```

`tests/live/ui-slots.cjs` prints `SKIP` and exits 0 when `DSH_TEST_URL` (or Playwright) is missing; it never installs anything and never opens the desktop profile. Set `DSH_TEST_EXPECT_HINT=1` when the bundle is installed so a missing client module or missing dock entry fails instead of skipping the assertion, and `DSH_TEST_EXPECT_MODE=1` to require the history-derived `Tower · on` chip after the script's `/tower` bind step (otherwise that check is a warning, since the bind step is best-effort).

## Why it is a separate bundle

It is not installed by default and does not affect installing or running the Host `dsh-tower` plugin. The Host plugin is fully functional without it; the UI half only decorates the conversation that is already on screen.

## Install (isolated profile only)

```text
# throwaway profile, not the desktop profile
dsh --profile towertest --from-default-profile web --dump-config
dsh plugin --profile towertest add <absolute path to this ui-bundle>
dsh --profile towertest --port 59001 --no-open
# open the tokenized URL printed at boot, then verify:
$env:DSH_TEST_URL='http://127.0.0.1:59001/?token=<token>'
$env:DSH_TEST_EXPECT_HINT='1'; node tests/live/ui-slots.cjs
```

From a session in that profile, `plugin_manager({ action: "install_bundle", target: "<absolute path to this ui-bundle>" })` performs the same add + enable. Do not install it into the live desktop profile without the user's explicit request.

## Remove

```text
dsh plugin --profile towertest remove dsh-tower-ui
```

Without HMR a bundle that has been running since process start may need a DSH restart for removal; with HMR a reconcile can unload it. A page refresh (or hard refresh) is enough to update the Client half after a linked-directory change.

## Known limitations

- **No live Host state / no new RPC.** The mode chip is inferred from the **loaded history window** of the displayed session. If the `/tower on` command (or a `tower_mode` result) sits outside that window, the dock falls back to the static hint and the mode-aware rows are not registered; a later `/tower`, `tower_mode`, or pre-2.9.0 control result corrects it. The dock summary is likewise the latest visible Tower tool result, not a dashboard, and does not poll.
- **Mode-driven registration is slot-global.** The dock follows the displayed session. While that session is in Tower mode, the denied-tool shadow entries also apply to other sessions' rows for those tools (they render the native fallback row); leaving the mode disposes them globally and restores the native views.
- **A custom `mode.denyTools` list needs a `tower_mode` result in the visible history.** The dock learns `deniedWhileActive` only from a `tower_mode` output; if the mode was inferred from `/tower on` alone (or the `tower_mode` result is outside the loaded window), the bundle shadows the default list instead, and a custom denied tool falls back to the native error row until a `tower_mode` output appears.
- **The on-chip is not a button.** `inputActions.submit()` submits the composer draft, so programmatically sending `/tower off` would overwrite the user's draft; the actionable tooltip asks the user to run it. There is no click handler and no automatic toggle from the bundle; the Host `tower_mode` tool (a write with `active`) remains the model's supported path.
- **The overlay is root-scoped.** It cannot read chat state directly, so a result that lands while every Tower toolview is unmounted (for example the user switches sessions before the result renders) shows no strip. The strip itself carries no actionable content by design.
- A tool result whose payload is not JSON (older/foreign shape) renders as a plain one-line summary rather than a card; errors render as a localized error row, with the error line in a one-section io-card on expand.
- **Image previews depend on the host `loadImage`.** A result that declares image content renders through the loader (with localized loading/failed text while it settles); a shell that does not pass `loadImage` gets the localized unavailable row instead of an image, and the bundle never inlines the attachment bytes.
- Client bundle updates are not auto-rebuilt: edit → reconcile/link → **refresh the page**. Profile patch or manifest changes may need a restart.
- `window.__TOWER_UI_DIAG__` is a read-only diagnostic seam for tests. It contains no session content — only plugin version, applied flag, slot/toolview names, current mode summary, dynamic deny keys, and guarded registration errors.
