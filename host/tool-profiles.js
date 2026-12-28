// Tool profiles (#163): one registry for the tools each shipped profile mounts
// and for the tool-level contracts the authorization kernel needs.
//
// The worker/reviewer presets restrict the model's tool list to these allow
// lists, and `scripts/surface-baseline.mjs` measures the same lists, so the
// measured profile can never drift from the mounted one. The lists themselves
// live in `domain/exposure.js` (#164) — the same table the role × phase gate
// and the per-profile byte baseline read — and are re-exported here for the
// role predicates below. `TOWER_ONLY_TOOLS` and `REPOSITORY_OPTIONAL_TOOLS`
// are tool identity, not a guess about the arguments a caller happened to
// pass: the runtime consults this registry instead of inferring the contract
// from any caller-supplied repository field (since 3.0.0 an explicit `repoRoot`
// is not a tool input at all, #277).
//
// #163 Phases 3-4 already folded the read-only views into `tower_inspect`
// (seven today: status, roster, diff, preflight, findings, doctor, cleanup)
// and the same-resource pairs into their canonical tools; Phase 5 completes the
// role contract.
import { PRESET_ALLOWS, presetAllowsFor, planPresetMask } from '../domain/exposure.js'

/** The tower-worker preset's tool list (the table the preset applies, #164). */
export const WORKER_ALLOW = PRESET_ALLOWS['tower-worker']

/** The tower-reviewer preset's tool list (read-only plus the verdict tools). */
export const REVIEWER_ALLOW = PRESET_ALLOWS['tower-reviewer']

/**
 * Tools only the tower profile may call. The authorization matrix owns the
 * access classes; this list is the composition-level registration so a profile
 * check can name the same set. Names are kept in sync by
 * `tests/tool-repo.test.mjs`.
 */
export const TOWER_ONLY_TOOLS = Object.freeze([
  // M323 / ADR 0026: the direct Tower-only tools. Every other model-facing
  // capability is a tower_script method filtered by the facade ACL matrix.
  'tower_mode',
  'tower_reload',
])

/**
 * Tools that may run without a repository. `tower_reload` is the escape hatch
 * for a broken profile/config: it must stay callable when no repository can be
 * opened, and the worker/reviewer allow lists already keep it off those
 * profiles.
 */
export const REPOSITORY_OPTIONAL_TOOLS = Object.freeze(['tower_reload'])

/**
 * Tools a role session owns structurally (#163 Phase 5). The tool stays
 * registered for the build surface, but it is admitted only for the listed
 * roles: the tower profile does not advertise `tower_complete` or
 * `tower_review`, because completing a mission and auditing another agent's
 * work are worker/reviewer contracts. `tower_complete` is also a survey
 * contract: a survey mission finishes through it.
 */
// M323: tower_script is exposed to all five roles; per-method ownership is
// enforced inside the generated tower.* bindings from domain/facade/acl.js.
// The historical role map below is retained only for the test-only bridge's
// define() wrappers; no 3.0 model-facing tool is role-owned.
export const ROLE_TOOLS = Object.freeze({
  tower_complete: Object.freeze(['worker', 'survey']),
  tower_review: Object.freeze(['reviewer']),
  tower_verify: Object.freeze(['worker', 'reviewer']),
})

/** Actionable denial text for a role-owned tool called from the wrong profile. */
export const ROLE_DENIAL_HINTS = Object.freeze({
  tower_complete:
    'tower_complete is not a worker action available from this session; it belongs to assigned worker and survey role sessions. Spawn a worker with tower_spawn({ role: "worker" }) and let it complete the mission, or use role: "survey" for a survey mission.',
  tower_review:
    'tower_review is not a worker action available from this session; it belongs to assigned reviewer role sessions. Spawn a reviewer with tower_spawn({ role: "reviewer" }) after the mission is completed.',
  tower_verify:
    "tower_verify is not available from this session; it belongs to the mission's owning worker and assigned reviewer role sessions, which use it to record the run evidence they cite. Spawn a worker with tower_spawn({ role: \"worker\" }) or a reviewer with tower_spawn({ role: \"reviewer\" }); a survey session has no worktree to verify.",
})

