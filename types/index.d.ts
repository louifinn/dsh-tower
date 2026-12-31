// Public type contract for the Tower bundle. This is a declaration-only file:
// the package remains zero-build and no .js is emitted.
//
// This is the single vocabulary shared by the published API and the pure
// domain modules under domain/, which are machine-checked against it by
// `tsc --noEmit` (checkJs). Keep this file free of value imports so consumers
// can load it without `allowJs`.

// ---------------------------------------------------------------------------
// Generated vocabulary (#115): one declaration per runtime constant family.
// `npm run types:generate` rewrites the marked block from ERROR_CODES,
// MISSION_STATUSES, REVIEW_STATUSES, MERGE_VERDICTS, MISSION_KINDS,
// REVIEW_POLICIES, FINDING_*, ROLES and PAUSE_CAUSES; the generated-types gate
// (`npm run docs:check:generated:types`) fails when the block drifts. Do not
// edit the block by hand.
// generated:vocabulary:start
export type MissionStatus = 'planned' | 'active' | 'completed' | 'blocked' | 'paused' | 'merged' | 'abandoned'
export type MissionKind = 'build' | 'survey' | 'artifact'
export type ReviewStatus =
  | 'clean'
  | 'p1-1items'
  | 'p1-2items'
  | 'p1-3items'
  | 'p1-4items'
  | 'p1-5items'
  | 'p2-1items'
  | 'p2-2items'
  | 'p2-3items'
  | 'p2-4items'
  | 'p2-5items'
export type MergeVerdict = 'merge' | 'fix-then-merge' | 'hold'
export type ReviewPolicy = 'required-clean' | 'none'
export type FindingType = 'bug' | 'improve' | 'vuln' | 'idea'
export type FindingSeverity = 'low' | 'medium' | 'high' | 'critical'
export type FindingStatus = 'open' | 'triaged' | 'fixed' | 'wontfix'
export type Role = 'worker' | 'reviewer'
export type PauseCause = 'user' | 'failure' | 'resource' | 'dependency'
export type ErrorCode =
  | 'invalid-argument'
  | 'repo-invalid'
  | 'not-initialized'
  | 'mission-not-found'
  | 'finding-not-found'
  | 'invalid-transition'
  | 'stale-base'
  | 'base-mismatch'
  | 'state-locked'
  | 'state-corrupt'
  | 'state-version-unsupported'
  | 'state-migration-failed'
  | 'config-invalid'
  | 'config-unknown-key'
  | 'git-failed'
  | 'git-timeout'
  | 'worktree-dirty'
  | 'spawn-unavailable'
  | 'provider-missing'
  | 'provider-cooldown'
  | 'model-alias-unknown'
  | 'model-route-not-allowed'
  | 'model-route-unavailable'
  | 'model-fallback-exhausted'
  | 'model-selection-invalid'
  | 'preset-missing'
  | 'reviewer-prerequisite'
  | 'review-disabled'
  | 'not-authorized'
  | 'unknown-method'
  | 'host-unsupported'
  | 'workspace-busy'
  | 'mode-store-corrupt'
  | 'mode-persist-failed'
  | 'owner-live'
  | 'owner-busy'
  | 'approval-unavailable'
  | 'approval-declined'
  | 'acceptance-human-only'
  | 'worker-limit'
  | 'rate-limited'
  | 'agent-not-resumable'
  | 'takeover-refused'
  | 'reload-unavailable'
  | 'reload-failed'
  | 'tests-failed'
  | 'tests-timeout'
  | 'lease-busy'
  | 'lease-token'
  | 'batch-invalid'
  | 'legacy-invalid'
  | 'state-io-failed'
  | 'cancelled'
  | 'job-active'
  | 'plan-revision-conflict'
  | 'plan-edit-refused'
  | 'plan-review-blocked'
  | 'scheduler-paused'
  | 'forge-unavailable'
  | 'tool-internal'
// generated:vocabulary:end

/**
 * Review policy mode (#M39/#M66): `off` (review intentionally unavailable),
 * `optional` (available, never required; default) or `required` (a clean review
 * bound to the branch tip is a merge blocker). `review.requireReview` was the
 * one-release boolean alias (true -> required, false -> optional); it was
 * removed in 2.8.0 and is rejected as an unknown key, so this is the only
 * review policy shape.
 */
export type ReviewMode = 'off' | 'optional' | 'required'

/** One machine-readable gate/completion blocker: a stable code plus a detail. */
export interface Blocker {
  code: string
  detail: string
  /** Optional structured facts for the same blocker (for example `landed: true`). */
  details?: Record<string, unknown>
}

/**
 * #419: fields a refused first-call merge adds when Git already created the
 * verified `--no-ff` commit but its Tower record could not be written. It is
 * never success (`ok: false`, `stale-base` blocker); `mergeLanded` and the
 * landed commit let a caller distinguish "already merged, only recording needs
 * this exact call" from "not merged" without inspecting Git.
 */
export interface LandedMergeRecovery {
  mergeLanded: true
  mergedCommit: string
  landedCommit: string
  newTip: string
  baseTip?: string
  branchTip?: string
  /** Exact call that reconciles the retained landed merge, e.g. `tower_merge({ missionId: "M1" })`. */
  reconcile: string
  nextAction: string
}

/**
 * #239: why one parent catalog read did not answer inside its bounds.
 * `deadline`/`aborted` are normal outcomes of the bounded reader, never errors.
 */
export type ObservationUnfinishedReason = 'deadline' | 'aborted' | 'unreadable'

/** #239: one parent a partial catalog observation did not cover. */
export interface ObservationUnfinished {
  /** The parent session whose catalog read did not answer. */
  parent: string
  reason: ObservationUnfinishedReason
  /** How long the observation had been running when this parent was given up. */
  elapsedMs: number
}

/**
 * #239: the additive envelope a tool or view returns when its catalog
 * observation did not cover every parent. `deadlineMs` is the whole-run budget.
 */
export interface CatalogObservationSummary {
  unfinished: ObservationUnfinished[]
  elapsedMs: number
  deadlineMs: number
}

/** Snapshot inputs for the merge/preflight review, roster and test gates. */
export interface MergeGateOptions {
  mission: Mission
  roster?: RosterEntry[]
  branch?: string | null
  branchTip?: string | null
  review?: Review | null
  config?: TowerConfig
  activity?: Record<string, string | undefined>
  parentStatus?: Record<string, string | null> | null
  inactiveStates?: Iterable<string>
  rebaseWaived?: boolean
  /** #445: plan-attempt-bound evidence problem text; when present, replaces generic review/tests/acceptance detail. */
  reviewEvidenceProblem?: string | null
  acceptanceBindingProblem?: string | null
  evidenceBindingProblem?: string | null
  /** #445: predicate requiring passing discovery receipts to bind the current worker attempt tuple. */
  evidenceAccepts?: ((entry: TestRun | Record<string, unknown>) => boolean) | null
}

/** #268: the derived execution projection of a mission (never a mission status). */
export type MissionExecution = 'executing' | 'idle'

export interface MissionTask {
  text: string
  /**
   * #268: `in_progress` is a persisted position inside an unfinished task. At
   * most one task per mission may hold it; pausing or abandoning the mission
   * returns it to `open`.
   */
  status: 'open' | 'in_progress' | 'done' | 'dropped'
  note?: string
}

/**
 * The `node_modules` junction a spawn recorded on a worktree when
 * `spawn.nodeModules` is `"link"` (#218). File F103: the record is persisted on
 * `mission.worktree.nodeModulesLink` by app/spawn.js and read by teardown,
 * review checkouts and the doctor's `worktree-links` check.
 */
export interface MissionWorktreeLink {
  /** The baseline checkout's installed `node_modules` the link resolves to. */
  target: string
  /** The `<worktree>/node_modules` link path the spawn created. */
  path: string
  /** When the link was recorded (epoch milliseconds). */
  createdAt: number
}

export interface MissionWorktree {
  path: string
  branch: string
  baseCommit: string
  /** Epoch milliseconds recorded with the checkout; absent on legacy rows. */
  createdAt?: number
  /** Canonical realpath of `path`, recorded by the ownership check. */
  realPath?: string
  /** The recorded dependency link; absent unless spawn.nodeModules is "link". */
  nodeModulesLink?: MissionWorktreeLink
}

export interface CompletionCheck {
  name?: string
  command?: string
  exitCode?: number
  evidence?: string
  /** #206/#252: a recorded testRuns receipt id cited as evidence at the tip. */
  runId?: string
  /** #342: a recorded red-proof receipt id (mission.redProofs) returned by tower_verify {kind:"red"}. */
  redProofId?: string
  [key: string]: unknown
}

export interface CompletionReport {
  report?: string
  /** UTF-8 byte length of `report`; absent on documents written before #89. */
  reportBytes?: number
  by?: string
  at?: number
  checks?: CompletionCheck[]
  /**
   * #343: finding ids the mission declared resolved at tower_complete. They stay
   * open until tower_merge records this mission as merged; that write stamps
   * each still-open one fixed with the merged commit and this mission id.
   */
  resolves?: string[]
}

/**
 * #342: the base side of a red-proof receipt: the named test ran in a clean
 * temporary checkout of the mission base commit and failed at least one named
 * test point (a file-level load/import crash never counts).
 */
export interface RedProofBaseResult {
  exitCode: number
  status?: string
  summary: string
  failed: string[]
}

/**
 * #342: the tip side of a red-proof receipt: the named test ran in the mission
 * worktree and passed with exit code 0.
 */
export interface RedProofTipResult {
  exitCode: number
  passed: boolean
  count?: number
  status?: string
  summary?: string
}

/**
 * #342: one recorded red-proof receipt on mission.redProofs. It is stored only
 * when the base run failed a named test and the tip run passed; admissibility
 * additionally binds missionId, baseCommit (the mission base) and tipCommit
 * (the branch tip it was recorded at) and the recorded source.
 */
export interface RedProofReceipt {
  /** Stable per-mission id (red-N) a completion check cites as redProofId. */
  id: string
  missionId: string
  test: string
  baseCommit: string
  tipCommit: string
  baseResult: RedProofBaseResult
  tipResult: RedProofTipResult
  /** Epoch milliseconds when the receipt was recorded. */
  at: number
  by?: string
  role?: string
  agentId?: string
  [key: string]: unknown
}

/**
 * One recorded test receipt. tower_test discovery receipts (adapters/tests.js)
 * carry the discovery shape; tower_verify receipts (#202, #252) record one
 * whitelisted check and its provenance.
 */
export interface TestRun {
  /** Durable per-mission id (run-N) a completion or review check can cite. */
  id?: string
  missionId?: string
  version?: number
  ok?: boolean
  capability?: string
  status?: string
  kind?: string
  name?: string
  command?: string
  summary?: string
  exitCode?: number | null
  durationMs?: number
  count?: number
  batch?: number
  /** #252: who produced this receipt (the owning worker or assigned reviewer). */
  by?: string
  /** #252: the actor's role; worker or reviewer for tower_verify receipts. */
  role?: string
  /** #252: the actor's roster agent id, when known. */
  agentId?: string
  /** #310: the full lowercase worktree HEAD the receipt ran on. */
  commit?: string
  /** #252: alias of commit; both carry the same worktree HEAD sha. */
  tip?: string
  recordedAt?: number
  treeTip?: string | null
  treeTipAfter?: string | null
  /** #445: frozen plan revision of the attempt that actually ran/examined this receipt. */
  planRevision?: number
  /** #445: SHA-256 digest of that attempt's frozen input snapshot. */
  inputDigest?: string
  /** #445: durable worker attempt this evidence receipt is bound to. */
  attemptId?: string
  [key: string]: unknown
}

/**
 * The conflicted paths and the three stage shas a failed rebase recorded
 * (#311). Stage 1 is absent for an add/add conflict, so `base` is null there
 * instead of a guessed sha.
 */
export interface RebaseConflict {
  paths: string[]
  base: string | null
  ours: string | null
  theirs: string | null
}

/**
 * Record of the last rebase decision on a mission branch. A successful rebase
 * sets `newTip`; a conflict sets `newTip: null` and fills `conflict`, so a later
 * `continue`/`abort` call and the merge gate can tell the two apart (#311).
 */
export interface RebaseRecord {
  at: number
  oldTip: string
  newTip?: string | null
  baseTip?: string
  conflict?: RebaseConflict | null
  /** #311: the replay stopped on a conflict and was finished by hand. */
  conflictResolved?: boolean | null
}

/** Evidence a survey may record when it completes (optional). */
export interface SurveyResult {
  paths?: string[]
  symbols?: string[]
  /** Ordered plan / next steps the read recommends (bounded array of strings). */
  plan?: string[]
  notes?: string
  [key: string]: unknown
}

/**
 * The human acceptance of an artifact mission's committed tip (#159). `by` is
 * always `human` — no tool argument can record an agent acceptance — and the
 * record binds exactly one tip: any new commit or rebase makes it stale at the
 * merge gate (`acceptance-stale`). The listed artifacts are disclosure; the
 * acceptance covers the whole tip.
 */
export interface MissionAcceptance {
  at: number
  by: 'human'
  tip: string
  artifacts: string[]
  note?: string
  /** #445: exact plan revision the accepted tip's worker attempt was admitted from (absent on legacy/manual records). */
  planRevision?: number
  /** #445: SHA-256 digest of that worker attempt's frozen plan-bearing input. */
  inputDigest?: string
  /** #445: durable scheduler worker attempt whose delivered tip was accepted. */
  attemptId?: string
}

/**
 * Fields every mission carries regardless of shape. The per-shape arms below
 * declare which document dimensions a kind owns; the state schema v4 union and
 * `domain/state/semantics.js` enforce the same split at runtime.
 */
/**
 * #343: persisted receipt that a merged mission's declared findings were closed
 * in the same state write as the merged record. Its presence makes the merge
 * closure idempotent, so a later manual reopen is never silently undone.
 */
export interface ResolvedFindingsRecord {
  at: number
  commit: string
  closed: string[]
  alreadyClosed: Array<{ id: string; status: 'fixed' | 'wontfix' }>
  unknown?: string[]
}

/** #251: a widen request is pending until the tower approves or declines it. */
export type WidenRequestStatus = 'pending' | 'approved' | 'declined'
/** #251: only a worker (tower_mission request) or reviewer (tower_review request) records one. */
export type WidenRequestRole = 'worker' | 'reviewer'
/** #251: resolveWiden conflict policy. */
export type WidenResolveMode = 'defer-conflicts' | 'refuse'

/** #251: additive scope shape accepted alongside a full scope list. */
export interface AdditiveScope {
  add?: string[]
  remove?: string[]
}

/** #251: requested scope — full path list means paths to add, or an additive patch. */
export type RequestedWidenScope = string[] | AdditiveScope

/** #251: request payload for tower_mission({request}) and tower_review({request}). */
export interface WidenRequestPayload {
  scope: RequestedWidenScope
  reason: string
  allowMissingScope?: boolean
}

/** #251: the atomic decision input for tower_mission({resolveWiden}). */
export interface ResolveWidenInput {
  requestId: string
  approve: boolean
  mode?: WidenResolveMode
  status?: 'keepStatus'
  dryRun?: boolean
}

/** #251: one conflicting neighbour named in an approval outcome. */
export interface WidenRequestConflict {
  id: string
  status: string
  kind: MissionKind
}

/** #251: the stored/dry-run outcome of a resolved request. */
export interface WidenRequestOutcome {
  decision: 'approved' | 'declined'
  mode?: WidenResolveMode
  scopeChanged?: boolean
  scopeBefore?: string[]
  scopeAfter?: string[]
  added?: string[]
  removed?: string[]
  conflicts?: WidenRequestConflict[]
  deferred?: string[]
  restored?: string[]
  statusBefore?: string
  statusAfter?: string
  statusKept?: boolean
  scopeGenerationBefore?: number
  scopeGenerationAfter?: number
}

/** #251: one bounded widen-request record persisted on a mission. */
export interface WidenRequestRecord {
  id: string
  scope: RequestedWidenScope
  reason: string
  requestedBy: string
  requestedRole: WidenRequestRole
  requestedAt: number
  status: WidenRequestStatus
  allowMissingScope?: boolean
  resolvedAt?: number
  resolvedBy?: string
  outcome?: WidenRequestOutcome
}

/** #251: tower_inspect status queue projection (oldestAgeMs is 0 when empty). */
export interface PendingWidenRequestsSummary {
  count: number
  oldestAgeMs: number
}

// ---------------------------------------------------------------------------
// #266 / ADR 0020 (M327): Tower-owned forge and first-class PR landing.
// Additive optional mission/state fields on schema v5; branch/legacy rows omit
// them. Provider identity strings in state are validated against FORGE_PROVIDERS.
// ---------------------------------------------------------------------------

/** Per-mission landing mode; legacy missions without the field are `branch`. */
export type LandingMode = 'branch' | 'pr'
/** Persisted origin of a PR landing. Branch merges keep their existing shape. */
export type LandingOrigin = 'pr-tower' | 'pr-external'
/** Configured forge provider (`none` = branch-only, forge off by default). */
export type ForgeProvider = 'none' | 'github'
/** Merge methods mapped through the forge port with a head-SHA guard. */
export type ForgeMergeMethod = 'merge' | 'squash' | 'rebase'
/** Closed failure/blocker class vocabulary for PR operations. */
export type ForgeFailureClass = 'unauthenticated' | 'unreachable' | 'stale-head' | 'protected' | 'method-not-allowed'
/** Last observed provider check summary (counts only, never credentials). */
export interface ForgeChecks {
  total: number
  passing: number
  failing: number
  pending: number
  state: 'none' | 'passing' | 'failing' | 'pending' | 'unknown'
}
/** Recorded accepted-vs-provider head mismatch; both SHAs are full 40-hex commits. */
export interface ForgeStaleHead {
  acceptedSha: string
  landedSha: string
  at: number
}
/** Validated PR identity plus last observed provider facts, persisted as `mission.pr`. */
export interface PullRequestRecord {
  provider: string
  repo: string
  number: number
  url: string
  headSha: string
  baseRef: string
  headRef?: string
  state?: 'open' | 'merged' | 'closed'
  draft?: boolean
  mergeable?: boolean | null
  mergeableState?: string | null
  mergeReady?: boolean
  protectedReason?: string | null
  checks?: ForgeChecks
  mergeMethods?: ForgeMergeMethod[]
  mergedCommit?: string | null
  mergedAt?: number | null
  mergedBy?: string | null
  stale?: ForgeStaleHead | null
  observedAt?: number
  createdAt?: number
  updatedAt?: number
  closedAt?: number
}
/** Single write-ahead forge intent (`state.forgeIntent`), reconciled before resubmission. */
export interface ForgeIntentRecord {
  id: string
  op: 'open' | 'merge'
  missionId: string
  provider: string
  repo: string
  remote: string
  headRef: string
  baseRef: string
  localTip: string
  expectedHeadSha?: string
  method?: ForgeMergeMethod
  prNumber?: number
  startedAt: number
}

