// ADR 0023 / #360: shared pure primitives and validator for DSH Go tool cards.
//
// This module is Host-safe and browser-free: constants, bounded field helpers,
// the v1 view validator and nothing else. Builders import these primitives from
// `domain/dsh-go-cards.js`; no I/O, clock, environment or Tower state is read.
// @ts-check

import { INSPECT_VIEWS as DECLARED_INSPECT_VIEWS } from './vocabulary.js'

/** Published protocol metadata key for a DSH Go tool card. */
export const DSH_GO_TOOL_CARD_META_KEY = 'dsh-go/view'

/** Published `toolCard` budgets (`x-dsh-go.budgets.toolCard`). */
export const DSH_GO_TOOL_CARD_MAX_BYTES = 8192
export const DSH_GO_TOOL_CARD_MAX_NODES = 40
export const DSH_GO_TOOL_CARD_MAX_DEPTH = 6
export const DSH_GO_TOOL_CARD_MAX_CHILDREN = 16

/** Local display bounds; well below the protocol's label/text ceilings. */
export const DSH_GO_TOOL_CARD_MAX_TITLE = 80
export const DSH_GO_TOOL_CARD_MAX_TEXT = 200
export const DSH_GO_TOOL_CARD_MAX_ITEMS = 4

/**
 * The live direct Tower tool that carries a native tool card. The retired 2.x
 * tools are no longer registered (ADR 0025/0026), so their cards were removed
 * with them (#391).
 */
export const DSH_GO_TOOL_CARD_TOOLS = Object.freeze(['tower_mode'])

/** M323 / ADR 0026: the sole model-facing orchestration tool has its own compact script card. */
export const DSH_GO_TOOL_CARD_FACADE_TOOLS = Object.freeze(['tower_script'])

const SELECTED_TOOLS = new Set([...DSH_GO_TOOL_CARD_TOOLS, ...DSH_GO_TOOL_CARD_FACADE_TOOLS])
const MAX_SAFE = Number.MAX_SAFE_INTEGER
const ELLIPSIS = '\u2026'

const NODE_TYPES = new Set(['stack', 'row', 'text', 'metric', 'list', 'keyValue', 'callout'])
const TONES = new Set(['good', 'warn', 'bad', 'info', 'muted'])
const CALLOUT_TONES = new Set(['good', 'warn', 'bad', 'info'])
const NODE_KEYS = Object.freeze({
  stack: new Set(['type', 'title', 'children']),
  row: new Set(['type', 'children']),
  text: new Set(['type', 'text', 'tone']),
  metric: new Set(['type', 'label', 'value', 'tone']),
  list: new Set(['type', 'items']),
  keyValue: new Set(['type', 'items']),
  callout: new Set(['type', 'text', 'tone']),
})
const LIST_ITEM_KEYS = new Set(['title', 'subtitle', 'trailing', 'icon', 'tone'])
const KEY_VALUE_KEYS = new Set(['label', 'value', 'tone'])
/**
 * #420: derived from the canonical pure vocabulary, never a second hand list
 * that can drift. The DSH Go read-only card projection is tool-level (one
 * generic `tower_script` summary card), not a per-view renderer; this shared
 * set only mirrors the same declared catalog for validators.
 */
export const INSPECT_VIEWS = new Set(DECLARED_INSPECT_VIEWS)
export const JOB_STATUSES = new Set(['running', 'completed', 'failed', 'cancelled', 'unknown'])
export const MODE_VALUES = new Set(['on', 'off', 'unknown'])
export const MODE_ACTIONS = new Set(['enter', 'exit', 'takeover'])

/** @param {unknown} toolName @returns {boolean} */
export function isDshGoToolCardTool(toolName) {
  return typeof toolName === 'string' && SELECTED_TOOLS.has(toolName)
}


/** @param {unknown} value @returns {value is Record<string, any>} */
export function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read one own property without consulting the prototype chain. A throwing
 * getter or Proxy trap is contained as a missing field.
 * @param {any} record @param {string} key @returns {any}
 */
export function own(record, key) {
  if (record === null || typeof record !== 'object') return undefined
  try {
    if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined
    return record[key]
  } catch {
    return undefined
  }
}

/** @param {any} args @param {string} key @returns {any} */
export function arg(args, key) {
  return own(args, key)
}

/** @param {unknown} value @returns {string} */
function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Clip by Unicode code points without splitting a surrogate pair. */
/** @param {string} text @param {number} max @returns {string} */
export function clip(text, max) {
  const points = Array.from(text)
  if (points.length <= max) return text
  if (max <= 1) return ELLIPSIS
  return points.slice(0, max - 1).join('') + ELLIPSIS
}