/**
 * The role a parent preset id selects. Agent presets are configurable, so the
 * match is intentionally by the shipped role token in the preset id; an
 * ordinary tower session has no role preset and therefore no role-owned tools.
 *
 * @param {unknown} preset
 * @returns {'worker' | 'reviewer' | 'survey' | null}
 */
export function roleForPreset(preset) {
  if (typeof preset !== 'string' || preset.trim() === '') return null
  const value = preset.toLowerCase()
  if (value.includes('worker')) return 'worker'
  if (value.includes('reviewer')) return 'reviewer'
  if (value.includes('survey')) return 'survey'
  return null
}

/**
 * The role of one live agent, read from the child session header the presets
 * registry records. Undefined means a normal (tower) session.
 *
 * @param {any} agent
 */
export function roleForAgent(agent) {
  return roleForPreset(agent?.session?.header?.agentPreset)
}

/**
 * The preset id of one live agent: the child session header the presets
 * registry records, or — for a header the masthead never stamped — the
 * registry's own projection for the agent's scope.
 *
 * ADR 0016 (F188): the preset's own `restrict({ allow })` can throw before it
 * masks anything, so the mask the agent's own scope carries is derived from the
 * same id — one contract, two places that enforce it.
 *
 * @param {any} agent
 * @param {any} [ctx] the host context, for the `agentPresets` projection
 * @returns {string | null}
 */
export function presetForAgent(agent, ctx) {
  try {
    const header = agent?.session?.header?.agentPreset
    if (typeof header === 'string' && header.trim() !== '') return header
  } catch {
    // a torn session cannot name its preset; the projection below may still answer
  }
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined
    const composed = typeof service?.composedPreset === 'function' ? service.composedPreset(agent?.ctx) : null
    return typeof composed === 'string' && composed.trim() !== '' ? composed : null
  } catch {
    return null
  }
}

/**
 * The tower tools a shipped preset's own allow-list admits, or null for a
 * preset Tower does not ship (an ordinary session, or a configurable preset
 * Tower never wrote). This is the #163 L0 contract, read from the one table.
 *
 * @param {string | null | undefined} preset
 * @param {string} [platform] Node platform name; defaults to the current platform
 * @returns {readonly string[] | null}
 */
export function presetToolAllow(preset, platform = process.platform) {
  if (typeof preset !== 'string' || preset === '') return null
  const table = presetAllowsFor(platform)
  return Object.hasOwn(table, preset) ? table[preset] : null
}

/** The bounded record of allow-list names a preset had to drop (#F188). */
const ALLOW_DROPS = []
const ALLOW_DROP_LIMIT = 8

/** The bounded record of preset restrictions that threw instead of installing (#F188). */
const ALLOW_FAILURES = []
const ALLOW_FAILURE_LIMIT = 8
const ALLOW_FAILURE_REASON_LIMIT = 300

/**
 * The dsh-scope tag of this Cordis context (#F189 / #336), when it has one.
 *
 * 0.3.0-rc.2's agent-preset registry mounts each preset under its own scope
 * (dsh-scope `createScope`). ToolsService.names()/getAll() through the plugin
 * ctx are unscoped reads: `names()` takes a private ScopeKey argument, and a
 * ctx proxy is not that key, so both existing reads only see the GLOBAL layer
 * and miss registrations made in the preset's own layer (dsh-tool-fs,
 * dsh-tool-fs-search, and the platform shell provider dsh-tool-bash or
 * dsh-tool-pwsh). dsh-scope tags the scoped context with a
 * module-private symbol; dsh-tower does not depend on @deepseek-ai/dsh-scope,
 * so read that tag through the context's prototype chain and fall back to the
 * unscoped reads when a host (or a test fake) does not carry it. This only
 * enriches what we read; restrict() still validates against its own scope.
 *
 * @param {any} ctx
 * @returns {unknown}
 */
