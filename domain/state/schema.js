// Declarative state-file schema (#56 P4, #149).
//
// `StateSchema` describes the structural contract of
// `<git-common-dir>/dsh-tower/state.json`. Schema v4 splits a mission into a
// per-shape union: a build mission owns a branch/worktree/merge projection, a
// survey owns `readCommit`/`readDirty` and may *not* carry the branch-shaped
// fields, and an artifact owns the branch projection plus the declared
// `artifacts` and the human `acceptance` record (#159). Object schemas allow additional properties on purpose: state files
// are forward/backward compatible and legacy rows carry extra fields, while the
// union's forbidden keys are declared `Type.Never()` so a survey carrying a
// worktree record fails the shape check. Semantic policy (uniqueness,
// status/verdict vocabularies, review exemption, worktree records and the
// revision counter) lives in `./semantics.js`, so this module remains a pure
// declaration.
// @ts-check
import { Type } from '@sinclair/typebox'
import { Value } from '@sinclair/typebox/value'
import { SCHEMA_VERSION } from '../mission.js'
import { isShapeKind, shapeFor } from '../shapes/index.js'
import { isValidModelAssignment } from '../routing/provenance.js'
// #263/#267 (M326): additive plan-revision and scheduler state slices on v5.
import { planStateError } from '../plan/state.js'
// #266 (M327, ADR 0020): additive PR identity and write-ahead forge intent on v5.
import { forgeStateError } from '../forge/state.js'
import {
  INIT_AUTHORIZATION_ANSWER,
  INIT_AUTHORIZATION_CHANNEL,
  INIT_AUTHORIZATION_FIELDS,
  INIT_AUTHORIZATION_METHOD,
} from '../authorization.js'

const optional = { additionalProperties: true }

const NonNegativeInteger = Type.Integer({ minimum: 0 })

const WorktreeSchema = Type.Object({}, optional)

// The persisted worktree-record vocabulary (#218, F103). `WorktreeSchema` stays
// a permissive object on purpose: state files are forward compatible and legacy
// rows carry extra keys, so the structural schema never enumerates these. The
// *semantic* validator in ./semantics.js enforces the types of exactly these
// fields, and the published `MissionWorktree` interface declares exactly these
// members — `tests/types-surface.test.mjs` cross-checks the two lists so a field
// added to one side only fails a gate instead of drifting silently.
/** @type {readonly string[]} */
export const WORKTREE_STRING_FIELDS = Object.freeze(['path', 'branch', 'baseCommit', 'realPath'])
/** @type {readonly string[]} */
export const WORKTREE_NUMBER_FIELDS = Object.freeze(['createdAt'])
/** @type {readonly string[]} */
export const WORKTREE_FIELDS = Object.freeze([...WORKTREE_STRING_FIELDS, ...WORKTREE_NUMBER_FIELDS, 'nodeModulesLink'])

// The `node_modules` junction a `spawn.nodeModules: "link"` spawn records on the
// worktree record (app/spawn.js). `target` is required: a record that cannot name
// the checkout its link resolves to leaves teardown unable to attribute the link.
/** @type {readonly string[]} */
export const WORKTREE_LINK_STRING_FIELDS = Object.freeze(['target', 'path'])
/** @type {readonly string[]} */
export const WORKTREE_LINK_NUMBER_FIELDS = Object.freeze(['createdAt'])
/** @type {readonly string[]} */
export const WORKTREE_LINK_FIELDS = Object.freeze([...WORKTREE_LINK_STRING_FIELDS, ...WORKTREE_LINK_NUMBER_FIELDS])

const BuildMissionSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('build'),
    status: Type.Optional(Type.String()),
    tasks: Type.Array(Type.Unknown()),
    deps: Type.Array(Type.Unknown()),
    references: Type.Optional(Type.Array(Type.Unknown())),
    reviewPolicy: Type.Optional(Type.String()),
    testRuns: Type.Optional(Type.Array(Type.Unknown())),
    worktree: Type.Optional(Type.Union([WorktreeSchema, Type.Null()])),
    // #251: bounded pending/resolved widen-request history (optional, state v5).
    widenRequests: Type.Optional(Type.Array(Type.Unknown())),
    widenRequestSeq: Type.Optional(NonNegativeInteger),
    // #264 Phase 1: bounded Tower-owned checkpoints (optional, state v5).
    checkpoints: Type.Optional(Type.Array(Type.Unknown())),
    checkpointSeq: Type.Optional(NonNegativeInteger),
    // ADR 0027 (#359): additive optional latest model assignment (state v5).
    latestAssignment: Type.Optional(Type.Unknown()),
    // A build mission reads a base and writes a branch; it never carries the
    // survey fingerprint, a detached survey sandbox, the artifact deliverables
    // or a human acceptance record.
    readCommit: Type.Optional(Type.Never()),
    readDirty: Type.Optional(Type.Never()),
    sandbox: Type.Optional(Type.Never()),
    artifacts: Type.Optional(Type.Never()),
    acceptance: Type.Optional(Type.Never()),
  },
  optional,
)

const SurveyMissionSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('survey'),
    status: Type.Optional(Type.String()),
    tasks: Type.Array(Type.Unknown()),
    deps: Type.Array(Type.Unknown()),
    references: Type.Optional(Type.Array(Type.Unknown())),
    reviewPolicy: Type.Optional(Type.String()),
    readCommit: Type.String(),
    readDirty: Type.Optional(Type.Array(Type.String())),
    latestAssignment: Type.Optional(Type.Unknown()),
    // #148 W2: an optional path to the disposable detached sandbox. Absent for
    // a shared-checkout survey and for every build.
    sandbox: Type.Optional(Type.String()),
    // A survey reads one commit in the shared checkout: no branch shape.
    worktree: Type.Optional(Type.Never()),
    branch: Type.Optional(Type.Never()),
    baseCommit: Type.Optional(Type.Never()),
    mergedCommit: Type.Optional(Type.Never()),
    mergedAt: Type.Optional(Type.Never()),
    // A survey owns neither the artifact deliverables nor an acceptance record.
    artifacts: Type.Optional(Type.Never()),
    acceptance: Type.Optional(Type.Never()),
    // A survey owns no scope paths, so it cannot carry widen requests or
    // checkpoints (there is no owned branch to anchor one).
    widenRequests: Type.Optional(Type.Never()),
    widenRequestSeq: Type.Optional(Type.Never()),
    checkpoints: Type.Optional(Type.Never()),
    checkpointSeq: Type.Optional(Type.Never()),
  },
  optional,
)

const ArtifactMissionSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.Literal('artifact'),
    status: Type.Optional(Type.String()),
    tasks: Type.Array(Type.Unknown()),
    deps: Type.Array(Type.Unknown()),
    references: Type.Optional(Type.Array(Type.Unknown())),
    reviewPolicy: Type.Optional(Type.String()),
    testRuns: Type.Optional(Type.Array(Type.Unknown())),
    worktree: Type.Optional(Type.Union([WorktreeSchema, Type.Null()])),
    // #159 D2: the declared deliverables. Every path is concrete, inside the
    // scope, and must be committed at the branch tip before completion.
    artifacts: Type.Array(Type.String()),
    // #251: bounded widen-request history (optional, state v5).
    widenRequests: Type.Optional(Type.Array(Type.Unknown())),
    widenRequestSeq: Type.Optional(NonNegativeInteger),
    // #264 Phase 1: bounded Tower-owned checkpoints (optional, state v5).
    checkpoints: Type.Optional(Type.Array(Type.Unknown())),
    checkpointSeq: Type.Optional(NonNegativeInteger),
    latestAssignment: Type.Optional(Type.Unknown()),
    // #159 D3: the human acceptance record that replaces the review. Absent
    // until a human accepts the whole committed tip.
    acceptance: Type.Optional(Type.Object({}, optional)),
    // An artifact writes a branch like a build; it never carries the survey
    // fingerprint or a detached sandbox.
    readCommit: Type.Optional(Type.Never()),
    readDirty: Type.Optional(Type.Never()),
    sandbox: Type.Optional(Type.Never()),
  },
  optional,
)

const MissionSchema = Type.Union([BuildMissionSchema, SurveyMissionSchema, ArtifactMissionSchema])

