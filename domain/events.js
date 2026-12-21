// Stable domain events (#75).
//
// The domain layer *describes* what changed; `app/` persists the state and only
// then emits the event through the injected event port. `state.json` remains the
// authoritative record — events are a process-local observation channel, not an
// event-sourced log, and are never replayed.
//
// The table below is the single source of truth for the generated reference
// (`docs/reference/events.md`), so a rename cannot drift from the runtime.
// Every domain event carries `{ missionId, revision, at }`; `merged` also
// carries the merge `commit`. Names are dotted (`tower.mission.*`); the older
// tool-shaped `tower/<tool>` aliases stay for one minor release and are marked
// deprecated in the generated reference.
// @ts-check

/** @typedef {'planned'|'completed'|'reviewed'|'merged'|'abandoned'} MissionEventType */

/**
 * @typedef {object} MissionEventEntry
 * @property {MissionEventType} type
 * @property {string} name
 * @property {string[]} payload
 * @property {string} description
 */

/** Stable domain-fact events (`tower.mission.*`). */
export const MISSION_EVENTS = Object.freeze({
  planned: {
    type: 'planned',
    name: 'tower.mission.planned',
    payload: ['missionId', 'revision', 'at'],
    description: 'tower.mission.plan persisted one or more new missions',
  },
  completed: {
    type: 'completed',
    name: 'tower.mission.completed',
    payload: ['missionId', 'revision', 'at'],
    description: 'tower.mission.complete recorded a completion report (or tower.mission.update set status "completed")',
  },
  reviewed: {
    type: 'reviewed',
    name: 'tower.mission.reviewed',
    payload: ['missionId', 'revision', 'at'],
    description: 'tower.review.submit recorded a verdict for the mission branch',
  },
  merged: {
    type: 'merged',
    name: 'tower.mission.merged',
    payload: ['missionId', 'revision', 'at', 'commit'],
    description: 'tower.mission.merge recorded the merge commit that landed the mission branch',
  },
  abandoned: {
    type: 'abandoned',
    name: 'tower.mission.abandoned',
    payload: ['missionId', 'revision', 'at'],
    description: 'a mission transitioned to "abandoned"',
  },
})

/** @type {readonly MissionEventType[]} */
export const MISSION_EVENT_TYPES = Object.freeze(['planned', 'completed', 'reviewed', 'merged', 'abandoned'])

/** @type {readonly MissionEventEntry[]} */
export const MISSION_EVENT_TABLE = Object.freeze(
  MISSION_EVENT_TYPES.map((type) => /** @type {MissionEventEntry} */ (MISSION_EVENTS[type])),
)

/**
 * Plan-revision and plan-review domain events (#263/#267, ADR 0018/0021).
 * Emitted only after the state write commits; payloads carry at least
 * `{ at, planRevision, revision }`. They are process-local facts, distinct
 * from the durable automatic `plan.review.verdict` notice.
 * @type {ReadonlyArray<{ name: string, payload: string[], description: string }>}
 */
export const PLAN_EVENT_TABLE = Object.freeze([
  { name: 'tower.plan.revised', payload: ['at', 'planRevision', 'revision', 'source', 'operations'], description: 'a plan revision was recorded by mission.plan, mission.hotEdit or a human revise' },
  { name: 'tower.plan.reviewed', payload: ['at', 'planRevision', 'revision', 'round', 'reviewId', 'verdict', 'decision?', 'reviewerRoute?'], description: 'a plan-review round committed a pass/needs-human verdict, or a human pass/reject decision committed a verdict (human decisions carry decision; resolved reviewer routes carry reviewerRoute; human revise records an edit and emits tower.plan.revised instead)' },
])

/** Tool-shaped alias events, kept for one minor release (#75). */
export const LEGACY_TOOL_EVENT_TABLE = Object.freeze([
  { name: 'tower/init', description: '`tower.repo.init` created/re-anchored state or adopted the roster (`value.op`)' },
  { name: 'tower/plan', description: '`tower.mission.plan` created missions' },
  { name: 'tower/mission', description: '`tower.mission.update` changed one mission' },
  { name: 'tower/spawn', description: '`tower.agent.spawn` recorded a worker/reviewer' },
  { name: 'tower/complete', description: '`tower.mission.complete` recorded a completion report' },
  { name: 'tower/review', description: '`tower.review.submit` recorded a verdict' },
  { name: 'tower/merge', description: '`tower.mission.merge` returned (including gate failures; inspect `value.ok`)' },
  { name: 'tower/rebase', description: '`tower.mission.rebase` returned' },
  { name: 'tower/teardown', description: '`tower.repo.teardown` removed worktrees' },
  { name: 'tower/finding', description: '`tower.finding.*` reported, listed or updated findings' },
  { name: 'tower/send', description: '`tower.agent.send` persisted a message' },
  { name: 'tower/inbox', description: '`tower.inbox.list` acknowledged messages' },
  { name: 'tower/interrupt', description: '`tower.agent.interrupt` stopped a live agent' },
  { name: 'tower/inspect', description: '`tower.repo.status` / `tower.agent.roster` / `tower.repo.doctor` rendered a read-only view (`value.view`)' },
  { name: 'tower/recover', description: '`tower.lock.*` inspected or cleared a stale state lock' },
  { name: 'tower/test', description: '`tower.test.run` ran discovery' },
  { name: 'tower/batch', description: '`tower.batch.*` created, inspected or closed a batch' },
  { name: 'tower/resource', description: '`tower.lease.*` acquired/released/inspected leases' },
  { name: 'tower/import', description: '`tower.import.*` stored a legacy snapshot or mapped legacy ids (`value.op`-shaped result)' },
  { name: 'tower/mode', description: '`tower_mode` read, entered, left or took over the session stance (`value.mode`, `value.action`, actor/reason in `value`)' },
  { name: 'tower/reload', description: '`tower_reload` returned a reload schedule/result' },
])