function scopeKeyOf(ctx) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return undefined
  try {
    let cursor = ctx
    for (let depth = 0; cursor !== null && cursor !== undefined && depth < 16; depth += 1) {
      for (const key of Reflect.ownKeys(cursor)) {
        if (typeof key === 'symbol' && key.description === 'dsh.scope') {
          const value = cursor[key]
          if (value !== null && (typeof value === 'object' || typeof value === 'function')) return value
        }
      }
      cursor = Object.getPrototypeOf(cursor)
    }
  } catch {
    // introspection is an enrichment, never a requirement
  }
  return undefined
}

/**
 * The allow names `tools.restrict({ allow })` accepts for this context, or
 * `null` when the host cannot enumerate them (0.2.x).
 *
 * dsh-tools 0.3.0 answers `names(scope?)` with `{ restrictable, known }`:
 * `restrictable` is the inherited set `restrict()` validates an `allow` name
 * against — the global layer plus the ancestor layers of the calling scope —
 * while `known` adds the calling scope's own registrations, which
 * `restrict()` rejects. Only `restrictable` is read. The unscoped read
 * (`names()`) is the global view, where Tower registers its tools; the second
 * read passes the plugin context, which 0.3.0 does not treat as a scope key
 * (so it degrades to the same global view) but a host that does key per
 * context can enrich it. When the real scope tag is present the same read is
 * repeated with that key so a host which does include inherited scoped layers
 * is seen too (on rc.2 the preset's own layer is still excluded from
 * `restrictable` by design). A read that throws is ignored (the others still
 * answer); when all fail the result is `null`, which keeps the pre-0.3.0
 * behaviour instead of guessing.
 *
 * @param {any} ctx
 * @param {unknown} [scopeKey]
 * @returns {Set<string> | null}
 */
function restrictableNames(ctx, scopeKey) {
  if (typeof ctx?.tools?.names !== 'function') return null
  const sets = []
  const collect = (value) => {
    const names = value?.restrictable
    if (names instanceof Set) sets.push(names)
    else if (Array.isArray(names)) sets.push(new Set(names))
  }
  try {
    collect(ctx.tools.names())
  } catch {
    // one unreadable view must not hide the others
  }
  try {
    collect(ctx.tools.names(ctx))
  } catch {
    // the unscoped read above still stands
  }
  if (scopeKey !== undefined) {
    try {
      collect(ctx.tools.names(scopeKey))
    } catch {
      // the unscoped reads above still stand
    }
  }
  if (sets.length === 0) return null
  const union = new Set()
  for (const set of sets) for (const name of set) union.add(name)
  return union
}

/**
 * The names the host actually offers at this context, or `null` when it has
 * no readable `getAll()` (#F189). `getAll()`, `getAll(ctx)` and — when the
 * dsh-scope tag is present — `getAll(scopeKey)` are unioned: rc.2's unscoped
 * reads only see the global layer, while the scope-keyed read also sees the
 * preset's own native tools as soon as their providers register. Tolerates
 * both ToolDefinition objects and plain name strings so a fake registry can
 * model the host shape.
 *
 * @param {any} ctx
 * @param {unknown} [scopeKey]
 * @returns {Set<string> | null}
 */
function offeredNames(ctx, scopeKey) {
  if (typeof ctx?.tools?.getAll !== 'function') return null
  const names = new Set()
  let readable = false
  const collect = (value) => {
    if (!Array.isArray(value)) return
    readable = true
    for (const entry of value) {
      const name = typeof entry === 'string' ? entry : entry?.name
      if (typeof name === 'string' && name.length > 0) names.add(name)
    }
  }
  try {
    collect(ctx.tools.getAll())
  } catch {
    // try the other views
  }
  try {
    collect(ctx.tools.getAll(ctx))
  } catch {
    // the no-arg read above still stands
  }
  if (scopeKey !== undefined) {
    try {
      collect(ctx.tools.getAll(scopeKey))
    } catch {
      // the unscoped reads above still stand
    }
  }
  return readable ? names : null
}

