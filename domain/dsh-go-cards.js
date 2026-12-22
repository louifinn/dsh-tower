// ADR 0023 / #360: pure, Host-safe DSH Go native tool-card builders.
//
// Every builder here is a deterministic projection of one already-returned
// Tower tool result: no I/O, no clock, no environment, no Tower state and no
// module state. Inputs are treated as untrusted data (throwing getters, Proxy,
// cycles, BigInt, non-finite numbers and huge strings are contained), only
// explicit documented result fields are read, and every emitted view is a
// fresh plain JSON object. The shared validator in `domain/dsh-go-card-view.js`
// enforces the published v1 tool-card protocol: root stack, read-only v1 nodes
// only, no bindings or actions, <= 40 typed nodes, <= 6 component levels and
// <= 8192 UTF-8 bytes.
//
// Only the live 3.0 tools carry cards: `tower_mode` (direct tool) and
// `tower_script` (the model-facing facade). Retired 2.x builders were removed
// with their tools (#391, ADR 0025/0026); unknown and retired tool names build
// no view.
//
// Tool cards have no locale parameter: titles and metric labels use stable
// technical tokens and field keys. Prose localization stays in the manifest,
// strip and overview panel (`domain/dsh-go-native.js`).
// @ts-check

import {
  DSH_GO_TOOL_CARD_META_KEY,
  MODE_ACTIONS,
  MODE_VALUES,
  addKeyValue,
  addMetric,
  boolOf,
  card,
  countAt,
  intOf,
  isDshGoToolCardTool,
  isRecord,
  isValidDshGoToolView,
  keyValueNode,
  makeTitle,
  own,
  ownershipToken,
  token,
  workspaceToken,
} from './dsh-go-card-view.js'

export {
  DSH_GO_TOOL_CARD_MAX_BYTES,
  DSH_GO_TOOL_CARD_MAX_CHILDREN,
  DSH_GO_TOOL_CARD_MAX_DEPTH,
  DSH_GO_TOOL_CARD_MAX_ITEMS,
  DSH_GO_TOOL_CARD_MAX_NODES,
  DSH_GO_TOOL_CARD_MAX_TEXT,
  DSH_GO_TOOL_CARD_MAX_TITLE,
  DSH_GO_TOOL_CARD_META_KEY,
  DSH_GO_TOOL_CARD_FACADE_TOOLS,
  DSH_GO_TOOL_CARD_TOOLS,
  isDshGoToolCardTool,
  isValidDshGoToolView,
  validateDshGoToolView,
} from './dsh-go-card-view.js'

/** tower_mode: mode, version, ownership/workspace/denial summary. */
function modeCard(_args, value) {
  if (!isRecord(value)) return null
  const mode = token(own(value, 'mode'), 16)
  if (mode === undefined || !MODE_VALUES.has(mode)) return null
  const metrics = []
  addMetric(metrics, 'mode', mode)
  addMetric(metrics, 'pluginVersion', token(own(value, 'pluginVersion'), 24))
  const action = token(own(value, 'action'), 16)
  if (action !== undefined && MODE_ACTIONS.has(action)) addMetric(metrics, 'action', action)
  addMetric(metrics, 'ownership', ownershipToken(value))
  addMetric(metrics, 'changed', boolOf(own(value, 'changed')))
  addMetric(metrics, 'ok', boolOf(own(value, 'ok')))
  addMetric(metrics, 'allowAgentControl', boolOf(own(value, 'allowAgentControl')))
  addMetric(metrics, 'denied', countAt(value, 'deniedWhileActive'))
  const items = []
  addKeyValue(items, 'workspace', workspaceToken(own(value, 'workspaceLock')))
  addKeyValue(items, 'unread', intOf(own(value, 'unreadMessages')))
  return card(makeTitle('tower_mode', [mode]), metrics, keyValueNode(metrics, items))
}

