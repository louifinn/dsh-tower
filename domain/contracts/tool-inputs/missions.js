// tower_plan / tower_mission / tower_status / tower_complete / tower_review /
// tower_preflight input contracts. Pure TypeBox only; no I/O.
//
// #163/#277: no schema advertises or accepts `repoRoot`; the runtime resolves
// the calling session's cwd and refuses an undeclared `repoRoot` key since
// 3.0.0. Alias fields stay accepted through the tool definitions' `aliases`
// maps but are no longer advertised.
import {
  MERGE_VERDICTS,
  MISSION_KINDS,
  MISSION_STATUSES,
  PAUSE_CAUSES,
  REVIEW_FINDING_SEVERITIES,
  REVIEW_FINDING_STATUSES,
  REVIEW_POLICIES,
  STATUS_FORMATS,
  WIDEN_REQUEST_STATUSES,
  WIDEN_RESOLVE_MODES,
  WIDEN_RESOLVE_STATUSES,
} from '../../vocabulary.js'
import { Type, enumOf } from './shared.js'
import { LANDING_MODES } from '../../forge/model.js'

export const PlanInput = Type.Object({
  missions: Type.Array(
    Type.Object({
      title: Type.String({ description: 'Printable Unicode mission title, NFC-normalized, at most 120 characters; used as the mission label.' }),
      key: Type.Optional(Type.String({ description: 'Plan-local handle (trimmed, at most 64 characters; not M<number>-shaped) that this plan\'s other missions may name in deps. Resolved to the assigned mission id at creation; never persisted.' })),
      scope: Type.Optional(Type.Array(Type.String(), { description: 'Relative file globs this mission may touch; empty only for survey. Each entry must match a tracked file (or name an existing directory); pass allowMissingScope to accept a path this mission will create.' })),
      allowMissingScope: Type.Optional(Type.Boolean({ description: 'Accept scope entries that match no tracked file yet, for paths this mission will create; recorded as a scope.unverified activity entry. The same opt-in works for a later planned edit or widen.' })),
      tasks: Type.Optional(Type.Array(Type.String(), { description: 'Verifiable task items the worker ticks off.' })),
      deps: Type.Optional(Type.Array(Type.String(), { description: 'Mission ids that must be satisfied before this one: merged for a build, completed for a survey. A dep may also name an existing mission id, a key defined by this plan, or a would-be id this plan assigns.' })),
      kind: Type.Optional(enumOf(MISSION_KINDS, { description: 'build = writes code behind a review gate; survey = read-only investigation that reserves no scope; artifact = writes deliverables (declared via artifacts) that a human accepts at the committed tip instead of a review.' })),
      landing: Type.Optional(enumOf(LANDING_MODES, { description: 'Optional per-mission landing mode: branch (local --no-ff merge, the default) or pr (Tower-owned forge PR landing). Omitted uses repository landing.default; surveys cannot select a landing mode. PR mode is refused up front with forge-unavailable when forge.provider/remote/credential or the Tower review gate is unavailable (a plan that also has non-forge problems stays aggregated invalid-argument), and never falls back automatically.' })),
      artifacts: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: 'Artifact only: the concrete deliverable paths (no globs) the mission must land. Each path must be inside the mission scope and committed at the branch tip before tower_complete admits completion; the merge gate additionally needs a human acceptance of the whole tip.' })),
      context: Type.Optional(Type.String({ description: "The user's own key sentences, verbatim (max 4096 chars)." })),
      references: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: 'Read-only pointers/files the worker should read (max 20); copied into the briefing.' })),
      reviewPolicy: Type.Optional(enumOf(REVIEW_POLICIES, { description: 'required-clean (mission default) means a clean review is required when review.mode is required; none needs reviewExemptionReason, and with the review gate on it also needs gates.allowReviewExemption.' })),
      reviewExemptionReason: Type.Optional(Type.String({ description: 'Non-empty justification when reviewPolicy is "none".' })),
    }, { additionalProperties: false }),
    { description: 'Missions to create, in intended order.' },
  ),
  dry_run: Type.Optional(Type.Boolean({ description: 'Preview the plan without creating missions, writing state, or bumping the revision: returns per-mission wouldBeId, resolved deps, overlaps, and every problem found. A real failed plan reports the same complete problem set.' })),
}, { additionalProperties: false })

