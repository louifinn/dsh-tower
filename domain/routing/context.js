// ADR 0027 (#359): bounded, literal tower_script runtime context for model routing.
//
// The provider is evaluated by the Host on each prompt assembly, outside the
// tower_script method schema. It reads the live runtime config when called, so
// volatile rule text and profile edits take effect on the next request without
// changing any tool parameter. Every value is bounded; the enabled rule is
// emitted verbatim and never interpolated.
// @ts-check
import { INHERIT_ALIAS, RULE_TEXT_MAX_CHARS, isPlainObject } from './model-pool.js'

/** Bounds for the injected routing context (characters, UTF-16 code units). */
export const MODEL_ROUTING_CONTEXT_LIMITS = Object.freeze({
  maxChars: 16384,
  headerChars: 240,
  poolSectionChars: 3500,
  aliasChars: 80,
  descriptionChars: 240,
  reasoningEffortChars: 60,
  inheritEntryChars: 110,
  omissionNoteChars: 96,
})

/** Stable Host runtime-context contribution name and ordering. */
export const MODEL_ROUTING_CONTEXT_NAME = 'tower:model-routing'
export const MODEL_ROUTING_CONTEXT_ORDER = 150

/** @param {unknown} value @param {number} max @returns {string} */
function inlineText(value, max) {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 3))}...` : clean
}

/** @param {string} value @param {number} max @returns {string} */
function clip(value, max) {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 3))}...` : value
}

/**
 * Render one literal, bounded routing context block from a live resolved Tower
 * config (or a spawn config object). Returns '' when there is nothing to say.
 * @param {any} config
 * @param {typeof MODEL_ROUTING_CONTEXT_LIMITS} [limits]
 * @returns {string}
 */
export function renderModelRoutingContext(config, limits = MODEL_ROUTING_CONTEXT_LIMITS) {
  const spawn = isPlainObject(config?.spawn) ? config.spawn : isPlainObject(config) ? config : {}
  const models = isPlainObject(spawn.models) ? spawn.models : {}
  const followMain = spawn.followMain === true
  const aliases = Object.keys(models).filter((alias) => alias !== INHERIT_ALIAS)
  const rule = isPlainObject(spawn.rule) ? spawn.rule : {}
  const enabledRule = rule.enabled === true && typeof rule.text === 'string' && rule.text.trim().length > 0
    ? rule.text.slice(0, RULE_TEXT_MAX_CHARS)
    : ''

  const sections = []
  if (aliases.length > 0 || followMain) {
    // F324-5: the heading must not advertise the reserved `inherit` choice
    // unless followMain exposes it; the pool section stays literal and stable.
    const heading = followMain
      ? 'Tower model routing (profile-owned). Pass a configured alias or "inherit" as spawnModel to agent.spawn or agent.takeover; omit spawnModel to use the role default.'
      : 'Tower model routing (profile-owned). Pass a configured alias from the pool as spawnModel to agent.spawn or agent.takeover; omit spawnModel to use the role default.'
    const poolLines = []
    if (followMain) poolLines.push(clip(`- ${INHERIT_ALIAS}: follow the tower's current model (parent inheritance)`, limits.inheritEntryChars))
    let omitted = 0
    for (const alias of aliases) {
      const route = isPlainObject(models[alias]) ? models[alias] : {}
      const name = inlineText(alias, limits.aliasChars) || '(unnamed)'
      let line = `- ${name}`
      const description = inlineText(route.description, limits.descriptionChars)
      if (description) line += `: ${description}`
      const effort = inlineText(route.reasoningEffort, limits.reasoningEffortChars)
      if (effort) line += ` (reasoning effort: ${effort})`
      // Account for a possible omission note appended after the kept entries.
      const reserve = limits.omissionNoteChars
      if (poolLines.join('\n').length + (poolLines.length > 0 ? 1 : 0) + line.length + reserve > limits.poolSectionChars) {
        omitted += 1
        continue
      }
      poolLines.push(line)
    }
    if (omitted > 0) {
      const note = `- ... ${omitted} more model alias${omitted === 1 ? '' : 'es'} omitted to keep this context bounded`
      const room = limits.poolSectionChars - poolLines.join('\n').length - 1
      if (room > 4) poolLines.push(clip(note, room))
    }
    // Even a pathological pool must never exceed the pool section bound.
    const poolSection = clip(poolLines.join('\n'), limits.poolSectionChars)
    sections.push(`${clip(heading, limits.headerChars)}\nModel pool:\n${poolSection}`)
  }
  if (enabledRule) {
    sections.push(`Tower operating rule (enabled; literal text, never interpolated):\n${enabledRule}`)
  }
  if (sections.length === 0) return ''
  const rendered = sections.join('\n\n')
  if (rendered.length <= limits.maxChars) return rendered
  const suffix = '\n[model routing context truncated to stay bounded]'
  return `${rendered.slice(0, Math.max(0, limits.maxChars - suffix.length))}${suffix}`
}
