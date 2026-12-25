// #406: `worktrees.autoCleanup` — nested optional-config schema, shared config
// surface traversal for boolean-switch groups, and strict per-layer validation.
//
// Kept beside domain/config/schema.js (which composes the schema and calls the
// validator before Schemastery parsing) so the schema module stays within the
// domain aggregate-size budget and these pure helpers stay directly testable.
// No fs, git, process, environment or CLI input is read here.
import Schema from '@deepseek-ai/schemastery'
import { TowerToolError } from '../errors.js'

// Five independent booleans: a missing or empty section takes these values, a
// partial layer inherits only omitted keys, and an explicit false survives
// layering. Later cleanup tickets read the effective values; this slice only
// declares, validates and reports them read-only. There is no env/CLI override.
export const DEFAULT_AUTO_CLEANUP = Object.freeze({
  enabled: true,
  includeAbandoned: false,
  includeSandboxes: true,
  includeReviewCheckouts: true,
  includeLeftovers: true,
})

/** Stable key order for the five nested boolean leaves. */
export const AUTO_CLEANUP_KEYS = Object.freeze(Object.keys(DEFAULT_AUTO_CLEANUP))

/**
 * The nested Schemastery object placed under the existing `worktrees` section.
 * The config surface counts its five boolean leaves individually (see
 * isBooleanSwitchGroup); the object is not a new section or component row.
 * @returns {any}
 */
export function autoCleanupSchema() {
  return Schema.object({
    enabled: Schema.boolean()
      .default(DEFAULT_AUTO_CLEANUP.enabled)
      .description('Master switch for automatic cleanup policy (default true). false disables automatic cleanup only; explicit manual teardown, state commits, merges and the scheduler keep their existing behaviour.'),
    includeAbandoned: Schema.boolean()
      .default(DEFAULT_AUTO_CLEANUP.includeAbandoned)
      .description('Opt-in extension for abandoned missions (default false). With enabled true it also allows abandoned A/B main worktrees (clean proven-owned A removed, truly-missing B reconciled, safe git branch -d only) and abandoned D review checkouts (which also require includeReviewCheckouts) only when the existing liveness rules prove every non-terminal roster row gone; otherwise abandoned rows stay status-not-merged or their honest safety/disabled reason. Never required for survey sandboxes or leftovers.'),
    includeSandboxes: Schema.boolean()
      .default(DEFAULT_AUTO_CLEANUP.includeSandboxes)
      .description('Include finished surveys\' disposable detached sandboxes in automatic cleanup policy (default true).'),
    includeReviewCheckouts: Schema.boolean()
      .default(DEFAULT_AUTO_CLEANUP.includeReviewCheckouts)
      .description('Include review checkouts still recorded on roster entries in automatic cleanup policy (default true).'),
    includeLeftovers: Schema.boolean()
      .default(DEFAULT_AUTO_CLEANUP.includeLeftovers)
      .description('Include leftover directories directly under the worktree root that are empty or contain only Tower-registered node_modules links in automatic cleanup policy (default true). Unrecorded registered worktrees stay advisory and are never treated as leftovers.'),
  })
    .default({})
    .description('Nested automatic-cleanup policy: five independent booleans enabled=true, includeAbandoned=false, includeSandboxes=true, includeReviewCheckouts=true, includeLeftovers=true. Strictly validated at every layer; profile overrides code defaults and repository config overrides profile.')
}

/**
 * #406: a nested object whose every direct child is a boolean switch is a
 * group of counted config keys (`group.child.leaf`) rather than one
 * object-valued key. `worktrees.autoCleanup` is the first such group; mixed
 * policy objects such as `plan.autoReview` and `spawn.rule` keep their single
 * nested row and default.
 * @param {any} schema
 * @returns {boolean}
 */
export function isBooleanSwitchGroup(schema) {
  const dict = schema?.dict
  if (!dict || typeof dict !== 'object') return false
  const children = Object.values(dict)
  return children.length > 0 && children.every((child) => child?.type === 'boolean')
}