/**
 * Every name this context's registry layers report as a contribution, from
 * `names(scope).known` and `names(scope).restrictable` (#F189, R321 F256-1).
 *
 * `restrictable` is what `restrict({ allow })` accepts; `known` additionally
 * includes the scope's OWN registrations (rc.2's dsh-tool-fs, the platform
 * shell provider dsh-tool-bash/dsh-tool-pwsh and dsh-fs-search inside the
 * preset scope). Neither read looks at which root is
 * selected, so a PTC root — whose `getAll()` offers only the `run_code`
 * program entry — still reports every registered binding here. The same three
 * reads as `restrictableNames` are unioned; a read that throws is ignored and
 * `null` means no read answered.
 *
 * @param {any} ctx
 * @param {unknown} [scopeKey]
 * @returns {Set<string> | null}
 */
function knownNames(ctx, scopeKey) {
  if (typeof ctx?.tools?.names !== 'function') return null
  const names = new Set()
  let readable = false
  const collect = (value) => {
    if (value === null || typeof value !== 'object') return
    let found = false
    for (const field of /** @type {const} */ (['known', 'restrictable'])) {
      const set = value[field]
      if (set instanceof Set || Array.isArray(set)) {
        found = true
        for (const name of set) if (typeof name === 'string' && name.length > 0) names.add(name)
      }
    }
    if (found) readable = true
  }
  try {
    collect(ctx.tools.names())
  } catch {
    // try the other views
  }
  try {
    collect(ctx.tools.names(ctx))
  } catch {
    // the unscoped read above still stands
  }
  if (scopeKey !== undefined) {
    try {
      collect(ctx.tools.names(scopeKey))
    } catch {
      // the unscoped reads above still stand
    }
  }
  return readable ? names : null
}

/**
 * The complete name picture for the inverted deny mask (#F189, R321 F256-1):
 * every name the host offers (`getAll`, including the scope-keyed read) plus
 * every name the layers know (`known` and `restrictable`). `null` when the
 * host exposes no readable `getAll()` — the pre-0.3.0 hosts that keep the
 * allow shape or the legacy full list.
 *
 * @param {any} ctx
 * @param {unknown} [scopeKey]
 * @returns {Set<string> | null}
 */
function offeredAndKnownNames(ctx, scopeKey) {
  const offered = offeredNames(ctx, scopeKey)
  if (offered === null) return null
  const known = knownNames(ctx, scopeKey)
  if (known !== null) for (const name of known) offered.add(name)
  const restrictable = restrictableNames(ctx, scopeKey)
  if (restrictable !== null) for (const name of restrictable) offered.add(name)
  return offered
}

/**
 * The bounded failure ledger shared by the first install and every late
 * refresh (#F188, R321 F256-1). Same shape for both: the doctor row renders
 * `preset` and `reason`, newest last, at most 8 entries of 300 characters.
 *
 * @param {string} preset
 * @param {unknown} error
 */
function recordAllowFailure(preset, error) {
  const reason = error instanceof Error ? error.message : String(error)
  ALLOW_FAILURES.push({ at: Date.now(), preset, reason: reason.slice(0, ALLOW_FAILURE_REASON_LIMIT) })
  while (ALLOW_FAILURES.length > ALLOW_FAILURE_LIMIT) ALLOW_FAILURES.shift()
}

/**
 * Subscribe to the host's `tools/change` event on the preset ctx (#F189,
 * R321 F256-1). rc.2 emits it from ToolsService whenever a tool layer gains or
 * loses a registration or restriction, including registrations that happen
 * after this policy row ran (EntryTree sibling rows, dsh-tool-fs's
 * `ctx.inject(['attachments'])` for read_image). `ctx.on` owns the listener
 * on the Cordis fiber; when `ctx.effect` is available the disposer is tied to
 * the plugin lifecycle again so a host whose `on()` is not fiber-owned still
 * unsubscribes on unload. A host without `on` (older hosts, minimal fakes)
 * simply has nothing to subscribe to.
 *
 * @param {any} ctx
 * @param {() => void} handler
 * @param {string} preset
 */