export interface MissionBase {
  id: string
  title: string
  status: MissionStatus
  scope: string[]
  deps: string[]
  /**
   * Optional because the pure domain helpers tolerate partial/legacy mission
   * snapshots (`mission.tasks ?? []`); a mission loaded through validateState
   * always has an array.
   */
  tasks?: MissionTask[]
  blockers?: string[]
  reviewPolicy?: ReviewPolicy
  reviewExemptionReason?: string | null
  owner?: string | null
  notes?: string[]
  completionReport?: CompletionReport | null
  resolvedFindings?: ResolvedFindingsRecord | null
  testRuns?: TestRun[]
  /** #342: red-proof receipts recorded by tower_verify {kind:"red"}; bounded, oldest dropped first. */
  redProofs?: RedProofReceipt[]
  rebase?: RebaseRecord | null
  scopeGeneration?: number
  ownerGeneration?: number
  /** ADR 0027 (#359): provenance of the latest spawn assignment on this mission; absent on legacy rows. */
  latestAssignment?: ModelAssignment
  pauseCause?: string | null
  /** #251: bounded pending/resolved widen-request history on this mission. */
  widenRequests?: WidenRequestRecord[]
  /** #251: last request sequence allocated on this mission; ids are never reused. */
  widenRequestSeq?: number
  /**
   * #205: tower-only ordering flag for a planned or active mission that owns
   * paths (build or artifact): while true it steps out of the widen overlap
   * check without rewriting its fence. It is a mission field, so it is
   * persisted with the mission; pass `false` to rejoin the ordering.
   */
  deferred?: boolean
  updatedAt?: number
  references?: string[]
  authorizationRef?: string | null
  /**
   * Survey evidence; the completion transition refuses a result on a shape that
   * does not accept one, so the type stays permissive for the shared draft.
   */
  result?: SurveyResult | null
  /** #266: optional landing mode (branch|pr); omitted legacy rows read as branch. */
  landing?: LandingMode
  /** #266: persisted PR landing origin once merged through a PR (`pr-tower` or `pr-external`). */
  landingOrigin?: LandingOrigin | null
  /** #266: validated PR identity and last observed checks/head facts for PR-mode missions. */
  pr?: PullRequestRecord | null
}

/**
 * #264 Phase 1 / ADR 0019: compact task row stored in a checkpoint snapshot.
 * The snapshot keeps at most 40 rows; text is clipped to 160 characters.
 */
export interface MissionCheckpointTask {
  text: string
  status: 'open' | 'in_progress' | 'done' | 'dropped'
}

/**
 * #264 Phase 1 / ADR 0019: one bounded Tower-owned checkpoint. A mission keeps
 * at most 24 entries and 32768 UTF-8 bytes; the oldest entries are pruned first
 * and ids/sequence numbers are never reused. `tip` is a retrievable full 40-hex
 * commit on the mission's own history; `tasks` is the compact `{text, status}`
 * snapshot at capture; `note` is at most 500 characters. Provenance fields name
 * the newest attempt and roster row at capture.
 */
export interface MissionCheckpoint {
  id: string
  /** Monotonic per-mission sequence; never reused or renumbered by pruning. */
  seq: number
  /** Capture time (epoch milliseconds). */
  at: number
  /** Full 40-hex commit sha the checkpoint anchors. */
  tip: string
  tasks: MissionCheckpointTask[]
  note: string
  source: 'explicit' | 'task_done'
  attemptId?: string | null
  rosterName?: string | null
}

/** A build mission owns a private branch/worktree and lands by merging. */
export interface BuildMission extends MissionBase {
  kind: 'build'
  worktree?: MissionWorktree | null
  /** #408: committed timestamp when automatic or explicit cleanup removed/reconciled the recorded worktree; absent while the record still names a live checkout. */
  worktreeRemovedAt?: number
  /** Last safe `git branch -d` refusal/failure retained after worktree removal; cleared when the branch is deleted. */
  branchDeleteError?: string
  /** #264 Phase 1: bounded checkpoints on this mission's branch history. */
  checkpoints?: MissionCheckpoint[]
  /** #264 Phase 1: last allocated checkpoint sequence. */
  checkpointSeq?: number
  mergedCommit?: string | null
  mergedAt?: number | null
  readCommit?: never
  readDirty?: never
  sandbox?: never
  artifacts?: never
  acceptance?: never
}

/** A survey reads one commit in the shared checkout; it never merges. */
export interface SurveyMission extends MissionBase {
  kind: 'survey'
  readCommit: string
  readDirty?: string[]
  result?: SurveyResult | null
  /**
   * #148 W2: the disposable detached sandbox path when `survey.sandbox` is
   * `detached`. It has no branch and is removed on completion/abandon; a
   * cleanup failure keeps the path plus `sandboxCleanupError` so the record and
   * the filesystem do not silently disagree.
   */
  sandbox?: string
  sandboxCleanupError?: string
  sandboxRemovedAt?: number
  worktree?: never
  branch?: never
  baseCommit?: never
  mergedCommit?: never
  mergedAt?: never
  artifacts?: never
  acceptance?: never
  checkpoints?: never
  checkpointSeq?: never
}

/**
 * An artifact mission writes deliverables a code review cannot judge (#159).
 * It owns a branch/worktree like a build, declares its deliverables, and lands
 * on a human acceptance of the whole committed tip instead of a review.
 */
export interface ArtifactMission extends MissionBase {
  kind: 'artifact'
  worktree?: MissionWorktree | null
  /** #408: committed timestamp when automatic or explicit cleanup removed/reconciled the recorded worktree; absent while the record still names a live checkout. */
  worktreeRemovedAt?: number
  /** Last safe `git branch -d` refusal/failure retained after worktree removal; cleared when the branch is deleted. */
  branchDeleteError?: string
  mergedCommit?: string | null
  mergedAt?: number | null
  /** Declared deliverables: concrete paths inside the scope, committed at the tip. */
  artifacts: string[]
  /** The human acceptance record; absent until a human accepts the committed tip. */
  acceptance?: MissionAcceptance | null
  /** #264 Phase 1: bounded checkpoints on this mission's branch history. */
  checkpoints?: MissionCheckpoint[]
  /** #264 Phase 1: last allocated checkpoint sequence. */
  checkpointSeq?: number
  readCommit?: never
  readDirty?: never
  sandbox?: never
}

export type Mission = BuildMission | SurveyMission | ArtifactMission

/**
 * Compact archived-mission entry (`archive/index.json`). It keeps enough of the
 * mission for ordering, dependency lookups and id allocation without loading the
 * full year file, and it is what `tower_status includeArchived` pages from (#73).
 */
export interface ArchiveIndexEntry {
  id: string
  title: string
  status: MissionStatus
  kind?: MissionKind
  scope?: string[]
  deps?: string[]
  owner?: string | null
  branch?: string | null
  mergedCommit?: string | null
  mergedAt?: number | null
  updatedAt?: number | null
  archivedAt: number
  archivedYear: number
}

/** Full archived record (`archive/<year>.json`): mission + linked history. */
export interface ArchivedMissionRecord extends ArchiveIndexEntry {
  mission: Mission
  reviews: Review[]
  findings: Finding[]
}

/**
 * #282: the severity of one structured review finding. p1 blocks the merge by
 * name until a later review closes it; p2 blocks only through the not-clean
 * status; p3 is informational.
 */
export type ReviewFindingSeverity = 'p1' | 'p2' | 'p3'

/** #282: a finding is closed explicitly as fixed, or as wontfix with a note. */
export type ReviewFindingStatus = 'open' | 'fixed' | 'wontfix'

/** One stored structured review finding (#282). `id` is Tower-assigned. */
export interface ReviewFinding {
  /** `F<mission number>-<n>`, assigned once and never reused. */
  id: string
  severity: ReviewFindingSeverity
  file?: string
  line?: number
  /** One sentence saying what must be true for the finding to be closed. */
  requirement: string
  status: ReviewFindingStatus
  /** How it was fixed, or why it will not be (required for `wontfix`). */
  note?: string
  /** Round that opened the finding, added by the tower_inspect projection. */
  openedRound?: number
  /** Round that closed it, or null while open; projection-only (#282). */
  closedRound?: number | null
}

/**
 * One finding as a reviewer submits it (#282). `id`, `severity` and
 * `requirement` are optional because a later round may copy an existing id and
 * only change `status`; the validator inherits the stored row for that id.
 */
export interface ReviewFindingInput {
  id?: string
  severity?: ReviewFindingSeverity
  file?: string
  line?: number
  requirement?: string
  status?: ReviewFindingStatus
  note?: string
}

export interface Review {
  id?: string
  seq?: number
  missionId: string
  branch: string
  round: number
  status: string
  mergeVerdict: MergeVerdict
  reviewedCommit: string
  at: number
  /**
   * Structured findings (#282). A row written before #282 stores its prose here;
   * that legacy text is read as `findingsLegacy` and never backfilled with ids.
   */
  findings?: ReviewFinding[] | string
  checks?: string[]
  decision?: string
  reviewer?: string
  reviewerRole?: string
  breakGlassReason?: string
  /** #445: frozen plan revision of the worker attempt this verdict examined. */
  planRevision?: number
  /** #445: SHA-256 digest of the examined worker attempt's frozen input snapshot. */
  inputDigest?: string
  /** #445: durable worker attempt this verdict is bound to (the output examined). */
  attemptId?: string
  /** #445: durable scheduler reviewer attempt that produced this verdict, when bound. */
  reviewerAttemptId?: string
  /** #445: that reviewer attempt's own frozen input snapshot digest. */
  reviewerInputDigest?: string
}

/**
 * A verdict as a reviewer submits it, before the domain stores a `Review`
 * (#282). Findings are structured: a new finding omits `id` and Tower assigns
 * `F<mission>-<n>`; prose (including the old `"none"`) is refused. Every id
 * still open from an earlier round must be carried and closed, so a clean
 * verdict has no open finding. `status` stays a string because the runtime
 * accepts any positive item count, while the published `ReviewStatus` union
 * documents the 1..5 range.
 */
export interface ReviewVerdictInput {
  status: string
  merge: MergeVerdict
  findings: ReviewFindingInput[]
  decision: string
  checks?: string[]
  notes?: string[]
}

/** Bounded verdict header for a recorded review round (reviewSummary). */
export interface ReviewVerdictWaitSummary {
  id: string | null
  seq: number | null
  round: number
  status: string | null
  mergeVerdict: MergeVerdict | null
  reviewer: string | null
  reviewerRole: string | null
  reviewedCommit: string | null
  at: number | null
}

/**
 * #250: how much of each review row `tower_inspect` status with `missionId`
 * returns. `verdicts` (the tool default) keeps one ReviewVerdictHeader per
 * round, `none` keeps only `reviewCount`, and `full` returns the complete
 * stored review rows as before.
 */
export type ReviewProjection = 'none' | 'verdicts' | 'full'

/**
 * #250: the bounded per-round verdict header a `verdicts` mission detail
 * returns: no notes, findings or decision prose.
 */
export type ReviewVerdictHeader = ReviewVerdictWaitSummary

/**
 * #250: `tower_inspect` status with `missionId`: `detailFields` selects
 * top-level keys of the detail after projection, while `fields` keeps
 * projecting only the `missions` rows. `reviews` is accepted on every view and
 * ignored outside status detail.
 */
export interface InspectMissionDetailProjection {
  fields?: string[]
  detailFields?: string[]
  reviews?: ReviewProjection
}

/**
 * #406/#412: the five effective `worktrees.autoCleanup` booleans after code
 * default < profile < repository layering. `includeAbandoned` defaults false:
 * true (with enabled true) extends A/B/D cleanup to abandoned missions after
 * the existing liveness gate, and D additionally obeys includeReviewCheckouts.
 * A read-only `tower_inspect({view:"cleanup"})` reports these without adding
 * any cleanup runtime or write surface.
 */
export interface CleanupSettings {
  enabled: boolean
  includeAbandoned: boolean
  includeSandboxes: boolean
  includeReviewCheckouts: boolean
  includeLeftovers: boolean
}

/**
 * #406: one state-derived residual inventory group. `count` equals the sum of
 * `byStatus`; every mission status starts at zero. `reviewCheckouts.byStatus`
 * also carries the explicit `unlinked` bucket for roster rows whose mission is
 * not in current state.
 */
export interface CleanupInventoryGroup {
  count: number
  byStatus: Record<string, number>
}

/** #406: residual inventory derived only from committed state, independent of the enabled switch. */
export interface CleanupInventory {
  worktrees: CleanupInventoryGroup
  sandboxes: CleanupInventoryGroup
  reviewCheckouts: CleanupInventoryGroup
}

/**
 * #406: one category-E advisory row. It is factual registration data followed
 * by the stable `unrecorded-worktree` reason only: never a removable or
 * executable candidate decision.
 */
export interface CleanupAdvisoryWorktree {
  name: string
  path: string
  branch: string | null
  head: string | null
  reason: 'unrecorded-worktree'
}

/**
 * #406: category-E Git-registered, state-unrecorded/unreserved worktrees inside
 * the effective worktree root. When Git/worktree-list evidence is unavailable,
 * `available` is false, `count` is null, `items` is empty and `reason` is one
 * of the stable unavailability codes (or null when `available` is true).
 */
export interface CleanupAdvisoryEvidence {
  category: 'E'
  available: boolean
  reason: 'cancelled' | 'git-timeout' | 'git-unavailable' | 'worktree-list-failed' | null
  root: string
  count: number | null
  items: CleanupAdvisoryWorktree[]
}

/** #407/#409/#410/#411/#412: preview action vocabulary for the read-only cleanup plan. `remove` is a proven live A worktree (merged, or opted-in abandoned and clean), C sandbox, D review checkout (merged, or opted-in abandoned with the liveness gate and includeReviewCheckouts) or eligible F leftover shell, `reconcile` a proven vanished B/C record or missing D review checkout (including opt-in abandoned B), `keep` any refusal. Nothing is executed. */
export type CleanupPlanAction = 'remove' | 'reconcile' | 'keep'
/** #407/#409/#410/#411/#412: decision categories in the combined read-only plan: main worktrees (`worktree`, merged A/B or opted-in abandoned A/B), finished-survey sandboxes (`sandbox`, C independent of includeAbandoned), roster review checkouts (`review-checkout`, merged D or opted-in abandoned D) and direct-root empty/link-only leftover shells (`leftover`, F independent). */
export type CleanupPlanCategory = 'worktree' | 'sandbox' | 'review-checkout' | 'leftover'
/**
 * #407/#409/#410/#411/#412: stable machine reasons for the cleanup plan. `eligible` accompanies
 * an otherwise safe `remove`/`reconcile` when the effective switches allow it;
 * `auto-cleanup-disabled` replaces only an otherwise eligible action when
 * effective `enabled` is false, and `category-disabled` only an otherwise
 * eligible C sandbox (`includeSandboxes:false`), D review checkout
 * (`includeReviewCheckouts:false`) or F leftover (`includeLeftovers:false`)
 * action (master off wins). Every other value is a safety rejection or explicit
 * unavailable evidence; safety reasons stay honest even when switches are off.
 * For abandoned A/B/D, `live-owner` (normalized live/quiet/unknown with an
 * authoritative catalog) and `liveness-unavailable` (missing/unreadable catalog)
 * gate every action; an otherwise-eligible abandoned row with
 * `includeAbandoned:false` stays `status-not-merged`, while master
 * `enabled:false` keeps `auto-cleanup-disabled`. `review-checkout-active` keeps
 * an active reviewer's checkout, `active-reservation` keeps a reserved/in-flight-claimed
 * checkout or leftover shell, and `landed-unrecorded` is an advisory, never a
 * reason. F adds `state-referenced` (claimed by a live worktree/sandbox/review
 * record), `registered-worktree` (Git-registered, including advisory-only E
 * orphans), `leftover-file`, `leftover-directory` (nested real content),
 * `leftover-unregistered-link`, `leftover-link-unresolvable`
 * (dangling/unresolvable), `leftover-link-not-directory`,
 * `leftover-link-mismatch` (retargeted/changed identity), `leftover-link-unverifiable`
 * (recorded baseline target evidence unavailable) and `leftover-unknown-entry`.
 */
export type CleanupPlanReason =
  | 'eligible'
  | 'dirty'
  | 'head-moved'
  | 'merge-evidence-missing'
  | 'status-not-merged'
  | 'not-registered'
  | 'path-outside-root'
  | 'ownership-unclear'
  | 'auto-cleanup-disabled'
  | 'category-disabled'
  | 'survey-not-finished'
  | 'live-owner'
  | 'liveness-unavailable'
  | 'review-checkout-active'
  | 'active-reservation'
  | 'state-referenced'
  | 'registered-worktree'
  | 'leftover-file'
  | 'leftover-directory'
  | 'leftover-unregistered-link'
  | 'leftover-link-unresolvable'
  | 'leftover-link-not-directory'
  | 'leftover-link-mismatch'
  | 'leftover-link-unverifiable'
  | 'leftover-unknown-entry'
  | 'root-unavailable'
  | 'directory-unavailable'
  | 'cleanliness-unavailable'
  | 'git-unavailable'
  | 'git-timeout'
  | 'cancelled'
  | 'worktree-list-failed'
