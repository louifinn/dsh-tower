// Role × phase exposure model (#164 stages 2/4/5).
//
// `Exposed = L2 components ∩ L1 phase projection(state) ∩ L0 role contract`.
// This module is the pure L1 half for the *host* session (the tower itself)
// plus the data the gates need: the phase ladder, the per-tool exposure table,
// the transition→tool map the liveness property is checked against, and the
// single preset allow-list table.
//
// Layers and who owns them:
//
//   L0 — role contracts. The four spawned presets (worker/reviewer/survey/
//        survey-sandbox) own theirs through `ctx.tools.restrict({ allow })` in
//        their policy modules; the host session has no preset, so its L0 is
//        "the mounted surface" and L1 is the only subtraction. #163 landed the
//        consolidated 22-tool surface and the role predicates; this table
//        follows that build.
//   L1 — this module. A pure function of (phase, registered names). Exposure
//        only subtracts: a phase row may hide a registered tool, never invent
//        or re-enable one that is not registered.
//   L2 — loader rows (`tower-batch`, `tower-import`, ...) already decide
//        whether a capability registers at all; the exposure table classifies
//        the tools those rows own, so a disabled row and a hidden tool compose.
//
// Principles encoded here (#164 §2): exposure only subtracts; the ladder is
// monotone (off ⊆ idle ⊆ active per tool); identical inputs produce
// byte-identical name lists (sorted, no ambient state); hiding is not refusal
// (the host resolves a hidden tool as UNKNOWN_TOOL — see the ADR).
// @ts-check

/**
 * The host session's phases. `off` is Tower mode off; `idle` is mode on with
 * no state file for the repository yet; `active` is mode on with state. The
 * issue's S1/S2/S3 collapse into `active`: the running→integrating switch is
 * one cache invalidation that only pays on sessions longer than the
 * break-even computed in the ADR, so `active` is the stable union.
 */
export const SESSION_PHASES = Object.freeze(['off', 'idle', 'active'])

/**
 * The agent-preset ids whose sessions run a Tower role contract. Agents
 * composed with one of these are gated by their preset's allow-list, not by
 * the host ladder: a worker legitimately calls `tower_mission` with Tower
 * mode off, so the phase gate must not subtract there.
 */
export const TOWER_PRESET_IDS = Object.freeze([
  'tower-worker',
  'tower-reviewer',
  'tower-survey',
  'tower-survey-sandbox',
])

/**
 * The exposure table: every tool this build can register, classified by the
 * phases that expose it. This is deliberately explicit — "no implicit all"
 * means a tool missing from this table is a gate failure (see
 * tests/exposure.test.mjs), not an implicit `active`.
 *
 *   off    — the entry affordance only. `tower_mode` is the sole mode-off tool:
 *            its read form says "where am I" (#164 principle 5) and its write
 *            form is the agent-driven entry `allowAgentControl` ships, so one
 *            unconditional registration carries both. Every orchestration tool
 *            is hidden: a mode-off session must not pay for tools it must not
 *            use.
 *   idle   — mode on, no state yet: add `tower_init`, the one tool that
 *            creates the state and thereby leaves the rung.
 *   active — mode on, state exists: the stable union. Merge/rebase/inspect
 *            are exposed from the start of the rung rather than switched in
 *            at "integrating"; the arithmetic is in the ADR.
 */
// M323 / ADR 0026: the model-facing surface is one tower_script tool (for the
// host tower session, from idle onward) plus the direct tower_mode entry and
// optional tower_reload. Role presets additionally allow tower_script for
// spawned agents; the per-role tower.* methods are generated from the facade
// ACL matrix and never appear as Host tool names.
export const EXPOSURE_TABLE = Object.freeze({
  tower_mode: { off: true, idle: true, active: true },
  tower_script: { off: false, idle: true, active: true },
  tower_reload: { off: false, idle: false, active: true },
})

