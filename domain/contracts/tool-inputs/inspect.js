// tower_inspect input contract (#163 Phase 3): one read-only tool whose `view`
// selects among the read-only views. Pure TypeBox only; no I/O. #406 adds
// `cleanup` through the shared INSPECT_VIEWS enum.
import { INSPECT_VIEWS, STATUS_FORMATS } from '../../vocabulary.js'
import { Type, enumOf } from './shared.js'

/** #250: how much of each review row a missionId status detail returns. */
export const INSPECT_REVIEW_PROJECTIONS = Object.freeze(['none', 'verdicts', 'full'])

export const InspectInput = Type.Object({
  view: enumOf(INSPECT_VIEWS, { description: 'View to return.' }),
  missionId: Type.Optional(Type.String({ description: 'Mission id for diff/preflight and status detail.' })),
  maxBytes: Type.Optional(Type.Integer({ minimum: 1, description: 'Cap for the diff patch.' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Page offset for the status list.' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: 'Page size for the status list (max 100).' })),
  includeGate: Type.Optional(Type.Boolean({ description: 'Status: add preflight gate digests.' })),
  includeArchived: Type.Optional(Type.Boolean({ description: 'Status: append archived summaries.' })),
  format: Type.Optional(enumOf(STATUS_FORMATS, { description: 'Status: "markdown" returns the board.' })),
  checks: Type.Optional(Type.Boolean({ description: 'Doctor: only the check rows, without the diagnostics.' })),
  compact: Type.Optional(Type.Boolean({ description: 'Doctor: summary {ok,total,counts,checks} with counts per status (pass/warn/fail/skip+) and only non-passing rows, each keeping detail/action; compact wins over checks. Status/roster with agent: only the agent identity {name,role,missionId,state} (status also mission id/status/kind).' })),
  fields: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: 'Status: keep exactly these keys of each missions row; missionId detail uses detailFields.' })),
  reviews: Type.Optional(enumOf(INSPECT_REVIEW_PROJECTIONS, { description: 'Status with missionId: review projection. "verdicts" (default) returns one small verdict header per round; "none" omits reviews but keeps reviewCount; "full" returns whole review rows as before. Other views and status without missionId ignore it.' })),
  detailFields: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: 'Status with missionId: keep exactly these top-level keys of detail after projection (e.g. ["mission","reviewCount"]); unknown keys are omitted. fields still projects only the missions rows.' })),
  sinceRevision: Type.Optional(Type.Integer({ minimum: 0, description: "Status: mission rows and the roster count only, filtered by spawn/interrupt/roster stamps after this revision (0 = all); roster rows come from the roster view's agent/tail, which ignores this. Plan/mission/complete/merge/review/worktree writes and tower_test receipts are unstamped and omitted (testRuns appear only in missionId detail)." })),
  agent: Type.Optional(Type.String({ minLength: 1, description: 'Status/roster: one roster agent, by name or agent id; with agent these views return only that agent plus bounded activity.' })),
  tail: Type.Optional(Type.Integer({ minimum: 1, maximum: 50, description: 'Status/roster: with agent, the newest N activity summaries (default 5, max 50); roster without agent keeps the newest N rows.' })),
  stat: Type.Optional(Type.Boolean({ description: 'Diff: per-file counts, no patch.' })),
  plan: Type.Optional(Type.Boolean({ description: 'Preflight: resolve the ordered blocker plan (default true); false skips the resolution plan and returns the gate verdict alone.' })),
}, { additionalProperties: false })