/** #407: advisory vocabulary attached to a kept non-merged row when read-only Git evidence proves its work landed. Never executable. */
export type CleanupPlanAdvisory = 'landed-unrecorded'
/**
 * #407/#409/#410/#411/#412: one read-only per-item cleanup decision. `category` distinguishes
 * the main-worktree slice (`worktree`, A live `remove` / B missing
 * `reconcile`), the finished-survey sandbox slice (`sandbox`, C remove of a live
 * registered checkout / reconcile of a proven missing directory), the
 * roster review-checkout slice (`review-checkout`, D remove of a live
 * registered directory / reconcile of a proven missing directory; the runtime's
 * D removal helper also clears a proven-empty residual shell during that
 * registered removal; never requires clean/attached HEAD) and the F direct-root
 * leftover slice (`leftover`, `missionId:null`, remove only a truly empty shell
 * or one holding only Tower-registered target-identity-matching node_modules
 * directory links). Merged A/B/D keep their existing rules and ignore
 * `includeAbandoned`; abandoned A/B/D rows appear with their honest keep
 * reasons (including safety/danger reasons) regardless of the opt-in switch,
 * and become `eligible` only with the explicit opt-in, a proven-gone liveness
 * gate and (for D) `includeReviewCheckouts`. C/F rows are emitted regardless
 * and stay governed by their own categories. `path` is the normalized
 * recorded/direct-child path, or null for a malformed record. `advisories`
 * stays separate from action/reason.
 */
export interface CleanupPlanDecision {
  category: CleanupPlanCategory
  missionId: string | null
  path: string | null
  action: CleanupPlanAction
  reason: CleanupPlanReason
  advisories: CleanupPlanAdvisory[]
}
/** #407/#409/#410/#411/#412: decision aggregates. `total` equals the sum of `byCategory` and the sums of `byAction`/`byReason`; `byAdvisory` counts advisories separately and never contributes to action/reason totals. Abandoned opt-in decisions/counts use the same rows and aggregate vocabulary. */
export interface CleanupPlanAggregates {
  total: number
  byCategory: Record<string, number>
  byAction: Record<CleanupPlanAction, number>
  byReason: Record<CleanupPlanReason, number>
  byAdvisory: Record<CleanupPlanAdvisory, number>
}
/**
 * #407/#409/#410/#411/#412: pure read-only preview plan for recorded live main worktrees,
 * still-recorded finished-survey sandboxes, still-recorded roster review
 * checkouts and direct-root leftover shells. One `decisions` row per applicable
 * mission record in state order, then one D row per roster entry still
 * recording `reviewCheckout` in roster order, then one F row per observed
 * direct-child leftover candidate in observation order (`missionId:null`).
 * Abandoned A/B/D rows are decided by the explicit includeAbandoned opt-in and
 * the existing liveness gate; C and F ignore that opt-in. `readOnly: true` and
 * the absence of any executable flag make clear that no deletion,
 * reconcile/field clear, Git write, state/activity write, lock or timer happens
 * in this read model.
 */
export interface CleanupPlan {
  category: 'cleanup'
  readOnly: true
  decisions: CleanupPlanDecision[]
  aggregates: CleanupPlanAggregates
}

/**
 * #408/#409/#410/#411/#412: activity row vocabulary appended by the automatic cleanup runtime
 * only for real outcomes. `removed` is a physically deleted A worktree (merged
 * or opted-in abandoned), C survey sandbox, D review checkout (merged or
 * opted-in abandoned) or F leftover shell, `reconciled` a proven-missing record
 * compensated without deletion (`worktreeRemovedAt`, `sandboxRemovedAt` or a
 * cleared roster `reviewCheckout`; never F), and `failed` an actual physical
 * attempt that failed or was refused, including partial F link-unlink/rmdir
 * failure: it writes no state success stamp or cleared field. Failures before
 * a destructive attempt, or a state commit that fails after deletion, are not
 * reported as `failed` events. Pure keeps append nothing. Merged and opted-in
 * abandoned A/B/D share the same category/outcome/branch contract; abandoned
 * activity text names the abandoned worktree or mission truthfully.
 * F success/failure never writes mission/roster state and never self-triggers;
 * a partial unlink leaves a shell a later normal trigger can classify again. A
 * retained branch never upgrades a real removal to failed.
 */
export type CleanupActivityOutcome = 'removed' | 'reconciled' | 'failed'
/** #403 category vocabulary; #408 emits `worktree`, #409 adds `sandbox`, #410 adds `review-checkout` and #411 emits `leftover`. */
export type CleanupActivityCategory = 'worktree' | 'sandbox' | 'review-checkout' | 'leftover'
/** Branch annotation outcome on a real success activity row. */
export type CleanupBranchOutcome = 'deleted' | 'retained'
/**
 * #408: optional branch annotation on a removed/reconciled cleanup activity
 * row. A refusal/failure of `git branch -d` retains the branch with the bounded
 * raw error while the top-level outcome stays `removed`/`reconciled`.
 */
export interface CleanupBranchNote {
  name: string
  outcome: CleanupBranchOutcome
  error?: string
}
/**
 * #408/#410: one actual cleanup event projected from the bounded activity tail.
 * `reason` is a stable machine code on failed attempts and is omitted on
 * success; `error` is bounded raw diagnostic text. `at` is the activity row
 * time (null only for a hand-written/legacy row without a numeric timestamp).
 */
export interface CleanupActivityEvent {
  at: number | null
  type: 'cleanup'
  text: string
  category: CleanupActivityCategory
  missionId?: string
  path?: string
  outcome: CleanupActivityOutcome
  reason?: string
  error?: string
  branch?: CleanupBranchNote
}
/**
 * #408/#409/#410: bounded read-only window over actual cleanup activity. `tailLimit`
 * is the maximum rows visible, `inspected` is how many recent activity rows
 * were read (at most `tailLimit + 1`), and `truncated` is true when older rows
 * exist before the window; `null` means the window could not be read. `totals`,
 * `branches` and `byCategory` (zero-initialized for every category and outcome)
 * aggregate only the visible events and are never lifetime counts.
 * `available:false` with `reason:"activity-tail-unavailable"` infers no events.
 */
export interface CleanupActivityWindow {
  available: boolean
  reason: 'activity-tail-unavailable' | null
  tailLimit: number
  inspected: number
  truncated: boolean | null
  events: CleanupActivityEvent[]
  totals: { removed: number, reconciled: number, failed: number }
  branches: { deleted: number, retained: number }
  byCategory: Record<CleanupActivityCategory, { removed: number, reconciled: number, failed: number }>
}

/** #406/#407/#408/#409/#410/#411/#412: read-only `tower_inspect` cleanup view result (never writes state, Git, files or activity). It reports effective settings, state-derived inventory by status (including abandoned records), the preview plan with opted-in abandoned A/B/D decisions/reasons/aggregates and recent actual cleanup events. */
export interface CleanupView {
  view: 'cleanup'
  settings: CleanupSettings
  inventory: CleanupInventory
  advisory: CleanupAdvisoryEvidence
  plan: CleanupPlan
  /** #408/#409/#410/#411/#412: bounded recent actual cleanup activity window with explicit truncation and per-category outcome counts (abandoned worktree/review-checkout events share these categories). */
  activity: CleanupActivityWindow
}

/**
 * #418: per-repository foreground coordination view of the Host cleanup
 * runtime. While `foreground > 0` an interactive tool, facade call or
 * background job is preparing/committing state for this repository, so a
 * debounced round is not started; a fired or queued window becomes one
 * coalesced `deferred` round re-armed after the section settles.
 */
export interface CleanupForegroundState {
  foreground: number
  deferred: boolean
}
export interface Finding {
  id: string
  type: FindingType
  title: string
  seq?: number | null
  severity?: FindingSeverity | null
  status?: FindingStatus | null
  missionId?: string | null
  branch?: string | null
  reportedBy?: string | null
  /** #343: provenance — the reporting actor's name and role (additive, optional). */
  by?: string | null
  reportedByRole?: string | null
  at?: number | null
  updatedAt?: number | null
  closedAt?: number | null
  /** #343: when the finding was marked fixed, and the commit/mission that fixed it. */
  fixedAt?: number | null
  fixCommit?: string | null
  resolvedBy?: string | null
  summary?: string
  details?: string
  suggestedFix?: string
  location?: string
}

/**
 * #265: every classified child ending. `report` is the ordinary ending;
 * `interrupted` is written only by a deliberate tower_interrupt; `unknown`
 * records an observed ending that is not yet classifiable and is never
 * terminal — the next authoritative observation resolves it.
 */
export type DeathCause =
  | 'report'
  | 'crash'
  | 'quota'
  | 'timeout'
  | 'cancelled'
  | 'interrupted'
  | 'provider'
  | 'unknown'

/**
 * #265: one durable record per child attempt. The record is written as
 * `started` before activation and closed exactly once by a terminal
 * `DeathCause`; the matching tower message carries the same attemptId.
 */
export interface AttemptRecord {
  attemptId: string
  missionId: string
  rosterName: string
  agentId?: string | null
  startedAt: number
  endedAt?: number | null
  state: 'started' | 'ended'
  cause?: DeathCause | null
  code?: string | null
  signal?: string | null
  message?: string | null
  lastEvent?: string | null
  checkpointId?: string | null
  /** #265: when the record closed; the same value as `endedAt`. */
  at?: number | null
  /** #265: whether spawning a replacement can resume the work. */
  resumable?: boolean | null
  /** #265: the concrete recommended next step (what the notification says). */
  remedy?: string | null
  /** #265: durable pointer to output the child left behind, when any. */
  partialOutputRef?: string | null
  /**
   * #264 Phase 1: caller-supplied `tower_spawn.attemptId` idempotency token.
   * Distinct from Tower's generated `attemptId`; one token owns at most one
   * attempt across all missions/roster names.
   */
  requestId?: string | null
  /** #264 Phase 1: environment branch taken by this attempt: fresh, reused, or recreated. */
  environment?: AttemptEnvironment | null
  /** #264 Phase 1: context label requested (`fresh`, `tower`, or `worker:<roster-name>`). */
  context?: string | null
  /**
   * #264 Phase 2: source of the bounded context summary (`tower` when the
   * attempt was started with `context:"tower"` and a caller-authored summary).
   */
  summarySource?: TowerSummarySource | null
  /**
   * #264 Phase 2: length in Unicode characters of the bounded Tower-authored
   * summary (1-8000). Only source and length are recorded; the summary body is
   * never persisted on the attempt.
   */
  summaryChars?: number | null
  /** #264 Phase 1: prior attempt this attempt resumed/recovered from. */
  resumeOf?: string | null
  /** #264 Phase 1: terminal cause recorded on the prior attempt when recovered. */
  priorCause?: DeathCause | null
  /** #264 Phase 1: prior attempt's resumability classification when recovered. */
  priorResumable?: boolean | null
  /** #264 Phase 1: full commit sha the attempt started from (spawn/checkpoint tip). */
  startTip?: string | null
  /**
   * #264 Phase 1: newest verified committed tip observed for this attempt (a
   * checkpoint captured during it or the mission branch tip at stop). The
   * recreate rule treats `lastTip ?? startTip` as the recorded attempt tip.
   */
  lastTip?: string | null
  /** #445: durable plan attempt id linked to this operational attempt, when it serves a scheduler launch. */
  planAttemptId?: string | null
  /**
   * #451 F370-5: durable Host activation-request intent. A finite non-negative
   * timestamp recorded on the open operational attempt row in one durable state
   * write BEFORE any Host `startActivation` call (routing or direct branch).
   * Absent/null means no activation was requested; once present the never-launched
   * proof fails closed even if refusal rollback deleted the roster reservation,
   * because a child may have been started. Never pruned while still `started`; an identity-less marked open row is also skipped by the observation reaper and stays blocked/attention, never auto-retried.
   */
  activationRequestedAt?: number | null
}

/** #264 Phase 1: which environment branch an attempt took. */
export type AttemptEnvironment = 'fresh' | 'reused' | 'recreated'

/**
 * #264 Phase 2: where a bounded, caller-authored spawn summary came from. The
 * only value is `tower`: the Tower wrote the summary into `tower_spawn`
 * `instructions` for a NEW worker; no session transcript is forked or copied.
 */
export type TowerSummarySource = 'tower'

/**
 * #264 Phase 1 / F304-1: one durable consumed caller-token row in
 * `TowerState.attemptTokens`. The ordinary attempt ledger is capped at 500
 * records, so this index is intentionally never pruned: once a token is spent
 * it stays refused as `duplicate-attempt-token` even after the full owning
 * `AttemptRecord` leaves `state.attempts`. `agentId`/`state` are refreshed as
 * the attempt progresses; `environment`/`context` are the creation snapshot.
 */
export interface AttemptTokenRecord {
  /** The consumed `tower_spawn.attemptId` token. */
  requestId: string
  /** Internal `attempt-…` id of the owning attempt (may no longer be in attempts). */
  attemptId: string
  missionId: string
  rosterName: string
  environment?: AttemptEnvironment | null
  context?: string | null
  /** #264 Phase 2: bounded-summary source (`tower` for a `context:"tower"` start). */
  summarySource?: TowerSummarySource | null
  /** #264 Phase 2: character length of the bounded Tower-authored summary (1-8000). */
  summaryChars?: number | null
  agentId?: string | null
  state?: 'started' | 'ended' | null
}

/** #295: how a turn started. */
export type TurnReason = 'spawn' | 'wake'

/** #295: how a turn ended. `cancelled` is a cancellation before/at activation. */
export type TurnOutcome = 'completed' | 'interrupted' | 'died' | 'cancelled'

/**
 * #295: one durable record per turn. Activation and every accepted wake open a
 * turn; completion, death, interrupt and cancellation close it in the same
 * state write as the roster/attempt ending. `closedAt`/`outcome` stay null while
 * the turn is open; `tip`, `rosterName` and `promptedBy` are best effort.
 */
export interface TurnRecord {
  id: string
  missionId: string
  agentId: string
  rosterName?: string | null
  reason: TurnReason
  openedAt: number
  closedAt?: number | null
  outcome?: TurnOutcome | null
  tip?: string | null
  promptedBy?: string | null
  /** #445: durable plan attempt this turn belongs to, when linked by a scheduler launch. */
  planAttemptId?: string
}

/**
 * #365: read-time inference health on a roster view row. `retrying` means the
 * live Host agent is running and its current-step `llmRetry` projection records
 * at least one provider retry (not proof of backoff or sleep); `working` is a
 * running agent with no recorded retry in the current step; `idle` is a live
 * idle agent; `unknown` means the bounded Host probe could not establish it
 * (`healthReason` names why) and is never guessed from worktree silence.
 */
export type ModelHealth = 'working' | 'retrying' | 'idle' | 'unknown'

/** ADR 0027 (#359): how the final attempted/started pool alias was chosen. */
export type ModelAssignmentSource = 'default' | 'override' | 'fallback'

/** One bounded direct candidate attempt (at most four per spawn, including the primary). */
export interface ModelAssignmentAttempt {
  alias: string
  /** Actual provider for an explicit route; best-effort parent provider for inherit, else null. */
  provider: string | null
  /** Actual model for an explicit route; best-effort parent model for inherit, else null. */
  model: string | null
  outcome: 'started' | 'failed'
  /** Stable failure code, required on a failed attempt (Host code or Tower routing code). */
  code?: string
  /** Bounded, secret-sanitized failure text; never credentials or request bodies. */
  error?: string
  at?: number
}

/**
 * Actual model provenance recorded with a spawn (ADR 0027). Persisted
 * additively as the optional roster `modelAssignment` and mission
 * `latestAssignment`; legacy rows without it stay valid and their inspection
 * projection is `{ known: false, status: 'unknown' }`.
 */
export interface ModelAssignment {
  requestedAlias: string
  source: ModelAssignmentSource
  alias: string
  provider: string | null
  model: string | null
  reasoningEffort?: string
  maxTokens?: number
  inherited: boolean
  attempts: ModelAssignmentAttempt[]
  outcome: 'started' | 'failed'
  at: number
}

/** Inspection view of persisted model provenance; unknown for old/missing rows. */
export type ModelAssignmentView = { known: false; status: 'unknown' } | ({ known: true; status: 'recorded' } & ModelAssignment)

