# ADR 0011: The client size budget ratchets logic, not translation data

- Status: accepted
- Date: 2026-11-18
- Ref: #F67 (follow-up to #71)

## Context

#71 replaced the 1,980-line `ui-bundle/client.js` with an entry plus nine
surface chunks, and pinned the split in `tests/ui-bundle.test.mjs`: every
`ui-bundle/*.js` file at most 400 lines, and the sum over all of them within
10% of 1,980 — a 1,782–2,178 band. The intent was structural: stop one file
regrowing into a monolith.

The 2.9.2 tree measures 2,177 lines, one line below the 2,178 ceiling:
`client.cards.js` 362, `client.denied.js` 145, `client.dock.js` 377,
`client.helpers.js` 277, `client.js` 313, `client.locales.js` 181,
`client.mode.js` 217, `client.overlay.js` 65, `client.styles.js` 152,
`client.toolview.js` 85, `index.js` 3.

`client.locales.js` is the bilingual catalogue: 133 keys, one
`[English, Chinese]` pair each, 181 lines of data (the chunk also carries the
fixed `fill`/`translate`/`seatT`/`toolLabel` helper tail). Copy has to grow
with every new client surface string, so the next UI sentence breaks a gate
whose only in-budget remedy is compressing code or comments — the opposite of
the copy goal. The gate cannot tell a new sentence from a new abstraction, so
two quantities that move for opposite reasons were being ratcheted together.

## Decision

1. The size ratchet measures client **logic**: the sum of `ui-bundle/*.js`
   excluding `ui-bundle/client.locales.js`, still within 90%–110% of the
   1,980-line #71 baseline (1,782–2,178). Today the logic total is 1,996.
2. The 400-line per-file rule still applies to every client file, **including**
   `client.locales.js`.
3. The shipped chunk list is unchanged: exactly the nine
   `client.<surface>.js` names the entry loads, with `client.locales.js` as the
   single dictionary chunk.
4. The catalogue gets deliberate **data guards** in the same test file:
   identical `en`/`zh` key sets; a floor of 133 keys and a ceiling of 260;
   every value a non-empty string of at most 240 characters (today's longest
   is 162, so the cap leaves ~48% headroom); and no executable construct
   (`function`, `=>`, `require(`, `import`) in the catalogue region of the
   chunk, so logic cannot hide in the exempted data file.

`scripts/check-components.mjs` keeps owning copy quality (glossary, config
keys, tool ids); these guards are about the catalogue's shape and size, and
load the chunk through the same `window.__ModuleLoader__` seam the Web client
and that gate already use.

## Amendment 2026-11-19 (#195): a dated ceiling for the native row affordances

**Context.** Issue #195 restores the native tool-row interactions a keyed card
otherwise drops: file-like values become the native `openFile` file link, an
owner-supplied `inspect` becomes the native pill, a declared image result is
previewed through `loadImage`, and the old `slice(0, 6)` is replaced by the
native 260 px `bodyScroll`. That is logic, not translation data: it adds 219
logic lines (2,375 today, from 2,156 at the 2.9.6 base), exceeding the 2,178
ceiling by 197. The only ways to stay inside it would be deleting context
comments or dropping an affordance — both hide the price of a feature the
issue explicitly requires.

**Decision.** From this date the logic ceiling moves to 2,420 (today's 2,375
plus ~2% headroom). The 1,782 floor, the data-exclusion rule, the catalogue
guards and the 400-line per-file cap are unchanged. This is a one-time,
feature-sized, dated ceiling move, pinned by `CEILING = 2420` in
`tests/ui-bundle.test.mjs`; the next growth is still a deliberate budget
decision.