function listenForToolChanges(ctx, handler, preset) {
  if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return
  if (typeof ctx.on !== 'function') return
  /** @type {(() => unknown) | undefined} */
  let dispose
  try {
    const result = ctx.on('tools/change', handler)
    if (typeof result === 'function') dispose = result
  } catch (error) {
    recordAllowFailure(preset, new Error('tools/change subscription failed: ' + (error instanceof Error ? error.message : String(error))))
    return
  }
  if (dispose === undefined) return
  if (typeof ctx.effect !== 'function') return
  try {
    ctx.effect(() => () => {
      try {
        dispose()
      } catch {
        // the listener is already gone; disposal must not fail the plugin
      }
    })
  } catch {
    // ctx.on already ties the listener to this fiber on Cordis; the extra
    // effect is only a fallback for hosts whose on() has no lifecycle.
  }
}

/**
 * Apply one preset's L0 allow-list to the calling scope (#F188, #F189, ADR 0016).
 *
 * `tools.restrict({ allow })` on 0.3.0 throws when any name is not a
 * restrictable inherited tool. On rc.1 the native tools were registered in the
 * global layer, so narrowing to `names().restrictable` only removed the
 * retired `skill` and kept `allow` for everything else. On rc.2 the native
 * providers live in the preset's own scope: their names are never in
 * `restrictable`, but `deny` accepts any name and a restriction on the preset
 * scope still applies to every child agent. `planPresetMask` chooses the
 * allow shape when restrictable covers the declared names, and otherwise
 * inverts to `restrict({ deny: intendedComplement })` so declared native tools
 * stay visible while non-allowed tools are hidden. Retired `skill` drops in
 * both shapes. Whatever was dropped is remembered here for
 * `tower_inspect({ view: "doctor" })`, together with which dropped names the
 * host actually offered.
 *
 * #393: the platform argument defaults to `process.platform` and is fixed for
 * the lifetime of the subscription, so the late refresh keeps using the same
 * writable contract (`bash` on POSIX, `pwsh` on Windows).
 *
 * The inverted deny set is not just the offered snapshot (R321 F256-1):
 *
 * - **First install** takes the union of every offered name (`getAll()`,
 *   `getAll(ctx)` and `getAll(scopeKey)`) with every name the layers report
 *   (`names(...).known` and `names(...).restrictable`), minus the preset's
 *   declared names and the reserved `run_code`. `known` sees the preset's own
 *   registrations even under a PTC root, whose `getAll()` only lists the
 *   `run_code` program entry; `restrictable` covers inherited names even when
 *   an offered read is partial.
 * - **Late registrations** stay covered. EntryTree starts sibling rows
 *   concurrently and dsh-tool-fs even registers `read_image` later through
 *   `ctx.inject(['attachments'])`; a provider that registers after this policy
 *   row would otherwise slip past a frozen snapshot (the real rc.2 fs tools
 *   include the undeclared `apply_patch` and `read_image`). After the first
 *   deny mask installs — or even when the initial deny set is empty — we
 *   listen on the preset ctx for `tools/change`, recompute the same union,
 *   and install an additive `restrict({ deny: [new names] })` for names not
 *   already denied. Our own restrict call emits `tools/change` again; a depth
 *   guard stops that re-entrant pass. A throw in the refresh is recorded in
 *   the same bounded failure ledger and never escapes into the host emit.
 *
 * A host without `restrict` (0.2.x) is a no-op; a host without `names()`
 * keeps the list unchanged, which is the pre-0.3.0 behaviour. A host without
 * a readable `getAll()` keeps the allow shape: `known`/`restrictable`
 * never flip a pre-0.3.0 or rc.1 host to deny on their own.
 *
 * A `restrict()` that still throws does not disappear: the fail-open result is
 * unchanged, and the attempt lands in the bounded failure ledger the doctor row
 * warns on, so no preset install can fail silently again.
 *
 * @param {any} ctx the preset plugin's scoped context
 * @param {string} preset
 * @param {string} [platform] Node platform name; defaults to the current platform
 * @returns {{ applied: boolean, allow: string[], deny: string[], dropped: string[], mode: string }}
 */
