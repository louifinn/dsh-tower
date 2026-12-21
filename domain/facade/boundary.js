// Shared #263/#358 facade boundary (ADR 0018 x ADR 0026, roadmap 3.0.0).
//
// M323 owns the facade contract: one model-facing entry, one ACL matrix, one
// dispatcher that validates revision/CAS/authorization before any handler.
// Scheduler, forge and plan-review behavior is NOT implemented here. Their
// future methods reserve slots only; the feature missions add descriptors to
// FACADE_ACL (and handlers under internal services) when they land. The
// scheduler engine calls internal domain/app job/event services directly and
// never enters through tower_script, so there is no recursive model-script
// orchestration and one execution authority.
// @ts-check

/**
 * Internal service seams a future scheduler/forge/plan-review engine consumes
 * directly. They are listed as names, not implementations: the facade
 * dispatcher never calls itself through these names.
 */
export const INTERNAL_FACADE_SERVICES = Object.freeze({
  state: 'domain/state + app/tower.js (state.json plan graph, revision and CAS)',
  jobs: 'domain/jobs.js + app/jobs.js (durable acceptance, settlement, notices)',
  events: 'app/auto-events.js + host/auto-event-wake.js (finite automatic event catalog and one wake)',
  authorization: 'host/authorization.js + domain/facade/acl.js (actor, role and ownership checks)',
  gates: 'domain/gate.js + app/gate.js (merge/completion gates)',
})

/**
 * Reserved future method families. Deliberately absent from FACADE_ACL and
 * from every generated tower.* binding until their owning mission lands them
 * together with joint boundary tests. Calling them now is `unknown-method`.
 */
export const FACADE_EXTENSION_SLOTS = Object.freeze({
  scheduler: Object.freeze({
    owner: '#263 / ADR 0018 (M326)',
    namespace: 'mission',
    reserved: Object.freeze(['planDag', 'hotEdit', 'schedulerStatus', 'pauseScheduler', 'resumeScheduler']),
    entry: 'tower_script only; no dedicated scheduler tool',
    execution: 'internal domain/job/event services directly; never calls tower_script',
  }),
  forge: Object.freeze({
    owner: '#266 / ADR 0020',
    namespace: 'mission',
    reserved: Object.freeze(['land', 'forgeStatus']),
    entry: 'tower_script only',
    execution: 'internal landing service directly; explicit landing mode, no auto-merge bypass',
  }),
  planReview: Object.freeze({
    owner: '#267 / ADR 0021',
    namespace: 'mission',
    reserved: Object.freeze(['requestPlanReview', 'revisePlan']),
    entry: 'tower_script only',
    execution: 'internal plan-review service; human revise uses #263 hot-edit transaction',
  }),
  modelRouting: Object.freeze({
    owner: '#359 / ADR 0027 (M324)',
    namespace: 'agent',
    reserved: Object.freeze(['model']),
    entry: 'per-spawn optional field on agent.spawn/agent.takeover; never on other methods',
    execution: 'profile-owned model pool; reserved alias `inherit` is not a real pool alias',
    note: 'M323 reserves the boundary only; rule.set is wired through the facade human gate and persistence seam, while pool/config schema lands with M324',
  }),
})

/** Reserved model alias that can never name a pool entry. */
export const RESERVED_MODEL_ALIAS = 'inherit'

/** Namespaces/methods a script must never see from this layer. */
export const REMOVED_WAIT_SURFACE = Object.freeze(['wait', 'poll', 'sleep', 'subscribe', 'watch', 'watches', 'watchSeq'])

/**
 * A future feature extends the matrix through this pure shape check. It does
 * not mutate the frozen M323 matrix; the owning mission edits acl.js directly
 * and the generator/gates fail until docs and bindings are regenerated.
 * @param {any} row
 * @returns {boolean}
 */
export function isExtensionDescriptor(row) {
  return Boolean(row && typeof row === 'object' && typeof row.handler === 'string' && row.handler.includes('.') && Array.isArray(row.roles) && typeof row.access === 'string')
}