**Consequences.** The split still bounds logic (45 lines of headroom, under one
file's margin), and the ceiling no longer sits below a required native
affordance. The 400-line cap is now the binding constraint for
`client.cards.js` (400 lines), which is the signal to split the card models in
a follow-up rather than to raise the cap.

**Rejected alternatives.** Compressing comments to fit 2,178 (loses the
affordance rationale and sets a precedent for hiding growth); raising the
400-line cap (no file needs it, and it would relax every file); excluding the
affordance chunks from the ratchet (creates a second exemption and defeats
#71).

## Amendment 2026-11-19 (#196/#197): the native chrome fixes spend the #195 headroom

**Context.** #196 and #197 replace the ad-hoc overlay strip with the native
toast surface and the bordered dock chip with the native `StatsPills` pill.
Both are presentation contracts, and the new guards make them exact (token
equality, geometry, the motion stylesheet), so the stylesheet plus the class
wiring cost 32 logic lines.

**Decision.** No ceiling move: the logic total is 2,407 of the 2,420 ceiling,
so the fixes consume 32 of the 45 lines the #195 amendment left and leave 13.
The 1,782 floor, the 400-line per-file cap, the data exclusion and the
catalogue guards are unchanged.

**Consequences.** The headroom is now smaller than one surface chunk's margin,
so the next logic change is again a deliberate budget decision (an amendment or
a split), which is the ratchet working as intended. The binding per-file
constraint stays `client.cards.js` (399 lines).

## Amendment 2026-11-28 (#254/#255): interactive control styles move out of the inline table

**Context.** #254 and #255 restore the native interaction states of the expanded
card's two controls: the inspect pill must be revealed on hover/focus (and
not at all under `hover: none`) at the native 11 px/16 px type, and a
file-target button must carry the native dotted 1 px underline at the corrected
3 px offset, a hover colour step and the native focus ring. Inline `style`
objects cannot express `:hover`, `:focus-visible` or `@media`, which is why the
previous inline rule sets were always visible, inherited the wrong type scale
and had drifted to a 2 px underline offset. The fix moves both rule sets into
the existing injected module stylesheet mechanism (#196/#197) as a second
tagged `<style>` (`dsh-tower-ui/tool-card.css`), scoped by the
`data-tower-toolview` and `data-tower-inspect`/`data-tower-file` attributes the
rendered tree already carries; the row/body geometry stays inline because the
native `ioCard` rule it copies is itself inline.

**Decision.** The layer split is explicit: inline `ST` owns the static row/body
surface (`bodyWrap`, `bodyScroll`, `ioCard`, `ioSection`, `ioLabel`, `ioText`,
`ioDivider`, image block); the injected stylesheet owns the interactive
declarations (pill surface + reveal states, file-target underline/hover/focus).
The factory helper is shared by both module stylesheets, idempotent by
`data-plugin-css`, inert without a `document`, and the chunk list stays at the
nine pinned names. No ceiling move: the extracted declarations outweigh the CSS
and helper, so the logic total is 2,398 of the 2,420 ceiling (22 lines of
headroom) — down 9 from the 2,407 recorded on 2026-11-19. The 1,782 floor, the
400-line per-file cap, the data exclusion and the catalogue guards are
unchanged.

**Consequences.** The interaction layer is now testable as shipped CSS text
(comments stripped): the #254 test asserts the native pill geometry, 11 px/16 px
type, `opacity:0`, the 100 ms transition, the `:focus-visible` and root-hover
reveals and the `hover:none` fallback; the #255 test asserts the dotted
underline, thickness 1 px, offset 3 px, hover colour and focus ring. Selector
drift is caught by mutated-chunk proofs (renamed hover selector, slowed
transition, reverted 2 px offset). The binding per-file constraint stays
`client.cards.js` (399 lines); `client.styles.js` is 242.

**Rejected alternatives.** Keeping the rules inline (cannot express the states;
that was the bug); adding a fifth affordance chunk or a new chunk name (the
chunk list is pinned and a new loader edge buys nothing); styling via a new
`className` (adds plumbing and a second source of truth for selectors already
present as data attributes); leaving the drifted 2 px offset (a native
regression the issue names explicitly).

## Amendment 2026-12-14 (#326): structured review findings render on the review card

**Context.** Since #282 a review's `findings` is an array of structured objects
(`id`, `severity`, `file?`, `line?`, `requirement`, `status`, `note?`),
while legacy rounds still carry a prose string. The `tower_review` card only
rendered the legacy string, so a structured verdict showed no finding rows at
all. The fix adds a compact structured branch and eight catalogue keys: the
`card.findingRow` and `card.findingNote` templates plus localized
`findingSeverity`/`findingStatus` enum labels. The legacy string branch and
the advertised tool surface are untouched.

**Decision.** No ceiling move: the logic total is 2,399 of the 2,420 ceiling
(21 lines of headroom). The guard sums every `ui-bundle/*.js` except
`client.locales.js`, which includes the 3-line `index.js`; measured that way the
base is 2,398, matching the figure recorded on 2026-11-28, so the feature is a
net +1 logic line. It fits because the verbose `status` pushes in
`client.cards.js` were compacted without behaviour change and the new branch
shares their lines; `client.cards.js` lands at 400 of its 400-line cap. The
catalogue grows from 160 to 168 keys and from 209 to 214 lines, still within
the 133-key floor, the 260-key ceiling, the 400-line per-file cap and the
240-character value cap (the longest value remains 162). The 1,782 floor, the
data exclusion and all other catalogue guards are unchanged.

**Consequences.** The review card now shows one warn-toned row per open finding
and ordinary rows for `fixed`/`wontfix` (with a shortened note suffix), while
legacy prose keeps its first-line warn row. `client.cards.js` is exactly at
the per-file cap, so the next change to the card models is again a deliberate
budget decision (split or compaction), as the #195 amendment anticipated.

## Amendment 2026-12-15 (#256): native interaction shapes for the dock, mode chip and status strip

**Context.** #256 turns the three composer-adjacent surfaces and the overlay
strip from inert `div`/UA-`title` labels into real controls: the dock hint and
latest summary get the primitives `Tooltip` (top side, body portal, 200 ms
delay, `openOnClick` pin for the hint, `onlyWhenClipped` reading for the
summary); the summary is a `DialogPill`-shaped `<button>` with
`aria-haspopup="dialog"` / `aria-expanded` opening a portaled native
`primitives.Modal` details dialog with a working Copy summary action and focus
return to the trigger; the mode chip / unknown state are `PlanChip`-shaped
buttons with hover tint and a focus-only ring whose honest action copies
`/tower off` (or `/tower`) because the Web bundle still has no Client RPC for
the Host stance. Only the on-state chip renders the PlanChip-sized glyph slot
and swaps its rest dot for the `×` action glyph on hover/`:focus-visible`; the
unknown state keeps its resting idle-tone dot with no glyph slot and no `×`
swap. The overlay toast gets native Toast-shaped Copy and Dismiss actions; a
shared clipboard helper prefers the native `primitives.writeClipboard`.

The interactive pseudo-states live in a third injected stylesheet,
`dsh-tower-ui/dock-pill.css`. Review round R349 corrected two cascade defects
in the first implementation. (1) The three dock buttons and the toast actions
carried inline `background`/`color`, which out-rank every normal author rule,
so the sheet's hover and expanded fills never rendered. When a `document`
exists the sheet now owns the resting backgrounds/colors too; the inline table
emits them only as the no-document fallback. (2) Comma-separated selector
strings had `:focus-visible` appended to the whole list, outlining the hint,
summary and toast actions permanently at rest. Every list is now wrapped in
`:is(...)` before `:focus-visible`, so each member is gated on its own state.
R349 also moved the summary Copy outcome inside the open dialog: the strip
paints in the shell overlay layer beneath the native Modal mask, so the dialog
now shows a visible `role="status"` / `aria-live="polite"` line
(`strip.copiedDetails`, or the error-toned `strip.copyFailed`) until
close/reopen, and publishes no hidden strip toast. The inline `ST` table keeps
the static geometry/tokens, dialog grid and status-line styles (plus the
no-document resting fallback).

**Decision.** The 2,420 ceiling moves to 2,600. After the R349 rework the
measured logic total is **2,578** lines: `client.cards.js` 400,
`client.denied.js` 204, `client.dock.js` 390, `client.helpers.js` 336,
`client.js` 344, `client.mode.js` 281, `client.overlay.js` 87,
`client.styles.js` 303, `client.toolview.js` 230, `index.js` 3 — 22 lines
(~0.85%) of headroom. The original implementation measured 2,547 (53 lines);
R349 spends 31 lines: 21 in `client.styles.js` for sheet-owned resting
surfaces, in-dialog notes and the corrected selectors, and 10 in
`client.dock.js` for the in-dialog feedback state. To keep every file under
the unchanged 400-line cap, the mode snapshot persistence and tooltip
formatting moved from `client.dock.js` to `client.mode.js` (behaviour
unchanged), and the clipboard fallback lives in `client.helpers.js`. The
1,782 floor, the 400-line per-file cap, the nine-chunk list and the data
exclusion are unchanged; no new shipped file or chunk was added (the pack
manifest stays at 392 files, the manifest file itself untouched). The
catalogue is unchanged by R349 (it reuses the existing `strip.copiedDetails` /
`strip.copyFailed` strings) and holds **180** key pairs (12 #256 interaction
strings in both `en` and `zh`; 229 lines), still inside the 133-key floor,
260-key ceiling, 240-character value cap (longest value remains 162) and
no-executable-construct guard. The existing `scripts/check-components.mjs`
command allowlist is unchanged: new command copy interpolates `{command}` in
code instead of adding literal `/tower` strings, so no gate outside this
mission's scope had to change.

**Consequences.** The logic ratchet still binds: 22 lines remain before the
next deliberate budget decision, `client.cards.js` stays exactly at its
400-line cap, `client.dock.js` is 390 (10 lines before the per-file cap) and
`client.styles.js` is 303. The interaction layer is testable as shipped
output: 63 tests pass, including stateful-hook interaction tests for
keyboard-reachable buttons, Tooltip props, dialog open/close, Copy success
and error-toned failure inside the open dialog, reset on close/reopen, toast
copy/dismiss and focus return. The R349 cascade-aware tests inject the real
dock-pill sheet into a fake document, parse its rules and compute
resting/hover/expanded/`:focus-visible` declarations against each rendered
button's actual inline style (inline wins in the model, as in CSS):
sheet-active buttons must carry no inline `background`/`color`/`outline`,
resting and state fills must resolve to the native tokens, and rings must
apply only in `:focus-visible` for every pill, toast action and dialog action.
There are **24 new mutated-chunk negative proofs** in the #256 tests: 19 in
the interaction-wiring proof (removing each click handler, `aria-haspopup`/
`aria-expanded`, Tooltip portal/openOnClick, in-dialog feedback, failure error
tone, reset on close, dismiss, localized toast branch, hover fill, PlanChip
hover tint, focus-ring offset or hover/focus glyph-swap rule) and 5 in the
R349 cascade proof (reapplying inline pill/toast colors with the sheet active,
dropping the resting pill or toast-action rule, or ungating `:focus-visible`
on a top-level comma list); each reddens the named assertion. Seven existing
style proofs remain. The native `DialogPill` is an internal `StatsPills`
component and its body portal needs `react-dom`; neither is a static-table
word the entry may require, so the dialog uses the native `primitives.Modal`
portal and the resting pill stays #197-exact. The overlay keeps its #196
geometry/motion and native Toast action shape rather than swapping to
`primitives.Toast`, which would replace the pinned toast tokens and role with
a body-portaled `role="alert"`. Live browser verification was not run from
the offline worktree; the native contracts were read from the installed
bundles' sources (`StatsPills.tsx/.module.css`, `stat-dialog.ts/.module.css`,
`PlanModeControl.tsx/.module.css`, primitives `Tooltip.tsx`, `Modal.tsx`,
`Button.tsx`, `Toast.tsx/.module.css`, `clipboard.ts`) and the cascade is
covered by the offline model, not a rendered browser.

**Rejected alternatives.** Keeping the UA `title` labels or a non-interactive
chip (the issue's bug); leaving inline `background`/`color` on the pill
buttons and trying to out-rank them with `!important` (fragile specificity and
it breaks the token layer split) or by raising the strip above the Modal
(forbidden by the #196 stacking contract and still expired under the modal's
focus trap); faking the mode exit through `inputActions.submit()` (would
clobber the composer draft) or adding a Host RPC here (explicit non-goal);
requiring `react-dom` to copy `DialogPill`'s portal verbatim (not a declared
module-table word); adding a new interaction chunk or helper file (the
nine-chunk list and pack manifest are pinned); raising the 400-line cap or
excluding the interaction CSS/helpers from the ratchet (relaxes #71 for every
file); deleting comments to squeeze 145 feature lines under 2,420 (hides the
cost of a required native affordance).

## Consequences

- A new user-facing string no longer has to pay for itself by deleting code or
  comments. The catalogue can roughly double (260 keys) before the ceiling is
  revisited.
- Logic growth is still capped: 1,996 of the 2,178 ceiling leaves 182 lines —
  about half a surface — so a new surface is still a deliberate budget
  decision, which is what #71 meant.
- The 400-line rule still bounds every individual file, so the data chunk
  cannot silently become a second client; today it is 181 lines, under half
  the target.
- The guards catch the concrete ways a catalogue degrades: a key added in one
  language, an empty value, a pasted paragraph, and logic smuggled into the
  data chunk. They do not judge the copy itself — the #F22 copy gate does
  that.
- No loader, host or surface change: the same nine chunks ship, no new
  dependency, no config key, no state field.
- Residual risk: the helper tail (`fill`, `translate`, `seatT`, `toolLabel`)
  is executable and the guard intentionally stops before it. Adding logic
  there is still possible; the 400-line file cap and review remain the
  boundary. If that tail changes, the guard's marker has to be updated
  deliberately.
- Splitting the catalogue per language is not done here. The Client locale
  service registers both dictionaries under one namespace and the entry loads
  one chunk; a per-language split would change activation and add chunk
  requests without fixing the sum-based ratchet unless the data exemption
  happened anyway. It stays a future option if the ceiling is reached.

## Rejected alternatives

- **Widen the band to +12%** — raises the ceiling to 2,217, about 39 lines more
  than today's 2,178, less than a release of copy, and it raises the ceiling
  for logic too. The same collision returns a feature or two later with less
  signal, and data and logic stay mixed.
- **Keep the gate as it is (2,177/2,178)** — the next string forces code or
  comment compression, so the gate pushes against the copy goal and invites
  workarounds (longer lines, deleted context comments) instead of a budget
  decision. That is a failure by one line away from the limit.
- **Split `client.locales.js` per language now** — doubles the chunk
  registrations and loader requests, and needs language negotiation the
  current one-namespace registration does not have. It also would not relax
  the sum unless the data exemption happened in the same change; doing both at
  once is more risk than one release needs.
- **Exempt the whole bundle or drop the total budget** — loses #71: the split
  would no longer be held together and `client.js` could regrow unnoticed.
- **A per-key or per-language guard with no total** — bounds no logic growth
  and leaves a single file free to absorb everything the ratchet used to
  constrain.

## Amendment 2026-12-18 (#269): owner-approved 3,300 ceiling and one native-section chunk

**Context.** ADR 0022 puts a read-only Tower section inside the native 0.3.0
session-panel card. The section is a stream/expansion surface, not translation
data: it needs a bounded snapshot poll and AbortController lifecycle, paged
loading by `nextCursor`/`cursorReset`, lazy mission and task detail reads,
per-id in-memory expansion retained across revision updates, and localized
loading/empty/error/stale/retry states with accessible attribution. That logic
does not fit the 2,578/2,600 headroom (22 lines) or the nine-chunk list. The
owner explicitly approved, on 2026-12-18 for #269, raising the logic ceiling
from 2,600 to **3,300** and adding **one** chunk, `ui-bundle/client.section.js`
(ten chunks in total).

**Decision.** The logic ceiling is **3,300**; the 1,782-line floor is unchanged.
The shipped chunk list grows from nine to the ten real files loaded once by
`ui-bundle/client.js`: the previous nine plus `client.section.js`. Every `.js`
file, **including `client.locales.js`**, remains at most **400 lines**. The
logic-data exclusion is unchanged: the ratchet sums every `ui-bundle/*.js`
except `client.locales.js` (the 3-line Host `index.js` is included, as before).
The catalogue guards are unchanged and still apply to the single
`client.locales.js` data chunk: identical `en`/`zh` key sets, a floor of 133
keys, a ceiling of 260 keys, non-empty string values of at most 240 characters,
and no executable construct (`function`, `=>`, `require(`, `import`) before the
helper tail. `tests/ui-bundle.test.mjs` pins `CEILING = 3300` and the ten-chunk
list, and carries red mutation proofs for a chunk over 400 lines, a logic total
over 3,300, a missing chunk and an unloaded chunk.

After the implementation and compaction of `client.section.js` the measured
logic total is **3,073** lines:

| file | lines | role |
|---|---:|---|
| `client.cards.js` | 400 | unchanged card models |
| `client.denied.js` | 204 | unchanged denied rows |
| `client.dock.js` | 390 | unchanged dock |
| `client.helpers.js` | 387 | existing helpers plus the bounded `towerUi` projection readers moved here to keep the new chunk under 400 |
| `client.js` | 391 | entry, version 0.3.0, the one added chunk load and the section/actions registrations |
| `client.mode.js` | 281 | unchanged mode store |
| `client.overlay.js` | 87 | unchanged overlay strip |
| `client.section.js` | 377 | **new**: controller, polling/abort, paging, lazy detail and the native-style section components |
| `client.styles.js` | 323 | existing inline table plus the section's token-only layout entries (no new stylesheet) |
| `client.toolview.js` | 230 | unchanged toolview |
| `index.js` | 3 | unchanged Host half |

`client.locales.js` is excluded from the sum and measures **258 lines** (still
under 400): **211** key pairs, up from 180 (+31 for #269: 27 section strings and
4 generated task-status labels); the longest value remains 162 characters. The
`ui-bundle/package.json` version and the entry `VERSION` move together from
0.2.2 to **0.3.0**; the pack manifest gains the one new JavaScript file. The
previous 2,600 ceiling is still evaluated in the budget test as a red mutation
proof, showing the #269 section does not fit it; #269 does not touch the root
package version, CHANGELOG or COMPATIBILITY.

**Consequences.** 227 lines (~6.9%) of headroom remain, so the next logic
growth is still a deliberate budget decision. `client.cards.js` stays exactly
at its 400-line cap; the new chunk is real logic (not an empty shim) and is
counted in the total. The per-file cap and the separate data guard remain the
structural constraints, so the exemption still cannot hide logic in the
catalogue. There is still no new dependency, config key or state field.

**Rejected alternatives.** Splitting the section's network/stream controller
across existing surface chunks (hides the feature's cost and makes review
harder); a second stylesheet chunk (its token-only layout fits the existing
inline table; the three injected sheets are unchanged); raising the 400-line
cap or exempting the new chunk from the logic total (relaxes #71 for every
file); deleting comments or skipping the bounded paging/expansion state to stay
under 2,600 (hides the price of a native affordance the owner explicitly
approved); merging the UI into the main bundle via 3.0 #276 (shelved and not
enabled by #269).

## Amendment 2026-12-21 (#276, M325): merged root client entry and 3,600 ceiling

**Context.** 3.0.0 merges the separate `dsh-tower-ui` package into the root
`dsh-tower` bundle (#276). The root `client.js` is now the one Client entry and
keeps both the review-policy settings section and the UI registration; the
internal surface chunks (`client.locales.js`, `client.styles.js`,
`client.helpers.js`, `client.cards.js`, `client.toolview.js`,
`client.denied.js`, `client.mode.js`, `client.dock.js`, `client.overlay.js`,
`client.section.js`) must sit beside that entry because DSH resolves
package-local chunks from `dirname(exports["./client"])`, so they moved from
`ui-bundle/` to the package root and the old `ui-bundle/client.js`,
`ui-bundle/index.js` files were retired. Merging the root entry's settings code
and UI registration into the same file raises the measured logic total from
3,073 (the #269 figure, with the old 391-line `ui-bundle/client.js` entry and
3-line `index.js`) to **3,471**; the old 3,300 ceiling has only 227 lines of
headroom and the pre-amendment tree exceeds it.

**Decision.** The logic ratchet now sums root `client.js` plus the nine
internal logic chunks (`client.*.js` excluding the `client.locales.js` data
chunk), and the ceiling moves 3,300 → **3,600** (3,471 measured, 129 lines or
~3.7% headroom). The per-file rule is unchanged for internal chunks: every
`ui-bundle`/root chunk file (`client.*.js`, including `client.locales.js`) stays
at most 400 lines; root `client.js` is bounded by the 800-line client-tier
architecture ceiling. The 1,782 floor, the locale data exclusion, the
400-line chunk cap and the catalogue guards (identical en/zh keys, 133-key
floor, 260-key ceiling, 240-character value cap, no executable construct
before the helper tail) are unchanged. `tests/ui-bundle.test.mjs` pins
`CEILING = 3600`, `client.js <= 800`, the ten internal chunk names and red
mutation proofs for an over-cap chunk, an over-cap root entry, an over-total
spread, a missing chunk and an unloaded chunk.

Measured logic total **3,471**:

| file | lines | role |
|---|---:|---|
| `client.js` (root entry) | 792 | review-policy settings + UI lifecycle/registration (`ui.enabled`, legacy detection) |
| `client.cards.js` | 400 | card models |
| `client.denied.js` | 204 | denied rows |
| `client.dock.js` | 390 | dock |
| `client.helpers.js` | 387 | helpers + projection readers |
| `client.mode.js` | 281 | mode store |
| `client.overlay.js` | 87 | overlay strip |
| `client.section.js` | 377 | native session-panel section |
| `client.styles.js` | 323 | inline styles + three injected sheets |
| `client.toolview.js` | 230 | toolview |

`client.locales.js` remains excluded data at **258** lines / **211** key pairs
(the catalogue is unchanged by this merge). The old 3,300 ceiling is retained
as a red mutation proof in the budget test; the 3,600 ceiling is a dated,
deliberate amendment for the one-entry merge, not silent drift. The root
client's `ui.enabled` toggle and shared settings dictionary are covered by
`tests/ui-bundle.test.mjs` and `tests/plugin-config-client.test.mjs`; the new
`client.*.js` exclusion is recorded in `scripts/types-coverage.mjs`, and the
client-tier architecture rules now scan root `client.js` + `client.*.js`
(keeping the historical `ui-bundle/**` fixture path covered).

**Rejected alternatives.** Keeping the old `ui-bundle/client.js` as a second
registered entry or delegating the UI to it (two client entries and a separate
package identity, contrary to #276); leaving chunks under `ui-bundle/` (DSH
serves package-local chunks from the entry's directory, so they would not
load); excluding the root entry from the ratchet (would hide the merged
logic); raising the 400-line chunk cap or dropping the locale data guards
(relaxes #71 for every file).