export interface RosterEntry {
  name: string
  role: Role
  state: string
  /** Reserved rows may exist before an agent id is known. */
  agentId?: string | null
  missionId?: string | null
  parentSessionId?: string | null
  /**
   * #274: canonical Git common dir the parent repository expected this spawned
   * worker/reviewer to resolve to. Additive optional state-v5 row field; legacy
   * rows without it remain valid and are checked against state.commonDir.
   */
  expectedCommonDir?: string
  /** ADR 0027 (#359): actual model provenance for this spawn; absent on legacy rows (read as unknown). */
  modelAssignment?: ModelAssignment | ModelAssignmentView
  spawnTip?: string | null
  /** The commit a reviewer's verdict is stamped with (#149 W3). */
  reviewCommit?: string | null
  /** The disposable detached checkout the reviewer reads, when recorded. */
  reviewCheckout?: string | null
  stale?: boolean
  /** #287: present on roster/status view rows, never persisted on the state row. */
  liveness?: LivenessSummary
  /** #445: durable plan attempt id linked to this scheduler-launched roster row. */
  planAttemptId?: string
  /**
   * #309: progress facts recorded per activation from the mission worktree —
   * never from a session transcript. `lastEventAt` starts at `spawnedAt` and
   * advances only on observed work; `lastWriteAt` is null until the child
   * writes something and is monotonic afterwards. `edits` counts working-tree
   * entries with changes and `commits` counts commits after the activation's
   * own start (`spawnTip`).
   */
  spawnedAt?: number
  lastEventAt?: number
  lastWriteAt?: number | null
  edits?: number
  commits?: number
  /** Set when the last sample failed; the facts are then unknown, never zero. */
  progressUnknown?: string
  /**
   * #309: the tip this activation counts commits from. Pinned by the first
   * successful sample; `null` after a wake, so the next sample re-pins it at
   * the real `HEAD` instead of inheriting the previous activation's commits.
   */
  progressBase?: string | null
  /** #309: present on the persisted row while the recorder's verdict is stalled. */
  stalled?: boolean
  stalledAt?: number
  /** #309: present on roster view rows only — the read-time verdict detail. */
  stalledReason?: string
  progress?: RosterProgressSummary
  /**
   * #365: read-time inference health from the live Host agent and its opaque
   * `llmRetry` session projection. Present on `tower_inspect` roster rows and
   * the non-compact single-agent roster reply only — never persisted and never
   * derived from worktree silence or elapsed time.
   */
  health?: ModelHealth
  /**
   * #365: highest recorded `retry` across the readable `llmRetry` entries
   * (`0` when readable and empty; `0` on an idle row unless a residual value is
   * reported). Absent when `health` is `unknown`.
   */
  modelRetries?: number
  /** #365: bounded stable token explaining `health:"unknown"`; never raw Host error text. */
  healthReason?: string
  /** #264 Phase 1: environment branch of the latest spawn/resume (fresh, reused, recreated). */
  environment?: AttemptEnvironment
  /** #264 Phase 1: context label of the latest spawn/resume (`fresh`, `tower`, or `worker:<name>`). */
  context?: string
  /** #264 Phase 2: bounded-summary source of the latest spawn (`tower` for `context:"tower"`). */
  summarySource?: TowerSummarySource
  /** #264 Phase 2: character length of the bounded Tower-authored summary (1-8000). */
  summaryChars?: number
  /** #264 Phase 1: checkpoint id the latest recreated/reused attempt started from, if any. */
  checkpointId?: string | null
  /** #264 Phase 1: prior attempt id this row's latest reuse/recreate continued. */
  resumeOf?: string | null
  /** #264 Phase 1: internal id (`attempt-…`) of the latest attempt recorded on this row. */
  lastAttemptId?: string
  /** #264 Phase 1: outcome facts of the prior activation, preserved across retirement/reuse. */
  previousOutcome?: string | null
  previousState?: string
  previousOutcomeAt?: number | null
  previousFailureReason?: string
  previousAttemptId?: string | null
  previousResumable?: boolean | null
  priorCause?: string | null
  /** #264 Phase 1: transient pre-delivery claim written while sendMessage is in flight. */
  resumeClaim?: { attemptId: string, at: number }
  [key: string]: unknown
}

/**
 * #309: the numbers behind a stall verdict, as the roster view renders them.
 * `lastWrite`/`lastEvent` are the human ages (`never`, `41 min ago`).
 */
export interface RosterProgressSummary {
  edits: number | null
  commits: number | null
  lastWriteAt: number | null
  lastEventAt: number | null
  lastWrite: string
  lastEvent: string
  sinceMs: number | null
  summary: string
}

/**
 * #287: the four-way liveness verdict. `quiet` is a first-class state: a child
 * that is working but not observable must not read as dead.
 */
export type LivenessVerdict = 'live' | 'quiet' | 'gone' | 'unknown'

/** #287: what the catalog read actually established for a row's parent. */
export type LivenessCatalog = 'present' | 'absent' | 'unreadable' | 'unknown'

/**
 * #287: one small object attached to each roster/status row. The reason is the
 * evidence behind the verdict, and the two ages let a reader judge staleness
 * without re-reading the catalog.
 */
export interface LivenessSummary {
  catalog: LivenessCatalog
  verdict: LivenessVerdict
  reason: string
  /** ms since the catalog last observed this agent; null when never observed. */
  lastObservedAgoMs: number | null
  /** ms since the roster row last wrote any timestamp; null in a fresh row. */
  lastHeardAgoMs: number | null
  /** The open attempt that keeps a quiet row quiet; null when none is open. */
  attemptId: string | null
}

/** #259 (ADR 0013): durable job kinds and statuses. `running` is the one active status; the other four are terminal. */
export type JobKind = 'merge' | 'verify' | 'test' | 'complete'
export type JobStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'

/** The host process and plugin-instance identity recorded on a running job row. */
export interface JobHostIdentity {
  pid: number
  boot: string
}

/** Bounded completed-job summary; the evidence stays in the merge record or mission.testRuns. */
export interface JobResultSummary {
  ok: boolean
  summary: string
  runIds?: string[]
  data?: unknown
}

/** Bounded failed/cancelled-job outcome carrying the underlying catalogued code. */
export interface JobErrorSummary {
  code: string
  message: string
  details?: unknown
}

/** One durable job row in the optional root ledger (state schema stays version 5). */
export interface JobRecord {
  id: string
  kind: JobKind
  status: JobStatus
  missionId: string
  agentId: string
  agentName: string
  inputDigest: string
  requestedAt: number
  startedAt: number
  settledAt: number | null
  host: JobHostIdentity
  result: JobResultSummary | null
  error: JobErrorSummary | null
  noticeId: string | null
  notifiedAt: number | null
  /** Attempt rows (one for the single-flight jobs); absent on legacy rows, derived by job.get. */
  attempts?: JobAttemptRecord[]
}

/** One bounded attempt row inside a durable job record. */
export interface JobAttemptRecord {
  attempt: number
  status: JobStatus
  startedAt: number
  settledAt: number | null
  host: JobHostIdentity
}

/** Bounded summary returned by the job.list service (never result.data/error.details). */
export interface JobSummary {
  id: string
  kind: JobKind
  status: JobStatus
  missionId: string
  agentId: string
  agentName: string
  requestedAt: number
  startedAt: number
  settledAt: number | null
  noticeId: string | null
  notifiedAt: number | null
  outcome: string
}

/** Closed automatic event catalog (ADR 0025, #357). */
export type AutomaticEventType =
  | 'job.settled'
  | 'subagent.settled'
  | 'review.verdict'
  | 'mission.completed'
  | 'mission.merged'
  | 'mission.blocked'
  | 'mission.abandoned'
  | 'agent.inactive'
  | 'agent.died'
  | 'human.answer'
  | 'plan.review.verdict'
  | 'scheduler.attention'
  | 'tower.mission.pr-opened'
  | 'tower.mission.pr-merged'
  | 'tower.mission.pr-stale'
  | 'tower.mission.pr-closed'

/**
 * Recorded outcome of one best-effort wake attempt for an automatic event.
 * #449/R487 F368-1: a wake refused by durable plan-attempt authority is
 * reported by `flushAutomaticEventWakes` as `{ attempted: false, delivery:
 * 'skipped', reason: 'plan-attempt-fenced', attemptId?, missionId?, role?,
 * stopStatus?, confirmedStop? }` (or `plan-authority-unavailable` when the
 * ledger cannot be read) without calling Host followup/steer; like every
 * never-attempted skip it writes no durable wake marker and no job notifiedAt.
 */
export interface AutomaticEventWake {
  attempted: boolean
  delivery: 'followup' | 'steer' | 'skipped'
  at: number
  reason?: string
}

/** One durable automatic event row paired with its inbox notice (optional state v5 ledger). */
export interface AutomaticEventRecord {
  id: string
  seq: number
  type: AutomaticEventType
  key: string
  at: number
  recipient: string
  recipientAgentId: string | null
  noticeId: string
  wake: AutomaticEventWake | null
  [key: string]: unknown
}

/**
 * The accepted-job branch of tower_merge/tower_verify/tower_test/tower_complete
 * with `async:true` (#259/#260); deliberately has no `ok` flag. The outcome is
 * delivered later as one tower-jobs inbox notice; every terminal settlement
 * status (completed/failed/cancelled/unknown) also makes one best-effort wake
 * of the captured live owner (ADR 0025, extending #262). Verify/test/complete
 * jobs are cancelled with the submitting turn,
 * while a merge job survives it.
 */
export interface JobAccepted {
  accepted: true
  job: {
    id: string
    kind: JobKind
    status: JobStatus
    missionId: string
    requestedAt: number
  }
  deduplicated?: true
  nextAction: string
}

/**
 * #275: structured metadata of the one-shot human authorization that allowed
 * `tower_init` to run `git init` plus one empty initial commit at the canonical
 * session cwd. Collected only by the Host through the userQuestions service and
 * recorded only on a successful tower_init (additive optional on state v5).
 */
export interface InitAuthorization {
  /** Epoch milliseconds when the human approval was received. */
  at: number
  method: 'userQuestions'
  channel: 'userQuestions'
  /** Canonical absolute session cwd that was initialized. */
  cwd: string
  gitInit: true
  answer: 'initialize'
  sessionId: string
  actorId: string
  /** The empty initial commit created by the authorized bootstrap. */
  headCommit: string
}

/**
 * Public state contract. This stays hand-written rather than derived from
 * `Static<typeof StateSchema>` because the validator schema is deliberately
 * tolerant of legacy rows (`additionalProperties`, optional collections) and
 * checks status vocabularies/worktree records semantically after the shape
 * pass. `tests/type-contracts.ts` pins the schema/public-type overlap.
 */
/**
 * One node of the persisted plan DAG (#263, ADR 0018). Additive on schema v5.
 */
export interface PlanGraphNode {
  id: string
  title: string
  kind: MissionKind
  status: MissionStatus
  deps: string[]
  priority: number
  deferred: boolean
  paused: boolean
  addedBy: 'plan' | 'edit'
}

/** One dependency edge of the persisted plan DAG (`from` must finish before `to`). */
export interface PlanGraphEdge {
  from: string
  to: string
}

/** Resolved model route of the live reviewer child (ADR 0021, R424 F326-7). */
export interface PlanReviewerRoute {
  provider: string
  model: string
  reasoningEffort?: string
}

/** One durable plan auto-review round or human override (#267, ADR 0021). */
export interface PlanReviewRecord {
  id: string
  revision: number
  round: number
  reviewer: string
  reviewerAgentId?: string
  preset?: string
  model: string | null
  modelAlias?: string
  reviewerRoute?: PlanReviewerRoute
  verdict: 'pass' | 'needs-human'
  findings: Array<Record<string, unknown>>
  suggestions: string[]
  risks: string[]
  questions: string[]
  at: number
  digest?: string
  error?: { code: string; message: string }
  human?: { decision: 'pass' | 'revise' | 'reject'; opinion: string; by: string; at: number; authorizationRef?: string }
}

/**
 * #444 / ADR 0031: one canonical plan-bearing task inside a retained revision
 * snapshot. Runtime task status is part of the execution input (`[status] text`
 * in briefings); compatibility-only task notes are never copied.
 */
export interface PlanRevisionTask {
  text: string
  status: MissionTask['status']
}

/**
 * #444: one canonical plan node in an authoritative revision snapshot. Only
 * plan-bearing fields and the scheduler-plan metadata `priority`/`deferred` are
 * present (optional fields appear only when the plan carries them). Status,
 * ownership, notes, reviews, evidence, test runs, worktrees, acceptance and
 * runtime/attempt records never enter a revision snapshot.
 */
export interface PlanRevisionNode {
  id: string
  title: string
  kind: MissionKind
  scope: string[]
  tasks: PlanRevisionTask[]
  context: string
  references: string[]
  reviewPolicy: ReviewPolicy
  reviewExemptionReason: string
  artifacts?: string[]
  deps: string[]
  landing?: LandingMode
  readCommit?: string
  readDirty?: string[]
  deferred: boolean
  priority: number
}

/** #444: complete canonical plan content retained with each revision. */
export interface PlanRevisionSnapshot {
  nodes: PlanRevisionNode[]
  edges: PlanGraphEdge[]
}

/** #444: complete normalized accepted operation recorded in the revision ledger. */
export type PlanRevisionOperation =
  | { op: 'plan'; missions: PlanRevisionNode[] }
  | { op: 'add'; missionId: string; mission: PlanRevisionNode }
  | { op: 'remove'; missionId: string }
  | { op: 'rewire'; missionId: string; deps: string[] }
  | { op: 'retitle'; missionId: string; title: string }
  | { op: 'retask'; missionId: string; fields: Array<'tasks' | 'context' | 'scope'>; tasks?: PlanRevisionTask[]; context?: string; scope?: string[] }
  | { op: 'pause'; missionId: string; cause: PauseCause; schedulingOnly: boolean }
  | { op: 'resume'; missionId: string; schedulingOnly: boolean; holdReleased: boolean }
  | { op: 'defer'; missionId: string; deferred: boolean }
  | { op: 'annotate'; missionId: string; note: string }

/**
 * #444: one immutable authoritative plan-cycle revision record in
 * `PlanStateRecord.revisionLog[]`. `reason` is the bounded, newline-normalized
 * operator note only when supplied; `digest` is SHA-256 hex over the canonical
 * JSON of `snapshot` (NFC strings, LF newlines, sorted keys, absent-vs-null
 * distinct). Records are append-only and never trimmed by display caps.
 */
export interface PlanRevisionRecord {
  revision: number
  previousRevision: number
  operations: PlanRevisionOperation[]
  actor: string
  role: string
  at: number
  reason?: string
  digest: string
  snapshot: PlanRevisionSnapshot
}

/** #444: bounded operation summary shown in revision list metadata (never full mission bodies or operator narratives). */
export interface PlanRevisionOperationSummary {
  op: PlanRevisionOperation['op']
  missionId?: string
  missionCount?: number
}

/**
 * #444: authorized metadata for one retained revision. The bounded list
 * projection (`mission.planDag.planRevisions.entries[]`) carries operation
 * summaries plus actor/role/reason for tower operators only; other roles see
 * no actor/role/reason. `mission.planDag.planReplay.metadata` for tower
 * carries the complete normalized operations.
 */
export interface PlanRevisionMetadata {
  revision: number
  previousRevision: number
  at: number
  digest: string
  actor?: string
  role?: string
  reason?: string
  operations: Array<PlanRevisionOperation | PlanRevisionOperationSummary>
}

/**
 * #444: bounded authoritative revision metadata page returned as
 * `mission.planDag.planRevisions`. `total` is the complete retained count and
 * `truncated`/`nextOffset` expose that more authoritative entries exist;
 * paging never trims the ledger. `complete` is false for legacy states whose
 * earlier revisions were never recorded (`unretainedEarlierRevisions`).
 */
export interface PlanRevisionPage {
  total: number
  offset: number
  limit: number
  entries: PlanRevisionMetadata[]
  truncated: boolean
  nextOffset: number | null
  complete: boolean
  currentRevision: number
  firstRetainedRevision: number | null
  lastRetainedRevision: number | null
  unretainedEarlierRevisions: number
}

/** #444: result of `mission.planDag({ revision })` — replay a retained revision or report it was never recorded. */
export type PlanRevisionReplay =
  | {
      available: true
      revision: number
      previousRevision: number
      digest: string
      at: number
      snapshot: PlanRevisionSnapshot
      /** Present for tower operators only; carries full normalized operations. */
      metadata?: PlanRevisionMetadata
    }
  | { available: false; revision: number; reason: 'not-retained' }

/** #445/#446/#447: execution role of a durable plan attempt. Survey nodes run as `worker` with `missionKind: "survey"`. */
export type PlanAttemptRole = 'worker' | 'reviewer'

/**
 * #446/#447: durable attempt owner class. Scheduler claims begin scheduler-owned
 * and manual operators register or take over manual ownership. Authorised
 * `agent.takeover` on a live scheduler-owned plan attempt transfers the same
 * attempt in place to `manual`; non-plan legacy takeover still performs worker
 * replacement instead.
 */
export type PlanAttemptOwner = 'scheduler' | 'manual'

/**
 * #445/#448/#449: lifecycle authority state of an attempt. `active` may commit
 * its first terminal outcome; `fenced` is permanent authority revocation
 * committed by an explicit stop BEFORE any Host cancellation call (never
 * terminal, never writable again, never unfenced by a Host error/timeout/
 * callback/restart). A fenced attempt may append confirmed-stop evidence but
 * stays `fenced` forever; only confirmed stop makes replacement eligible.
 * `terminal` is the immutable accepted outcome and can never be fenced or
 * confirmed-stopped.
 */
export type PlanAttemptState = 'active' | 'fenced' | 'terminal'

/** #445: terminal outcome vocabulary. Active attempts carry the explicit `unknown`. */
export type PlanAttemptOutcome = 'unknown' | 'completed' | 'failed' | 'interrupted' | 'cancelled'

/** #445: recorded dispatch/runtime request outcome; missing facts stay explicit `unknown`. */
export type PlanAttemptDispatchOutcome = 'unknown' | 'accepted' | 'failed'

/** #445: runtime references linked to a scheduler attempt (missing identifiers are explicit `"unknown"` strings). */
export interface PlanAttemptRuntimeRefs {
  operationalAttemptId: string
  rosterName: string
  agentId: string
  sessionId: string
  turnId: string
  requestToken: string
}

/**
 * #445/#446: initial acquisition of an attempt. The scheduler records its
 * system actor/role; a manual spawn, eligible wake, warm resume or unstarted
 * takeover records the authorised operator actor/role, call reference and
 * optional bounded reason. Append-only: never rewritten by later actions.
 */
export interface PlanAttemptAcquireAction {
  action: 'acquire'
  owner: PlanAttemptOwner
  actor: string
  role: string
  at: number
  ref?: string
  reason?: string
}

/**
 * #447: explicit ownership transfer of the SAME live attempt in place (no
 * stop, fence, cancel, restart, new attempt id or new worker). Records the
 * authorised operator actor/role, time, required call/session reference, the
 * optional bounded reason and previousOwner -> owner (scheduler -> manual).
 * Appended to `ownershipHistory`; earlier actions and frozen input stay
 * byte-identical. Gates (review, acceptance, scope, merge) are unchanged.
 */
export interface PlanAttemptTransferAction {
  action: 'transfer'
  owner: PlanAttemptOwner
  previousOwner: PlanAttemptOwner
  actor: string
  role: string
  at: number
  ref: string
  reason?: string
}

/**
 * #448: automatic release of manual ownership in the SAME state transaction
 * that accepts a normal completion. The system records previousOwner `manual`
 * -> owner `scheduler`; the attempt stays terminal/completed and the node
 * returns to ordinary scheduler gates (review, acceptance, merge) with no
 * lighter path. Failed/interrupted manual attempts never carry this action;
 * explicit failure choices belong to #450.
 */
export interface PlanAttemptReleaseAction {
  action: 'release'
  owner: 'scheduler'
  previousOwner: 'manual'
  actor: 'scheduler'
  role: 'scheduler'
  at: number
  ref: string
  reason?: string
}

