# ADR 0022: A Tower section inside the native session-panel card

- Status: Accepted
- Date: 2026-12-16
- Deciders: Tower owner (accepted 2026-12-16; grilled 2026-12-16); proposed by the Tower lead
- Ref: #269, #276, #263, #268

## Context

Tower UI currently renders conversation history: toolview cards registered for
tower tool calls, a composer dock chip, denied-tool rows, an overlay strip and
locales. Everything is derived from the conversation; there is no Host →
Client remote channel in the current bundle.

Tower mode denies `todo_write`, so a user loses the native todo affordance and
has no persistent session-level view of the mission/task plan. Mission
summaries expose task counts only; there is no mission → tasks → detail tree,
no per-node expansion and no live in-progress indicator.

#269 was originally proposed as "replace the native todo card". During
grilling the owner corrected the requirement for DSH 0.3.0: the native 0.3.0
interface no longer has a standalone todo card; instead it has a **session-panel
card integrating several features** (会话面板卡片). Tower must not replace that
native card. It must add a Tower section inside the native session-panel card,
styled in line with the other native UI elements; sessions without Tower mode
hide the Tower section and keep the pure native state and layout.

## Decision

Accepted by the Tower owner on 2026-12-16 after reading the complete draft; this record is the decision.

The owner's 2026-12-16 grilling answers settle the contract as follows.

1. **Integration point: inside the native session-panel card, never a
   replacement.** The Tower section is added inside the native DSH 0.3.0
   session-panel card and follows the styling, tokens and geometry of the
   other native UI elements. It does not replace, fork or clone the native
   card. In sessions where Tower mode is off the Tower section is hidden and
   the native card keeps its pure state and layout. The first implementation
   task is to identify and record the native panel's extension surface on the
   supported host (with file/API evidence); if no extension point exists, that
   evidence is reported instead of replacing or forking the native card.
2. **Data path: Host read-only projection first.** A Host projection + Remote
   exposes a bounded mission tree
   `{revision, missions: [{id, title, kind, status, execution, owner,
   tasks: {total, done, open, dropped, inProgress}, updatedAt}],
   taskDetail(id)}`; task text, status, note and evidence are fetched on
   demand. It is invalidated on state revision change and gives true live
   updates with no history dependency, no state writes and pagination for large
   workspaces. Only if the supported Host demonstrably lacks this capability may
   a history-derived snapshot from the newest `tower_inspect`/`tower_plan` tool
   result ship as a graceful fallback; it must be explicitly marked stale and
   the live-update gap recorded, never presented as live.
3. **First-phase scope uses today's state model.** The section renders
   missions, tasks, `in_progress`, derived execution, owner, counts and
   details from the current state surface. It does not wait for #263's
   scheduler queue/ready/blocked-reason fields; those can extend the projection
   later.
4. **Hierarchical, structured presentation with explicit expansion levels.**
   The global header row carries the native-aligned title, progress summary
   (done/total), in-progress indicator and a single expand/collapse control.
   Mission rows are visible only after global expansion; a mission expansion
   reveals its scope summary/blockers/updatedAt and its task list; a task row
   (status + text) expands only to its own detail (note, timestamps, evidence/
   checks, blocker reason). One row per mission/task with native separators; no
   nested card-inside-card, no duplicated metrics, no heading+paragraph dump.
   The card reuses native `DisclosureRow` primitives and `--dsw-*` tokens.
5. **Expansion state.** Global expand/collapse matches the native session-panel
   behaviour, including controls, keyboard operation and `aria-expanded`/
   `aria-controls`. Local per-mission/task expansion is remembered in memory by
   id across live updates (a refresh resets it); newly appearing nodes start
   collapsed. Individual levels expand independently and are accessible.
6. **Read-only safety.** The card never mutates Tower state. The only DOM write
   remains the existing guarded style injection. It shows no raw Host denial
   text; visible text goes through the existing locale namespace (en/zh new
   strings follow the locale guards) and reduced-motion preferences are
   respected.
7. **Delivery path.** Build in the existing separate UI bundle (`dsh-tower-ui`)
   under the logic-line budget and chunk structure the owner approved for #269
   on 2026-12-18: logic ceiling **3,300** (up from 2,600) and **ten** chunks —
   the existing nine plus `ui-bundle/client.section.js` (at most 400 lines, as
   every `.js` file including the locale catalogue remains). The 1,782-line
   floor, the locale-data exclusion and the catalogue data guards are unchanged
   (ADR 0011, dated amendment 2026-12-18). Do not wait for or enable shelved 3.0
   #276 (merge UI into the main bundle); the UI stays in the separate bundle.
   No new config key gates the section. Empty, loading, error and stale states
   are defined; large workspaces render bounded/windowed pages without layout
   thrash; focus is retained on live updates.