/**
 * One entry per counted user-facing config key, in schema order. Each entry
 * names the leaf schema and its parent schema (used for description fallback
 * and type derivation), so validation, the generated reference, the component
 * gate and the surface baseline all read the same tree.
 * @param {any} config the Schemastery root (`Config` from schema.js)
 * @returns {Array<{ key: string, schema: any, parent: any }>}
 */
export function configKeyEntries(config) {
  const entries = []
  for (const [key, schema] of Object.entries(config?.dict ?? {})) {
    const dict = schema?.dict
    if (dict && typeof dict === 'object') {
      for (const [child, childSchema] of Object.entries(dict)) {
        if (isBooleanSwitchGroup(childSchema)) {
          for (const [leaf, leafSchema] of Object.entries(childSchema.dict ?? {})) {
            entries.push({ key: `${key}.${child}.${leaf}`, schema: leafSchema, parent: childSchema })
          }
        } else {
          entries.push({ key: `${key}.${child}`, schema: childSchema, parent: schema })
        }
      }
    } else {
      entries.push({ key, schema, parent: config })
    }
  }
  return entries
}

/**
 * Strict nested-key check for boolean-switch groups: every unknown key inside
 * a plain-object `group.child` section fails with `config-unknown-key` at any
 * layer. A non-object section is left to assertAutoCleanupValues, which reports
 * `config-invalid` instead.
 * @param {any} raw
 * @param {string} label
 * @param {any} schemas top-level schemastery dict
 */
export function assertNoUnknownNestedSwitchKeys(raw, label, schemas) {
  for (const [group, groupSchema] of Object.entries(schemas ?? {})) {
    const value = raw[group]
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    for (const [child, childSchema] of Object.entries(groupSchema?.dict ?? {})) {
      if (!isBooleanSwitchGroup(childSchema)) continue
      const childValue = value[child]
      if (childValue === undefined || childValue === null || typeof childValue !== 'object' || Array.isArray(childValue)) continue
      const nestedDict = childSchema?.dict ?? {}
      const nestedUnknown = Object.keys(childValue).filter((key) => !Object.hasOwn(nestedDict, key))
      if (nestedUnknown.length > 0) {
        throw new TowerToolError(
          'config-unknown-key',
          `${label} has unknown key(s) ${nestedUnknown.map((key) => `${group}.${child}.${key}`).join(', ')} — allowed: ${Object.keys(nestedDict).join(', ')}`,
        )
      }
    }
  }
}

/** @param {unknown} value @returns {string} */
function describeConfigValue(value) {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value)
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * #406: `worktrees.autoCleanup` is a nested optional-config object with five
 * strict boolean keys. Schemastery treats `null` as absent (substituting the
 * default) and coerces loosely, so every raw layer is checked before parsing:
 * a non-plain-object section or a non-boolean value for any known key fails
 * `config-invalid` with the offending value named; unknown nested keys are
 * rejected by assertKnownKeys as `config-unknown-key`. No coercion, no silent
 * defaulting of an explicit null, string, number, array or object.
 * @param {any} raw
 * @param {string} [label]
 */
export function assertAutoCleanupValues(raw, label = 'Tower config') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.worktrees === undefined) return
  const worktrees = raw.worktrees
  // Preserve existing validation for a non-object `worktrees` section; only a
  // plain object can carry the nested autoCleanup section.
  if (!worktrees || typeof worktrees !== 'object' || Array.isArray(worktrees) || worktrees.autoCleanup === undefined) return
  const section = worktrees.autoCleanup
  if (!section || typeof section !== 'object' || Array.isArray(section)) {
    throw new TowerToolError(
      'config-invalid',
      `${label} worktrees.autoCleanup must be an object (got ${describeConfigValue(section)})`,
    )
  }
  for (const [key, value] of Object.entries(section)) {
    if (value === undefined) continue
    if (!AUTO_CLEANUP_KEYS.includes(key)) continue
    if (typeof value !== 'boolean') {
      throw new TowerToolError(
        'config-invalid',
        `${label} worktrees.autoCleanup.${key} must be a boolean (got ${describeConfigValue(value)})`,
      )
    }
  }
}