// #251: scope accepts the historical full array or the additive {add, remove}
// shape (add appends without restating existing paths; remove names paths the
// stored scope already has and never silently drops others).
const ScopeEditInput = Type.Union(
  [
    Type.Array(Type.String(), {
      description: 'Full replacement list of relative globs for a direct tower edit/widen; a planned mission edits its fence, active/completed widens.',
    }),
    Type.Object(
      {
        add: Type.Optional(Type.Array(Type.String(), { description: 'Relative globs to append; existing scope paths stay.' })),
        remove: Type.Optional(Type.Array(Type.String(), { description: 'Existing scope paths to remove by exact normalized entry; removing an absent path is refused.' })),
      },
      { additionalProperties: false, description: 'Additive scope patch; at least one of add/remove must name a path.' },
    ),
  ],
  { description: 'Scope globs as a full list or {add, remove}. The additive form never drops unlisted paths.' },
)

const RequestScopeInput = Type.Union(
  [
    Type.Array(Type.String(), {
      description: 'Paths to add to the mission scope on approval; existing scope paths are preserved.',
    }),
    Type.Object(
      {
        add: Type.Optional(Type.Array(Type.String(), { description: 'Relative globs to add on approval.' })),
        remove: Type.Optional(Type.Array(Type.String(), { description: 'Existing stored scope paths to remove on approval.' })),
      },
      { additionalProperties: false, description: 'Additive requested scope; at least one of add/remove must name a path.' },
    ),
  ],
  { description: 'Requested change: a non-empty list of paths to add, or {add, remove}.' },
)

const WidenRequestInput = Type.Object(
  {
    scope: RequestScopeInput,
    reason: Type.String({ minLength: 1, description: 'Why the mission needs the wider scope.' }),
    allowMissingScope: Type.Optional(
      Type.Boolean({ description: 'Accept requested paths that match no tracked file yet (recorded unverified on approval).' }),
    ),
  },
  { additionalProperties: false, description: 'One pending widen request payload; records no scope change by itself.' },
)

const ResolveWidenInput = Type.Object(
  {
    requestId: Type.String({ minLength: 1, description: 'Pending request id, e.g. wreq-M1-1.' }),
    approve: Type.Boolean({ description: 'true applies the requested paths atomically; false declines and changes no scope.' }),
    mode: Type.Optional(
      enumOf(WIDEN_RESOLVE_MODES, {
        description: 'Approval conflict policy: defer-conflicts (default) temporarily yields planned/active/blocked conflicting neighbours and restores them in the same call; refuse fails on any conflict.',
      }),
    ),
    status: Type.Optional(
      enumOf(WIDEN_RESOLVE_STATUSES, { description: 'keepStatus (default): approval keeps the mission status (planned, active or completed).' }),
    ),
    dryRun: Type.Optional(
      Type.Boolean({ description: 'Preview the computed scope change, conflicts and status effect without writing state or bumping revision.' }),
    ),
  },
  { additionalProperties: false, description: 'Tower only, single form: atomically approve or decline one pending widen request in one state revision.' },
)