/**
 * Whether a phase exposes one tool. Unknown names are never exposed by a
 * subtracting phase — but the caller (the host gate) fails open on errors, so
 * an unclassifiable name reaching here means the table is stale, which the
 * gate tests catch.
 * @param {string} phase one of SESSION_PHASES
 * @param {string} name registered tool name
 * @returns {boolean}
 */
export function exposes(phase, name) {
  const row = EXPOSURE_TABLE[name]
  return Boolean(row && row[phase] === true)
}

/**
 * The exposed names of one phase, sorted. Sorting (not registration order)
 * makes the pure projection byte-stable for the baseline and the property
 * tests; the advertised request order is the host's registration order, which
 * is fixed by `registerCoreTowerTools` (ADR).
 * @param {string} phase one of SESSION_PHASES
 * @param {readonly string[]} registeredNames every name this build registered
 * @returns {string[]}
 */
export function exposedNames(phase, registeredNames) {
  return [...registeredNames].filter((name) => exposes(phase, name)).sort()
}

/**
 * Derive the host session's phase from facts. Pure: the caller supplies the
 * mode bit and the state-existence bit, both read at the same turn boundary.
 * @param {{ mode: 'on' | 'off', stateExists: boolean }} facts
 * @returns {'off' | 'idle' | 'active'}
 */
export function phaseOfFacts({ mode, stateExists }) {
  if (mode !== 'on') return 'off'
  return stateExists ? 'active' : 'idle'
}

/**
 * Which tools drive each legal mission transition, per shape kind. The
 * liveness property (#164 §8) checks `drivers ⊆ Exposed` for the profile that
 * owns the driver, enumerating the shape registry's own transition tables so
 * the check cannot drift from the protocol: every edge here must exist in the
 * registry, and every registry edge must have drivers.
 *
 * `tower`-side drivers are exposed from `active`; worker-side drivers
 * (`tower_complete`) and reviewer-side ones (`tower_review`) are exposed
 * through their preset allow-lists.
 */
export const TRANSITION_TOOLS = Object.freeze({
  build: Object.freeze({
    'planned>active': Object.freeze(['tower_script']),
    'planned>blocked': Object.freeze(['tower_script']),
    'planned>paused': Object.freeze(['tower_script']),
    'planned>abandoned': Object.freeze(['tower_script']),
    'active>completed': Object.freeze(['tower_script']),
    'active>blocked': Object.freeze(['tower_script']),
    'active>paused': Object.freeze(['tower_script']),
    'active>abandoned': Object.freeze(['tower_script']),
    'blocked>active': Object.freeze(['tower_script']),
    'blocked>abandoned': Object.freeze(['tower_script']),
    'paused>planned': Object.freeze(['tower_script']),
    'paused>active': Object.freeze(['tower_script']),
    'paused>blocked': Object.freeze(['tower_script']),
    'paused>abandoned': Object.freeze(['tower_script']),
    'completed>active': Object.freeze(['tower_script']),
    'completed>blocked': Object.freeze(['tower_script']),
    'completed>abandoned': Object.freeze(['tower_script']),
  }),
  survey: Object.freeze({
    'planned>active': Object.freeze(['tower_script']),
    'planned>blocked': Object.freeze(['tower_script']),
    'planned>paused': Object.freeze(['tower_script']),
    'planned>abandoned': Object.freeze(['tower_script']),
    'active>completed': Object.freeze(['tower_script']),
    'active>blocked': Object.freeze(['tower_script']),
    'active>paused': Object.freeze(['tower_script']),
    'active>abandoned': Object.freeze(['tower_script']),
    'blocked>active': Object.freeze(['tower_script']),
    'blocked>abandoned': Object.freeze(['tower_script']),
    'paused>planned': Object.freeze(['tower_script']),
    'paused>active': Object.freeze(['tower_script']),
    'paused>blocked': Object.freeze(['tower_script']),
    'paused>abandoned': Object.freeze(['tower_script']),
  }),
  // #159: an artifact mission has the build's lifecycle but no review round —
  // the human acceptance replaces it — so `completed>active` is driven by
  // tower_mission alone.
  artifact: Object.freeze({
    'planned>active': Object.freeze(['tower_script']),
    'planned>blocked': Object.freeze(['tower_script']),
    'planned>paused': Object.freeze(['tower_script']),
    'planned>abandoned': Object.freeze(['tower_script']),
    'active>completed': Object.freeze(['tower_script']),
    'active>blocked': Object.freeze(['tower_script']),
    'active>paused': Object.freeze(['tower_script']),
    'active>abandoned': Object.freeze(['tower_script']),
    'blocked>active': Object.freeze(['tower_script']),
    'blocked>abandoned': Object.freeze(['tower_script']),
    'paused>planned': Object.freeze(['tower_script']),
    'paused>active': Object.freeze(['tower_script']),
    'paused>blocked': Object.freeze(['tower_script']),
    'paused>abandoned': Object.freeze(['tower_script']),
    'completed>active': Object.freeze(['tower_script']),
    'completed>blocked': Object.freeze(['tower_script']),
    'completed>abandoned': Object.freeze(['tower_script']),
  }),
})

