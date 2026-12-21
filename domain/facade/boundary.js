// Shared #263/#358 facade boundary (ADR 0018 x ADR 0026, roadmap 3.0.0).
//
// M323 owns the facade contract: one model-facing entry, one ACL matrix, one
// dispatcher that validates revision/CAS/authorization before any handler.
// Feature missions add descriptors to FACADE_ACL and handlers under internal
// services when they land: M326 implemented the scheduler and plan review; M327
// (#266, ADR 0020) implements the Tower-owned forge landing methods below.
// Internal services (scheduler, landing/forge) call domain/app job/event
// services directly and never enter through tower_script, so there is no
// recursive model-script orchestration and one execution authority.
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
    owner: '#263 / ADR 0018 (implemented M326)',
    namespace: 'mission',
    methods: Object.freeze(['planDag', 'hotEdit', 'schedulerStatus', 'pauseScheduler', 'resumeScheduler']),
    entry: 'tower_script only; no dedicated scheduler tool',
    execution: 'internal domain/job/event services directly; never calls tower_script',
  }),
  forge: Object.freeze({
    owner: '#266 / ADR 0020 (implemented M327)',
    namespace: 'landing',
    methods: Object.freeze(['status', 'open', 'sync', 'land']),
    entry: 'tower_script only; no dedicated forge/landing tool',
    execution: 'internal app/forge-* services directly (opened by mission.merge for PR-mode missions); explicit landing mode, shared review/acceptance gate, head-SHA guard, no auto-merge bypass; landing.status is a pure state read and the three actions stay synchronous (not default async)',
  }),
  planReview: Object.freeze({
    owner: '#267 / ADR 0021 (implemented M326)',
    namespace: 'mission',
    methods: Object.freeze(['requestPlanReview', 'revisePlan']),
    entry: 'tower_script only; revisePlan is a human question gate',
    execution: 'internal plan-review service; human revise uses #263 hot-edit transaction',
  }),
})

/** Reserved model alias that can never name a pool entry. */
export const RESERVED_MODEL_ALIAS = 'inherit'

/**
 * Implemented M324 model-routing surface (ADR 0027). The only per-call input is
 * `spawnModel` on agent.spawn/agent.takeover; models, defaults, followMain,
 * rule and permissions stay profile-owned, and tower_script runtime context is
 * injected outside the stable method schema.
 */
export const MODEL_ROUTING_SURFACE = Object.freeze({
  owner: '#359 / ADR 0027 (M324)',
  input: 'spawnModel',
  methods: Object.freeze(['agent.spawn', 'agent.takeover']),
  values: 'profile-defined spawn.models alias or the reserved "inherit" selection',
  ruleMethod: 'rule.set',
})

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