// The per-mission fields shared by the single form and a bulk item. A bulk item
// additionally requires `id`. Human acceptance (`accept`/`accept_note`) stays a
// single-mission action: it goes through the DSH approval channel once.
const missionFields = {
  status: Type.Optional(enumOf(MISSION_STATUSES, { description: 'New lifecycle status.' })),
  note: Type.Optional(Type.String({ description: 'Append a decision-log note.' })),
  blocker: Type.Optional(Type.String({ description: 'Report a blocker (also sets status to blocked).' })),
  clear_blockers: Type.Optional(Type.Boolean({ description: 'Clear all recorded blockers.' })),
  task_done: Type.Optional(Type.String({ description: 'Mark the first open task containing this text as done.' })),
  task_drop: Type.Optional(Type.String({ description: 'Mark the first open task containing this text as dropped.' })),
  task_drop_reason: Type.Optional(Type.String({ description: 'Required with task_drop: why the task is dropped.' })),
  task_add: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { minItems: 1, maxItems: 20, description: 'Append 1–20 non-empty task strings (max 200 characters) at the task-list tail as open tasks; refused on completed, merged, or abandoned missions.' })),
  task_start: Type.Optional(Type.String({ description: 'Start the first task containing this text (open -> in_progress). At most one task per mission is in progress: a second start is refused naming the running task. Finish it with task_done, or task_stop it back to open.' })),
  task_stop: Type.Optional(Type.String({ description: 'Return the in-progress task to open; the text must match that task (first task containing it). Refused when no task is in progress.' })),
  scope: Type.Optional(ScopeEditInput),
  allowMissingScope: Type.Optional(Type.Boolean({ description: 'With scope: accept entries matching no tracked file yet, for paths this mission will create; recorded as one scope.unverified activity entry, not stored on the mission.' })),
  deferred: Type.Optional(Type.Boolean({ description: 'Tower only: step a planned or active mission that owns paths (build or artifact) out of the overlap check; pass false to rejoin. It never blocks another mission from widening.' })),
  widen: Type.Optional(Type.Object({
    mode: Type.Optional(Type.String({ description: 'refuse (default) names every conflicting neighbour with its status and kind and changes nothing; defer-conflicts defers the planned ones in the same call.' })),
    restoreDeferrals: Type.Optional(Type.Boolean({ description: 'Clear exactly the deferred flags an earlier widen deferred on this mission\'s behalf; a human-set flag stays.' })),
    keepStatus: Type.Optional(Type.Boolean({ description: 'With scope: keep the receiver\'s status instead of returning a completed mission to active, so a reviewer can spawn straight away.' })),
  }, { additionalProperties: false, description: 'Tower only, single form: how one call treats a widen\'s conflicting neighbours. Without scope it must set restoreDeferrals.' })),
  pause_cause: Type.Optional(enumOf(PAUSE_CAUSES, { description: 'With status=paused: why the mission was paused (default user).' })),
  authorization: Type.Optional(Type.String({ description: 'Authorization reference recorded when resuming a user-paused mission.' })),
  landing: Type.Optional(enumOf(LANDING_MODES, { description: 'Optional landing mode for this mission: branch or pr. Tower-only edit; workers get not-authorized. Editable only while the mission is planned, paused or blocked and before any PR identity or forge intent exists; switching to pr is refused up front with forge-unavailable when forge provider/remote/credential or the Tower review gate is unavailable, and Tower never falls back automatically.' })),
  fold_notes: Type.Optional(Type.Boolean({ description: 'Tower only, single form: fold this mission\'s open review notes into its task list as done history and mark them folded, in the same revision bump. Never blocks or reopens the mission; notes of another mission are refused.' })),
  // #264 Phase 1: a tower-only explicit checkpoint at the current mission
  // branch tip; automatic checkpoints are recorded on task_done. Single form only.
  checkpoint: Type.Optional(Type.Object({
    note: Type.Optional(Type.String({ maxLength: 500, description: 'Optional checkpoint note (at most 500 characters) stored with the commit tip and compact task snapshot.' })),
  }, { additionalProperties: false, description: 'Tower only, single form: record a bounded checkpoint ({id, seq, at, tip, tasks, note, source, ...provenance}) at the current mission branch tip. The tip must be a retrievable full 40-hex commit; checkpoints apply to missions with an owned branch worktree. At most 24 entries and 32768 UTF-8 bytes per mission: oldest entries are pruned first, ids are never reused.' })),
  // #310: bind a check's evidence to a commit without re-running it in Tower —
  // a hand gate, a CI job. The name must already be declared by the completion
  // report, so an outside run can only corroborate a claim, never invent one.
  record_check: Type.Optional(Type.Object({
    name: Type.String({ minLength: 1, description: 'Declared completion-check name (one the completion report already claimed); an undeclared name is refused.' }),
    ok: Type.Boolean({ description: 'Whether the outside run passed.' }),
    commit: Type.Optional(Type.String({ description: 'Full 40-character lowercase sha the check ran on; defaults to the mission branch tip. A run recorded at an older commit never passes the moved tip.' })),
    detail: Type.Optional(Type.String({ maxLength: 4000, description: 'Optional evidence line (the CI job id, the hand-gate note).' })),
  }, { additionalProperties: false, description: 'Single form only: record a check run performed outside Tower against a commit; a name the completion report never declared is refused.' })),
}

// #251: single-mission request/resolve inputs. They stay out of missionFields
// so neither appears in the bulk item schema.
const widenRequestFields = {
  request: Type.Optional(WidenRequestInput),
  resolveWiden: Type.Optional(ResolveWidenInput),
}

const acceptanceFields = {
  accept: Type.Optional(Type.Boolean({ description: "Artifact only: record the human acceptance of the mission's committed tip through the DSH approval channel; never auto-recorded." })),
  accept_note: Type.Optional(Type.String({ description: 'Optional note stored on the acceptance record (max 4000 chars).' })),
}

