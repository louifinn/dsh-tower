// #365: inference health for one live roster row — read-only, never guessed.
//
// The roster already says whether a child is listed by the catalog and whether
// its worktree produced anything (#309). Neither tells a supervisor whether
// the model step behind a child with zero edits is an ordinary running step or
// one that has recorded provider retries. The installed DSH Host 0.4.0-rc.1
// (measured from @deepseek-ai/dsh-llm-retry, @deepseek-ai/dsh-agent and
// @deepseek-ai/dsh-session-projection; the 0.3.0-rc.4 shape was identical)
// exposes exactly one bounded observation for that:
//
//   - `ctx.get('agents')` is the composed live-agent registry; `.get(agentId)`
//     returns the live agent (own `id`, opaque `session`, `status` getter that
//     is `"running"` or `"idle"`), or nothing when there is no live handle.
//   - `ctx.get('sessionProjections').stateOf(agent.session, 'llmRetry')`
//     returns the state of the `llmRetry` session projection registered by the
//     Host `llm-retry` plugin (stateVersion 1, not a wire projection). The
//     state is a plain record keyed by provider+policy; each value is
//     `{retry: int >= 0, retryId: string}`. The Host sets it on session event
//     `llm/retry` and resets it to `{}` on `step/start` or `turn/end`
//     (`llm/retry-started` does not reset it).
//
// Boundary, stated exactly: while a live agent is `running`, a non-empty retry
// record means the current step has attempted provider retries. The Host keeps
// that record after a retry succeeds until the next step or turn boundary, so
// `health:"retrying"` means "this running step has a recorded provider retry",
// not "the child is asleep in backoff right now". The projection carries no
// timestamps, so this module never claims sleep/backoff state or a last
// model-activity instant. It does not read session logs, transcripts, events
// or any catalog; `agent.session` is an opaque handle handed only to the Host
// service that owns the projection. It writes nothing — no state, activity,
// config, schema or persisted row field — and every read is synchronous and
// bounded to the one selected row passed by the caller.
//
// Unknown is a verdict, not a failure: a missing service/service method,
// missing live handle, missing session, throwing Host getter or malformed
// projection returns `{health:'unknown', healthReason:<stable token>}` and
// never throws into the read. Unknown is not stalled, and silence is never
// evidence of retrying, working or idling. An idle live agent is proven idle
// by its live `status`, so an unavailable projection cannot turn it unknown.
//
// Host `sessionProjections.stateOf(session, key)` is marked deprecated by the
// installed Host's own JSDoc (it logs one warning per registry); measured in
// 0.4.0-rc.1 it is still the available guarded read face for this non-wire
// projection (`register` yields a handle; the deprecated two-argument read
// still resolves the registered `llmRetry` unit or returns `undefined` when it
// is not registered). When it is unavailable the probe degrades to unknown
// instead of guessing; no alternate unguarded read is attempted.

/**
 * Bounded, stable reason tokens explaining `health:"unknown"`. They never
 * carry Host error text or any path/session content.
 */
export const MODEL_HEALTH_REASONS = Object.freeze({
  invalidAgentId: 'invalid-agent-id',
  agentsUnavailable: 'agents-unavailable',
  agentsLookupThrew: 'agents-lookup-threw',
  agentLookupThrew: 'agent-lookup-threw',
  agentNotLive: 'agent-not-live',
  statusUnavailable: 'status-unavailable',
  statusUnknown: 'status-unknown',
  sessionUnavailable: 'session-unavailable',
  projectionsLookupThrew: 'projections-lookup-threw',
  projectionsUnavailable: 'projections-unavailable',
  projectionReadThrew: 'projection-read-threw',
  projectionUnavailable: 'projection-unavailable',
  projectionMalformed: 'projection-malformed',
  probeThrew: 'probe-threw',
})

/**
 * @typedef {{
 *   health: 'working' | 'retrying' | 'idle' | 'unknown',
 *   modelRetries?: number,
 *   healthReason?: string,
 * }} ModelHealthReading
 */

/** @typedef {{ ok: true, modelRetries: number } | { ok: false, healthReason: string }} RetryProjectionRead */

/**
 * @param {string} reason
 * @returns {ModelHealthReading}
 */
function unknown(reason) {
  return { health: 'unknown', healthReason: reason }
}

/**
 * A plain record, not an array, class instance, Map, Date or primitive.
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainRecord(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/**
 * Read the Host `llmRetry` projection for one opaque session handle and fold
 * it to the highest recorded retry across provider+policy entries.
 *
 * Only a plain record whose every own enumerable value is a plain object with
 * a finite nonnegative integer `retry` is accepted; an empty record is a
 * readable zero. Everything else (missing session, missing service/method,
 * throw, undefined state, malformed shape) is a bounded failure, never zero.
 * @param {any} ctx
 * @param {any} agent
 * @returns {RetryProjectionRead}
 */