8. **Acceptance evidence.** A design review against the native session-panel
   card records token/geometry/disclosure parity where the extension allows
   lean-through; component/unit tests cover expansion semantics, projection
   invalidation, a11y attributes, locale strings and the fallback path; the UI
   bundle docs/version are updated. A `tower_inspect`/status surface and a
   projection contract are added with the normal generated docs and tests.

## Delivery record 2026-12-18 (#269)

The installed DSH 0.3.0-rc.4 sources settle the extension contract the first
implementation depends on.

- **Native extension point.** `@deepseek-ai/dsh-client-ui-session-panel` declares
  `conversation.session.panel.section` as a `list`/`session` slot and its keyed
  trailing title slot `conversation.session.panel.section.actions`. The bundle
  registers one `tower` list entry (`order: 150`, `locale: 'tower-ui'`, a
  reactive localized `label` thunk) and one keyed `tower` actions entry, and
  nothing else: it never registers `conversation.chat.aside`, Environment rows,
  activity rows or toolviews beyond the existing surfaces.
- **Native header is the single global fold.** `SessionPanel.tsx` already renders
  the section title, the single toggle (`data-section-collapse`) with
  `aria-expanded`, keyboard activation and the native header/body DOM. The
  keyed actions entry fills only its trailing content with `done/total` from the
  workspace-wide `totals` and the localized in-progress count (plus a short
  stale marker), so no second title, header card or nested heading shell is
  rendered inside the body. Installed evidence also shows the native default is
  **expanded** (`collapsedSections` starts empty and `aria-expanded={!collapsed}`)
  and that the native body stays mounted with `hidden` while collapsed, hidden
  by `.section[data-section-collapsed] > .body { display: none }`. Slot owner
  props are only `{presentation, dismissOverlay}`, so a body entry cannot observe
  or control the native fold. The section therefore uses the native header as
  the one global fold; when it is collapsed, native semantics hide the body
  (mission rows are not visible and cannot receive focus), and no duplicate
  fold was added. The native section CSS also hides a section whose body renders
  nothing, which is how a mode-off answer keeps the pure native panel.
- **Rows.** Mission and task rows are the primitives `DisclosureRow` with
  `open`, `expandable`, `expandOnRowClick`, `keepContentWhenOpen` and `onToggle`;
  keyboard Enter/Space and `aria-expanded` come from that native component.
  Native evidence: this installed `DisclosureRow` accepts a fixed prop set and
  forwards no `id`/`aria-controls`; the native section header likewise exposes
  only `aria-expanded`. #269 does not fork the primitive or invent a second
  control: the controlled body is the primitive's own conditional
  `open && children`, and every other visible control is a native
  `primitives.Button` with localized text.
- **Read-only data path.** The section consumes only
  `connection.rpc.call('/api', 'towerUi/snapshot', {args:{request}}, signal)` and
  `towerUi/taskDetail` from the merged M306 service, resolving
  `ctx.get('connection')` lazily per controller. No write tool, state write,
  localStorage/sessionStorage/cookie, fetch, WebSocket or DOM write exists in
  the new chunk. Expansion lives in per-session in-memory Sets/Maps keyed by
  mission id and `(missionId, taskIndex)`; a page refresh resets it. The
  original M306 history fallback was **not** implemented: on the supported
  0.3.0-rc.4 Host the read-only Remote is present, and a missing connection,
  malformed envelope or RPC error renders a localized unavailable/error state
  with retry, never a history snapshot presented as live. Stale applies only to
  a failed refresh that retains earlier live-projection data, explicitly marked
  as out of date.
- **Lifecycle.** A controller is created per `sessionId`, shared by the body and
  keyed actions via reference counting, and removed on the last unmount; one
  AbortController per mounted lifecycle owns every snapshot and detail request.
  Polling is single-flight recursive `setTimeout` with a 1,500 ms interval
  (between 1 and 2 s); a request in flight never schedules an overlapping one,
  and unmount aborts the signal, clears the timer and ignores late settlements.
  The initial probe is the mode check: `active:false, reason:'mode-off'` or
  `'session-unavailable'` returns `null` from both components and stops polling;
  a mode toggled while the same panel stays mounted is picked up when the
  section remounts (reopen/refresh). Details are fetched only when a mission or
  task first expands, cached per revision, and refreshed only for nodes still
  expanded on a new revision. `cursorReset:true` replaces the list with the new
  revision's first page while pruning expansion memory for nodes that vanished.
- **Budget.** Implemented under the owner-approved 2026-12-18 amendment:
  measured logic total **3,073** lines of the 3,300 ceiling; ten chunks; every
  `.js` ≤400 lines (`client.section.js` 377, `client.locales.js` 258 with 211
  key pairs). Bundle version 0.2.2 → 0.3.0. See ADR 0011's 2026-12-18 amendment
  and the bundle README for the measured table and verification list.
