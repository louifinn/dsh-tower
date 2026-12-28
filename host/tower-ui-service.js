// #269 / ADR 0022: Host `towerUi` read-only projection service.
//
// The service is a plain Cordis service value registered under `towerUi` by the
// Host entry inside its apply effect. It never imports the Gateway or the
// Typert protocol package: the Gateway's generic SRC discovery reads the
// frozen `typertRemote` binding on the instance and the string-keyed method
// descriptor on this class prototype. Only two methods exist, both read-only:
//
//   towerUi/snapshot(request, signal)   -> bounded live mission page
//   towerUi/taskDetail(request, signal) -> bounded mission expansion / task
//
// Both method markers declare a frozen `resources` reader map whose reader
// deliberately returns an empty list. In the Gateway's callResources(), an
// empty list from a declared reader is invalid, so the call's resources are
// `undefined` and every non-owner Peer is refused with
// `remote-access/denied` reason `resource-invalid` before remoteAccess policy
// is consulted; owner Peers skip resource resolution entirely. Declaring no
// readers would instead fall back to the GLOBAL resource and let a permissive
// policy allow a non-owner, so the readers are load-bearing for owner-only
// access. Measured against installed DSH 0.4.0-rc.1 (dsh-api-gateway,
// dsh-typert-protocol, dsh-typert-registry): the version-1 prototype
// descriptor symbol, direct invocation marker, original-service binding
// (`{service, serviceKey, namespace}`) and empty-reader -> invalid resource
// rule are unchanged. No Gateway or Typert protocol package is imported.
//
// Every call resolves the live Agent lazily through `ctx.get('agents')`, checks
// the session's Tower mode, opens the repository without creating anything and
// reads the state with `loadState(tower, { persist: false })`. The parsed state
// is cached per state file by its stat signature in a bounded LRU; every
// response is a fresh plain JSON object built by the pure domain projection.
// Nothing here writes state, activity, locks, directories or temp files.
// @ts-check
import { createHash } from 'node:crypto'
import { loadState } from '../app/read.js'
import { Tower } from './tower.js'
import { towerDeps } from './tool-runtime.js'
import { agentCwd, agentKey, modeOn } from './mode-state.js'
import { cancelledError, isCancelled } from './tool-deadline.js'
import {
  normalizeSnapshotRequest,
  normalizeTaskDetailRequest,
  projectSnapshot,
  projectTaskDetail,
  unavailableSnapshot,
  unavailableTaskDetail,
} from '../domain/tower-ui-projection.js'

/** Cordis service key and wire namespace of the read-only projection. */
export const TOWER_UI_SERVICE_KEY = 'towerUi'
export const TOWER_UI_NAMESPACE = 'towerUi'
/** The protocol's symbol key for Remote method markers (plain string, no import). */
export const TOWER_UI_REMOTE_METHODS_SYMBOL = '@deepseek-ai/dsh-typert-protocol/remote-methods'
/** Maximum parsed state documents kept by one service instance. */
export const TOWER_UI_STATE_CACHE_LIMIT = 16

/**
 * The deliberately invalid resource reader shared by both method markers. It
 * returns an empty list: the Gateway treats an empty reader result as invalid
 * resources (`callResources()` -> `undefined`) and refuses non-owner Peers with
 * `resource-invalid` without calling remoteAccess policy. The function itself
 * is frozen so the marker cannot be weakened at runtime.
 * @returns {string[]}
 */
export const TOWER_UI_DENY_RESOURCES_READER = Object.freeze(() => [])

/**
 * Frozen per-method resource reader map. The Gateway's resourceReaders() reads
 * this map from the class metadata and callResources() calls each reader with
 * the method's positional arguments (including the injected signal); the
 * reader ignores them and returns an empty list, making resources invalid.
 */
export const TOWER_UI_DENY_RESOURCES = Object.freeze({ towerUi: TOWER_UI_DENY_RESOURCES_READER })

/**
 * Frozen descriptor the Gateway's SRC discovery reads from the class prototype.
 * `invocation.kind: 'direct'` is the only invocation marker used. Each marker
 * carries the same frozen `resources` map whose empty-list reader makes the
 * Gateway refuse every non-owner Peer with `resource-invalid` before policy;
 * owner Peers are allowed without resource resolution.
 */
export const TOWER_UI_REMOTE_METHODS = Object.freeze({
  version: 1,
  methods: Object.freeze([
    Object.freeze({ method: 'snapshot', invocation: Object.freeze({ kind: 'direct' }), resources: TOWER_UI_DENY_RESOURCES }),
    Object.freeze({ method: 'taskDetail', invocation: Object.freeze({ kind: 'direct' }), resources: TOWER_UI_DENY_RESOURCES }),
  ]),
})