const RosterEntrySchema = Type.Object(
  {
    name: Type.String(),
    agentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #274: optional parent common-dir identity for spawned children (state v5,
    // additive; legacy rows without it stay valid).
    expectedCommonDir: Type.Optional(Type.String()),
    // ADR 0027 (#359): additive optional actual-model provenance.
    modelAssignment: Type.Optional(Type.Unknown()),
  },
  optional,
)

const ReviewSchema = Type.Object(
  {
    id: Type.String(),
    status: Type.Optional(Type.String()),
    mergeVerdict: Type.Optional(Type.String()),
  },
  optional,
)

const FindingSchema = Type.Object(
  {
    id: Type.String(),
    status: Type.Optional(Type.String()),
  },
  optional,
)

const MessageSchema = Type.Object(
  {
    id: Type.String(),
    to: Type.String(),
    readBy: Type.Array(Type.Unknown()),
    // #253: the durable acknowledgement — one timestamp per reader. Optional:
    // legacy documents written when reading implied acknowledgement carry only
    // readAt, which remains the historical acknowledgement time.
    ackAt: Type.Optional(Type.Object({}, { additionalProperties: Type.Number() })),
    // ADR 0025 (#357): an automatic-event notice carries its event identity.
    // Optional/additive: ordinary mail and legacy rows keep neither field.
    eventId: Type.Optional(Type.String()),
    eventType: Type.Optional(Type.String()),
  },
  optional,
)