function readRetryProjection(ctx, agent) {
  let session
  try {
    session = agent.session
  } catch {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.sessionUnavailable }
  }
  if (session === null || session === undefined) {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.sessionUnavailable }
  }
  if (typeof session !== 'object' && typeof session !== 'function') {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.sessionUnavailable }
  }
  let projections
  try {
    projections = ctx.get('sessionProjections')
  } catch {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionsLookupThrew }
  }
  let stateOf
  try {
    stateOf = projections?.stateOf
  } catch {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionsUnavailable }
  }
  if (typeof stateOf !== 'function') {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionsUnavailable }
  }
  let state
  try {
    // Method call on the owning Host service; the session stays opaque.
    state = stateOf.call(projections, session, 'llmRetry')
  } catch {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionReadThrew }
  }
  if (state === undefined) {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionUnavailable }
  }
  try {
    if (!isPlainRecord(state)) {
      return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionMalformed }
    }
    let modelRetries = 0
    for (const entry of Object.values(state)) {
      if (!isPlainRecord(entry)) {
        return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionMalformed }
      }
      const retry = entry.retry
      if (typeof retry !== 'number' || !Number.isFinite(retry) || !Number.isInteger(retry) || retry < 0) {
        return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionMalformed }
      }
      if (retry > modelRetries) modelRetries = retry
    }
    return { ok: true, modelRetries }
  } catch {
    return { ok: false, healthReason: MODEL_HEALTH_REASONS.projectionMalformed }
  }
}

/**
 * Read inference health for one roster row's live Host agent (#365).
 *
 * Never throws and never writes. Results:
 *   - live `running` + readable empty/zero `llmRetry` record -> `{health:'working', modelRetries:0}`
 *   - live `running` + readable record with a positive retry -> `{health:'retrying', modelRetries:max}`
 *   - live `idle` -> `{health:'idle', modelRetries}` where `modelRetries` is the readable
 *     projection value (a residual value is not treated as retrying) or 0 when unavailable
 *   - anything uncertain -> `{health:'unknown', healthReason:<token>}` without `modelRetries`
 *
 * @param {any} ctx existing Cordis context; optional `get('agents')` and
 *   `get('sessionProjections')` are the only Host services consulted
 * @param {unknown} agentId roster row's `agentId`
 * @returns {ModelHealthReading}
 */
export function readModelHealth(ctx, agentId) {
  try {
    if (typeof agentId !== 'string' || agentId.trim().length === 0) {
      return unknown(MODEL_HEALTH_REASONS.invalidAgentId)
    }
    if (!ctx || typeof ctx.get !== 'function') {
      return unknown(MODEL_HEALTH_REASONS.agentsUnavailable)
    }
    let agents
    try {
      agents = ctx.get('agents')
    } catch {
      return unknown(MODEL_HEALTH_REASONS.agentsLookupThrew)
    }
    let agentGetter
    try {
      agentGetter = agents?.get
    } catch {
      return unknown(MODEL_HEALTH_REASONS.agentsUnavailable)
    }
    if (typeof agentGetter !== 'function') {
      return unknown(MODEL_HEALTH_REASONS.agentsUnavailable)
    }
    let agent
    try {
      agent = agentGetter.call(agents, agentId)
    } catch {
      return unknown(MODEL_HEALTH_REASONS.agentLookupThrew)
    }
    if (!agent || (typeof agent !== 'object' && typeof agent !== 'function')) {
      return unknown(MODEL_HEALTH_REASONS.agentNotLive)
    }
    let status
    try {
      status = agent.status
    } catch {
      return unknown(MODEL_HEALTH_REASONS.statusUnavailable)
    }
    if (status !== 'running' && status !== 'idle') {
      return unknown(MODEL_HEALTH_REASONS.statusUnknown)
    }
    const projection = readRetryProjection(ctx, agent)
    if (status === 'idle') {
      // Idleness is known from the live status alone. A readable projection
      // may still report a residual retry value; it never makes the row
      // `retrying`, and an unreadable projection does not make it `unknown`.
      return { health: 'idle', modelRetries: projection.ok ? projection.modelRetries : 0 }
    }
    if (!projection.ok) return unknown(projection.healthReason)
    return projection.modelRetries > 0
      ? { health: 'retrying', modelRetries: projection.modelRetries }
      : { health: 'working', modelRetries: 0 }
  } catch {
    // A hostile Proxy or unexpected getter must never escape into a read.
    return unknown(MODEL_HEALTH_REASONS.probeThrew)
  }
}