// #290: the change-kind tools return a compact summary by default; `full:true`
// returns the objects they touched. The field lives here (the tool contract
// file with the summary inputs) and the other change-kind tools reuse it so
// four descriptions cannot drift into four spellings.
export const fullField = Type.Optional(
  Type.Boolean({ description: 'Return the full objects instead of the compact summary (default: summary).' }),
)

/**
 * #290: register `full` on a change-kind tool's parameter schema without
 * rewriting the contract that owns the rest of its fields. The schema is
 * mutated in place on purpose: the tool registry and `ToolInputs` must keep
 * naming the same object, or the contract-drift guard can no longer tell a
 * deliberate reuse from a hand-written copy.
 * @param {any} schema
 * @returns {any}
 */
export function withFull(schema) {
  schema.properties = { ...schema.properties, full: fullField }
  return schema
}

export const MissionInput = Type.Object({
  id: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: missionId). Pass exactly one of id, missions, or ids.' })),
  ...missionFields,
  ...acceptanceFields,
  ...widenRequestFields,
  missions: Type.Optional(Type.Array(
    Type.Object({ id: Type.String({ description: 'Mission id, e.g. M1.' }), ...missionFields }, { additionalProperties: false }),
    { minItems: 1, description: 'Bulk form: update several missions in one call, each item carrying an id plus the same per-mission fields as the single form. Mutually exclusive with id and ids.' },
  )),
  ids: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: 'Bulk shorthand for a pure lifecycle update: apply the lifecycle fields on this call (status, note, blocker, clear_blockers, deferred, pause_cause, authorization) to every listed mission. Mutually exclusive with id and missions; use missions for scope or task edits.' })),
  atomic: Type.Optional(Type.Boolean({ description: 'Bulk only: true (default) applies the batch all-or-nothing; false applies items in order and reports each result, continuing after a failure.' })),
  full: fullField,
}, { additionalProperties: false })

export const StatusInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Return full detail for one mission instead of the dashboard list.' })),
  offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Mission list offset (default 0).' })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100, description: 'Mission list page size (default 20).' })),
  includeGate: Type.Optional(Type.Boolean({ description: 'Compute gate digests for missions on this page.' })),
  includeArchived: Type.Optional(Type.Boolean({ description: 'Append archived terminal missions (compact summaries, marked archived:true) after the active page. The default dashboard and board list active missions only.' })),
  format: Type.Optional(enumOf(STATUS_FORMATS, { description: 'markdown returns the MISSIONS.md board text.' })),
}, { additionalProperties: false })

export const CompleteInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
  report: Type.String({ description: 'Full completion report for the tower and the next review round.' }),
  result: Type.Optional(
    Type.Object({
      paths: Type.Optional(Type.Array(Type.String(), { maxItems: 200, description: 'Survey only: paths the read touched or found relevant.' })),
      symbols: Type.Optional(Type.Array(Type.String(), { maxItems: 200, description: 'Survey only: symbols the read identified.' })),
      plan: Type.Optional(Type.Array(Type.String(), { maxItems: 200, description: 'Survey only: the ordered plan or next steps the read recommends.' })),
      notes: Type.Optional(Type.String({ description: 'Survey only: short free-form evidence (max 4000 chars).' })),
    }, { additionalProperties: false, description: 'Survey evidence; a build completion may not carry one.' }),
  ),
  checks: Type.Optional(
    Type.Array(
      Type.Object({
        name: Type.String({ description: 'What was checked.' }),
        command: Type.Optional(Type.String({ description: 'Command or method used.' })),
        exitCode: Type.Optional(Type.Integer({ description: 'Observed exit code.' })),
        evidence: Type.Optional(Type.String({ description: 'Short evidence line/log reference.' })),
        runId: Type.Optional(Type.String({ description: 'Id of a recorded test run (an entry in testRuns, e.g. run-3) returned by tower_test or tower_verify.' })),
        redProofId: Type.Optional(Type.String({ description: 'Id of a recorded red-proof receipt (an entry in mission.redProofs, e.g. red-1) returned by tower_verify {kind:"red"}: the named test failed at the mission base commit and passed at the tip. Unknown or foreign ids are refused; a stale tip is warned, never silently verified.' })),
      }, { additionalProperties: false }),
      { description: 'Optional evidence ledger entries: {name, command?, exitCode?, evidence?, runId?, redProofId?}.' },
    ),
  ),
  files: Type.Optional(
    Type.Array(Type.String({ minLength: 1, maxLength: 400 }), {
      maxItems: 500,
      description:
        'Repository-relative paths you touched. A claim, not the authority: the footprint is derived from the branch diff and a disagreement is recorded as a mismatch note, never a refusal.',
    }),
  ),
  // #343: the finding ids this mission resolves. Validated when completing
  // (unknown ids are refused before any write); each still-open one becomes
  // fixed with the merged commit only when tower_merge records this mission.
  resolves: Type.Optional(
    Type.Array(Type.String({ minLength: 1 }), {
      maxItems: 100,
      description:
        'Finding ids this mission resolves, e.g. ["F188"]. Unknown ids are refused now with finding-not-found; already-closed ids are reported and skipped. Open ones become fixed with the merged commit and time plus resolvedBy only when tower_merge records this mission, never at completion.',
    }),
  ),
  // #260 (ADR 0013): opt into a durable background completion. Default false
  // keeps the synchronous result bytes; true validates admission now and runs
  // discovery and tower.complete in the background. Cancelled with the turn.
  async: Type.Optional(
    Type.Boolean({
      description:
        'Run as a durable background job (default false returns the synchronous result). Accepted:true returns a running handle with no ok flag; the outcome arrives as one tower-jobs inbox notice. Cancelled with the submitting turn; one repository-code job per mission, conflicts get job-active.',
    }),
  ),
}, { additionalProperties: false })