// #265: one durable record per attempt. Optional at the root (like baseCommit),
// so this is not a schema-version bump: a legacy document simply has no ledger,
// and the next writer creates it. `cause` stays null while the attempt is open
// so an unclassifiable ending can be recorded as `unknown` and resolved later.
const AttemptSchema = Type.Object(
  {
    attemptId: Type.String(),
    missionId: Type.String(),
    rosterName: Type.String(),
    agentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    startedAt: Type.Number(),
    endedAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
    state: Type.Optional(Type.String()),
    cause: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    code: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    signal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    message: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    lastEvent: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    checkpointId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #265: the fixed death-record shape. `at` is the ending timestamp (`endedAt`
    // kept for readers written before this field existed), `resumable`/`remedy`
    // repeat the classification and the recommended next step, and
    // `partialOutputRef` is the durable pointer to any output the child left.
    // Every field is optional: older records simply do not carry them.
    at: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
    resumable: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    remedy: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    partialOutputRef: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #264 Phase 1: idempotency token and environment provenance. All optional
    // and null-tolerant so legacy attempts stay valid without a migration.
    requestId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    environment: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    context: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #264 Phase 2: bounded Tower-authored summary provenance (source and
    // character length only; optional additive fields on schema v5).
    summarySource: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    summaryChars: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
    resumeOf: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    priorCause: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    priorResumable: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    startTip: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    lastTip: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  optional,
)

// #295: the two ways a turn can start and the four ways it can end. Kept here
// next to the record shape so the schema, semantics and app/turns.js share one
// vocabulary; these are state values, not tool input or error codes.
export const TURN_REASONS = Object.freeze(['spawn', 'wake'])
export const TURN_OUTCOMES = Object.freeze(['completed', 'interrupted', 'died', 'cancelled'])

// #295: one durable record per turn. Optional at the root (like `attempts`), so
// a legacy document simply has no ledger and the next writer creates it: no
// schema-version bump, no migration. `closedAt`/`outcome` stay null while the
// turn is open; rosterName/tip/promptedBy are best effort.
const TurnSchema = Type.Object(
  {
    id: Type.String(),
    missionId: Type.String(),
    agentId: Type.String(),
    rosterName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    reason: Type.String(),
    openedAt: Type.Number(),
    closedAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
    outcome: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    tip: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    promptedBy: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #461: additive evidence that this still-open reviewer turn recorded an
    // accepted verdict; the ordinary report ending closes it `completed`. They
    // are optional on schema v5, so older documents and closed turns stay valid.
    acceptedReviewId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    acceptedReviewAt: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  },
  optional,
)

// #259: one durable background-job row (ADR 0013). Optional additive root
// ledger at schema version 5; the deep status/result/error/host semantics live
// in domain/jobs.js (jobLedgerError), so this is only the structural shape.
const JobResultSchema = Type.Object(
  { ok: Type.Boolean(), summary: Type.String() },
  { additionalProperties: true },
)
const JobErrorSchema = Type.Object(
  { code: Type.String(), message: Type.String() },
  { additionalProperties: true },
)
const JobSchema = Type.Object(
  {
    id: Type.String(),
    kind: Type.String(),
    status: Type.String(),
    missionId: Type.String(),
    agentId: Type.String(),
    agentName: Type.String(),
    inputDigest: Type.String(),
    requestedAt: Type.Number(),
    startedAt: Type.Number(),
    settledAt: Type.Union([Type.Number(), Type.Null()]),
    host: Type.Object({ pid: Type.Integer(), boot: Type.String() }, { additionalProperties: false }),
    result: Type.Union([JobResultSchema, Type.Null()]),
    error: Type.Union([JobErrorSchema, Type.Null()]),
    noticeId: Type.Union([Type.String(), Type.Null()]),
    notifiedAt: Type.Union([Type.Number(), Type.Null()]),
    // ADR 0026 job.get reports attempts. Single-flight jobs have one attempt;
    // the list is optional so legacy rows without it stay valid (job.get
    // derives the implied attempt for them).
    attempts: Type.Optional(Type.Array(Type.Object({}, { additionalProperties: true }))),
  },
  { additionalProperties: false },
)

// #275: optional top-level human-authorization record for the one-shot
// `git init` + tower_init approval at the canonical session cwd. Structured
// metadata only (no dialog prose). Additive on schema v5: legacy documents omit
// it and stay valid, older builds ignore the extra property.
export const AuthorizationSchema = Type.Object(
  {
    at: Type.Number(),
    method: Type.Literal(INIT_AUTHORIZATION_METHOD),
    channel: Type.Literal(INIT_AUTHORIZATION_CHANNEL),
    cwd: Type.String({ minLength: 1 }),
    gitInit: Type.Literal(true),
    answer: Type.Literal(INIT_AUTHORIZATION_ANSWER),
    sessionId: Type.String({ minLength: 1 }),
    actorId: Type.String({ minLength: 1 }),
    headCommit: Type.String({ pattern: '^[0-9a-f]{40}$' }),
  },
  { additionalProperties: false },
)

// ADR 0025 (#357): one automatic event row in the optional additive root
// ledger. The closed catalog, routing, dedupe and notice-pairing semantics live
// in domain/automatic-events.js (automaticEventLedgerError); this is only the
// structural envelope. Additive on schema v5: legacy documents omit both keys.
const EventWakeSchema = Type.Object(
  {
    attempted: Type.Boolean(),
    delivery: Type.String(),
    at: Type.Number(),
    reason: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
)
const AutomaticEventSchema = Type.Object(
  {
    id: Type.String(),
    seq: Type.Integer({ minimum: 1 }),
    type: Type.String(),
    key: Type.String(),
    at: Type.Number(),
    recipient: Type.String(),
    recipientAgentId: Type.Union([Type.String(), Type.Null()]),
    noticeId: Type.String(),
    wake: Type.Union([EventWakeSchema, Type.Null()]),
  },
  { additionalProperties: true },
)

/** Structural contract for one persisted Tower state document. */
export const StateSchema = Type.Object(
  {
    schemaVersion: Type.Literal(SCHEMA_VERSION),
    revision: Type.Optional(Type.Number()),
    base: Type.Optional(Type.String()),
    repoRoot: Type.Optional(Type.String()),
    commonDir: Type.Optional(Type.String()),
    createdAt: Type.Optional(Type.Number()),
    updatedAt: Type.Optional(Type.Number()),
    dirtyBase: Type.Optional(Type.Boolean()),
    // Detected once at tower_init (#90). `null` means "not detected yet": the
    // v2 -> v3 migration backfills it without touching the filesystem.
    caseInsensitive: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    towerAgentId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    snapshotCommit: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    snapshotRef: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #249: durable base anchor. `base` stays the human name; these keep what it
    // pointed at when init/reanchor last resolved it. Optional and null-tolerant:
    // legacy documents stay valid without a migration and new documents stay
    // readable by older builds (the object schema is forward compatible).
    baseCommit: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    baseTag: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    // #275: recorded only on a successful human-authorized tower_init.
    authorization: Type.Optional(AuthorizationSchema),
    missions: Type.Array(MissionSchema),
    roster: Type.Optional(Type.Array(RosterEntrySchema)),
    reviews: Type.Optional(Type.Array(ReviewSchema)),
    findings: Type.Optional(Type.Array(FindingSchema)),
    messages: Type.Optional(Type.Array(MessageSchema)),
    attempts: Type.Optional(Type.Array(AttemptSchema)),
    // #264 Phase 1: durable index of consumed caller attemptId tokens
    // (`requestId` -> owning attempt summary). Never pruned by ordinary
    // attempt-ledger pruning; additive optional root array on schema v5.
    attemptTokens: Type.Optional(Type.Array(Type.Unknown())),
    turns: Type.Optional(Type.Array(TurnSchema)),
    // #259: optional durable job ledger and its monotonic sequence; absent in
    // legacy documents, which stay valid without a migration.
    jobs: Type.Optional(Type.Array(JobSchema)),
    jobSeq: Type.Optional(NonNegativeInteger),
    // ADR 0025 (#357): optional durable automatic-event ledger and sequence.
    events: Type.Optional(Type.Array(AutomaticEventSchema)),
    eventSeq: Type.Optional(NonNegativeInteger),
    batches: Type.Optional(Type.Array(Type.Unknown())),
    legacySnapshots: Type.Optional(Type.Array(Type.Unknown())),
    legacyMaps: Type.Optional(Type.Array(Type.Unknown())),
    deliveries: Type.Optional(Type.Array(Type.Unknown())),
    mergeIntent: Type.Optional(Type.Union([Type.Object({}, optional), Type.Null()])),
    rebaseIntent: Type.Optional(Type.Union([Type.Object({}, optional), Type.Null()])),
    // #266 (M327, ADR 0020): additive optional write-ahead PR intent and its
    // sequence; deep validated by domain/forge/state.js (forgeStateError).
    forgeIntent: Type.Optional(Type.Union([Type.Object({}, optional), Type.Null()])),
    forgeSeq: Type.Optional(NonNegativeInteger),
    messageSeq: Type.Optional(NonNegativeInteger),
    reviewSeq: Type.Optional(NonNegativeInteger),
    findingSeq: Type.Optional(NonNegativeInteger),
    batchSeq: Type.Optional(NonNegativeInteger),
    deliverySeq: Type.Optional(NonNegativeInteger),
    // M326 (#263/#267): additive optional plan revision/graph/reviews and
    // scheduler projection; deep validated by domain/plan/state.js.
    plan: Type.Optional(Type.Unknown()),
    scheduler: Type.Optional(Type.Unknown()),
  },
  optional,
)

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @type {readonly string[]} */
const ARRAY_KEYS = ['batches', 'legacySnapshots', 'legacyMaps', 'deliveries', 'jobs', 'events']
/** @type {readonly string[]} */
const SEQUENCE_KEYS = ['messageSeq', 'reviewSeq', 'findingSeq', 'batchSeq', 'deliverySeq', 'jobSeq', 'eventSeq']

/**
 * Reproduce the historical `[tower:state-corrupt]` diagnostics for the
 * structural failures the schema rejects. Keeping them in the state vocabulary
 * (rather than exposing TypeBox paths) keeps operator-facing messages stable.
 * @param {Record<string, any>} state
 * @param {string} where
 * @returns {string | null}
 */
function firstShapeMessage(state, where) {
  if (state.schemaVersion !== SCHEMA_VERSION) {
    return `unsupported tower state schemaVersion ${state.schemaVersion}${where}`
  }
  if (!Array.isArray(state.missions)) return `tower state has no missions array${where}`
  for (const mission of state.missions) {
    if (!isPlainObject(mission) || typeof mission.id !== 'string') return `mission entry without id${where}`
    const id = mission.id
    if (!isShapeKind(mission.kind)) {
      return `mission ${id} has unknown kind ${String(mission.kind)}${where}`
    }
    if (!Array.isArray(mission.tasks)) return `mission ${id} has no tasks array${where}`
    if (!Array.isArray(mission.deps)) return `mission ${id} has no deps array${where}`
    if (mission.references !== undefined && !Array.isArray(mission.references)) {
      return `mission ${id} has no references array${where}`
    }
    if (mission.reviewPolicy !== undefined && typeof mission.reviewPolicy !== 'string') {
      return `mission ${id} has unknown reviewPolicy ${mission.reviewPolicy}${where}`
    }
    if (mission.testRuns !== undefined && !Array.isArray(mission.testRuns)) {
      return `mission ${id} has no testRuns array${where}`
    }
    if (isShapeKind(mission.kind)) {
      const shape = shapeFor(mission.kind)
      if (shape.fields.readCommit) {
        if (typeof mission.readCommit !== 'string' || mission.readCommit.length === 0) {
          return `mission ${id} is a survey and needs a readCommit${where}`
        }
        if (mission.readDirty !== undefined && !Array.isArray(mission.readDirty)) {
          return `mission ${id} has an invalid readDirty fingerprint${where}`
        }
        if (mission.sandbox !== undefined && (typeof mission.sandbox !== 'string' || mission.sandbox.length === 0)) {
          return `mission ${id} has an invalid sandbox path${where}`
        }
        if (mission.worktree !== undefined && mission.worktree !== null) {
          return `mission ${id} is a survey and may not have a worktree record${where}`
        }
      } else if (mission.readCommit !== undefined || mission.readDirty !== undefined) {
        return `mission ${id} is a ${String(mission.kind)} and may not have readCommit/readDirty${where}`
      } else if (mission.sandbox !== undefined) {
        return `mission ${id} is a ${String(mission.kind)} and may not have a sandbox${where}`
      }
      if (shape.fields.artifacts) {
        if (!Array.isArray(mission.artifacts) || mission.artifacts.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
          return `mission ${id} is an artifact and needs an artifacts array of non-empty deliverable paths${where}`
        }
      } else if (mission.artifacts !== undefined) {
        return `mission ${id} is a ${String(mission.kind)} and may not declare artifacts${where}`
      }
      if (!shape.fields.acceptance && mission.acceptance !== undefined) {
        return `mission ${id} is a ${String(mission.kind)} and may not carry an acceptance record${where}`
      }
    }
    if (mission.worktree !== undefined && mission.worktree !== null && !isPlainObject(mission.worktree)) {
      return `mission ${id} has an invalid worktree record${where}`
    }
    if (mission.latestAssignment !== undefined && !isValidModelAssignment(mission.latestAssignment)) {
      return `mission ${id} has an invalid latestAssignment model provenance record${where}`
    }
  }
  for (const key of ['base', 'repoRoot', 'commonDir']) {
    if (state[key] !== undefined && typeof state[key] !== 'string') return `tower state ${key} is not a string${where}`
  }
  for (const key of ['createdAt', 'updatedAt']) {
    if (state[key] !== undefined && typeof state[key] !== 'number') {
      return `tower state ${key} is not a number${where}`
    }
  }
  if (state.dirtyBase !== undefined && typeof state.dirtyBase !== 'boolean') {
    return `tower state dirtyBase is not a boolean${where}`
  }
  if (state.authorization !== undefined) {
    if (!isPlainObject(state.authorization)) return `tower state authorization is not an object${where}`
    for (const key of Object.keys(state.authorization)) {
      if (!INIT_AUTHORIZATION_FIELDS.includes(key)) return `tower state authorization has unknown field ${key}${where}`
    }
    if (typeof state.authorization.at !== 'number' || !Number.isFinite(state.authorization.at)) {
      return `tower state authorization.at is not a finite timestamp${where}`
    }
    if (state.authorization.method !== INIT_AUTHORIZATION_METHOD) {
      return `tower state authorization.method must be "${INIT_AUTHORIZATION_METHOD}"${where}`
    }
    if (state.authorization.channel !== INIT_AUTHORIZATION_CHANNEL) {
      return `tower state authorization.channel must be "${INIT_AUTHORIZATION_CHANNEL}"${where}`
    }
    if (typeof state.authorization.cwd !== 'string' || state.authorization.cwd.length === 0) {
      return `tower state authorization.cwd is not a non-empty string${where}`
    }
    if (state.authorization.gitInit !== true) return `tower state authorization.gitInit must be true${where}`
    if (state.authorization.answer !== INIT_AUTHORIZATION_ANSWER) {
      return `tower state authorization.answer must be "${INIT_AUTHORIZATION_ANSWER}"${where}`
    }
    for (const key of ['sessionId', 'actorId']) {
      if (typeof state.authorization[key] !== 'string' || state.authorization[key].length === 0) {
        return `tower state authorization.${key} is not a non-empty string${where}`
      }
    }
    if (typeof state.authorization.headCommit !== 'string' || !/^[0-9a-f]{40}$/.test(state.authorization.headCommit)) {
      return `tower state authorization.headCommit is not a 40-hex commit${where}`
    }
  }
  if (state.caseInsensitive !== undefined && state.caseInsensitive !== null && typeof state.caseInsensitive !== 'boolean') {
    return `tower state caseInsensitive is not a boolean${where}`
  }
  for (const key of ['towerAgentId', 'snapshotCommit', 'snapshotRef']) {
    if (state[key] !== undefined && state[key] !== null && typeof state[key] !== 'string') {
      return `tower state ${key} is not a string or null${where}`
    }
  }
  if (state.baseCommit !== undefined && state.baseCommit !== null) {
    if (typeof state.baseCommit !== 'string' || !/^[0-9a-f]{40}$/.test(state.baseCommit)) {
      return `tower state baseCommit is not a 40-hex commit${where}`
    }
  }
  if (state.baseTag !== undefined && state.baseTag !== null) {
    if (typeof state.baseTag !== 'string' || state.baseTag.trim().length === 0) {
      return `tower state baseTag is not a non-empty string${where}`
    }
  }
  if (state.revision !== undefined && typeof state.revision !== 'number') {
    return `tower state revision is not a non-negative integer${where}`
  }
  for (const key of ARRAY_KEYS) {
    if (state[key] !== undefined && !Array.isArray(state[key])) return `tower state ${key} is not an array${where}`
  }
  for (const key of SEQUENCE_KEYS) {
    if (state[key] !== undefined && !(Number.isInteger(state[key]) && state[key] >= 0)) {
      return `tower state ${key} is not a non-negative integer${where}`
    }
  }
  if (state.mergeIntent !== undefined && state.mergeIntent !== null && !isPlainObject(state.mergeIntent)) {
    return `tower state mergeIntent is not an object${where}`
  }
  if (state.rebaseIntent !== undefined && state.rebaseIntent !== null && !isPlainObject(state.rebaseIntent)) {
    return `tower state rebaseIntent is not an object${where}`
  }
  const forgeShapeIssue = forgeStateError(state, where)
  if (forgeShapeIssue) return forgeShapeIssue
  if (state.roster !== undefined) {
    if (!Array.isArray(state.roster)) return `tower state roster is not an array${where}`
    for (const entry of state.roster) {
      if (!isPlainObject(entry) || typeof entry.name !== 'string') return `invalid roster entry${where}`
      if (entry.agentId !== undefined && entry.agentId !== null && typeof entry.agentId !== 'string') {
        return `invalid roster entry${where}`
      }
      if (entry.modelAssignment !== undefined && !isValidModelAssignment(entry.modelAssignment)) {
        return `invalid roster entry modelAssignment model provenance${where}`
      }
    }
  }
  if (state.messages !== undefined) {
    if (!Array.isArray(state.messages)) return `tower state messages is not an array${where}`
    for (const message of state.messages) {
      if (!isPlainObject(message) || typeof message.id !== 'string' || typeof message.to !== 'string') {
        return `invalid message entry${where}`
      }
      if (!Array.isArray(message.readBy)) return `message ${message.id} has no readBy array${where}`
    }
  }
  if (state.attempts !== undefined) {
    if (!Array.isArray(state.attempts)) return `tower state attempts is not an array${where}`
    for (const attempt of state.attempts) {
      if (
        !isPlainObject(attempt) ||
        typeof attempt.attemptId !== 'string' ||
        typeof attempt.missionId !== 'string' ||
        typeof attempt.rosterName !== 'string'
      ) {
        return `invalid attempt entry${where}`
      }
      if (typeof attempt.startedAt !== 'number') return `attempt ${attempt.attemptId} has no startedAt${where}`
      if (typeof attempt.state !== 'string') return `invalid attempt entry${where}`
    }
  }
  // #295: the turn ledger gets the same legacy-shaped diagnostic as the attempt
  // ledger, so a corrupt document names the collection instead of the generic
  // "does not match the state schema" fallback.
  if (state.turns !== undefined) {
    if (!Array.isArray(state.turns)) return `tower state turns is not an array${where}`
    for (const turn of state.turns) {
      if (
        !isPlainObject(turn) ||
        typeof turn.id !== 'string' ||
        typeof turn.missionId !== 'string' ||
        typeof turn.agentId !== 'string'
      ) {
        return `invalid turn entry${where}`
      }
      if (typeof turn.openedAt !== 'number') return `turn ${turn.id} has no openedAt${where}`
      if (typeof turn.reason !== 'string') return `invalid turn entry${where}`
    }
  }
  if (state.jobs !== undefined) {
    for (const job of state.jobs) {
      if (!isPlainObject(job) || typeof job.id !== 'string' || typeof job.kind !== 'string' || typeof job.status !== 'string') {
        return `invalid job entry${where}`
      }
      if (typeof job.missionId !== 'string' || typeof job.agentId !== 'string' || typeof job.agentName !== 'string') {
        return `invalid job entry${where}`
      }
      if (job.host !== null && typeof job.host === 'object' && !isPlainObject(job.host)) return `invalid job entry${where}`
    }
  }
  if (state.findings !== undefined) {
    if (!Array.isArray(state.findings)) return `tower state findings is not an array${where}`
    for (const finding of state.findings) {
      if (!isPlainObject(finding) || typeof finding.id !== 'string') return `invalid finding entry${where}`
      if (finding.status !== undefined && typeof finding.status !== 'string') {
        return `finding ${finding.id} has unknown status ${finding.status}${where}`
      }
    }
  }
  if (state.reviews !== undefined) {
    if (!Array.isArray(state.reviews)) return `tower state reviews is not an array${where}`
    for (const review of state.reviews) {
      if (!isPlainObject(review) || typeof review.id !== 'string') return `invalid review entry${where}`
      if (review.status !== undefined && typeof review.status !== 'string') {
        return `review ${review.id} has unknown status ${review.status}${where}`
      }
      if (review.mergeVerdict !== undefined && typeof review.mergeVerdict !== 'string') {
        return `review ${review.id} has unknown merge verdict ${review.mergeVerdict}${where}`
      }
    }
  }
  return null
}

/**
 * Pure structural check. Returns the legacy diagnostic, or null when the state
 * satisfies `StateSchema`. `where` is the already-formatted " at <path>" suffix.
 * @param {unknown} state
 * @param {string} [where]
 * @returns {string | null}
 */
export function stateShapeError(state, where = '') {
  if (!isPlainObject(state)) return `tower state is not an object${where}`
  // ADR 0027 additive provenance fields are optional but validated whenever
  // present. Object schemas allow additional properties for forward
  // compatibility, so this check runs before the permissive Value.Check.
  if (Array.isArray(state.missions)) {
    for (const mission of state.missions) {
      if (isPlainObject(mission) && mission.latestAssignment !== undefined && !isValidModelAssignment(mission.latestAssignment)) {
        return `mission ${String(mission.id ?? 'unknown')} has an invalid latestAssignment model provenance record${where}`
      }
    }
  }
  if (Array.isArray(state.roster)) {
    for (const entry of state.roster) {
      if (isPlainObject(entry) && entry.modelAssignment !== undefined && !isValidModelAssignment(entry.modelAssignment)) {
        return `invalid roster entry modelAssignment model provenance${where}`
      }
    }
  }
  const planIssue = planStateError(/** @type {Record<string, any>} */ (state), where)
  if (planIssue) return planIssue
  const forgeIssue = forgeStateError(/** @type {Record<string, any>} */ (state), where)
  if (forgeIssue) return forgeIssue
  if (Value.Check(StateSchema, state)) return null
  const record = /** @type {Record<string, any>} */ (state)
  return firstShapeMessage(record, where) ?? `tower state does not match the state schema${where}`
}