/**
 * The shell tool id each platform family ships (#393). The DSH web presets
 * mount `@deepseek-ai/dsh-tool-bash` when `process.platform !== 'win32'` and
 * `@deepseek-ai/dsh-tool-pwsh` when it is `win32`; the role contracts follow
 * the same polarity so a writable preset never declares a shell the host does
 * not mount. Reviewer and read-only survey declare neither shell on any
 * platform.
 */
export const PRESET_SHELL_TOOLS = Object.freeze({
  win32: 'pwsh',
  posix: 'bash',
})

/**
 * The shell tool id for one Node platform name (#393). The host's own preset
 * rows use the exact `process.platform === 'win32'` / `!== 'win32'` split, so
 * every non-win32 platform maps to the POSIX `bash` family.
 * @param {string} [platform]
 * @returns {'pwsh' | 'bash'}
 */
export function presetShellFor(platform = process.platform) {
  return platform === 'win32' ? PRESET_SHELL_TOOLS.win32 : PRESET_SHELL_TOOLS.posix
}

/**
 * Build the frozen preset tables for one platform shell. Freezing every inner
 * list preserves the #163 contract: a caller can read the table but never
 * widen a role's surface at runtime.
 * @param {'pwsh' | 'bash'} shell
 */
function buildPresetAllows(shell) {
  return Object.freeze({
    'tower-worker': Object.freeze([
      'read',
      'write',
      'edit',
      'glob',
      'grep',
      shell,
      'tower_script',
      'skill',
    ]),
    'tower-reviewer': Object.freeze([
      'read',
      'glob',
      'grep',
      'tower_script',
      'skill',
    ]),
    'tower-survey': Object.freeze([
      'read',
      'glob',
      'grep',
      'tower_script',
      'skill',
    ]),
    'tower-survey-sandbox': Object.freeze([
      'read',
      'write',
      'edit',
      'glob',
      'grep',
      shell,
      'tower_script',
      'skill',
    ]),
  })
}

/**
 * The preset allow-lists, one table for the policy modules, the role
 * predicates (`host/tool-profiles.js` re-exports the same arrays) and the byte
 * baseline. A preset without an explicit allow-list is a bug, never a
 * default; the four lists are the #163 Phase 5 contracts, intersected with
 * whatever this build registers.
 *
 * #393: the writable worker and detached-survey-sandbox contracts carry the
 * host's platform shell (`pwsh` on win32, `bash` on POSIX); the reviewer and
 * shared read-only survey contracts carry no shell tool on either platform.
 * `PRESET_ALLOWS_BY_PLATFORM` holds the complete frozen table for both
 * families so planning and application can be pure functions of an explicit
 * platform; `PRESET_ALLOWS` stays the frozen current-platform table existing
 * callers and exported `ALLOW` constants have always read.
 */