/**
 * Deep-freeze the cached state document once so a later reader can never mutate
 * what another request reuses. Responses never expose these references: the
 * pure projection builds new plain objects and arrays.
 * @param {any} value
 * @returns {any}
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/**
 * The cache signature of one state file. It is grounded on mtime and size
 * (plus ctime/inode when the filesystem reports them); a stat that cannot prove
 * a real identity disables caching for that call so the loader reads directly.
 * @param {any} stat
 * @returns {string | null}
 */
function stateSignature(stat) {
  if (!stat || typeof stat !== 'object') return null
  const mtimeMs = stat.mtimeMs
  const size = stat.size
  if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs) || mtimeMs <= 0) return null
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return null
  const ctimeMs = typeof stat.ctimeMs === 'number' && Number.isFinite(stat.ctimeMs) ? stat.ctimeMs : ''
  const ino = typeof stat.ino === 'number' && Number.isFinite(stat.ino) ? stat.ino : ''
  return `${mtimeMs}:${size}:${ctimeMs}:${ino}`
}

/**
 * Opaque cursor binding for one session and repository state file. The pure
 * projection puts this token into every cursor it issues and rejects a cursor
 * issued for another session or repository as `invalid-argument`, so a cursor
 * can never resume at another session's offset. The raw session id and path
 * never appear in the cursor.
 * @param {string} sessionId
 * @param {string} statePath
 * @returns {string}
 */
function cursorScope(sessionId, statePath) {
  return createHash('sha256')
    .update(`towerUi-cursor-v1\u0000${sessionId}\u0000${statePath}`)
    .digest('base64url')
    .slice(0, 22)
}

/**
 * Read-only `towerUi` service. Tests inject the same seams the defaults use;
 * production passes only `ctx`.
 */
export class TowerUiService {
  /**
   * @param {{
   *   ctx?: any,
   *   modeOn?: (key: string) => boolean,
   *   agentKey?: (agent: any) => string | null,
   *   agentCwd?: (agent: any) => string | null,
   *   openTower?: (cwd: string) => Promise<any>,
   *   loadState?: (tower: any, options: { persist: false }) => Promise<any>,
   *   stat?: (file: string) => Promise<any>,
   *   cacheLimit?: number,
   * }} [options]
   */
  constructor(options = {}) {
    this.ctx = options.ctx ?? null
    this.modeOn = options.modeOn ?? modeOn
    this.agentKey = options.agentKey ?? agentKey
    this.agentCwd = options.agentCwd ?? agentCwd
    this.openTower = options.openTower ?? ((cwd) => Tower.open(cwd, towerDeps()))
    this.loadState = options.loadState ?? loadState
    this.stat = options.stat ?? null
    const requestedCacheLimit = options.cacheLimit
    this.cacheLimit = typeof requestedCacheLimit === 'number' && Number.isInteger(requestedCacheLimit) && requestedCacheLimit > 0
      ? requestedCacheLimit
      : TOWER_UI_STATE_CACHE_LIMIT
    /** @type {Map<string, { signature: string, state: any }>} */
    this.cache = new Map()
    this.disposed = false
    this.lifetime = new AbortController()
    /** @type {import('../types/index.js').TowerUiRemoteBinding} */
    this.typertRemote = Object.freeze({
      service: /** @type {any} */ (this),
      serviceKey: TOWER_UI_SERVICE_KEY,
      namespace: TOWER_UI_NAMESPACE,
    })
  }

  /**
   * Refuse before any work when the call's signal is aborted or the service
   * lifetime was disposed. This throws the catalogued `cancelled` error and
   * records nothing.
   * @param {any} signal
   * @param {string} tool
   * @param {string} phase
   */
  assertLive(signal, tool, phase) {
    if (this.disposed || this.lifetime.signal.aborted) {
      throw cancelledError({
        tool,
        phase,
        reason: this.lifetime.signal.reason ?? new Error('towerUi service was disposed'),
      })
    }
    if (isCancelled(signal)) {
      throw cancelledError({ tool, phase, reason: signal.reason })
    }
  }