/** Absolute filesystem paths and file URLs never belong in a tool card. */
/** @param {string} text @returns {boolean} */
function hasAbsolutePath(text) {
  if (/(?:^|[\s("'`=:;,])(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+\\)/.test(text)) return true
  if (/(?:^|[\s("'`=:;,])\/(?:[^\s/]+\/)+/.test(text)) return true
  return /file:\/\//i.test(text) || /(?:^|\s)\/[^\s/]+(?:\s|$)/.test(text)
}

/** A bounded single-line technical literal or label; unsafe values are omitted. */
/** @param {unknown} value @param {number} max @returns {string | undefined} */
export function token(value, max) {
  const text = cleanText(value)
  if (text.length === 0 || hasAbsolutePath(text)) return undefined
  return clip(text, max)
}

/** A bounded human-facing title/name/title value; absolute paths are omitted. */
/** @param {unknown} value @param {number} max @returns {string | undefined} */
export function displayText(value, max) {
  const text = cleanText(value)
  if (text.length === 0 || hasAbsolutePath(text)) return undefined
  return clip(text, max)
}

/** @param {unknown} value @returns {boolean | undefined} */
export function boolOf(value) {
  return typeof value === 'boolean' ? value : undefined
}

/** @param {unknown} value @returns {number | undefined} */
export function intOf(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  const floored = Math.floor(value)
  if (floored === 0) return 0
  return floored <= MAX_SAFE ? floored : MAX_SAFE
}

/** @param {unknown} value @returns {number | undefined} */
export function arrayCount(value) {
  if (!Array.isArray(value)) return undefined
  return value.length
}

/** Short hexadecimal commit prefix; anything else is not a commit. */
/** @param {unknown} value @param {number} max @returns {string | undefined} */
export function hexPrefix(value, max) {
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  if (!/^[0-9a-f]{7,64}$/.test(text)) return undefined
  return text.slice(0, max)
}

/** @param {unknown} args @returns {string | undefined} */
export function missionArg(args) {
  return token(arg(args, 'missionId'), 32) ?? token(arg(args, 'id'), 32)
}

/** @param {any} value @param {string} key @returns {number | undefined} */
export function countAt(value, key) {
  return arrayCount(own(value, key))
}

/** @param {string} toolName @param {Array<string | undefined>} parts @returns {string} */
export function makeTitle(toolName, parts) {
  const pieces = parts.filter((part) => typeof part === 'string' && part.length > 0)
  const full = [toolName, ...pieces].join(' \u00b7 ')
  return clip(full, DSH_GO_TOOL_CARD_MAX_TITLE)
}

/** @param {Array<{type: string, label: string, value: any}>} metrics @param {string} label @param {unknown} value */
export function addMetric(metrics, label, value) {
  if (metrics.length >= 4 || value === undefined || value === null) return
  /** @type {string | number | boolean} */
  let safe
  if (typeof value === 'string') {
    const text = token(value, 64)
    if (text === undefined) return
    safe = text
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return
    const truncated = Math.trunc(value)
    safe = truncated === 0 ? 0 : Math.max(-MAX_SAFE, Math.min(MAX_SAFE, truncated))
  } else if (typeof value === 'boolean') {
    safe = value
  } else {
    return
  }
  metrics.push({ type: 'metric', label, value: safe })
}

/** @param {Array<Record<string, any>>} items @param {string} label @param {unknown} value */
export function addKeyValue(items, label, value) {
  if (items.length >= 8 || value === undefined || value === null) return
  /** @type {string | number | boolean} */
  let safe
  if (typeof value === 'string') {
    const text = token(value, 64)
    if (text === undefined) return
    safe = text
  } else if (typeof value === 'number') {
    if (!Number.isFinite(value)) return
    const truncated = Math.trunc(value)
    safe = truncated === 0 ? 0 : Math.max(-MAX_SAFE, Math.min(MAX_SAFE, truncated))
  } else if (typeof value === 'boolean') {
    safe = value
  } else {
    return
  }
  items.push({ label, value: safe })
}

/** @param {Array<{type: string, label: string, value: any}>} metrics @param {Array<Record<string, any>>} items @returns {any} */
export function keyValueNode(metrics, items) {
  return items.length > 0 ? { type: 'keyValue', items } : undefined
}

/** @param {Array<Record<string, any>>} items @returns {any} */
export function listNode(items) {
  return items.length > 0 ? { type: 'list', items } : undefined
}

/**
 * Assemble a card with a root title, one 2-4 metric row and at most one short
 * detail block. Returns null when the shape does not yield a useful summary.
 * @param {string} title @param {Array<Record<string, any>>} metrics @param {any} [detail]
 * @returns {Record<string, any> | null}
 */
export function card(title, metrics, detail) {
  if (metrics.length < 2 || metrics.length > 4) return null
  /** @type {any[]} */
  const children = [{ type: 'row', children: metrics }]
  if (detail) children.push(detail)
  return { type: 'stack', title, children }
}

/** @param {any} value @returns {string | undefined} */
export function ownershipToken(value) {
  if (boolOf(own(value, 'alreadyOwner')) === true) return 'alreadyOwner'
  if (boolOf(own(value, 'transferred')) === true) return 'transferred'
  if (boolOf(own(value, 'cancelled')) === true) return 'cancelled'
  const approved = boolOf(own(value, 'approved'))
  if (approved === false) return 'declined'
  if (approved === true) return 'approved'
  return undefined
}

/** @param {any} value @returns {string | undefined} */
export function workspaceToken(value) {
  if (!isRecord(value)) return undefined
  const held = boolOf(own(value, 'held'))
  const enabled = boolOf(own(value, 'enabled'))
  if (held === true) return 'held'
  if (enabled === true) return 'enabled'
  if (enabled === false) return 'off'
  return undefined
}

/** 1. tower_mode: mode, version, ownership/workspace/denial summary. */

/** UTF-8 byte length without Node-only Buffer/TextEncoder globals. */
/** @param {string} text @returns {number} */
function utf8Bytes(text) {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const next = text.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else bytes += 3
    } else bytes += 3
  }
  return bytes
}

/** @param {unknown} value @returns {boolean} */
function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** @param {unknown} value @param {number} max @returns {boolean} */
function isBoundedLabel(value, max) {
  if (typeof value === 'string') return value.length > 0 && Array.from(value).length <= max
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  return typeof value === 'boolean'
}

/**
 * Validate one candidate tool-card view against the published view schema and
 * tool-card budgets. Pure and total: malformed, exotic or over-budget input is
 * reported as `{ ok: false, errors }` and never throws.
 * @param {unknown} view
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function validateDshGoToolView(view) {
  /** @type {string[]} */
  const errors = []
  try {
    if (!isPlainRecord(view)) return { ok: false, errors: ['view must be a plain object'] }
    let nodes = 0
    const seen = new Set()
    /**
     * @param {unknown} node @param {number} depth @param {boolean} root @param {string} path
     * @returns {void}
     */
    const visit = (node, depth, root, path) => {
      if (errors.length >= 12) return
      if (!isPlainRecord(node)) {
        errors.push(`${path}: node must be a plain object`)
        return
      }
      if (seen.has(node)) {
        errors.push(`${path}: cycle or reused object`)
        return
      }
      seen.add(node)
      nodes += 1
      if (nodes > DSH_GO_TOOL_CARD_MAX_NODES) {
        errors.push(`${path}: more than ${DSH_GO_TOOL_CARD_MAX_NODES} component nodes`)
        seen.delete(node)
        return
      }
      if (depth > DSH_GO_TOOL_CARD_MAX_DEPTH) {
        errors.push(`${path}: deeper than ${DSH_GO_TOOL_CARD_MAX_DEPTH} component levels`)
        seen.delete(node)
        return
      }
      if (Object.getOwnPropertySymbols(node).length > 0) errors.push(`${path}: symbol keys are not JSON`)
      const type = own(node, 'type')
      if (typeof type !== 'string' || !NODE_TYPES.has(type)) {
        errors.push(`${path}: component type must be a v1 read-only tool-card type`)
        seen.delete(node)
        return
      }
      const keys = NODE_KEYS[type]
      for (const key of Object.getOwnPropertyNames(node)) {
        if (!keys.has(key)) errors.push(`${path}.${key}: property is not allowed on ${type}`)
      }
      if (root && type !== 'stack') errors.push(`${path}: root must be a stack`)
      const v = own(node, 'v')
      if (v !== undefined && v !== 1) errors.push(`${path}.v: only protocol v1 is allowed`)
      if (own(node, 'title') !== undefined) {
        if (!root) errors.push(`${path}.title: title is only read on the root`)
        const title = own(node, 'title')
        if (typeof title !== 'string' || Array.from(title).length === 0 || Array.from(title).length > DSH_GO_TOOL_CARD_MAX_TITLE) {
          errors.push(`${path}.title: must be a non-empty string of at most ${DSH_GO_TOOL_CARD_MAX_TITLE} code points`)
        }
      }
      if (type === 'stack' || type === 'row') {
        const children = own(node, 'children')
        if (!Array.isArray(children)) {
          errors.push(`${path}.children: must be an array`)
        } else {
          if (children.length === 0 || children.length > DSH_GO_TOOL_CARD_MAX_CHILDREN) {
            errors.push(`${path}.children: must contain 1..${DSH_GO_TOOL_CARD_MAX_CHILDREN} children`)
          }
          for (let index = 0; index < children.length; index += 1) {
            visit(children[index], depth + 1, false, `${path}.children[${index}]`)
          }
        }
      } else if (type === 'metric') {
        const label = own(node, 'label')
        const value = own(node, 'value')
        if (!isBoundedLabel(label, DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${path}.label: invalid metric label`)
        if (!isBoundedLabel(value, DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${path}.value: invalid metric value`)
        const tone = own(node, 'tone')
        if (tone !== undefined && (typeof tone !== 'string' || !TONES.has(tone))) errors.push(`${path}.tone: invalid tone`)
      } else if (type === 'text') {
        if (!isBoundedLabel(own(node, 'text'), 2000)) errors.push(`${path}.text: invalid text`)
        const tone = own(node, 'tone')
        if (tone !== undefined && tone !== 'muted') errors.push(`${path}.tone: invalid text tone`)
      } else if (type === 'callout') {
        if (!isBoundedLabel(own(node, 'text'), 2000)) errors.push(`${path}.text: invalid callout text`)
        const tone = own(node, 'tone')
        if (tone !== undefined && (typeof tone !== 'string' || !CALLOUT_TONES.has(tone))) errors.push(`${path}.tone: invalid callout tone`)
      } else if (type === 'list') {
        const items = own(node, 'items')
        if (!Array.isArray(items) || items.length > 50) {
          errors.push(`${path}.items: must be an array of at most 50 items`)
        } else {
          for (let index = 0; index < items.length; index += 1) {
            const item = items[index]
            const at = `${path}.items[${index}]`
            if (!isPlainRecord(item)) {
              errors.push(`${at}: list item must be a plain object`)
              continue
            }
            for (const key of Object.getOwnPropertyNames(item)) {
              if (!LIST_ITEM_KEYS.has(key)) errors.push(`${at}.${key}: property is not allowed on a list item`)
            }
            if (!isBoundedLabel(own(item, 'title'), DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${at}.title: invalid list title`)
            for (const key of ['subtitle', 'trailing']) {
              const value = own(item, key)
              if (value !== undefined && !isBoundedLabel(value, DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${at}.${key}: invalid`)
            }
            const tone = own(item, 'tone')
            if (tone !== undefined && (typeof tone !== 'string' || !TONES.has(tone))) errors.push(`${at}.tone: invalid tone`)
            const icon = own(item, 'icon')
            if (icon !== undefined && (typeof icon !== 'string' || icon.length === 0 || icon.length > 64)) errors.push(`${at}.icon: invalid icon`)
          }
        }
      } else if (type === 'keyValue') {
        const items = own(node, 'items')
        if (!Array.isArray(items) || items.length > 24) {
          errors.push(`${path}.items: must be an array of at most 24 items`)
        } else {
          for (let index = 0; index < items.length; index += 1) {
            const item = items[index]
            const at = `${path}.items[${index}]`
            if (Array.isArray(item)) {
              if (item.length < 1 || item.length > 3) errors.push(`${at}: invalid keyValue tuple`)
              else {
                if (!isBoundedLabel(item[0], DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${at}[0]: invalid label`)
                if (item[1] !== undefined && !isBoundedLabel(item[1], DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${at}[1]: invalid value`)
              }
              continue
            }
            if (!isPlainRecord(item)) {
              errors.push(`${at}: keyValue item must be an object or tuple`)
              continue
            }
            for (const key of Object.getOwnPropertyNames(item)) {
              if (!KEY_VALUE_KEYS.has(key)) errors.push(`${at}.${key}: property is not allowed on a keyValue item`)
            }
            if (!isBoundedLabel(own(item, 'label'), DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${at}.label: invalid label`)
            const value = own(item, 'value')
            if (value !== undefined && !isBoundedLabel(value, DSH_GO_TOOL_CARD_MAX_TEXT)) errors.push(`${at}.value: invalid value`)
            const tone = own(item, 'tone')
            if (tone !== undefined && (typeof tone !== 'string' || !TONES.has(tone))) errors.push(`${at}.tone: invalid tone`)
          }
        }
      }
      seen.delete(node)
    }
    visit(view, 1, true, '$')
    if (errors.length === 0) {
      const serialized = JSON.stringify(view)
      if (typeof serialized !== 'string') errors.push('view is not JSON serializable')
      else if (utf8Bytes(serialized) > DSH_GO_TOOL_CARD_MAX_BYTES) {
        errors.push(`view serializes to ${utf8Bytes(serialized)} UTF-8 bytes, above ${DSH_GO_TOOL_CARD_MAX_BYTES}`)
      } else {
        // Lossless JSON round-trip is the Host snapshot's contract.
        const roundTripped = JSON.stringify(JSON.parse(serialized))
        if (roundTripped !== serialized) errors.push('view does not round-trip losslessly as JSON')
      }
    }
  } catch {
    return { ok: false, errors: ['view could not be inspected'] }
  }
  return { ok: errors.length === 0, errors }
}

/** @param {unknown} view @returns {boolean} */
export function isValidDshGoToolView(view) {
  return validateDshGoToolView(view).ok
}