/** tower_script: bounded ok/error/preview summary; never the code or raw payloads. */
function scriptCard(_args, value) {
  if (!isRecord(value)) return null
  const output = own(value, 'output')
  if (typeof output !== 'string') return null
  const ok = boolOf(own(value, 'ok'))
  const metrics = []
  addMetric(metrics, 'ok', ok)
  addMetric(metrics, 'chars', output.length)
  const detached = boolOf(own(value, 'detached'))
  if (detached !== undefined) addMetric(metrics, 'detached', detached)
  const error = own(value, 'error')
  if (isRecord(error)) addMetric(metrics, 'error', token(own(error, 'kind'), 24))
  const items = []
  addKeyValue(items, 'output', token(output, 180))
  return card(makeTitle('tower_script', [ok === false ? 'failed' : 'ok']), metrics, keyValueNode(metrics, items))
}

/**
 * Build one bounded native `dsh-go/view` tool card. Returns a fresh plain v1
 * view for one of the live card tools (`tower_mode` or `tower_script`), or null
 * for an unselected/retired tool, a shape without a useful bounded summary, or
 * any malformed/oversized/failing input. Never throws and never mutates `args`
 * or `value`.
 *
 * @param {unknown} toolName
 * @param {unknown} [args]
 * @param {unknown} [value]
 * @returns {Record<string, any> | null}
 */
export function buildDshGoToolView(toolName, args, value) {
  try {
    if (typeof toolName !== 'string' || !isDshGoToolCardTool(toolName)) return null
    let view = null
    if (toolName === 'tower_script') view = scriptCard(args, value)
    else if (toolName === 'tower_mode') view = modeCard(args, value)
    if (view === null) return null
    return isValidDshGoToolView(view) ? view : null
  } catch {
    return null
  }
}

/**
 * Attach `output.presentationMeta(args, value)` to one tool output definition.
 * The returned output keeps the exact same `schema` and `render` references and
 * values. A non-selected tool returns the original output object unchanged.
 * The metadata function is pure and never throws: it calls the builder inside
 * try/catch, validates its result, and returns `{ 'dsh-go/view': view }` only
 * for a valid view; otherwise it returns no view so the host falls back to its
 * generic row. Any pre-existing presentationMeta is composed safely (its other
 * keys are preserved; its own `dsh-go/view` survives when the builder yields
 * none).
 *
 * @param {any} output
 * @param {unknown} toolName
 * @param {(toolName: string, args: any, value: any) => any} [builder]
 * @returns {any}
 */
export function attachDshGoCard(output, toolName, builder = buildDshGoToolView) {
  try {
    if (typeof toolName !== 'string' || !isDshGoToolCardTool(toolName)) return output
    if (!isRecord(output)) return output
    const schema = output.schema
    const render = output.render
    const previous = own(output, 'presentationMeta')
    const priorFn = typeof previous === 'function' ? previous : null
    const decorated = {
      ...output,
      schema,
      render,
      presentationMeta(args, value) {
        /** @type {Record<string, any>} */
        const base = {}
        let priorView
        if (priorFn !== null) {
          try {
            const prior = priorFn.call(output, args, value)
            if (isRecord(prior)) {
              for (const key of Object.keys(prior)) {
                if (key === DSH_GO_TOOL_CARD_META_KEY) {
                  priorView = prior[key]
                  continue
                }
                // Never copy prototype-mutating keys from a composed result.
                if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
                base[key] = prior[key]
              }
            }
          } catch {
            return undefined
          }
        }
        let view = null
        try {
          const candidate = typeof builder === 'function' ? builder(toolName, args, value) : null
          if (candidate !== null && candidate !== undefined && isValidDshGoToolView(candidate)) view = candidate
        } catch {
          view = null
        }
        if (view !== null) base[DSH_GO_TOOL_CARD_META_KEY] = view
        else if (priorView !== undefined) base[DSH_GO_TOOL_CARD_META_KEY] = priorView
        return Object.keys(base).length > 0 ? base : undefined
      },
    }
    return decorated
  } catch {
    return output
  }
}