export function applyPresetAllow(ctx, preset, platform = process.platform) {
  /** @type {{ applied: boolean, allow: string[], deny: string[], dropped: string[], mode: string }} */
  const result = { applied: false, allow: [], deny: [], dropped: [], mode: 'none' }
  if (typeof ctx?.tools?.restrict !== 'function') return result
  const scopeKey = scopeKeyOf(ctx)
  const restrictable = restrictableNames(ctx, scopeKey)
  const offered = offeredAndKnownNames(ctx, scopeKey)
  const plan = planPresetMask(preset, restrictable, offered, platform)
  result.mode = plan.mode
  result.allow = [...plan.allow]
  result.deny = [...plan.deny]
  result.dropped = [...plan.dropped]
  if (plan.dropped.length > 0) {
    ALLOW_DROPS.push({
      at: Date.now(),
      preset,
      dropped: [...plan.dropped],
      offered: [...(plan.offeredDropped ?? [])],
    })
    while (ALLOW_DROPS.length > ALLOW_DROP_LIMIT) ALLOW_DROPS.shift()
  }
  if (plan.mode === 'deny') {
    const denied = new Set(plan.deny)
    if (denied.size > 0) {
      try {
        ctx.tools.restrict({ deny: [...denied] })
        result.applied = true
      } catch (error) {
        // fail open: the protocol text and the agent-scope mask still apply.
        // The throw is still recorded, because F188 was a silent one.
        recordAllowFailure(preset, error)
        return result
      }
    }
    // R321 F256-1: watch for providers that register in this preset scope
    // after the policy row (dsh-tool-fs's undeclared apply_patch/read_image).
    // Subscribed even when the initial deny set is empty, so a later
    // undeclared name cannot escape just because a minimal composition had
    // nothing to subtract yet.
    let busy = false
    const refresh = () => {
      if (busy) return
      busy = true
      try {
        const nextOffered = offeredAndKnownNames(ctx, scopeKey)
        if (nextOffered === null) return
        const nextPlan = planPresetMask(preset, restrictableNames(ctx, scopeKey), nextOffered, platform)
        if (nextPlan.mode !== 'deny') return
        const additions = nextPlan.deny.filter((name) => !denied.has(name))
        if (additions.length === 0) return
        for (const name of additions) denied.add(name)
        try {
          // Restrictions intersect in the host, so a further deny rule only
          // removes the newly appeared names. The call emits tools/change
          // again; `busy` makes that re-entrant pass a no-op.
          ctx.tools.restrict({ deny: additions })
        } catch (error) {
          for (const name of additions) denied.delete(name)
          throw error
        }
        result.applied = true
        result.deny = [...denied].sort()
      } catch (error) {
        // Never silent (F188): the bounded failure ledger the doctor row
        // renders names this preset and the reason, and the throw stops here
        // so a late registration cannot disturb the host/agent loop.
        recordAllowFailure(preset, error)
      } finally {
        busy = false
      }
    }
    listenForToolChanges(ctx, refresh, preset)
    return result
  }
  // An empty allow set would hide every tool: skipping keeps the older
  // behaviour (the classification gate and the mask still restrict).
  if (plan.allow.length === 0) return result
  try {
    ctx.tools.restrict({ allow: plan.allow })
    result.applied = true
  } catch (error) {
    // fail open: the protocol text and the agent-scope mask still apply. The
    // throw is still recorded, because F188 was exactly a silent one.
    recordAllowFailure(preset, error)
  }
  return result
}

/**
 * The dropped allow-list names, newest last, for the doctor summary (#F188).
 * `offered` is the subset of `dropped` the host actually offered (#F189): a
 * non-empty subset means the mask dropped a live declared tool and doctor
 * must warn instead of reporting a pass for the retired-name drops.
 *
 * @returns {{ at: number, preset: string, dropped: string[], offered: string[] }[]}
 */
export function presetAllowDrops() {
  return ALLOW_DROPS.map((row) => ({
    ...row,
    dropped: [...row.dropped],
    offered: Array.isArray(row.offered) ? [...row.offered] : [],
  }))
}

