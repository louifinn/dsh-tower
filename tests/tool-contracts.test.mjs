import './helpers/ptc-stub.mjs'
// M323 / ADR 0026: the 3.0 model-facing registry is exactly tower_script +
// tower_mode (+ optional direct tower_reload in the all-on build surface).
// Legacy domain contracts remain internal handler contracts and must not be
// mistaken for model-facing schemas.
import assert from 'node:assert/strict'
import test from 'node:test'

import { loadShippedToolSurface } from '../scripts/lib/tool-surface.mjs'

test('every shipped facade tool declares its closed live schema; legacy internal contracts are not registered tools', () => {
  const surface = loadShippedToolSurface()
  try {
    const registered = [...surface.definitions.keys()].sort()
    assert.deepEqual(registered, ['tower_mode', 'tower_reload', 'tower_script'])
    for (const [name, definition] of surface.definitions) {
      assert.equal(definition.parameters?.type, 'object', `${name} declares an input object`)
      assert.equal(definition.parameters.additionalProperties, false, `${name} declares a closed input object`)
      assert.equal(typeof definition.output?.schema, 'object', `${name} declares an output schema`)
      assert.equal(typeof definition.output?.render, 'function', `${name} declares an output renderer`)
      assert.ok(definition.description.length > 0 && definition.description.length <= 300, `${name} keeps a bounded description`)
    }
    const script = surface.definitions.get('tower_script')
    assert.deepEqual(Object.keys(script.parameters.properties).sort(), ['code', 'timeoutMs'])
    assert.deepEqual(script.parameters.required, ['code'])
    assert.equal(script.parameters.properties.code.type, 'string')
    assert.equal(script.parameters.properties.timeoutMs.type, 'integer')
    assert.match(script.description, /isolated JavaScript/i)
    assert.match(script.description, /No Node/i)
    const mode = surface.definitions.get('tower_mode')
    for (const key of ['active', 'reason', 'authorization']) assert.ok(Object.hasOwn(mode.parameters.properties, key), `tower_mode keeps ${key}`)
    for (const removed of ['tower_init', 'tower_plan', 'tower_inspect', 'tower_complete']) assert.equal(surface.definitions.has(removed), false, `${removed} is not a live tool`)
  } finally {
    surface.dispose()
  }
})