/** #450: explicit operator failure-choice/release action vocabulary (durable hyphenated form). */
export type PlanAttemptOwnershipChoice = 'return-for-retry' | 'release-without-retry' | 'release-ownership'

/**
 * #450: append-only audited operator choice on a held manual attempt. Valid only
 * on a terminal failed/interrupted/cancelled attempt that started execution, or
 * on a fenced attempt with confirmed-stop evidence, and at most once per
 * attempt. `previousOwner: "manual"` -> `owner: "scheduler"` releases manual
 * ownership; `previousState`/`state` record the unchanged attempt state, and
 * `previousMissionStatus`/`missionStatus` record the node lifecycle result
 * (return-for-retry returns an active node to planned unless paused/blocked;
 * release-without-retry parks an active/planned node as paused;
 * release-ownership changes only the owner and leaves node lifecycle/gates
 * untouched). `actor`/`role` are the authorised tower operator, `at` is the
 * choice time, `ref` the bounded call/session reference and `reason` the
 * required non-empty bounded operator reason. No launch, completion, retry or
 * gate waiver is performed by the action.
 */
export interface PlanAttemptOwnershipChoiceAction {
  action: PlanAttemptOwnershipChoice
  owner: 'scheduler'
  previousOwner: 'manual'
  actor: string
  role: string
  at: number
  ref: string
  reason: string
  previousState: 'fenced' | 'terminal'
  state: 'fenced' | 'terminal'
  previousMissionStatus: MissionStatus
  missionStatus: MissionStatus
}

/**
 * #451 F370-1: append-only audited tower-operator recovery action on a proven
 * never-launched scheduler claim (`agent.cancelUnlaunchedAttempt`). It is valid
 * only as the last ownership action of a terminal `cancelled` attempt whose
 * prior state was active and scheduler-owned: ownership stays `scheduler`
 * (previousOwner and owner both `scheduler`), the node lifecycle is unchanged,
 * `actor`/`role` are the authorised tower operator, `ref`/`reason` are required
 * bounded call reference/operator reason and `proof` names the durable write
 * order evidence (`no-operational-attempt` or
 * `operational-attempt-without-reservation`). It never appears on manual-owned
 * or fenced history and the action itself launches nothing. For the
 * `operational-attempt-without-reservation` proof the action also persists the
 * normalized `operationalSettlement` of the linked operational row it settled
 * in the same transaction (F370-6), so identical duplicate replays remain
 * identical even after that ended row is pruned from the bounded ledger.
 */
export interface PlanAttemptCancelUnlaunchedAction {
  action: 'cancel-unlaunched'
  owner: 'scheduler'
  previousOwner: 'scheduler'
  actor: string
  role: string
  at: number
  ref: string
  reason: string
  proof: PlanAttemptUnlaunchedProof
  /** Present exactly when `proof` is `operational-attempt-without-reservation`; absent for the claim-only proof. */
  operationalSettlement?: PlanAttemptUnlaunchedOperationalSettlement
}

/**
 * #451 F370-1/F370-5: durable proof that no Host launch was ever requested for
 * a scheduler claim. `no-operational-attempt` is the claim-only window before
 * `beginAttempt`; `operational-attempt-without-reservation` is the real
 * `beginAttempt` window: the linked operational row is still `started` with
 * `endedAt:null`, no child agent id, no cause/code failure marker, NO durable
 * activation-request intent (`activationRequestedAt` absent or null) and no
 * roster reservation exists for its id or dispatch name (the link's
 * `dispatchOutcome:"accepted"` and runtime operational/roster refs are expected).
 * The intent marker is persisted before every Host `startActivation` and
 * survives roster rollback; absence of a reservation alone is never proof.
 */
export type PlanAttemptUnlaunchedProof = 'no-operational-attempt' | 'operational-attempt-without-reservation'

/**
 * #451 F370-1 R492/F370-6 R495: linked still-started operational attempt row
 * settled atomically in the same state transaction as a proven-never-launched
 * cancellation (the `beginAttempt` before `reserveRoster` window). The row is
 * truthfully closed as ended/cancelled with code `never-launched`; no Host stop
 * or `agent-died` notification is fabricated, and later reapers skip it. The
 * same normalized facts are persisted on the recorded `cancel-unlaunched`
 * ownership action and returned as `operationalSettlement` on the first receipt
 * and every identical duplicate replay, even after the ended operational row is
 * pruned from `state.attempts`. `operationalSettlement` is `null` only for the
 * claim-only window (no row existed).
 */
export interface PlanAttemptUnlaunchedOperationalSettlement {
  attemptId: string
  state: 'ended'
  cause: 'cancelled'
  code: 'never-launched'
  endedAt: number
}

/**
 * #445/#446/#447/#448/#450/#451: one ordered ownership action. The durable history is
 * append-only; the first action is always `acquire`, later entries preserve all
 * earlier ones. `transfer` changes scheduler -> manual in place; `release`
 * returns manual -> scheduler only with an accepted completed terminal record;
 * a #450 explicit operator choice (`return-for-retry`, `release-without-retry`
 * or `release-ownership`) releases a held manual claim to the scheduler and is
 * the only action allowed after a terminal failure or on a confirmed fence.
 * `cancel-unlaunched` (#451) cancels a proven never-launched scheduler claim as
 * terminal `cancelled` without transferring ownership or calling the Host.
 */
export type PlanAttemptOwnershipAction = PlanAttemptAcquireAction | PlanAttemptTransferAction | PlanAttemptReleaseAction | PlanAttemptOwnershipChoiceAction | PlanAttemptCancelUnlaunchedAction

/**
 * #448: durable Host cancellation request intent stored with the fence BEFORE
 * any Host call. `requested:true` is intent, not proof of physical stop.
 */
export interface PlanAttemptCancellationIntent {
  requested: true
  at: number
  ref: string
}

/** #448: observed Host call outcome; `pending`/`unknown` are explicit unknowns, never confirmed stop. */
export type PlanAttemptCancellationHostOutcome = 'pending' | 'requested' | 'error' | 'timeout' | 'unknown'

/**
 * #448: cancellation intent plus the first observed Host outcome annotation.
 * An error, timeout, callback or restart after the fence only annotates this
 * record; it never changes `state`, `owner`, frozen input or the fence.
 */
export interface PlanAttemptCancellationRecord extends PlanAttemptCancellationIntent {
  intent: 'host-cancel'
  hostOutcome: PlanAttemptCancellationHostOutcome
  hostRecordedAt?: number
  hostRef?: string
  hostCode?: string
}

/**
 * #448: immutable fence/action record on a fenced attempt. Records the
 * authorised operator actor/role, time, call/session/action reference, optional
 * bounded reason, previous -> new state (owner is unchanged by fencing) and the
 * cancellation-request intent. Only active -> fenced is possible.
 */
export interface PlanAttemptFenceRecord {
  action: 'fence'
  actor: string
  role: string
  at: number
  ref: string
  reason?: string
  previousState: 'active'
  previousOwner: PlanAttemptOwner
  state: 'fenced'
  owner: PlanAttemptOwner
  cancellation: PlanAttemptCancellationIntent
}

/**
 * #448: first-wins terminal receipt stored atomically with the accepted
 * outcome, `terminalAt` and node lifecycle. `ownerAtTerminal` records the owner
 * before any same-transaction release (`manual` for a manual completion whose
 * final `owner` is `scheduler`). `evidenceRefs` are bounded metadata references
 * only; `requestDigest` is an idempotency-conflict key over the normalized
 * substantive input and `rawRequestDigest` (reviewer verdicts) is the raw
 * submission key recorded so an identical repeat is recognized before
 * state-dependent finding-id assignment and closure validation. Neither is a
 * raw payload.
 */
export interface PlanAttemptTerminalReceipt {
  receiptId: string
  attemptId: string
  missionId: string
  outcome: Exclude<PlanAttemptOutcome, 'unknown'>
  at: number
  actor: string
  role: string
  planRevision: number
  inputDigest: string
  ownerAtTerminal: PlanAttemptOwner
  evidenceRefs?: string[]
  requestDigest?: string
  rawRequestDigest?: string
}

/** #448: bounded kinds of refused late/conflicting/non-owning submissions kept as immutable history. */
export type PlanAttemptQuarantineKind = 'late-completion' | 'late-failure' | 'late-interruption' | 'late-cancellation' | 'late-review-verdict' | 'late-evidence' | 'late-acceptance' | 'late-merge' | 'conflicting-terminal' | 'stale-or-non-owning'

/**
 * #448: append-only quarantine entry on a fenced or terminal attempt. A late or
 * conflicting report is rejected for live state and recorded here as bounded
 * identifiers/digests only (never raw reports, prompts, output or transcripts).
 * It never mutates node/task state, evidence, review, merge, ownership or the
 * scheduler; identical repeats do not append a second entry.
 */
export interface PlanAttemptQuarantineRecord {
  seq: number
  at: number
  kind: PlanAttemptQuarantineKind
  reportedOutcome: string
  disposition: 'quarantined'
  actor?: string
  role?: string
  ref?: string
  requestDigest?: string
  detail?: string
}

/**
 * #449: identity the confirmed-stop observation is bound to. `agentId` is the
 * runtime agent/session id recorded on the fenced attempt; `rosterName` and
 * `parentSessionId` identify the bound roster row and the Host parent catalog
 * that was read. `sessionId` is the attempt runtime session id or explicit
 * `"unknown"`. No prompt/output/transcript is stored.
 */
export interface PlanAttemptConfirmedStopIdentity {
  agentId: string
  rosterName: string
  parentSessionId: string
  sessionId: string
  planAttemptId?: string
}

/**
 * #449: immutable confirmed-stop evidence appended to a `fenced` attempt. It is
 * recorded ONLY from a fresh authoritative Host subagent-catalog observation
 * that is bound to this attempt identity/time and explicitly reports the child
 * `inactive`. Timeout, callback return/error, roster/catalog absence, unreadable
 * catalog, restart or the fence alone never produce this record. It never
 * unfences, terminalizes or completes the attempt; `terminalOutcome` stays
 * `"unknown"` and `state` stays `"fenced"`.
 */
export interface PlanAttemptConfirmedStopRecord {
  action: 'confirmed-stop'
  attemptId: string
  missionId: string
  source: 'host.subagent-catalog.listDescendants'
  ref: string
  /** Clock instant at which the fresh Host observation started. */
  observedAt: number
  /** Clock instant at which the state-locked confirmation committed. */
  recordedAt: number
  outcome: 'stopped'
  evidence: 'catalog-activity-inactive'
  identity: PlanAttemptConfirmedStopIdentity
  actor: string
  role: string
}

/** #449: bounded receipt returned by `agent.confirmStop`. */
export interface PlanAttemptConfirmedStopReceipt extends PlanAttemptConfirmedStopRecord {
  receiptId: string
  kind: 'plan-attempt-confirmed-stop'
  state: 'fenced'
  terminal: false
}

/**
 * #450: bounded receipt returned by `agent.returnForRetry`,
 * `agent.releaseWithoutRetry` and `agent.releaseOwnership`, including the
 * stable same-action duplicate response (`duplicate: true`, `changed: false`).
 * `schedulerEligible` is true only for `return-for-retry` (ordinary scheduler
 * dependency/gate/pause/capacity policy still decides any later admission);
 * release controls are never eligible for automatic retry/scheduling.
 */
export interface PlanAttemptOwnershipChoiceReceipt {
  receiptId: string
  kind: 'plan-ownership-choice'
  action: PlanAttemptOwnershipChoice
  attemptId: string
  missionId: string
  attemptRole: PlanAttemptRole
  state: 'fenced' | 'terminal'
  previousOwner: 'manual'
  owner: 'scheduler'
  previousState: 'fenced' | 'terminal'
  previousMissionStatus: MissionStatus
  missionStatus: MissionStatus
  actor: string
  actorRole: string
  at: number
  ref: string
  reason: string
  duplicate: boolean
  changed: boolean
  schedulerEligible: boolean
  summary: string
}

/**
 * #451 F370-1: bounded receipt returned by `agent.cancelUnlaunchedAttempt`,
 * including the stable duplicate replay (`duplicate: true`, `changed: false`).
 * The attempt becomes `terminal` / `cancelled` under its scheduler owner with a
 * first-wins terminal receipt; no Host call or launch is performed. When the
 * crash left a linked still-started operational row (real `beginAttempt` before
 * `reserveRoster`), the same transaction settles it, persists the normalized
 * facts on the recorded ownership action and reports them in
 * `operationalSettlement` (null only for the claim-only window), so duplicate
 * replays are identical even after the ended row is pruned; no death
 * notification or Host stop is fabricated. The action is not a #450 manual
 * release: normal scheduler policy may later decide a fresh attempt (new id)
 * under existing gates, or the operator may hold/edit.
 */
export interface PlanAttemptUnlaunchedCancelReceipt {
  receiptId: string
  kind: 'plan-attempt-cancel-unlaunched'
  action: 'cancel-unlaunched'
  attemptId: string
  missionId: string
  attemptRole: PlanAttemptRole
  state: 'terminal'
  terminalOutcome: 'cancelled'
  previousState: 'active'
  owner: 'scheduler'
  previousOwner: 'scheduler'
  proof: PlanAttemptUnlaunchedProof
  actor: string
  role: string
  at: number
  ref: string
  reason: string
  duplicate: boolean
  changed: boolean
  schedulerEligible: true
  terminalReceiptId: string
  operationalSettlement: PlanAttemptUnlaunchedOperationalSettlement | null
  summary: string
}

/**
 * #449: derived operator read projection for one node whose latest non-terminal
 * attempt is fenced (`mission.planDag.stopGates` / `mission.schedulerStatus`).
 * Unconfirmed: `status: "unconfirmed"`, `condition: "terminating/draining"`,
 * awaited fact and `action` = `agent.confirmStop`, replacement refused. Confirmed:
 * `status: "confirmed-stopped"`, `condition: "stopped"`, `awaited: null`,
 * replacement allowed only with a new attempt id/current snapshot/new runtime
 * identity. `state` stays `"fenced"`; this is never a completed outcome.
 */
export interface PlanConfirmedStopGate {
  attemptId: string
  missionId: string
  role: PlanAttemptRole
  owner: PlanAttemptOwner
  state: 'fenced'
  status: 'unconfirmed' | 'confirmed-stopped'
  condition: 'terminating/draining' | 'stopped'
  confirmed: boolean
  awaited: string | null
  action:
    | { method: 'agent.confirmStop'; args: { attemptId: string } }
    | { method: 'agent.spawn'; args: { missionId: string; role: PlanAttemptRole }; alternative: { method: 'agent.takeover'; args: { missionId: string; role: PlanAttemptRole } } }
  replacement:
    | { allowed: false; blockedBy: 'confirmed-stop-required'; guidance: string }
    | { allowed: true; requires: 'new-attempt'; guidance: string }
  fence: PlanAttemptFenceRecord | Record<string, unknown>
  confirmedStop?: PlanAttemptConfirmedStopRecord | Record<string, unknown>
}

/**
 * #448: durable fence receipt returned by `agent.interrupt` (also in duplicate
 * repeat and pending/timeout responses). Fencing is authority revocation, not
 * confirmed stop; the node remains terminating/draining until a separate
 * `agent.confirmStop` records fresh authoritative Host evidence.
 */
export interface PlanAttemptFenceReceipt {
  receiptId: string
  kind: 'plan-attempt-fence'
  attemptId: string
  missionId: string
  state: 'fenced'
  previousState: 'active'
  previousOwner: PlanAttemptOwner
  owner: PlanAttemptOwner
  actor: string
  role: string
  at: number
  ref: string
  reason?: string
  cancellation: PlanAttemptCancellationIntent
}

/** #445: subject worker-attempt tuple frozen into a reviewer attempt's input snapshot. */
export interface PlanAttemptReviewSubject {
  attemptId: string
  planRevision: number | 'unknown'
  inputDigest: string
}

/** #445: plan-bearing review policy/object frozen with the execution input. */
export interface PlanAttemptReviewObject {
  policy: ReviewPolicy
  exemptionReason: string
  /** Present (or explicitly `unknown`) on reviewer-role attempts only. */
  subject?: PlanAttemptReviewSubject
}

/**
 * #445: one frozen plan-bearing task instruction. Mutable task progress
 * (`PlanRevisionTask.status`) is execution state, not plan-bearing input, so
 * attempts, attempt coverage and plan-level input digests use text only
 * (matching planDigest) while #444 revision snapshots retain planned statuses.
 */
export interface PlanAttemptInputTask {
  text: string
}

/**
 * #445: immutable canonical plan-bearing execution input frozen at attempt
 * start. Extends #444's canonical plan node with `planRevision`, `role` and the
 * `review` policy/object. Contains plan content/metadata only, never raw prompts,
 * transcripts, tool output, credentials, reasoning or mutable task progress.
 */
export interface PlanAttemptInputSnapshot {
  id: string
  title: string
  kind: MissionKind
  scope: string[]
  tasks: PlanAttemptInputTask[]
  context: string
  references: string[]
  reviewPolicy: ReviewPolicy
  reviewExemptionReason: string
  artifacts?: string[]
  deps: string[]
  landing?: LandingMode
  readCommit?: string
  readDirty?: string[]
  deferred: boolean
  priority: number
  planRevision: number
  role: PlanAttemptRole
  review: PlanAttemptReviewObject
}

/**
 * #451: outcome vocabulary of a fresh recovery observation for an active plan
 * attempt. There is deliberately no `dead`, `gone` or `stopped` value: absence,
 * unavailability, an empty/non-authoritative catalog, a timeout/error or a
 * restart never proves death/stop. `live` is recorded only from a fresh
 * authoritative Host observation bound to the durable runtime identity and
 * explicitly reporting the child `running`.
 */
export type PlanRecoveryOutcome = 'live' | 'unknown'

/** #451: bounded Host observation sources accepted for an in-place recovery observation. */
export type PlanRecoverySource = 'host.subagent-catalog.listDescendants' | 'host.agent-registry'