export const PRESET_ALLOWS_BY_PLATFORM = Object.freeze({
  win32: buildPresetAllows(PRESET_SHELL_TOOLS.win32),
  posix: buildPresetAllows(PRESET_SHELL_TOOLS.posix),
})

/**
 * The frozen preset allow-list table for one platform family (#393).
 * @param {string} [platform] Node platform name; any non-win32 value is POSIX.
 * @returns {{ 'tower-worker': readonly string[], 'tower-reviewer': readonly string[], 'tower-survey': readonly string[], 'tower-survey-sandbox': readonly string[] }}
 */
export function presetAllowsFor(platform = process.platform) {
  return platform === 'win32' ? PRESET_ALLOWS_BY_PLATFORM.win32 : PRESET_ALLOWS_BY_PLATFORM.posix
}

/** The frozen preset allow-lists for the platform this process runs on. */
export const PRESET_ALLOWS = presetAllowsFor(process.platform)

/**
 * One preset's allow-list narrowed to the names this host can restrict (#F188).
 *
 * `tools.restrict({ allow })` on 0.3.0 throws when a single name is not a
 * restrictable inherited tool, and the preset policy swallows the throw — one
 * retired name (`skill`, gone in 0.3.0) dropped the whole mask and a child kept
 * every tool. Narrowing here keeps the list the same on every host that still
 * registers the name, and drops only what cannot be named.
 *
 * `restrictable` is the host's own set (a `Set` or an array); `null` means the
 * host cannot enumerate (`names()` is a 0.3.0 API) and the list is returned
 * unchanged so a 0.2.x composition keeps its exact behaviour.
 *
 * @param {string} preset
 * @param {Set<string> | string[] | null | undefined} restrictable
 * @param {string} [platform] Node platform name; defaults to the current platform
 * @returns {{ allow: string[], dropped: string[] }}
 */
export function narrowPresetAllow(preset, restrictable, platform = process.platform) {
  const list = presetAllowsFor(platform)[preset]
  if (!Array.isArray(list)) return { allow: [], dropped: [] }
  if (restrictable === null || restrictable === undefined) return { allow: [...list], dropped: [] }
  const known = restrictable instanceof Set ? restrictable : new Set(restrictable)
  const allow = []
  const dropped = []
  for (const name of list) (known.has(name) ? allow : dropped).push(name)
  return { allow, dropped }
}

/**
 * Allow-list names a shipped preset still declares although the 0.3.x host
 * does not offer them as tools any more. They are genuinely unknown, not
 * hidden by a preset scope, and are the only names a preset may drop without
 * the host having offered them (#F188, F189).
 */
export const RETIRED_PRESET_ALLOW_NAMES = Object.freeze(['skill'])
const RETIRED_PRESET_ALLOW = new Set(RETIRED_PRESET_ALLOW_NAMES)