/** @type {readonly string[]} */
export const LEGACY_TOOL_EVENT_NAMES = Object.freeze(LEGACY_TOOL_EVENT_TABLE.map((entry) => entry.name))

/** Total number of process-local events described by the generated reference. */
export const EVENT_COUNT = MISSION_EVENT_TABLE.length + PLAN_EVENT_TABLE.length + LEGACY_TOOL_EVENT_TABLE.length

/**
 * The runtime name of a domain event type. Throws on an unknown type so a typo
 * fails in tests instead of emitting an unobservable event.
 * @param {string} type
 * @returns {string}
 */
export function missionEventName(type) {
  const entry = /** @type {Record<string, MissionEventEntry>} */ (MISSION_EVENTS)[type]
  if (!entry) throw new TypeError(`unknown mission event type "${type}"`)
  return entry.name
}

/**
 * A domain transition's event *descriptor*: what changed, before the caller
 * knows the persisted revision and timestamp. App code finalises it with
 * `buildMissionEvent` after the state write.
 * @param {MissionEventType} type
 * @param {string} missionId
 * @param {{ commit?: string }} [extra]
 * @returns {{ type: MissionEventType, missionId: string, commit?: string }}
 */
export function missionEventDescriptor(type, missionId, extra = {}) {
  if (!MISSION_EVENT_TYPES.includes(type)) throw new TypeError(`unknown mission event type "${type}"`)
  if (typeof missionId !== 'string' || missionId.length === 0) {
    throw new TypeError('mission events require a non-empty missionId')
  }
  const descriptor = /** @type {{ type: MissionEventType, missionId: string, commit?: string }} */ ({
    type,
    missionId,
  })
  if (type === 'merged') {
    if (typeof extra.commit !== 'string' || extra.commit.length === 0) {
      throw new TypeError('tower.mission.merged requires the merge commit')
    }
    descriptor.commit = extra.commit
  }
  return descriptor
}

/**
 * Finalise one descriptor into `{ name, payload }` for the event port.
 * Payload shapes are fixed here so `docs/reference/events.md` (generated from
 * the same table) cannot describe a different shape than the runtime emits.
 * @param {{ type: MissionEventType, missionId: string, commit?: string }} descriptor
 * @param {{ revision: number, at: number }} context
 * @returns {{ name: string, payload: Record<string, any> }}
 */
export function buildMissionEvent(descriptor, { revision, at }) {
  const entry = /** @type {Record<string, MissionEventEntry>} */ (MISSION_EVENTS)[descriptor.type]
  if (!entry) throw new TypeError(`unknown mission event type "${descriptor.type}"`)
  if (!Number.isInteger(revision)) throw new TypeError('mission events require the persisted integer revision')
  if (!Number.isFinite(at)) throw new TypeError('mission events require the transition timestamp')
  /** @type {Record<string, any>} */
  const payload = { missionId: descriptor.missionId, revision, at }
  if (entry.payload.includes('commit')) payload.commit = descriptor.commit
  return { name: entry.name, payload }
}

/**
 * Descriptors for a set of freshly persisted missions.
 * @param {Array<{ id: string }>} missions
 * @returns {Array<{ type: MissionEventType, missionId: string }>}
 */
export function plannedEvents(missions) {
  return missions.map((mission) => missionEventDescriptor('planned', mission.id))
}

/**
 * @param {{ id: string }} mission
 * @returns {{ type: MissionEventType, missionId: string }}
 */
export function completedEvent(mission) {
  return missionEventDescriptor('completed', mission.id)
}

/**
 * @param {{ id: string }} mission
 * @returns {{ type: MissionEventType, missionId: string }}
 */
export function reviewedEvent(mission) {
  return missionEventDescriptor('reviewed', mission.id)
}

/**
 * @param {{ id: string }} mission
 * @param {string} commit
 * @returns {{ type: MissionEventType, missionId: string, commit: string }}
 */
export function mergedEvent(mission, commit) {
  return /** @type {{ type: MissionEventType, missionId: string, commit: string }} */ (
    missionEventDescriptor('merged', mission.id, { commit })
  )
}

/**
 * @param {{ id: string }} mission
 * @returns {{ type: MissionEventType, missionId: string }}
 */
export function abandonedEvent(mission) {
  return missionEventDescriptor('abandoned', mission.id)
}