/**
 * #451: additive in-place recovery observation overlay on a durable attempt
 * record (`attempt.recovery`). Only active attempts are updated, and only when
 * the observed outcome, bounded reason or source changes (`unknown` -> `live`,
 * `live` -> `unknown`, or a fresher unknown reason replacing a stale streak
 * reason); repeated identical outcome/reason/source observations are no-ops.
 * The record contains bounded identifiers and clock instants only — never raw
 * prompts, output, transcripts or secrets. `observedAt` is the clock instant of
 * the fresh Host observation and `recordedAt` the state-transaction instant;
 * `recordedAt >= observedAt`.
 */
export interface PlanAttemptRecoveryObservation {
  outcome: PlanRecoveryOutcome
  /** Bounded reason token such as `catalog-activity-running`, `catalog-activity-inactive`, `catalog-agent-absent`, `catalog-non-authoritative`, `catalog-unavailable`, `runtime-identity-unknown`. */
  reason: string
  source: PlanRecoverySource
  observedAt: number
  recordedAt: number
}

/**
 * #451: recovery statuses in the wall-clock-independent `recovery` projection
 * of `mission.planDag` / `mission.schedulerStatus`:
 * - `terminal`: immutable accepted terminal history; later liveness ignored.
 * - `fenced-confirmed` / `fenced-terminating`: permanently non-owning fenced
 *   attempt; confirmed stop only with valid Host evidence, otherwise
 *   terminating/draining with attention.
 * - `live-confirmed`: fresh observation confirms the SAME recorded active
 *   attempt alive under its durable owner/id (`live confirmed same attempt`).
 * - `blocked-attention`: scheduler-owned active attempt with gone/unknown
 *   liveness; blocked with attention, never auto-retried/replaced/duplicated.
 * - `owner-preserved-unknown`: manual-owned active attempt with gone/unknown
 *   liveness; durable owner/id preserved with owner-preserved attention.
 * - `pending-start`: recorded write-ahead scheduler attempt with no runtime
 *   identity awaiting a cold-owner deferred launch (explicit pending/unknown).
 * - `pending-no-attempt`: pending scheduler intent with no durable attempt; it
 *   confers no ownership and is revalidated/discarded by the scheduler.
 */
export type PlanRecoveryStatus =
  | 'terminal'
  | 'fenced-confirmed'
  | 'fenced-terminating'
  | 'live-confirmed'
  | 'blocked-attention'
  | 'owner-preserved-unknown'
  | 'pending-start'
  | 'pending-no-attempt'

/** #451: bounded observation summary shown for a recovery entry (never raw Host content). */
export interface PlanRecoveryObservationSummary {
  outcome: PlanRecoveryOutcome | null
  reason: string
  source?: PlanRecoverySource
  observedAt?: number
  recordedAt?: number
  recorded?: boolean
}

/** #451: one node's derived recovery entry (`mission.planDag.recovery[missionId]` / `mission.schedulerStatus.recovery[missionId]`). */
export interface PlanRecoveryState {
  status: PlanRecoveryStatus
  /** Human-readable status label (`live confirmed same attempt`, `owner preserved / liveness unknown`, `blocked/attention`, `fenced/confirmed`, `pending no attempt`, ...). */
  label: string
  attemptId: string | null
  missionId?: string
  role: PlanAttemptRole | null
  owner: PlanAttemptOwner | null
  attemptState?: PlanAttemptState | 'none'
  /** True only when this entry currently represents durable attempt ownership (active attempt); false for pending intent/fenced/terminal history. */
  /** Omitted on active attempts (implied ownership) and terminal history; explicit false on pending/fenced entries. */
  ownership?: boolean
  liveConfirmed: boolean
  unknown: boolean
  /** Omitted on pending-only entries; true for durable owners/terminal/fenced history. */
  ownerPreserved?: boolean
  /** True only where the node is scheduler-blocked or fenced/terminal release-barriered. */
  blocked?: boolean
  attention?: boolean
  /** Always false for recovery: neither scheduler nor observer ever auto-retries/replaces. */
  autoRetry: false
  terminalOutcome?: Exclude<PlanAttemptOutcome, 'unknown'>
  terminalReceiptId?: string | null
  /** Fenced status overlay: confirmed stop is evidence on an attempt that remains fenced, never completion. */
  confirmed?: boolean
  stopStatus?: 'confirmed-stopped' | 'terminating-unconfirmed'
  condition?: 'stopped' | 'terminating/draining'
  /** #450 explicit release choice preserved on terminal history OR on a confirmed fenced manual attempt (F370-2). */
  ownershipChoice?: PlanAttemptOwnershipChoice
  /**
   * #450/#451: present when an operator release/return choice is recorded (and
   * on a terminal `cancel-unlaunched` history). True for `return-for-retry` and
   * for `cancel-unlaunched` (normal scheduler policy decides a fresh attempt
   * under existing gates); false for `release-without-retry`/`release-ownership`
   * durable barriers. Absent when no choice/resolution is recorded.
   */
  schedulerEligible?: boolean
  /** #451 F370-1: operator recovery resolution recorded on terminal history. */
  resolution?: 'cancel-unlaunched'
  /**
   * #451 F370-1: exact tower-only operator action that may resolve an active
   * proven never-launched scheduler claim. Present only with
   * `neverLaunchedProof`; absent on identity-recorded, reserved/activation-
   * possible, manual-owned, fenced or terminal entries.
   */
  operatorAction?: { method: 'agent.cancelUnlaunchedAttempt'; args: { attemptId: string } }
  /** #451 F370-1: durable proof for `operatorAction` on a blocked/attention scheduler claim. */
  neverLaunchedProof?: PlanAttemptUnlaunchedProof
  observation: PlanRecoveryObservationSummary
  pendingIntent?: {
    actionId: string
    kind: 'spawn-worker' | 'spawn-reviewer'
    role?: PlanAttemptRole
    planRevision?: number
    deferredAt?: number
    claimedAt?: number
  }
  /** Legal next action/guidance; contains no operator identity, reason or raw Host content. */
  nextAction: string
}

/** #451: role-projected recovery map keyed by mission id (non-operators see only visible own attempts). */
export type PlanRecoveryView = Record<string, PlanRecoveryState>

/**
 * #452: explicit operator attestation outcome for an unresolved legacy
 * active-unowned plan node. `stopped` applies the existing paused-for-future-work
 * lifecycle; `abandoned` applies the existing abandon lifecycle. Neither outcome
 * creates an attempt, owner, confirmed stop, plan revision, snapshot or Host
 * launch, and neither is counted as the confirmed stop of a real attempt.
 */
export type PlanLegacyOutcome = 'stopped' | 'abandoned'

/**
 * #452: classification of one projected legacy/unknown-provenance plan node:
 * - `legacy-active-unowned`: raw `active` status with no durable attempt and no
 *   recorded resolution; implicit adoption and content edits are refused until
 *   an authorised Tower operator resolves it with `agent.resolveLegacy`.
 * - `legacy-unstarted`: old planned/paused/blocked record with no durable
 *   attempt yet; ordinary scheduler/manual policy may later create a fresh
 *   authoritative attempt, and existing editability rules stay in force.
 * - `legacy-completed` / `legacy-terminal`: old completed/merged/abandoned
 *   history; completion, old reviews and evidence are historical facts only
 *   and never authorise a new attempt or new work.
 * - `legacy-resolved`: the node carries a durable first-wins operator
 *   attestation in `plan.legacyResolutions[]` (paused or abandoned outcome).
 */
export type PlanLegacyClassification =
  | 'legacy-active-unowned'
  | 'legacy-unstarted'
  | 'legacy-completed'
  | 'legacy-terminal'
  | 'legacy-resolved'

/**
 * #452: one durable explicit operator attestation appended to the optional
 * additive `state.plan.legacyResolutions[]` ledger (schema v5, no migration).
 * One record per mission, append-only and first-wins. It records only the
 * operator's attestation facts; it intentionally has no owner, attemptId,
 * confirmedStop, plan revision, snapshot or evidence field.
 */
export interface PlanLegacyResolutionRecord {
  action: 'resolve-legacy'
  receiptId: string
  missionId: string
  outcome: PlanLegacyOutcome
  actor: string
  role: 'tower'
  at: number
  ref: string
  reason: string
  previousMissionStatus: 'active'
  missionStatus: 'paused' | 'abandoned'
}

/**
 * #452: role-projected view of a durable legacy-resolution attestation in
 * `legacyProvenance.nodes[missionId].resolution`. Operators receive the full
 * record (actor/role/ref/reason); non-operators receive only the outcome,
 * time, statuses and `redacted: true` (no operator identity or narrative).
 */
export interface PlanLegacyResolutionView {
  action: 'resolve-legacy'
  receiptId: string
  missionId: string
  outcome: PlanLegacyOutcome
  actor?: string
  role?: 'tower'
  at: number
  ref?: string
  reason?: string
  previousMissionStatus: 'active'
  missionStatus: 'paused' | 'abandoned'
  redacted?: true
}

/**
 * #452: one node entry in the additive read-only `legacyProvenance.nodes`
 * projection of `mission.planDag` and `mission.schedulerStatus`. Entries exist
 * only for records whose provenance is actually legacy/unclear (or that carry
 * a durable resolution attestation); new authoritative attempts and nodes
 * introduced by accepted authoritative revisions are not labelled legacy.
 * Fields describing an owner or attempt are deliberately absent: rc.4 records
 * never receive invented provenance. Entries are intentionally compact: the
 * mission id is the `nodes` map key, the current status stays available on the
 * existing `planDag` graph node (and on `resolution.missionStatus` when
 * resolved), and no redundant alias fields bloat the bounded read output.
 */
export interface PlanLegacyProvenanceEntry {
  /** Always `legacy` for listed entries (the persisted record is unchanged and never rewritten). */
  provenance: 'legacy'
  /** Explicit human-readable label: `legacy / unknown-provenance`. */
  label: string
  classification: PlanLegacyClassification
  /** True only for an unresolved legacy active-unowned node (no durable attempt, no recorded resolution). */
  unresolved: boolean
  /** True once a durable operator attestation exists in `plan.legacyResolutions[]`. */
  resolved: boolean
  /** True for completed/merged/abandoned legacy history: old reviews/evidence are historical only. */
  historicalOnly: boolean
  /** Operator attestation (full for operators, redacted for other roles); present only when `resolved:true`. */
  resolution?: PlanLegacyResolutionView
  /** The only legal resolving action for an unresolved legacy active-unowned node; absent otherwise. */
  operatorAction?: { method: 'agent.resolveLegacy'; args: { missionId: string } }
  /** Short legal next action/guidance; never contains operator identity, reason or raw Host content for non-operators. */
  nextAction: string
}

/**
 * #452: one old plan/mission review row labelled legacy/historical only. Rows
 * produced by the authoritative evidence ledger (matching reviewId and
 * attempt/revision/digest binding) are not listed. `historicalOnly`,
 * `authorisesNewAttempt:false` and `authorisesNewWork:false` mean an old review
 * stays readable as the historical fact it recorded but never authorises a new
 * attempt, retry or new work.
 */
export interface PlanLegacyReviewLabel {
  id: string | null
  missionId?: string
  revision?: number
  round?: number
  status?: string
  mergeVerdict?: string
  provenance: 'legacy'
  label: string
  historicalOnly: true
  authorisesNewAttempt: false
  authorisesNewWork: false
}

/**
 * #452: additive read-time legacy/unknown-provenance projection on
 * `mission.planDag.legacyProvenance` and `mission.schedulerStatus.legacyProvenance`.
 * Pure and wall-clock independent; reading never rewrites persisted rc.4
 * fields or history and never fabricates an attempt, owner, timestamp,
 * confirmed stop or authorisation.
 */
export interface PlanLegacyProvenanceView {
  nodes: Record<string, PlanLegacyProvenanceEntry>
  reviews: {
    plan: PlanLegacyReviewLabel[]
    mission: PlanLegacyReviewLabel[]
  }
}

/**
 * #452: bounded result returned by the tower-only synchronous `tower_script`
 * method `agent.resolveLegacy({ missionId, outcome, reason, callRef? })`. The
 * receipt reports the recorded/first-wins attestation. `duplicate:true` and
 * `changed:false` identify a stable same-outcome repeat (no second write or
 * activity row; a different repeat reason/callRef does not rewrite history).
 * The conflicting outcome is a stable `invalid-transition` refusal with
 * `details.reason: "legacy-resolution-conflict"`. `attemptCreated:false`,
 * `confirmedStop:false` and `schedulerEligible:false` make explicit that the
 * resolution never fabricates an attempt/confirmed stop and never grants a
 * retry, launch or scheduled advancement by itself.
 */
export interface PlanLegacyResolutionReceipt {
  receiptId: string
  kind: 'plan-legacy-resolution'
  action: 'resolve-legacy'
  missionId: string
  outcome: PlanLegacyOutcome
  actor: string
  role: 'tower'
  at: number
  ref: string
  reason: string
  previousMissionStatus: 'active'
  missionStatus: 'paused' | 'abandoned'
  resolved: true
  attemptCreated: false
  confirmedStop: false
  schedulerEligible: false
  duplicate: boolean
  changed: boolean
  summary: string
}

/**
 * #445/#446/#447: one immutable authoritative attempt in `PlanStateRecord.attemptLog[]`.
 * `source` is the origin owner recorded by the acquire action (`scheduler` for a
 * claimed launch, `manual` for manual spawn/wake/warm-resume/unstarted takeover).
 * `owner` is the current owner after the last ownership action: an authorised
 * `agent.takeover` on a live scheduler-owned attempt appends a `transfer` action
 * and changes `owner` to `manual` in place while `source` stays `scheduler`, the
 * attempt id/seq, frozen snapshot/digest/revision and runtime refs stay unchanged
 * and the worker keeps running. The attempt id is non-reused (monotonic
 * `seq`/`attemptSeq` never decrements); the frozen revision/digest/snapshot are
 * fixed before any Host side effect. Completion may settle a transferred attempt;
 * later ownership/fence tickets extend terminal fields, while the first terminal
 * write wins.
 */
export interface PlanAttemptRecord {
  attemptId: string
  seq: number
  actionId: string
  missionId: string
  role: PlanAttemptRole
  missionKind: MissionKind
  owner: PlanAttemptOwner
  source: PlanAttemptOwner
  ownershipHistory: PlanAttemptOwnershipAction[]
  state: PlanAttemptState
  planRevision: number
  inputDigest: string
  inputSnapshot: PlanAttemptInputSnapshot
  requestedAt: number
  startedAt: number
  terminalOutcome: PlanAttemptOutcome
  terminalAt: number | 'unknown'
  terminalDetail?: string
  terminalCode?: string
  /** #448: present only on `fenced` attempts (permanent; never on terminal/active). */
  fence?: PlanAttemptFenceRecord
  /** #448: present only on `fenced` attempts; first Host outcome annotation, never proof of stop. */
  cancellation?: PlanAttemptCancellationRecord
  /** #449: immutable fresh authoritative Host confirmed-stop evidence on a fenced attempt; never on active/terminal. */
  confirmedStop?: PlanAttemptConfirmedStopRecord
  /** #448: present on newly accepted `terminal` attempts (legacy terminal records may omit it). */
  terminalReceipt?: PlanAttemptTerminalReceipt
  /** #448: append-only quarantined late/conflicting/non-owning history on fenced or terminal attempts only. */
  quarantine?: PlanAttemptQuarantineRecord[]
  /** #451: last conclusive fresh-observation overlay on an active attempt (historical on fenced/terminal; terminal immutable). */
  recovery?: PlanAttemptRecoveryObservation
  runtimeRefs: PlanAttemptRuntimeRefs
  dispatchOutcome: PlanAttemptDispatchOutcome
}

/**
 * #445/#448/#449/#450: compact attempt metadata list entry (`mission.planDag.planAttempts.entries[]`), never the snapshot body,
 * operator fence reasons or quarantine payloads. `fencedAt`/`stopState`/`confirmedStopped*`/
 * `ownershipChoice`/`ownershipChoiceAt`/`terminalReceiptId`/`quarantineCount` are additive refs.
 * A confirmed-stopped fenced attempt keeps `terminalOutcome: "unknown"` and is distinct from a completed attempt.
 */
export type PlanAttemptMetadata = Pick<PlanAttemptRecord, 'attemptId' | 'missionId' | 'role' | 'missionKind' | 'owner' | 'state' | 'planRevision' | 'inputDigest' | 'terminalOutcome' | 'terminalAt' | 'terminalDetail'> & {
  fencedAt?: number
  /** #449: present on fenced attempts only; distinguishes terminating/draining from confirmed stopped. */
  stopState?: 'terminating-unconfirmed' | 'confirmed-stopped'
  confirmedStopped?: true
  confirmedStoppedAt?: number
  confirmedStopSource?: PlanAttemptConfirmedStopRecord['source']
  confirmedStopOutcome?: PlanAttemptConfirmedStopRecord['outcome']
  /** #450: explicit operator choice recorded on a held manual attempt (terminal or confirmed fenced manual attempt; no operator narrative exposed here). */
  ownershipChoice?: PlanAttemptOwnershipChoice
  ownershipChoiceAt?: number
  /** #451: bounded last-observation overlay (outcome/reason/time only; never raw Host content). */
  recoveryOutcome?: PlanRecoveryOutcome
  recoveryReason?: string
  recoveryObservedAt?: number
  terminalReceiptId?: string
  quarantineCount?: number
}

/** #445: bounded role-filtered authoritative attempt metadata page; paging never trims the ledger. */
export interface PlanAttemptPage {
  total: number
  offset: number
  limit: number
  entries: PlanAttemptMetadata[]
  truncated: boolean
  nextOffset: number | null
  attemptSeq: number
  scope: 'operator' | 'own-attempts'
}

/**
 * #445/#446: result of `mission.planDag({ attemptId })` — own/operator frozen attempt replay, or unavailable without leaking another attempt.
 * Operator replay keeps the complete `ownershipHistory`; a worker/reviewer own-attempt replay redacts operator/manual actor, role, call ref and bounded reason per ADR 0033 §7.
 */
export type PlanAttemptReplay =
  | PlanAttemptRecord & { available: true; audit?: PlanOperatorAttemptAudit }
  | { available: false; attemptId: string; reason: 'not-retained-or-not-visible' }