/**
 * Decide how one preset's L0 allow-list should reach `ctx.tools.restrict`
 * (#F188, F189 / #336). Pure: the caller supplies what the host reported.
 *
 * Two host shapes exist:
 *
 * - **Allow shape (0.3.0-rc.1, and any host whose restrictable set covers the
 *   preset's live names).** `restrictable` is the inherited namespace
 *   `restrict({ allow })` validates against. The list is narrowed to it
 *   exactly as `narrowPresetAllow` did; a missing retired name such as
 *   `skill` is dropped and only restrictable names are sent in `allow`.
 * - **Deny shape (0.3.0-rc.2 web).** The bundle mounts dsh-tool-fs,
 *   dsh-tool-fs-search and the platform shell provider (dsh-tool-bash on
 *   POSIX, dsh-tool-pwsh on Windows) inside each preset's own scope, so
 *   their registrations are the preset scope's own layer. `names(scope)`
 *   excludes that layer from `restrictable`, so `allow` can never name
 *   `read`/`glob`/`grep` or the platform shell (`bash`/`pwsh`); a narrowed
 *   allow mask would hide them from every child agent. `deny` accepts any
 *   name and a restriction on the
 *   preset scope applies to the agents below it, so the mask is inverted:
 *   deny every name in the caller's offered namespace that the preset does
 *   not declare (`offered − intendedAllow`). The caller passes the union of
 *   what `getAll()` offers (the scope-keyed read included) and what the
 *   layers know (`names(scope).known` and `names(scope).restrictable`), so
 *   inherited and own registrations are covered even when one offered read
 *   is partial or the selected root is PTC (its `getAll()` lists only
 *   `run_code`; the layer names still report every binding). `run_code` is
 *   never denied. A declared native tool is never in that deny set, so it
 *   stays visible whether it was registered before or after the preset policy
 *   row; global non-allowed Tower tools are denied. Because rc.2 can register
 *   fs tools after the policy row, the caller re-plans on `tools/change` and
 *   extends the deny rule with names that appeared later (R321 F256-1). The
 *   retired `skill` name is still dropped because no provider offers it.
 *
 * When no offered namespace can be read (older hosts, or fakes that only
 * expose `names`), or when every missing declared name is retired, the allow
 * shape is kept unchanged. An empty restrictable surface with no offered
 * names installs nothing and reports the whole list dropped (F188 pin).
 *
 * @param {string} preset
 * @param {Set<string> | string[] | null | undefined} restrictable
 * @param {Set<string> | string[] | null | undefined} [offered] names the host offers or knows at this scope (offered ∪ known ∪ restrictable)
 * @param {string} [platform] Node platform name; defaults to the current platform
 * @returns {{ mode: 'none' | 'legacy' | 'allow' | 'deny', allow: string[], deny: string[], dropped: string[], offeredDropped: string[] }}
 */
export function planPresetMask(preset, restrictable, offered, platform = process.platform) {
  /** @type {{ mode: 'none' | 'legacy' | 'allow' | 'deny', allow: string[], deny: string[], dropped: string[], offeredDropped: string[] }} */
  const empty = { mode: 'none', allow: [], deny: [], dropped: [], offeredDropped: [] }
  const list = presetAllowsFor(platform)[preset]
  if (!Array.isArray(list)) return empty
  if (restrictable === null || restrictable === undefined) {
    return { mode: 'legacy', allow: [...list], deny: [], dropped: [], offeredDropped: [] }
  }
  const known = restrictable instanceof Set ? restrictable : new Set(restrictable)
  const offeredSet =
    offered instanceof Set ? offered : new Set(Array.isArray(offered) ? offered.filter((name) => typeof name === 'string') : [])
  const missing = list.filter((name) => !known.has(name))
  if (known.size === 0 && offeredSet.size === 0) {
    // F188: an empty restrictable surface never installs a hide-everything mask.
    return { mode: 'allow', allow: [], deny: [], dropped: [...list], offeredDropped: [] }
  }
  const unexpressible = missing.filter((name) => !RETIRED_PRESET_ALLOW.has(name))
  if (offeredSet.size > 0 && unexpressible.length > 0) {
    const declared = new Set(list)
    const deny = []
    for (const name of offeredSet) {
      if (name === 'run_code') continue
      if (!declared.has(name)) deny.push(name)
    }
    deny.sort()
    // Only genuinely retired names are dropped here; a declared native name
    // missing from restrictable is kept by the inverted mask (it is simply
    // absent until its provider registers in the preset scope).
    const dropped = missing.filter((name) => !offeredSet.has(name) && RETIRED_PRESET_ALLOW.has(name))
    const droppedSet = new Set(dropped)
    return {
      mode: 'deny',
      allow: list.filter((name) => !droppedSet.has(name)),
      deny,
      dropped,
      offeredDropped: [],
    }
  }
  const allow = []
  const dropped = []
  for (const name of list) (known.has(name) ? allow : dropped).push(name)
  const offeredDropped = dropped.filter((name) => offeredSet.has(name))
  return { mode: 'allow', allow, deny: [], dropped, offeredDropped }
}
