// tower_finding input contract (#163 Phase 4). Pure TypeBox only; no I/O.
//
// One tool covers the same resource through `op`:
//   report  file a finding (type/title/summary/details/suggested_fix)
//   list    list or read findings (id reads one; filters narrow the list)
//   update  change a finding's status, record a note, and/or link its fix (id required)
// #343: fixCommit/resolvedBy record the explicit fix link; a list may filter by
// status, missionId (the finding's mission) and resolvedBy (the fixing mission).
// `op` is optional and inferred from the arguments when omitted. Alias fields
// (`mission_id`, `fix_commit`, `resolved_by`) stay accepted through the tool
// definition's `aliases` map but are not advertised.
import {
  FINDING_FILTER_STATUSES,
  FINDING_OPS,
  FINDING_SEVERITIES,
  FINDING_TYPES,
} from '../../vocabulary.js'
import { Type, enumOf } from './shared.js'

export const FindingInput = Type.Object({
  op: Type.Optional(enumOf(FINDING_OPS, { description: 'report files a finding; list reads/filters; update changes status, note or fix link. Inferred when omitted.' })),
  id: Type.Optional(Type.String({ description: 'Finding id, e.g. F1 (list reads it; update requires it).' })),
  status: Type.Optional(enumOf(FINDING_FILTER_STATUSES, { description: 'With id: target status. Without id: filter (default all).' })),
  note: Type.Optional(Type.String({ description: 'Optional note recorded together with an update.' })),
  fixCommit: Type.Optional(Type.String({ description: 'With status fixed (or on an already fixed finding): the commit that fixed it, 7-40 hex characters; stored lowercase.' })),
  resolvedBy: Type.Optional(Type.String({ description: 'With status fixed (or on an already fixed finding): the known mission id that resolved it. As a list filter: only findings fixed by this mission.' })),
  type: Type.Optional(enumOf(FINDING_TYPES, { description: 'Finding category (report) or filter (list).' })),
  title: Type.Optional(Type.String({ description: 'Short finding title (report).' })),
  severity: Type.Optional(enumOf(FINDING_SEVERITIES, { description: 'Optional severity (report) or filter (list).' })),
  summary: Type.Optional(Type.String({ description: 'What was found, in a sentence or two (report).' })),
  location: Type.Optional(Type.String({ description: 'File/symbol the finding concerns (report).' })),
  details: Type.Optional(Type.String({ description: 'Full details: evidence, reproduction, impact (report).' })),
  suggested_fix: Type.Optional(Type.String({ description: 'What you would do about it (report).' })),
  missionId: Type.Optional(Type.String({ description: 'Mission id to relate or filter by (alias: mission_id).' })),
  open: Type.Optional(Type.Boolean({ description: 'Only findings that are not fixed or wontfix (list).' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: 'Max findings to list (default 50).' })),
  // #368: list projection. The default (and a single-id read) stays the full
  // row; compact keeps identity/locator/status and drops metadata/prose.
  compact: Type.Optional(Type.Boolean({ description: 'List: compact rows with id/title/type/severity/status, missionId/location when present, fixCommit/resolvedBy and fixedAt when fixed; omits metadata and prose. Id reads and the default stay full.' })),
  full: Type.Optional(Type.Boolean({ description: 'List: the full rows, which is already the default; full:true together with compact:true is refused as contradictory.' })),
}, { additionalProperties: false })