/**
 * #454 role-separated ownership audit vocabulary (read projections only; never
 * persisted). Operators receive complete ordered chains/freshness/required
 * actions; workers/reviewers never receive the operator operator-audit object.
 */
export type PlanAuditFreshness = 'fresh' | 'stale' | 'unknown'

export interface PlanAuditActionRecord {
  action: string
  actor: string
  role: string
  at: number | 'unknown'
  ref?: string
  owner?: string
  previousOwner?: string
  previousState?: string
  state?: string
  reason?: string
  outcome?: string
  receiptId?: string
  source?: string
  evidence?: string
  observedAt?: number | 'unknown'
  recordedAt?: number | 'unknown'
  freshness?: PlanAuditFreshness
  cancellation?: Record<string, unknown>
  evidenceRefs?: string[]
  previousMissionStatus?: string
  missionStatus?: string
  [key: string]: unknown
}

export interface PlanAuditActionPage {
  total: number
  offset: number
  limit: number
  entries: PlanAuditActionRecord[]
  truncated: boolean
  nextOffset: number | null
}

export interface PlanAuditObservation {
  recorded: boolean
  outcome: PlanRecoveryOutcome | 'unknown'
  reason: string
  source: string
  observedAt: number | 'unknown'
  recordedAt: number | 'unknown'
  freshness: PlanAuditFreshness
}

export type PlanRequiredOperatorActionKind =
  | 'none'
  | 'confirm-stop'
  | 'replacement'
  | 'manual-ownership-choice'
  | 'operator-decision'
  | 'cancel-unlaunched'
  | 'legacy-resolution'

export interface PlanRequiredOperatorAction {
  required: boolean
  kind: PlanRequiredOperatorActionKind
  nextAction: string
  action?: { method: string; args: Record<string, unknown> }
  actions?: Array<{ method: string; args: Record<string, unknown> }>
  awaited?: string | null
  reason?: string
  status?: string
  observation?: PlanAuditObservation
}

export interface PlanOperatorAttemptAudit {
  scope: 'operator'
  currentOwner: string
  previousOwner: PlanAttemptOwner | null
  actions: PlanAuditActionPage
  confirmedStopFreshness: PlanAuditFreshness
  observation: PlanAuditObservation
  requiredOperatorAction?: PlanRequiredOperatorAction
}

export interface PlanAuditNodeSummary {
  missionId: string
  latestAttemptId: string
  currentOwner: string
  requiredOperatorAction: PlanRequiredOperatorAction
}

export interface PlanOwnershipAuditAttemptEntry {
  kind: 'attempt'
  nodeId: string
  attemptId: string
  seq: number | null
  actionId: string
  missionId: string
  role: string
  missionKind: string
  owner: string
  currentOwner: string
  previousOwner: PlanAttemptOwner | null
  source: string
  state: PlanAttemptState | string
  planRevision: number | 'unknown'
  inputDigest: string
  requestedAt: number | 'unknown'
  startedAt: number | 'unknown'
  terminalOutcome: PlanAttemptOutcome | string
  terminalAt: number | 'unknown'
  terminalDetail?: string
  terminalCode?: string
  dispatchOutcome: PlanAttemptDispatchOutcome | string
  runtimeRefs: Record<string, unknown>
  actions: PlanAuditActionPage
  stopState?: 'terminating-unconfirmed' | 'confirmed-stopped'
  confirmedStopped: boolean
  confirmedStop: (PlanAttemptConfirmedStopRecord & { freshness: PlanAuditFreshness }) | null
  observation: PlanAuditObservation
  cancellation: PlanAttemptCancellationRecord | null
  fence: PlanAttemptFenceRecord | null
  quarantine: PlanAttemptQuarantineRecord[]
  terminalReceipt: PlanAttemptTerminalReceipt | null
  isLatestForNode: boolean
  node: PlanAuditNodeSummary
  requiredOperatorAction?: PlanRequiredOperatorAction
}

export interface PlanOwnershipAuditNodeEntry {
  kind: 'node'
  nodeId: string
  missionId: string
  attemptId: null
  state: 'no-durable-attempt'
  owner: null
  currentOwner: null
  provenance: { label: string; classification: string; unresolved?: boolean }
  planRevision: null
  inputDigest: null
  attemptsTotal: number
  requiredOperatorAction: PlanRequiredOperatorAction
}

/**
 * #454 `mission.planDag.ownershipAudit`: opt-in operator-only bounded page over
 * durable attempts/nodes with explicit totals/truncated/nextOffset. The field
 * is absent unless `auditOffset`/`auditLimit` is supplied (preserving the
 * default planDag Host output budget). Workers and reviewers supplying an
 * audit input receive only `{ scope: "own-attempts", available: false, reason:
 * "operator-only" }` and use their redacted own-attempt views instead.
 */
export type PlanOwnershipAudit =
  | {
      scope: 'operator'
      available: true
      total: number
      totalNodes: number
      totalAttempts: number
      totalActions: number
      actionPreviewLimit: number
      offset: number
      limit: number
      entries: Array<PlanOwnershipAuditAttemptEntry | PlanOwnershipAuditNodeEntry>
      truncated: boolean
      nextOffset: number | null
      omitted: boolean
      /** false when a legacy plan has no authoritative attempt ledger; node entries carry explicit legacy/unknown-provenance labels and nothing is fabricated. */
      authorityComplete: boolean
      legacy: boolean
    }
  | { scope: 'own-attempts'; available: false; reason: 'operator-only' }

/** #454 read-only doctor discrepancy fact derived from authority vs derived projections. */
export interface PlanOwnershipDiscrepancyFact {
  id: string
  kind: 'discrepancy'
  source: string
  missionId?: string
  attemptId?: string | null
  durableState?: string
  [key: string]: unknown
}

export interface PlanOwnershipObservationFact {
  id: string
  kind: 'observation'
  missionId?: string
  attemptId?: string
  freshness?: PlanAuditFreshness
  outcome?: string
  reason?: string
  [key: string]: unknown
}

export interface PlanOwnershipDiscrepancyReport {
  available: boolean
  legacy: boolean
  planRevision: number | null
  checked: {
    attempts: number
    rosterRows: number
    operationalAttempts: number
    schedulerRows: number
    missions: number
  }
  discrepancies: PlanOwnershipDiscrepancyFact[]
  observations: PlanOwnershipObservationFact[]
  ok: boolean
}

/** #445: authoritative plan evidence kinds retained immutably for the cycle. */
export type PlanEvidenceKind = 'plan-review' | 'review-verdict' | 'acceptance' | 'evidence-run' | 'merge-authorization'

interface PlanEvidenceBase {
  id: string
  seq: number
  at: number
  planRevision: number
  inputDigest: string
  dedupeKey?: string
}

/** #445: plan-level auto-review verdict bound to one revision and canonical plan snapshot digest. */
export interface PlanReviewEvidenceRecord extends PlanEvidenceBase {
  kind: 'plan-review'
  verdict: 'pass' | 'needs-human' | 'reject'
  decidedBy: 'reviewer' | 'human'
  reviewId?: string
  round?: number
  authorizationRef?: string
}

/** #445: reviewer verdict bound to the exact `(planRevision, inputDigest, attemptId, reviewedCommit)` it examined. */
export interface ReviewVerdictEvidenceRecord extends PlanEvidenceBase {
  kind: 'review-verdict'
  missionId: string
  attemptId: string
  reviewedCommit: string
  reviewId: string
  status: string
  mergeVerdict: MergeVerdict
  round?: number
  reviewerAttemptId?: string
}

/** #445: artifact human acceptance bound to the worker attempt/revision/digest and accepted tip. */
export interface AcceptanceEvidenceRecord extends PlanEvidenceBase {
  kind: 'acceptance'
  missionId: string
  attemptId: string
  reviewedCommit: string
  decision: 'accepted'
  decidedBy: 'human'
}

/** #445: evidence/test/check/red-proof run receipt metadata bound to the attempt that actually ran it. */
export interface EvidenceRunEvidenceRecord extends PlanEvidenceBase {
  kind: 'evidence-run'
  missionId: string
  attemptId: string
  reviewedCommit: string
  runId: string
  runKind: string
  ok: boolean
  name?: string
  producerAttemptId?: string
}

/** #445: merge authorization bound to the worker attempt tuple and reviewed/merged commit. */
export interface MergeAuthorizationEvidenceRecord extends PlanEvidenceBase {
  kind: 'merge-authorization'
  missionId: string
  attemptId: string
  reviewedCommit: string
  source: 'scheduler' | 'manual'
  actionId?: string
  reviewId?: string
}

/** #445: one immutable authoritative evidence record in `PlanStateRecord.evidenceLog[]`. */
export type PlanEvidenceRecord =
  | PlanReviewEvidenceRecord
  | ReviewVerdictEvidenceRecord
  | AcceptanceEvidenceRecord
  | EvidenceRunEvidenceRecord
  | MergeAuthorizationEvidenceRecord

/** #445: bounded role-filtered evidence metadata page; non-operators see only records for their own attempt. */
export interface PlanEvidencePage {
  total: number
  offset: number
  limit: number
  entries: PlanEvidenceRecord[]
  truncated: boolean
  nextOffset: number | null
  omitted: boolean
  evidenceSeq: number
  scope: 'operator' | 'own-attempts'
}

/** #445: per-node bound gate state projected by `mission.planDag.gateBindings`. */
export type PlanGateBinding =
  | { mode: 'legacy' }
  | {
      mode: 'bound'
      attemptId: string
      planRevision: number
      inputDigest: string
      attemptCurrent: boolean
      review: {
        applicable: boolean
        reviewId?: string
        status?: string
        mergeVerdict?: MergeVerdict
        reviewedCommit?: string
        problem?: string
        historicalReviewId?: string
        required?: boolean
      }
      acceptance:
        | { mode: 'not-applicable' }
        | { mode: 'legacy'; applicable: true }
        | { mode: 'bound'; applicable: boolean; missing?: boolean; tip?: string; problem?: string }
      evidence: {
        applicable: boolean
        mode: 'missing' | 'bound' | 'stale' | 'failing'
        runId?: string | null
        problem?: string
        required?: boolean
      }
      mergeAuthorization: null | { evidenceId: string; reviewedCommit: string; source: 'scheduler' | 'manual'; at: number }
    }

/**
 * #453: optional compact plan campaign-cycle pointer on schema v5 (additive,
 * no schema bump/migration). While `open` the complete authoritative ledgers
 * stay in `PlanStateRecord`. When the existing scheduler workflow completes,
 * `closed` records only the archive reference/digest after the complete
 * authority was moved to `archive/plan-cycles/<archiveId>.json`; a legal
 * extension (or an authority mutation such as a late quarantine after close)
 * reloads that archive before opening the next `seq` with `reopenedFrom`.
 * `reopenedFrom` also links a promoted next-cycle archive created when a
 * legitimate late record landed on still-hot authority after an archive-only
 * crash; the prior archive stays immutable in both cases.
 */
export interface PlanCycleRecord {
  seq: number
  status: 'open' | 'closed'
  openedAt: number
  closedAt?: number
  archiveId?: string
  archiveDigest?: string
  reopenedFrom?: string
}

/**
 * #453: complete authoritative payload moved as one immutable unit for a plan
 * cycle. Present fields are copied verbatim; absent fields are explicit legacy
 * absence (never fabricated as empty history).
 */
export interface PlanCycleAuthority {
  planRevision: number
  revisionLog?: PlanRevisionRecord[]
  attemptLog?: PlanAttemptRecord[]
  attemptSeq?: number
  evidenceLog?: PlanEvidenceRecord[]
  evidenceSeq?: number
  legacyResolutions?: PlanLegacyResolutionRecord[]
}

/**
 * #453: immutable archived plan-cycle document at
 * `<state-dir>/archive/plan-cycles/<archiveId>.json`. `authorityDigest` is the
 * canonical SHA-256 digest of the complete `authority` payload; readback,
 * reopen and legal extension validate it fail-closed before trusting any row.
 * First commit wins for an archive id: identical retry replays it, a genuinely
 * different payload is refused, and a close whose hot authority legitimately
 * diverged after an archive-only crash promotes the next `plan-cycle-<N+1>`.
 */
export interface PlanCycleArchiveDocument {
  archiveVersion: 1
  kind: 'plan-cycle'
  archiveId: string
  cycleSeq: number
  planRevision: number
  closedAt: number
  authority: PlanCycleAuthority
  authorityDigest: string
}

/**
 * #453: pure completeness verifier result over authoritative ledgers only
 * (`planAuthorityCompleteness(plan)` in `domain/plan/cycle.js`). It ignores
 * scheduler/turn/display projections and paging arguments; legacy absence is
 * explicit (`legacy.*`) and yields `complete:false`, never fabricated history.
 */
export interface PlanAuthorityCompleteness {
  complete: boolean
  legacy: { revisions: boolean; attempts: boolean; evidence: boolean }
  revisions: { retained: number; currentRevision: number; complete: boolean }
  attempts: { retained: number; attemptSeq: number; complete: boolean }
  evidence: { retained: number; evidenceSeq: number; complete: boolean }
  quarantine: { records: number; attemptsWithQuarantine: number; complete: boolean }
}

/** Additive optional `state.plan` slice (schema v5): revision, graph, review records and the #444/#445 authoritative ledgers. */
export interface PlanStateRecord {
  revision: number
  graph: { nodes: PlanGraphNode[]; edges: PlanGraphEdge[] }
  editSeq?: number
  reviewSeq?: number
  reviews?: PlanReviewRecord[]
  review?: Record<string, unknown> | null
  digest?: string
  updatedAt?: number
  /** #444: authoritative append-only cycle history; absent on legacy rc.4/rc.5 states. */
  revisionLog?: PlanRevisionRecord[]
  /** #445: monotonic scheduler attempt sequence; equals retained attemptLog length and never decrements. */
  attemptSeq?: number
  /** #445/#448/#453: authoritative attempt history including every ownership/fence/confirmed-stop/terminal/quarantine record; absent on legacy states. */
  attemptLog?: PlanAttemptRecord[]
  /** #445: monotonic evidence sequence; equals retained evidenceLog length and never decrements. */
  evidenceSeq?: number
  /** #445/#453: authoritative immutable plan/node evidence bindings; absent on legacy states. */
  evidenceLog?: PlanEvidenceRecord[]
  /** #452: append-only explicit operator attestations resolving legacy active-unowned nodes; absent until the first resolution. */
  legacyResolutions?: PlanLegacyResolutionRecord[]
  /** #453: optional compact campaign-cycle archive pointer; closed cycles hold no authoritative payload hot. */
  cycle?: PlanCycleRecord
}

/** One bounded scheduler attempt summary for a mission (#263). */
export interface SchedulerAttemptRecord {
  attemptId: string
  missionId: string
  role: 'worker' | 'reviewer'
  state: 'pending' | 'started' | 'settled' | 'failed' | 'cancelled' | 'died'
  createdAt?: number
  startedAt?: number
  endedAt?: number
  cause?: string
  detail?: string
  planRevision?: number
  stateAttemptId?: string
  claimedAt?: number
  /** #445: durable plan attempt id linked to this scheduler attempt projection. */
  planAttemptId?: string
}

/** One durable reviewer/merge scheduling hold; cleared only by explicit human/tower resume or edit. */
export interface SchedulerHoldRecord {
  missionId: string
  kind: string
  reason: string
  at: number
  planRevision?: number
  digest?: string
}

/** One durable, revalidated scheduler pending intent (action id is the spawn/merge idempotency token). */
export interface SchedulerPendingRecord {
  actionId: string
  kind: 'spawn-worker' | 'spawn-reviewer' | 'merge'
  missionId: string
  role?: 'worker' | 'reviewer'
  planRevision: number
  createdAt: number
  digest?: string
  claimedAt?: number
  deferredAt?: number
}

/**
 * One tracked scheduler run; `unverified` means Host liveness is unknown/unreadable and is never live proof.
 * #449/R487 F368-2: a run whose current plan attempt is `fenced` may survive here while Host still reports
 * the child live, but the scheduler projection still blocks the node as `terminating`/`awaiting-replacement`
 * with `plan-attempt-terminating`/`plan-attempt-stopped` attention and admits no action or duplicate launch.
 */
export interface SchedulerRunningRecord {
  missionId: string
  role: 'worker' | 'reviewer'
  actionId?: string | null
  attemptId?: string | null
  stateAttemptId?: string | null
  rosterName?: string | null
  agentId?: string | null
  startedAt?: number
  phase?: 'pending' | 'running' | 'unverified'
  source?: 'manual' | 'scheduler'
  planRevision?: number
  /** #445: durable plan attempt id linked to this scheduler running projection. */
  planAttemptId?: string | null
}

/** Additive optional `state.scheduler` projection and execution ledger (schema v5). */
export interface SchedulerStateRecord {
  workflow: {
    status: 'idle' | 'active' | 'paused' | 'completed'
    startedAt?: number | null
    pausedAt?: number | null
    pauseReason?: string | null
    campaignRevision?: number | null
    completedAt?: number | null
  }
  ready?: string[]
  blocked?: Array<{ missionId: string; reason: string; detail?: string; planRevision?: number }>
  running?: SchedulerRunningRecord[]
  queue?: Array<{ missionId: string; priority: number; enqueuedAt: number; waitedTicks: number; starved?: boolean }>
  attempts?: SchedulerAttemptRecord[]
  pending?: SchedulerPendingRecord[]
  holds?: SchedulerHoldRecord[]
  needsHuman?: Array<{ id: string; key: string; kind: string; missionId?: string; reason: string; at: number; planRevision?: number; resolved?: boolean }>
  attentionKeys?: string[]
  lastDecision?: Record<string, unknown> | null
  decisions?: Array<Record<string, unknown>>
  tickSeq?: number
  updatedAt?: number
}