/**
 * The preset restrictions that threw instead of installing, newest last
 * (#F188). Empty when every narrowed list reached `restrict`; the `tool-masks`
 * doctor row renders it and warns, so a thrown install cannot be silent.
 *
 * @returns {{ at: number, preset: string, reason: string }[]}
 */
export function presetAllowFailures() {
  return ALLOW_FAILURES.map((row) => ({ ...row }))
}

/**
 * Whether the role-owned tool may be admitted to this agent's step.
 *
 * @param {any} agent
 * @param {string} name
 */
export function roleAllowsTool(agent, name) {
  const roles = ROLE_TOOLS[name]
  if (roles === undefined) return true
  return roles.includes(roleForAgent(agent))
}

/**
 * @param {string} name
 * @param {string | null | undefined} [role]
 */
export function roleDenialHint(name, role) {
  const hint = ROLE_DENIAL_HINTS[name] ?? `${name} is owned by another role profile`
  return `${hint} You are acting as: ${role ?? 'tower'}.`
}

/** @param {string} name */
export function isRoleOwnedTool(name) {
  return Object.hasOwn(ROLE_TOOLS, name)
}

/**
 * Removed direct tool names and the callable 3.0 surface that replaced each
 * one. Values are operator guidance: a registered direct tool (`tower_mode`)
 * or `tower_script` followed by an exact facade call whose method and arguments
 * exist in domain/facade/acl.js and docs/reference/tower-script.generated.md.
 * Never put a retired `tower_*` direct tool id in a value (#422, R470).
 */
export const LEGACY_TOOL_REPLACEMENTS = Object.freeze({
  tower_control: 'tower_mode',
  tower_adopt: 'tower_script tower.repo.adopt({})',
  tower_findings: 'tower_script tower.finding.list({})',
  tower_import_legacy: 'tower_script tower.import.snapshot({ sourcePath: "/path/to/legacy-state.json" })',
  tower_legacy_map: 'tower_script tower.import.map({ oldId: "M1", newMissionId: "M2" })',
  tower_status: 'tower_script tower.repo.status({})',
  tower_roster: 'tower_script tower.agent.roster({})',
  tower_diff: 'tower_script tower.mission.diff({ missionId: "M1" })',
  tower_preflight: 'tower_script tower.mission.preflight({ missionId: "M1" })',
  tower_doctor: 'tower_script tower.repo.doctor({})',
})

/** Component rows that ship disabled by default (#163 Phase 5). */
export const SUBSYSTEM_ROWS = Object.freeze(['tower-batch', 'tower-import', 'tower-leases', 'tower-tests', 'tower-hmr'])

/** The tool each default-off subsystem row owns and the exact enable step. */
export const COMPONENT_ENABLE_HINTS = Object.freeze({
  'tower-batch': Object.freeze({ tool: 'batch.*', enable: 'remove `disabled: true` from the tower-batch row in cordis.patch.yml and restart DSH' }),
  'tower-import': Object.freeze({ tool: 'import.*', enable: 'remove `disabled: true` from the tower-import row in cordis.patch.yml and restart DSH' }),
  'tower-leases': Object.freeze({ tool: 'lease.*', enable: 'remove `disabled: true` from the tower-leases row in cordis.patch.yml and restart DSH' }),
  'tower-tests': Object.freeze({ tool: 'test.run', enable: 'remove `disabled: true` from the tower-tests row in cordis.patch.yml and restart DSH' }),
  'tower-hmr': Object.freeze({ tool: 'tower_reload', enable: 'remove `disabled: true` from the tower-hmr row in cordis.patch.yml and restart DSH (developer tooling)' }),
})

/** @param {string} id */
export function isSubsystemRow(id) {
  return SUBSYSTEM_ROWS.includes(id)
}

/** @param {string} name */
export function isTowerOnlyTool(name) {
  return TOWER_ONLY_TOOLS.includes(name)
}

/** @param {string} name */
export function isRepositoryOptionalTool(name) {
  return REPOSITORY_OPTIONAL_TOOLS.includes(name)
}