  /**
   * Resolve the live Agent and its Tower mode without reading Tower state.
   * @param {string} sessionId
   * @param {any} signal
   * @param {string} tool
   * @returns {{ active: true, cwd: string } | { active: false, reason: 'mode-off' | 'session-unavailable' }}
   */
  resolveSession(sessionId, signal, tool) {
    this.assertLive(signal, tool, 'session')
    let agents = null
    try {
      agents = this.ctx && typeof this.ctx.get === 'function' ? this.ctx.get('agents') : null
    } catch {
      agents = null
    }
    let agent = null
    try {
      agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    } catch {
      agent = null
    }
    if (!agent) return { active: false, reason: 'session-unavailable' }
    let key = sessionId
    try {
      key = this.agentKey(agent) ?? sessionId
    } catch {
      key = sessionId
    }
    let on = false
    try {
      on = this.modeOn(key) === true
    } catch {
      on = false
    }
    if (!on) return { active: false, reason: 'mode-off' }
    let cwd = null
    try {
      cwd = this.agentCwd(agent)
    } catch {
      cwd = null
    }
    if (typeof cwd !== 'string' || cwd.trim().length === 0) return { active: false, reason: 'session-unavailable' }
    return { active: true, cwd }
  }

  /**
   * Open the repository through the read-only pure computation. A cwd that is
   * not a repository makes the session unavailable (no cwd/path is leaked);
   * other open failures propagate as a real error state.
   * @param {string} cwd
   * @param {any} signal
   * @param {string} tool
   * @returns {Promise<{ available: true, tower: any } | { available: false }>}
   */
  async openForSession(cwd, signal, tool) {
    this.assertLive(signal, tool, 'resolve')
    let tower
    try {
      tower = await this.openTower(cwd)
    } catch (error) {
      if (isCancelled(signal) || this.disposed) this.assertLive(signal, tool, 'resolve')
      if (error && (error.code === 'repo-invalid' || error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        return { available: false }
      }
      throw error
    }
    this.assertLive(signal, tool, 'resolve')
    if (!tower || typeof tower !== 'object') return { available: false }
    return { available: true, tower }
  }

  /**
   * Read one state signature from the tower's store or the injected stat.
   * @param {any} tower
   * @param {string} file
   * @returns {Promise<string | null>}
   */
  async statSignature(tower, file) {
    let stat = null
    try {
      if (typeof this.stat === 'function') stat = await this.stat(file)
      else if (tower?.deps?.store && typeof tower.deps.store.stat === 'function') stat = await tower.deps.store.stat(file)
    } catch {
      stat = null
    }
    return stateSignature(stat)
  }

  /**
   * @param {string} file
   * @param {{ signature: string, state: any }} entry
   */
  remember(file, entry) {
    if (this.cache.has(file)) this.cache.delete(file)
    this.cache.set(file, entry)
    while (this.cache.size > this.cacheLimit) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) break
      this.cache.delete(oldest)
    }
  }

  /**
   * Read the live state document without persisting a migration. A missing
   * state file (`not-initialized`) projects as the empty state (`null`); any
   * other load error drops the cached entry and rejects instead of returning a
   * stale document. A stat hit returns the deep-frozen cached state. On a miss
   * the stat signature is taken again after the read (mirroring app/read.js):
   * the result is cached only when the pre-read and post-read signatures still
   * match, so a concurrent write can never be cached under an older signature.
   * @param {any} tower
   * @param {any} signal
   * @param {string} tool
   * @returns {Promise<any>}
   */
  async readState(tower, signal, tool) {
    this.assertLive(signal, tool, 'read')
    const file = typeof tower?.paths?.state === 'string' ? tower.paths.state : ''
    if (file.length === 0) {
      this.assertLive(signal, tool, 'read')
      return null
    }
    const signature = await this.statSignature(tower, file)
    this.assertLive(signal, tool, 'read')
    if (signature !== null) {
      const hit = this.cache.get(file)
      if (hit && hit.signature === signature) {
        // Refresh recency in the bounded LRU.
        this.cache.delete(file)
        this.cache.set(file, hit)
        return hit.state
      }
    }
    let state
    try {
      state = await this.loadState(tower, { persist: false })
    } catch (error) {
      this.cache.delete(file)
      if (error && error.code === 'not-initialized') return null
      throw error
    }
    this.assertLive(signal, tool, 'read')
    const frozen = deepFreeze(state)
    if (signature !== null) {
      const after = await this.statSignature(tower, file)
      this.assertLive(signal, tool, 'read')
      if (after !== null && after === signature) this.remember(file, { signature, state: frozen })
      else this.cache.delete(file)
    } else {
      this.cache.delete(file)
    }
    return frozen
  }

  /**
   * Bounded live mission snapshot page (`towerUi/snapshot`).
   * @param {import('../types/index.js').TowerUiSnapshotRequest} request
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('../types/index.js').TowerUiSnapshotResult>}
   */
  async snapshot(request, signal) {
    const tool = 'towerUi.snapshot'
    this.assertLive(signal, tool, 'read')
    const normalized = normalizeSnapshotRequest(request)
    if (normalized.sessionId === null) return unavailableSnapshot('session-unavailable')
    const session = this.resolveSession(normalized.sessionId, signal, tool)
    if (!session.active) return unavailableSnapshot(session.reason)
    const opened = await this.openForSession(session.cwd, signal, tool)
    if (!opened.available) return unavailableSnapshot('session-unavailable')
    const statePath = typeof opened.tower?.paths?.state === 'string' ? opened.tower.paths.state : ''
    const scope = cursorScope(normalized.sessionId, statePath)
    const state = await this.readState(opened.tower, signal, tool)
    this.assertLive(signal, tool, 'read')
    return projectSnapshot(state, {
      cursor: typeof request.cursor === 'string' ? request.cursor : undefined,
      limit: normalized.limit,
      scope,
    })
  }

  /**
   * On-demand mission expansion or single-task lookup (`towerUi/taskDetail`).
   * @param {import('../types/index.js').TowerUiTaskDetailRequest} request
   * @param {AbortSignal} [signal]
   * @returns {Promise<import('../types/index.js').TowerUiTaskDetailResult>}
   */
  async taskDetail(request, signal) {
    const tool = 'towerUi.taskDetail'
    this.assertLive(signal, tool, 'read')
    const normalized = normalizeTaskDetailRequest(request)
    if (normalized.sessionId === null) return unavailableTaskDetail('session-unavailable', normalized.missionId)
    const session = this.resolveSession(normalized.sessionId, signal, tool)
    if (!session.active) return unavailableTaskDetail(session.reason, normalized.missionId)
    const opened = await this.openForSession(session.cwd, signal, tool)
    if (!opened.available) return unavailableTaskDetail('session-unavailable', normalized.missionId)
    const state = await this.readState(opened.tower, signal, tool)
    this.assertLive(signal, tool, 'read')
    return projectTaskDetail(state, {
      missionId: normalized.missionId,
      taskIndex: normalized.taskIndex === null ? undefined : normalized.taskIndex,
    })
  }

  /**
   * Withdraw the service lifetime: clear the bounded cache and cancel in-flight
   * calls. Idempotent; the Host entry removes the Cordis provision separately.
   */
  dispose() {
    if (this.disposed) return
    this.disposed = true
    this.cache.clear()
    try {
      this.lifetime.abort(new Error('towerUi service was disposed'))
    } catch {
      this.lifetime.abort()
    }
  }
}