export interface TowerState {
  schemaVersion: number
  revision: number
  base: string
  missions: Mission[]
  /** #263/#267: optional additive plan revision/graph/reviews slice on schema v5. */
  plan?: PlanStateRecord
  /** #263: optional additive scheduler projection/execution ledger on schema v5. */
  scheduler?: SchedulerStateRecord
  repoRoot?: string
  commonDir?: string
  createdAt?: number
  updatedAt?: number
  dirtyBase?: boolean
  /** Detected once at tower_init; null means "not detected yet" (#90). */
  caseInsensitive?: boolean | null
  towerAgentId?: string | null
  snapshotCommit?: string | null
  snapshotRef?: string | null
  /** #249: commit the configured base name pointed at at the last init/reanchor. */
  baseCommit?: string | null
  /** #249: annotated tag name carrying the same base commit, when one exists. */
  baseTag?: string | null
  /** #275: human-authorized git-init record; absent on legacy and ordinary init. */
  authorization?: InitAuthorization
  roster?: RosterEntry[]
  reviews?: Review[]
  findings?: Finding[]
  messages?: Array<Record<string, unknown>>
  /** #265: durable attempt ledger; optional so legacy documents stay valid. */
  attempts?: AttemptRecord[]
  /** #264 Phase 1 / F304-1: durable consumed `attemptId` tokens; never pruned with attempts. */
  attemptTokens?: AttemptTokenRecord[]
  /** #295: durable turn ledger; optional so legacy documents stay valid. */
  turns?: TurnRecord[]
  /** #259: optional durable job ledger (ADR 0013); legacy documents have none. */
  jobs?: JobRecord[]
  /** #259: monotonic job sequence that mints `job-<n>` ids; never decreases. */
  jobSeq?: number
  /** ADR 0025: optional durable automatic-event ledger (additive on schema v5). */
  events?: AutomaticEventRecord[]
  /** ADR 0025: monotonic event sequence that mints `evt-<n>` ids. */
  eventSeq?: number
  batches?: Array<Record<string, unknown>>
  legacySnapshots?: Array<Record<string, unknown>>
  legacyMaps?: Array<Record<string, unknown>>
  deliveries?: Array<Record<string, unknown>>
  mergeIntent?: Record<string, unknown> | null
  rebaseIntent?: Record<string, unknown> | null
  /** #266: single write-ahead forge intent for push/open/merge reconciliation; additive v5. */
  forgeIntent?: ForgeIntentRecord | null
  /** #266: monotonic forge intent sequence that mints `forge-<n>` ids. */
  forgeSeq?: number
  messageSeq?: number
  reviewSeq?: number
  findingSeq?: number
  batchSeq?: number
  deliverySeq?: number
}

// F12: schemastery's *type* helpers (`TypeS`, `TypeT`, ...) are declared in the
// global `Schemastery` namespace of its declaration file, not in the module's
// exports — the package only default-exports the `Schema` constructor. Import
// it for types so the augmentation is loaded before the reference below, and
// reference the namespace rather than a non-existent module member (which
// `tsc` only reports once `skipLibCheck` is off for this file).
import type {} from '@deepseek-ai/schemastery'

export type TowerConfig = Schemastery.TypeS<typeof import('../domain/config/schema.js').Config>

/** Counts rendered by mission summaries and the board. */
export interface TaskCounts {
  total: number
  done: number
  open: number
  dropped: number
}

/** Compact mission view returned by tower_plan/tower_status. */
export interface MissionSummary {
  id: string
  title: string
  kind: MissionKind
  status: MissionStatus
  scope: string[]
  deps: string[]
  owner: string | null
  worktree: MissionWorktree | null
  blockers: string[]
  tasks: TaskCounts
  scopeGeneration: number
  ownerGeneration: number
  pauseCause: string | null
  /** Whether the mission has stepped out of the widen ordering (#205). */
  deferred: boolean
  /** #251: full mission detail carries the bounded widen-request history. */
  widenRequests?: WidenRequestRecord[]
  reviewPolicy: ReviewPolicy
  mergedCommit: string | null
  mergedAt: number | null
  /** #266: explicit landing mode when stored on the mission (branch|pr); omitted on legacy rows. */
  landing?: LandingMode
  /** #266: persisted PR landing origin (`pr-tower` | `pr-external`) once merged through a PR. */
  landingOrigin?: LandingOrigin
  /** #266: PR identity, head SHA, observed checks and stale facts (public projection). */
  pr?: PullRequestRecord | null
  /** Survey projection: the commit the survey read (null for a build). */
  readCommit?: string | null
  /** Survey projection: the tracked-status fingerprint captured at plan time. */
  readDirty?: string[]
  /** Survey projection: the disposable detached sandbox path (null otherwise). */
  sandbox?: string | null
  /** Artifact projection: the declared deliverable paths (empty otherwise). */
  artifacts?: string[]
  /** Artifact projection: the human acceptance record (null until accepted). */
  acceptance?: MissionAcceptance | null
  /** Size of the completion report without loading its body; null when absent. */
  reportBytes: number | null
  /**
   * ADR 0027 (#359): inspection projection of the mission's latest spawn model
   * assignment: required actual/attempted route, requested alias, source,
   * attempts and outcome; `{known:false,status:'unknown'}` for legacy rows.
   */
  latestAssignment: ModelAssignmentView
  /**
   * #268: `tower_inspect` status view derives this from the mission's task list;
   * absent on replies that do not carry it (e.g. tower_plan/tower_complete).
   */
  execution?: MissionExecution
  /** #268: text of the in-progress task, or null; status view only. */
  taskInProgress?: string | null
  /**
   * #285: cancelled Tower calls in the last hour attributed to this mission;
   * tower_inspect status view only (0 when no cancellation is in the window).
   */
  cancellationsLastHour?: number
  updatedAt?: number
}

/** Full mission view returned by mission-scoped use cases. */
export interface MissionDetail extends Omit<MissionSummary, 'tasks'> {
  tasks: MissionTask[]
  notes: string[]
  completionReport: CompletionReport | null
  authorizationRef: string | null
  references: string[]
  reviewExemptionReason: string
  testRuns: TestRun[]
}

// ---------------------------------------------------------------------------
// #269 / ADR 0022: read-only Host `towerUi` projection over the Typert Gateway
// SRC channel. These are the wire shapes returned by `towerUi/snapshot` and
// `towerUi/taskDetail`; see docs/reference/tools.md for paging, bounds and the
// read-only contract. Every response is a plain JSON-safe object with no
// `undefined` members (absent optional values are `null`).
// ---------------------------------------------------------------------------

/** Why a live `towerUi` call returned no projection. */
export type TowerUiUnavailableReason = 'mode-off' | 'session-unavailable'

/** Request for `towerUi/snapshot` (`snapshot(request, signal)`). */
export interface TowerUiSnapshotRequest {
  /** Live session id; looked up lazily through `ctx.get('agents')?.get(sessionId)`. */
  sessionId: string
  /** Opaque cursor from a previous page's `nextCursor`; omit for the first page. */
  cursor?: string
  /** Page size: an integer from 1 through 100; omitted means 40. */
  limit?: number
}

/** Request for `towerUi/taskDetail` (`taskDetail(request, signal)`). */
export interface TowerUiTaskDetailRequest {
  /** Live session id; looked up lazily through `ctx.get('agents')?.get(sessionId)`. */
  sessionId: string
  /** Exact live mission id; any non-empty string (not only `M<n>`), at most 200 code points. */
  missionId: string
  /** 0-based task index. Omit for the mission expansion; a non-negative integer for one task. */
  taskIndex?: number
}

/** Task counts projected for one mission; `open` excludes `inProgress`. */
export interface TowerUiTaskCounts extends TaskCounts {
  inProgress: number
}

/** One row of the bounded live-mission snapshot page. */
export interface TowerUiMissionRow {
  id: string
  title: string
  kind: MissionKind
  status: MissionStatus
  /** Derived from the task list (`in_progress` task => `executing`), never persisted. */
  execution: MissionExecution
  owner: string | null
  tasks: TowerUiTaskCounts
  /** Epoch milliseconds, or null when the persisted mission has no updatedAt. */
  updatedAt: number | null
}

/**
 * Workspace-wide totals over every live mission (not only the current page):
 * `missions` counts live missions, `done` counts `completed`/`merged` missions,
 * `open` counts `planned`/`active`/`blocked`/`paused` missions (`abandoned` is
 * in neither), `inProgress` counts `in_progress` tasks across all live
 * missions, and `executing` counts missions whose derived execution is
 * `executing`.
 */
export interface TowerUiTotals {
  missions: number
  done: number
  open: number
  inProgress: number
  executing: number
}

/** Successful `towerUi/snapshot` page. */
export interface TowerUiSnapshot {
  active: true
  available: true
  /** Persisted `state.revision`; 0 when the state file is missing or has no usable revision. */
  revision: number
  totals: TowerUiTotals
  missions: TowerUiMissionRow[]
  /** Opaque continuation for the next page, or null on the last page. */
  nextCursor: string | null
  /** Present (true) only when an old cursor was reset because `revision` changed. */
  cursorReset?: true
}

/** `towerUi/snapshot` answer while Tower mode is off or the session is unavailable. */
export interface TowerUiSnapshotUnavailable {
  active: false
  available: false
  reason: TowerUiUnavailableReason
  revision: null
  missions: []
  nextCursor: null
  totals: TowerUiTotals
}

export type TowerUiSnapshotResult = TowerUiSnapshot | TowerUiSnapshotUnavailable

/** A bounded list projection: at most the first entries plus the persisted total. */
export interface TowerUiBoundedList {
  total: number
  entries: string[]
  truncated: boolean
}

/** One task row projected by `towerUi/taskDetail`. */
export interface TowerUiTaskItem {
  /** Original 0-based index in the mission task list. */
  index: number
  text: string
  status: MissionTask['status']
  /** `task.note` when it is a string, otherwise null. */
  note: string | null
}

/** Mission expansion returned by `towerUi/taskDetail` without `taskIndex`. */
export interface TowerUiMissionDetail {
  id: string
  title: string
  kind: MissionKind
  status: MissionStatus
  execution: MissionExecution
  owner: string | null
  updatedAt: number | null
  scope: TowerUiBoundedList
  blockers: TowerUiBoundedList
  tasks: TowerUiTaskCounts
}

/** Small mission summary returned alongside a single-task lookup. */
export interface TowerUiTaskMissionSummary {
  id: string
  title: string
  status: MissionStatus
  execution: MissionExecution
  owner: string | null
  updatedAt: number | null
}

/** `towerUi/taskDetail` answer when the mission is not in live state. */
export interface TowerUiTaskDetailMissing {
  active: true
  available: true
  revision: number
  missionId: string
  mission: null
  tasks: null
  task: null
}

/** `towerUi/taskDetail` mission expansion (no `taskIndex`). */
export interface TowerUiMissionExpanded {
  active: true
  available: true
  revision: number
  missionId: string
  mission: TowerUiMissionDetail
  tasks: TowerUiTaskItem[]
  /** True when the mission has more than 200 tasks and `tasks` holds the first 200. */
  tasksTruncated: boolean
}

/**
 * `towerUi/taskDetail` single-task lookup (`taskIndex` present). For an
 * existing mission whose task index is out of range, `mission` carries the
 * small summary and `task` is null; for a missing mission both are null.
 */
export interface TowerUiTaskLookup {
  active: true
  available: true
  revision: number
  missionId: string
  taskIndex: number
  task: TowerUiTaskItem | null
  mission: TowerUiTaskMissionSummary | null
}

export type TowerUiTaskDetail = TowerUiTaskDetailMissing | TowerUiMissionExpanded | TowerUiTaskLookup

/** `towerUi/taskDetail` answer while Tower mode is off or the session is unavailable. */
export interface TowerUiTaskDetailUnavailable {
  active: false
  available: false
  reason: TowerUiUnavailableReason
  revision: null
  missionId: string
  mission: null
  tasks: null
  task: null
}

export type TowerUiTaskDetailResult = TowerUiTaskDetail | TowerUiTaskDetailUnavailable

/** Frozen Typert Gateway SRC binding on the `towerUi` Host service instance. */
export interface TowerUiRemoteBinding {
  readonly service: TowerUiService
  readonly serviceKey: 'towerUi'
  readonly namespace: 'towerUi'
}

/**
 * The read-only `towerUi` Cordis service provided by the Host entry inside its
 * apply effect (#269). The Typert Gateway discovers the two marked prototype
 * methods as `towerUi/snapshot` and `towerUi/taskDetail`. Owner-only access is
 * declared through a frozen `resources` reader map on the remote-methods
 * descriptor: the reader deliberately returns an empty list, which the Gateway
 * treats as invalid resources and refuses non-owner peers with
 * `remote-access/denied` reason `resource-invalid` before any remoteAccess
 * policy decision; owner peers skip resource resolution and are allowed.
 */
export interface TowerUiService {
  readonly typertRemote: TowerUiRemoteBinding
  snapshot(request: TowerUiSnapshotRequest, signal?: AbortSignal): Promise<TowerUiSnapshotResult>
  taskDetail(request: TowerUiTaskDetailRequest, signal?: AbortSignal): Promise<TowerUiTaskDetailResult>
  /** Withdraw the service lifetime: clears the cache and cancels in-flight calls. */
  dispose(): void
}

export interface FindingSummary {
  id: string
  seq: number | null
  type: FindingType
  title: string
  severity: FindingSeverity | null
  status: FindingStatus
  missionId: string | null
  branch: string | null
  reportedBy: string | null
  /** #343: provenance and fix-link audit fields (null on records that predate them). */
  by?: string | null
  reportedByRole?: string | null
  at: number | null
  updatedAt: number | null
  closedAt: number | null
  fixedAt?: number | null
  fixCommit?: string | null
  resolvedBy?: string | null
}

/**
 * #368: one `tower_finding({op:"list", compact:true})` row. A whitelist of
 * follow-up identity/locator/status fields: long prose (`summary`, `details`,
 * `suggested_fix`, `notes`) and bookkeeping metadata are never included.
 * `missionId`/`location` appear only when present; `fixedAt` only when fixed.
 * A single-id read is always the complete stored finding, never this shape.
 */
export interface CompactFindingRow {
  id: string
  title: string
  type: FindingType
  severity: FindingSeverity | null
  status: FindingStatus
  missionId?: string
  location?: string
  fixCommit: string | null
  resolvedBy: string | null
  fixedAt?: number
}

/**
 * #280: the bounded, read-only note a child's successful Tower result carries
 * while the caller has unread mail (ADR 0015). `latest` is newest first, at most
 * three entries, each subject truncated to 60 characters; `broadcast` marks a
 * message addressed to `all`. Only `tower_inbox` consumes the mail.
 */
export interface InboxNote {
  unread: number
  latest: Array<{ from: string; subject: string; at: number; broadcast: boolean }>
}

/**
 * #358 / ADR 0026: the five roles that expose the same single `tower_script`
 * tool. Each role receives only its ACL-allowed generated `tower.*` bindings.
 */
export type TowerFacadeRole = 'tower' | 'worker' | 'reviewer' | 'survey' | 'survey-sandbox'

/** One `tower_script({ code, timeoutMs? })` input; strict, no repo selector. */
export interface TowerScriptInput {
  /** Async JavaScript body with top-level await, optional return or inspect(...). Max 12000 chars / 500 lines. */
  code: string
  /** Execution budget in ms, integer 1..120000 (default 60000). */
  timeoutMs?: number
}

/** Runtime failure kinds; parameter/schema/ACL errors instead reject the tool call. */
export type TowerScriptRuntimeErrorKind = 'exception' | 'timeout' | 'abort' | 'call-limit' | 'output-limit' | 'worker-exit' | 'invalid-output' | 'protocol'

export interface TowerScriptRuntimeError {
  kind: TowerScriptRuntimeErrorKind
  message: string
  code?: string
}

/** Outer result returned by the sole model-facing `tower_script` tool. */
export interface TowerScriptResult {
  ok: boolean
  /** Captured console/inspect/return output, or captured output plus the runtime error. */
  output: string
  error?: TowerScriptRuntimeError
}

/** Read: structured object returned unchanged. Action: `{ ok, output, fields, detached? }`. */
export interface TowerFacadeAction {
  ok: boolean
  output: string
  fields: Record<string, unknown>
  detached?: boolean
}

/** Accepted default-async handle for verify.run, test.run, mission.complete and mission.merge. */
export interface TowerFacadeDetached {
  ok: true
  detached: true
  fields: { jobId: string }
}

/** Every strict camelCase `resource.verb` method generated from the one ACL matrix. */
export type TowerScriptMethod = typeof import('../domain/facade/acl.js').FACADE_METHOD_NAMES[number]

export interface ToolDefinition {
  name: string
  description: string
  parameters: { type: 'object'; properties: Record<string, unknown>; required?: string[] }
  execute(args: Record<string, unknown>, exec: { agent?: { id?: string } }): Promise<unknown>
}

/** Owned Tower mode state exposed as the `tower` Cordis service. */
export interface ModeStateService {
  has(key: string): boolean
  get(key: string): unknown
  set(key: string, value: unknown): this
  delete(key: string): boolean
  values(): IterableIterator<unknown>
  entries(): IterableIterator<[string, unknown]>
  replace(entries?: Iterable<[string, unknown]>): void
  clear(): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tower?: ModeStateService
    /** #269: read-only Tower projection exposed through the Typert Gateway. */
    towerUi?: TowerUiService
  }
}

import type { Static, TSchema } from '@sinclair/typebox'

export type DefineTool = <S extends TSchema>(
  ctx: any,
  definition: {
    name: string
    description: string
    parameters: S
    // #163/#274/#277: the runtime resolves the repository once from the session
    // cwd and hands the root to the handler under a private Symbol key, so no
    // input schema advertises `repoRoot` and no handler argument carries it.
    // The 3.0.0 tool contract has no explicit `repoRoot` parameter.
    execute(args: Static<S>, exec: any): Promise<unknown>
    aliases?: any
    requiresMissionId?: any
    // #163 Phase 5: role-owned tools register a role predicate and denial hint.
    roles?: readonly string[]
    allowTowerExecution?: boolean
    // #163 Phase 3: a dispatcher (tower_inspect) can validate operation-specific
    // arguments before authorization, so bad input is invalid-argument.
    validateArgs?: (args: Static<S>) => void
    board?: any
    // #259/F297-1: explicit read-only classification for durable-job
    // reconciliation. True or a predicate over normalized args marks a pure
    // read that must never reconcile/write; omitted defaults to mutating.
    readOnly?: boolean | ((args: Static<S>) => boolean)
    output?: any
  },
) => void
