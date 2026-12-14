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