// The Gateway's SRC discovery reads this symbol-keyed own property from the
// class prototype (not the instance). It is configurable so a reload can define
// the same class cleanly, and the descriptor object itself is frozen.
Object.defineProperty(TowerUiService.prototype, TOWER_UI_REMOTE_METHODS_SYMBOL, {
  configurable: true,
  value: TOWER_UI_REMOTE_METHODS,
})

/**
 * Install the read-only service inside the caller's effect. Returns the effect
 * disposer: it marks the service disposed (cancelling in-flight calls and
 * clearing the cache) and withdraws the Cordis provision. A Host without
 * `ctx.provide` skips installation silently; a conflicting existing `towerUi`
 * provision is reported with a warning and skipped. Neither fails plugin apply.
 * @param {any} ctx
 * @param {{ warn?: (message: string) => void, [key: string]: any }} [options]
 * @returns {() => void}
 */
export function installTowerUiService(ctx, options = {}) {
  if (!ctx || typeof ctx.provide !== 'function') return () => {}
  const { warn, ...overrides } = options
  const service = new TowerUiService({ ...overrides, ctx })
  let unprovide = null
  try {
    unprovide = ctx.provide(TOWER_UI_SERVICE_KEY, service)
  } catch (error) {
    service.dispose()
    const report = typeof warn === 'function' ? warn : console.warn
    try {
      report(`[dsh-tower] towerUi read-only projection is unavailable: ${String(error?.message ?? error)}`)
    } catch {
      // A warning must never break plugin apply either.
    }
    return () => {}
  }
  let released = false
  return () => {
    if (released) return
    released = true
    service.dispose()
    if (typeof unprovide === 'function') {
      try {
        const result = unprovide()
        if (result && typeof result.catch === 'function') result.catch(() => {})
      } catch {
        // The provision may already be withdrawn by Cordis fiber teardown.
      }
    }
  }
}