// #282: one finding row. `id` is Tower's, never the reviewer's: a new finding
// omits it and a later round copies it to close the same finding.
const ReviewFindingInput = Type.Object({
  id: Type.Optional(
    Type.String({
      description:
        'A finding id still open from a prior round (F<mission>-<n>). Omit it for a new finding; Tower assigns the next id (#282).',
    }),
  ),
  severity: Type.Optional(
    enumOf(REVIEW_FINDING_SEVERITIES, {
      description: 'p1 blocks the merge until a later review closes it; p2 blocks on the not-clean path; p3 is informational.',
    }),
  ),
  file: Type.Optional(Type.String({ description: 'Repository-relative path the finding is about.' })),
  line: Type.Optional(Type.Integer({ minimum: 1, description: 'Line in that file; requires file.' })),
  requirement: Type.Optional(
    Type.String({ description: 'One sentence saying what must be true for the finding to be closed.' }),
  ),
  status: Type.Optional(
    enumOf(REVIEW_FINDING_STATUSES, {
      description:
        'open (default) | fixed | wontfix. A later round must carry every id still open and close it; wontfix needs a note (#282).',
    }),
  ),
  note: Type.Optional(Type.String({ description: 'How it was fixed, or why it will not be: required for wontfix.' })),
}, { additionalProperties: false })

export const ReviewInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
  status: Type.String({ description: 'Verdict: "clean", or "p1-Nitems" / "p2-Nitems" with the number of findings at that priority.' }),
  merge: enumOf(MERGE_VERDICTS, { description: 'Merge recommendation for the tower.' }),
  findings: Type.Array(ReviewFindingInput, {
    description:
      'Structured findings; [] when clean. New findings omit id (Tower assigns F<mission>-<n>); a later round copies every id still open and closes it (#282). A prose string is refused.',
  }),
  checks: Type.Optional(Type.Array(Type.String(), { description: 'Checklist items you verified.' })),
  notes: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), {
    maxItems: 10,
    description: 'Non-blocking observations (at most 10, each at most 400 characters): wording, counts, comments, polish. A note never changes the verdict and never gates a merge; use it instead of a p1/p2 when the branch is still correct to land.',
  })),
  decision: Type.String({ description: 'The reasoning behind your verdict.' }),
  breakGlassReason: Type.Optional(Type.String({ description: 'Tower-only exceptional self-review: why no independent reviewer was used.' })),
  request: Type.Optional(
    Type.Object(
      {
        scope: RequestScopeInput,
        reason: Type.String({ minLength: 1, description: 'Why the reviewed mission needs the wider scope.' }),
        allowMissingScope: Type.Optional(
          Type.Boolean({ description: 'Accept requested paths that match no tracked file yet (recorded unverified on approval).' }),
        ),
      },
      { additionalProperties: false, description: 'Optional pending widen request recorded on the mission alongside this verdict; the verdict still lands.' },
    ),
  ),
}, { additionalProperties: false })

export const PreflightInput = Type.Object({
  missionId: Type.Optional(Type.String({ description: 'Mission id, e.g. M1 (canonical; alias: id).' })),
}, { additionalProperties: false })
