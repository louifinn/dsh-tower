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
   under the current logic-line budget and the nine-chunk structure; do not wait
   for or enable shelved 3.0 #276 (merge UI into the main bundle). No new config
   key gates the section. Empty, loading, error and stale states are defined;
   large workspaces render bounded/windowed pages without layout thrash; focus
   is retained on live updates.
8. **Acceptance evidence.** A design review against the native session-panel
   card records token/geometry/disclosure parity where the extension allows
   lean-through; component/unit tests cover expansion semantics, projection
   invalidation, a11y attributes, locale strings and the fallback path; the UI
   bundle docs/version are updated. A `tower_inspect`/status surface and a
   projection contract are added with the normal generated docs and tests.

## Consequences

- The visible surface is a Tower section embedded in the native 0.3.0 session
  panel, not a standalone replacement card; its extension point is a first
  deliverable and an unverified assumption otherwise. If the native panel
  exposes no extension point, the work stops at an evidence report.
- The primary implementation depends on a Host projection + Remote and state
  invalidation; the history-derived path is explicitly a stale fallback, not a
  silent substitute. The projection itself is new Host code and must be tested
  for bounded output, revision invalidation and read-only behaviour.
- The current UI bundle budget and chunk list are fixed constraints; any new
  client code must fit the existing logic-line ratchet and locale data guards.
  There is no new config key; the section is gated by Tower mode being on for
  the session.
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
  Rejected: the owner chose the existing separate UI bundle path under its
  current chunk/logic budget; #276 is a shelved 3.0 change.
- **Client-side state derivation or state mutation from the card.** No Host →
  Client channel would leave live updates impossible and mutation would
  violate read-only safety.
- **Add a config key or feature flag for the section.** Not chosen: visibility
  follows Tower mode for the session, and no new config key is added.