- **Offline verification, with a lead live check on 2026-12-19.** Offline tests
  drive the real registered components through a fake module loader, stateful
  React hooks, fake timers, fake primitives and a recording connection. The
  release lead then packed the merge candidate `8bcbf3e` (M307 merged), loaded
  it into the installed Desktop DSH `0.3.0-rc.4` through HMR, and opened the
  native session panel in the real Web shell: the Tower section rendered its
  header and mission rows, and expanding M307 showed localized status/owner,
  tasks, scope, blockers, update time and the task list. Collapse/keyboard,
  task-detail expansion, paging and pixel-level geometry/visual acceptance
  were not exercised live.

## Consequences

- The visible surface is a Tower section embedded in the native 0.3.0 session
  panel, not a standalone replacement card; its extension point is a first
  deliverable and an unverified assumption otherwise. If the native panel
  exposes no extension point, the work stops at an evidence report.
- The primary implementation depends on a Host projection + Remote and state
  invalidation; the history-derived path is explicitly a stale fallback, not a
  silent substitute. The projection itself is new Host code and must be tested
  for bounded output, revision invalidation and read-only behaviour.
- The UI bundle logic ratchet, per-file cap and locale data guards remain fixed
  constraints. The owner approved the dated 2026-12-18 #269 amendment (ADR 0011)
  moving the logic ceiling to 3,300 and adding the one new chunk
  `client.section.js` for the native-section state and accessibility; #269
  measures 3,073 logic lines across ten chunks and still ships in the separate
  bundle, not merged into 3.0 #276. There is no new config key; the section is
  gated by Tower mode being on for the session.
- The native session-panel layout is not cloned; local expansion state stays
  in memory, resets on refresh and follows node ids across live updates.
- Tests must cover global/mission/task expansion independence, live updates
  without layout thrash, empty/loading/error/stale states, a11y attributes,
  focus retention, i18n strings and the fallback path; no acceptance claim may
  call the history-derived snapshot live.

## Rejected alternatives

- **Replace the native todo card with a Tower card.** #269's original framing;
  superseded by the owner because DSH 0.3.0 has no standalone todo card and the
  native session panel must remain intact.
- **Fork or clone the native session-panel card.** Rejected: Tower must add a
  section inside the native panel, aligned to native styling; replacing it
  would duplicate native features and break layout parity.
- **History-derived rendering only.** Snapshot-only, absent until a Tower tool
  call occurs, and stale; acceptable only as an explicitly marked fallback
  when Host projection is demonstrably impossible on the supported host.
- **Wait for #276 (UI merged into the main bundle) or add a new UI chunk.**
  Rejected: the owner chose the existing separate UI bundle path; #276 is a
  shelved 3.0 change and is not enabled. For #269 the owner separately approved
  on 2026-12-18 the one new chunk `client.section.js` and the 3,300 logic
  ceiling recorded in ADR 0011's dated amendment — ten chunks total, still in
  the separate bundle, with the 400-line per-file cap and locale data guards
  unchanged.
- **Client-side state derivation or state mutation from the card.** No Host →
  Client channel would leave live updates impossible and mutation would
  violate read-only safety.
- **Add a config key or feature flag for the section.** Not chosen: visibility
  follows Tower mode for the session, and no new config key is added.

## Amendment 2026-12-21 (#276, M325): merged delivery and `ui.enabled`

- Status: accepted; delivery path and gating amended, section contract unchanged

#276 has now landed for 3.0.0. The historical statements above that the UI is a
separate `dsh-tower-ui` package under `ui-bundle/` and that #276 is shelved are
superseded for delivery only:

- The read-only native session-panel Tower section (`id: "tower"`, `order: 150`,
  keyed `tower` actions, read-only `towerUi` projection, native panel chrome
  and accessibility contract) and the merged `tower_script` facade contract are
  unchanged. The section chunk is still `client.section.js` (377 lines); it now
  sits beside root `client.js` because DSH resolves package-local chunks from
  the entry's directory, and it registers under the root `dsh-tower` module id
  and locale namespace rather than `dsh-tower-ui`/`tower-ui`.
- Visibility still follows the read-only projection and Tower mode for the
  session, while the new profile-only `ui.enabled` (default `true`) is the
  single switch for every rendered Tower UI surface including this section:
  `false` registers no section/actions (and no other UI surface or dictionary
  entry) while the Host `towerUi` service, settings form, config validation and
  every Host tool/state path keep working. `ui.enabled` is a config key, not a
  component row (ADR 0005 wave 6); a legacy separate `dsh-tower-ui` row is
  warned for the 3.0.x window and duplicate root UI registration is skipped.
- The budget move for the merged entry is recorded in ADR 0011's 2026-12-21
  amendment (3,300 → 3,600 logic ceiling, 3,471 measured); the per-file 400-line
  chunk cap and locale data guards still hold.
