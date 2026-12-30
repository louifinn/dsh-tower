// The single tower_script method ACL matrix (ADR 0026, #358).
//
// One pure table is the source for enforcement, per-role generated bindings
// and the generated method reference. There is no second exposure list: a
// method missing here is `unknown-method`, a known method outside the caller's
// role is `not-authorized`, and a disabled optional component removes its
// methods from every role (including tower). `tower` may call every available
// method, still subject to the ownership/state checks each handler performs.
// @ts-check
import { FACADE_METHOD_ACL, FACADE_ROLES } from '../facade-contract.js'

const ALL = FacadeRoles()
function FacadeRoles() {
  return Object.freeze([...FACADE_ROLES])
}
const TOWER = Object.freeze(['tower'])
const TOWER_WORKER = Object.freeze(['tower', 'worker'])
const WORKER_READS = Object.freeze(['tower', 'worker'])
const TOWER_REVIEWER = Object.freeze(['tower', 'reviewer'])
const TOWER_WORKER_REVIEWER = Object.freeze(['tower', 'worker', 'reviewer'])
const OWN_MISSION_ROLES = Object.freeze(['tower', 'worker', 'survey', 'survey-sandbox'])
const SEND_ROLES = Object.freeze(['tower', 'worker', 'reviewer'])

/** Access classes documented by ADR 0026. Reads return objects; the rest are actions. */
export const FACADE_ACCESS_CLASSES = Object.freeze(['read', 'write', 'action', 'admin'])

/**
 * @param {{
 *   access: 'read'|'write'|'action'|'admin',
 *   roles: readonly string[],
 *   ownership: string,
 *   handler: string,
 *   resolveAs?: string,
 *   component?: string | null,
 *   asyncDefault?: boolean,
 *   humanGate?: boolean,
 *   summary: string,
 *   fields: Record<string, any>,
 * }} row
 */
function method(row) {
  const [namespace, verb] = row.handler.split('.')
  return Object.freeze({
    access: row.access,
    roles: Object.freeze([...row.roles]),
    ownership: row.ownership,
    handler: row.handler,
    resolveAs: row.resolveAs ?? legacyNameFor(row.handler),
    component: row.component ?? null,
    asyncDefault: row.asyncDefault === true,
    humanGate: row.humanGate === true,
    summary: row.summary,
    fields: Object.freeze(row.fields),
    namespace,
    verb,
  })
}

/** Legacy internal handler name used for repository-resolution diagnostics. @param {string} handler @returns {string} */
function legacyNameFor(handler) {
  return (/** @type {Record<string, string>} */ ({
    'repo.init': 'tower_init',
    'repo.adopt': 'tower_init',
    'repo.status': 'tower_inspect',
    'repo.gate': 'tower_inspect',
    'repo.doctor': 'tower_inspect',
    'repo.cleanup': 'tower_inspect',
    'repo.teardown': 'tower_teardown',
    'mission.plan': 'tower_plan',
    'mission.list': 'tower_inspect',
    'mission.get': 'tower_inspect',
    'mission.update': 'tower_mission',
    'mission.updateMany': 'tower_mission',
    'mission.accept': 'tower_mission',
    'mission.complete': 'tower_complete',
    'mission.diff': 'tower_inspect',
    'mission.preflight': 'tower_inspect',
    'mission.findings': 'tower_inspect',
    'mission.requestWiden': 'tower_mission',
    'mission.resolveWiden': 'tower_mission',
    'mission.foldNotes': 'tower_mission',
    'mission.merge': 'tower_merge',
    'mission.rebase': 'tower_rebase',
    'mission.planDag': 'tower_inspect',
    'mission.schedulerStatus': 'tower_inspect',
    'mission.hotEdit': 'tower_mission',
    'mission.pauseScheduler': 'tower_mission',
    'mission.resumeScheduler': 'tower_mission',
    'mission.requestPlanReview': 'tower_mission',
    'mission.revisePlan': 'tower_mission',
    'agent.spawn': 'tower_spawn',
    'agent.takeover': 'tower_spawn',
    'agent.roster': 'tower_inspect',
    'agent.get': 'tower_inspect',
    'agent.transcript': 'tower_inspect',
    'agent.send': 'tower_send',
    'agent.interrupt': 'tower_interrupt',
    'agent.confirmStop': 'tower_interrupt',
    'agent.returnForRetry': 'tower_spawn',
    'agent.releaseWithoutRetry': 'tower_spawn',
    'agent.releaseOwnership': 'tower_spawn',
    'agent.cancelUnlaunchedAttempt': 'tower_spawn',
    'agent.resolveLegacy': 'tower_spawn',
    'inbox.list': 'tower_inbox',
    'inbox.ack': 'tower_inbox',
    'review.submit': 'tower_review',
    'finding.report': 'tower_finding',
    'finding.list': 'tower_finding',
    'finding.update': 'tower_finding',
    'verify.run': 'tower_verify',
    'verify.record': 'tower_mission',
    'test.run': 'tower_test',
    'job.list': 'tower_inspect',
    'job.get': 'tower_inspect',
    'lock.status': 'tower_recover',
    'lock.clearStale': 'tower_recover',
    'lock.clearWorkspace': 'tower_recover',
    'rule.set': 'tower_mission',
    'batch.status': 'tower_batch',
    'batch.create': 'tower_batch',
    'batch.close': 'tower_batch',
    'batch.abandon': 'tower_batch',
    'lease.status': 'tower_resource',
    'lease.acquire': 'tower_resource',
    'lease.release': 'tower_resource',
    'import.snapshot': 'tower_import',
    'import.map': 'tower_import',
    'import.status': 'tower_import',
    'landing.status': 'tower_inspect',
    'landing.open': 'tower_merge',
    'landing.sync': 'tower_merge',
    'landing.land': 'tower_merge',
  }))[handler] ?? 'tower_inspect'
}

/** @param {string} description @param {Record<string, any>} [extra] */
const str = (description, extra = {}) => ({ type: 'string', description, ...extra })
/** @param {string} description @param {Record<string, any>} [extra] */
const bool = (description, extra = {}) => ({ type: 'boolean', description, ...extra })
/** @param {string} description @param {Record<string, any>} [extra] */
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra })
/** @param {string} description @param {Record<string, any>} [extra] */
const arr = (description, extra = {}) => ({ type: 'array', description, ...extra })
/** @param {string} description @param {Record<string, any>} [extra] */
const obj = (description, extra = {}) => ({ type: 'object', description, ...extra })
/** @param {Record<string, any>} spec @returns {Record<string, any>} */
const opt = (spec) => ({ ...spec, optional: true })

/** Input contract per method, strictly camelCase; every key not listed is refused. */
export const FACADE_INPUTS = Object.freeze({
  'repo.init': {
    base: opt(str('Local base branch; defaults to the checked-out branch.')),
    autoGitInit: opt(bool('With init.autoGitInit enabled, let DSH ask a human before git init at the cwd.')),
    snapshotDirty: opt(bool('Snapshot uncommitted tracked changes as the mission baseline.')),
    reanchor: opt(bool('Update the recorded base when no mission is active.')),
  },
  'repo.adopt': {
    retireMissing: opt(bool('Retire provably missing agents (default true); false marks them missing.')),
    retireUnreadable: opt({ type: ['boolean', 'string'], description: 'Operator retirement for a live row whose parent catalog could not be read.' }),
    confirm: opt(str('Required literal RETIRE_UNREADABLE_CATALOG with retireUnreadable.')),
  },
  'repo.status': {
    offset: opt(int('Mission list offset (default 0).', { min: 0 })),
    limit: opt(int('Mission list page size (default 20, max 100).', { min: 1, max: 100 })),
    includeArchived: opt(bool('Append archived terminal mission summaries.')),
    format: opt(str('markdown returns the MISSIONS.md board text.', { enum: ['json', 'markdown'] })),
    fields: opt(arr('Keep only these keys of each mission row.', { items: 'string' })),
    sinceRevision: opt(int('Only rows changed after this revision.', { min: 0 })),
  },
  'repo.gate': {
    offset: opt(int('Mission list offset (default 0).', { min: 0 })),
    limit: opt(int('Mission list page size (default 20, max 100).', { min: 1, max: 100 })),
    includeArchived: opt(bool('Include archived summaries in the digest.')),
    fields: opt(arr('Keep only these keys of each mission row.', { items: 'string' })),
  },
  'repo.doctor': {
    checks: opt(bool('Only the check rows, without diagnostics.')),
    compact: opt(bool('Summary with counts and non-passing rows only.')),
  },
  // #406: read-only cleanup baseline; strict empty input (no config overrides).
  'repo.cleanup': {},
  'repo.teardown': {
    force: opt(bool('Remove worktrees that contain uncommitted changes (never a live agent).')),
    exclude: opt(arr('Mission ids to keep.', { items: 'string' })),
    orphans: opt(bool('Sweep unreferenced clean worktrees under the worktree root.')),
    dryRun: opt(bool('Preview decisions without changing disk or state.')),
    full: opt(bool('Return full objects instead of the compact summary.')),
  },
  'mission.plan': {
    missions: arr('Missions to create, in intended order.', { required: true }),
    dryRun: opt(bool('Preview the plan without writing state or bumping revision.')),
  },
  'mission.list': {
    offset: opt(int('Mission list offset (default 0).', { min: 0 })),
    limit: opt(int('Mission list page size (default 20, max 100).', { min: 1, max: 100 })),
    includeGate: opt(bool('Compute gate digests for missions on this page.')),
    includeArchived: opt(bool('Append archived terminal mission summaries.')),
    fields: opt(arr('Keep only these keys of each mission row.', { items: 'string' })),
    sinceRevision: opt(int('Only rows changed after this revision.', { min: 0 })),
  },
  'mission.get': {
    missionId: str('Mission id, e.g. M1.', { required: true }),
    reviews: opt(str('Review projection: none, verdicts (default) or full.', { enum: ['none', 'verdicts', 'full'] })),
    detailFields: opt(arr('Keep exactly these top-level keys of detail; must be a non-empty list of field names.', { items: 'string', minItems: 1 })),
  },
  'mission.update': {
    missionId: str('Mission id, e.g. M1.', { required: true }),
    status: opt(str('New lifecycle status for non-plan legacy missions: planned, active, completed, blocked, paused, merged or abandoned. On plan-bearing nodes direct lifecycle patches are refused with guidance to mission.hotEdit, scheduler gates or ownership-aware execution.', { enum: ['planned', 'active', 'completed', 'blocked', 'paused', 'merged', 'abandoned'] })),
    note: opt(str('Append a decision-log note.')),
    blocker: opt(str('Report a blocker (also sets status to blocked).')),
    clearBlockers: opt(bool('Clear all recorded blockers.')),
    taskDone: opt(str('Mark the first open task containing this text as done.')),
    taskDrop: opt(str('Mark the first open task containing this text as dropped.')),
    taskDropReason: opt(str('Required with taskDrop: why the task is dropped.')),
    taskAdd: opt(arr('Append 1-20 open task strings.', { items: 'string', minItems: 1, maxItems: 20 })),
    taskStart: opt(str('Start the first task containing this text.')),
    taskStop: opt(str('Return the in-progress task to open.')),
    scope: opt({ type: 'any', description: 'Full relative-glob array or additive { add, remove } patch. On plan-bearing nodes generic scope patches are refused because they can reopen completed work without an accepted revision; use mission.hotEdit retask scope instead.' }),
    allowMissingScope: opt(bool('Accept scope entries matching no tracked file yet.')),
    deferred: opt(bool('Tower: step a planned/active mission out of the overlap check, or false to rejoin.')),
    widen: opt(obj('Tower: how a scope widen treats conflicting neighbours.')),
    pauseCause: opt(str('With status paused: why the mission was paused: user, failure, resource or dependency.', { enum: ['user', 'failure', 'resource', 'dependency'] })),
    authorization: opt(str('Audit reference recorded when resuming a user-paused mission.')),
    landing: opt(str('Landing mode: branch or pr. Tower-only edit; workers get not-authorized. PR requires forge provider/remote/credential and Tower review gate; editable only while the mission is not in progress and before any PR/forge intent exists.', { enum: ['branch', 'pr'] })),
    checkpoint: opt(obj('Tower: record a bounded checkpoint at the mission branch tip.')),
    full: opt(bool('Return full mission objects instead of the compact summary.')),
  },
  'mission.updateMany': {
    missions: arr('Missions to update atomically; each item carries missionId and strictly camelCase per-mission update fields.', { required: true, minItems: 1 }),
    atomic: opt(bool('true (default) applies all-or-nothing; false applies in order and reports each.')),
    full: opt(bool('Return full mission objects instead of compact summaries.')),
  },
  'mission.accept': {
    missionId: str('Artifact mission id to accept at its committed tip.', { required: true }),
    acceptNote: opt(str('Optional note stored on the acceptance record.')),
    full: opt(bool('Return the full mission object.')),
  },
  'mission.complete': {
    missionId: str('Mission id, e.g. M1.', { required: true }),
    report: str('Full completion report for the tower and the next review round.', { required: true }),
    result: opt(obj('Survey evidence: { paths?, symbols?, plan?, notes? }.')),
    checks: opt(arr('Evidence ledger entries { name, command?, exitCode?, evidence?, runId?, redProofId? }.')),
    files: opt(arr('Repository-relative paths touched.', { items: 'string' })),
    resolves: opt(arr('Finding ids this mission resolves.', { items: 'string' })),
    async: opt(bool('Default true: return a detached job handle. async:false returns the synchronous result.')),
  },
  'mission.diff': {
    missionId: str('Mission id, e.g. M1.', { required: true }),
    maxBytes: opt(int('Patch cap in bytes (default 65536).', { min: 1024 })),
    stat: opt(bool('Per-file counts, no patch.')),
  },
  'mission.preflight': {
    missionId: str('Mission id, e.g. M1.', { required: true }),
    plan: opt(bool('Resolve the ordered blocker plan (default true).')),
  },
  'mission.findings': {
    missionId: str('Mission id whose review findings to read.', { required: true }),
  },
  'mission.requestWiden': {
    missionId: str('Mission id requesting wider scope.', { required: true }),
    scope: { type: 'any', required: true, description: 'Requested scope paths or { add, remove } patch.' },
    reason: str('Why the mission needs the wider scope.', { required: true }),
    allowMissingScope: opt(bool('Accept requested paths matching no tracked file yet.')),
    full: opt(bool('Return the full mission object.')),
  },
  'mission.resolveWiden': {
    missionId: str('Mission id that owns the pending request.', { required: true }),
    requestId: str('Pending request id, e.g. wreq-M1-1.', { required: true }),
    approve: bool('true applies the requested paths atomically; false declines.', { required: true }),
    mode: opt(str('Approval conflict policy: defer-conflicts (default) or refuse.', { enum: ['defer-conflicts', 'refuse'] })),
    status: opt(str('keepStatus (default) keeps the mission status.', { enum: ['keepStatus'] })),
    dryRun: opt(bool('Preview without writing state.')),
    full: opt(bool('Return the full mission object.')),
  },
  'mission.foldNotes': {
    missionId: str('Mission id whose open review notes to fold.', { required: true }),
    full: opt(bool('Return the full mission object.')),
  },
  'mission.merge': {
    missionId: str('Mission id whose branch to merge into the base.', { required: true }),
    timeoutMs: opt(int('Optional merge command timeout in milliseconds.', { min: 1000 })),
    record: opt(obj('Tower override record { reason, commits? } for an already-shipped branch.')),
    full: opt(bool('Return full objects instead of compact summaries.')),
    async: opt(bool('Default true: return a detached job handle. async:false returns the synchronous result.')),
  },
  'mission.rebase': {
    missionId: str('Mission id whose branch to rebase.', { required: true }),
    externalTip: opt(bool('Read-only inspection of the branch tip versus the recorded tip.')),
    adoptTip: opt(bool('Re-record the real branch tip as the reviewed/rebased tip.')),
    continue: opt(bool('Finish a recorded rebase conflict.')),
    abort: opt(bool('Abandon a recorded rebase conflict.')),
  },
  // #263 / #267 (M326, ADR 0018/0021): plan DAG / scheduler / plan-review
  // surfaces are tower_script resource.verb methods only — no dedicated tool.
  'mission.planDag': {
    offset: opt(int('Graph node page offset (default 0).', { min: 0 })),
    limit: opt(int('Bounded page size for graph nodes and status lists (default 50, max 200).', { min: 1, max: 200 })),
    includeGraph: opt(bool('Include graph nodes/edges (default true); false returns revision and scheduler state only.')),
    revision: opt(int('Retrieve and replay one retained authoritative plan revision: returns planReplay with its canonical snapshot and (tower only) full metadata. Missing/legacy revisions report available:false; nothing is fabricated.', { min: 1 })),
    revisionOffset: opt(int('Authoritative revision metadata page offset (default 0); paging never trims the retained ledger.', { min: 0 })),
    revisionLimit: opt(int('Bounded authoritative revision metadata page size (default 20, max 100). planRevisions.total/truncated still report the complete retained count.', { min: 1, max: 100 })),
    attemptId: opt(str('Retrieve one retained authoritative scheduler attempt: returns planAttempt with its frozen inputSnapshot and digest. Non-operators see only their own attempt; others report available:false.', { maxLength: 260 })),
    attemptOffset: opt(int('Authoritative attempt metadata page offset (default 0); paging never trims the retained attempt ledger.', { min: 0 })),
    attemptLimit: opt(int('Bounded authoritative attempt metadata page size (default 20, max 100). planAttempts.total/truncated still report the complete visible count.', { min: 1, max: 100 })),
    evidenceOffset: opt(int('Authoritative plan evidence metadata page offset (default 0); paging never trims the retained evidence ledger.', { min: 0 })),
    evidenceLimit: opt(int('Bounded authoritative plan evidence metadata page size (default 20, max 100). Non-operators see only records for their own attempt.', { min: 1, max: 100 })),
    auditOffset: opt(int('Operator ownership-audit page offset (default 0). Pass auditOffset and/or auditLimit to opt in to the ownershipAudit field; default planDag output omits it to preserve the existing Host budget. Supplying either returns complete totals/truncated/nextOffset markers alongside the bounded page. Non-operators never receive the operator audit.', { min: 0 })),
    auditLimit: opt(int('Operator ownership-audit page size over durable attempts/nodes (default 10, max 50). Each entry exposes ordered actions preview plus complete fence/confirmed-stop freshness/observation/quarantine/terminal-receipt/required-action facts; further actions page through attemptId with actionOffset/actionLimit.', { min: 1, max: 50 })),
    actionOffset: opt(int('Ordered operator audit action page offset for one attemptId replay (default 0); non-operators never receive the operator action stream.', { min: 0 })),
    actionLimit: opt(int('Ordered operator audit action page size for one attemptId replay (default 50, max 200); actionsTotal/truncated/nextOffset never hide remaining authoritative actions.', { min: 1, max: 200 })),
  },
  'mission.schedulerStatus': {},
  'mission.hotEdit': {
    expectedRevision: int('Compare-and-set expected plan revision from mission.planDag; a mismatch refuses with plan-revision-conflict.', { required: true, min: 0 }),
    operations: arr('Atomic hot-edit operations: add, remove, rewire, retitle, retask, pause, resume, defer, annotate (all-or-nothing).', { required: true, items: 'object', minItems: 1, maxItems: 32 }),
    note: opt(str('Optional decision-log note recorded with the edit and activity.', { maxLength: 4000 })),
  },
  'mission.pauseScheduler': {
    reason: opt(str('Why automatic advancement is paused.', { maxLength: 300 })),
  },
  'mission.resumeScheduler': {
    note: opt(str('Optional decision-log note recorded with the resume.', { maxLength: 4000 })),
  },
  'mission.requestPlanReview': {
    expectedRevision: opt(int('Optional expected plan revision CAS; a mismatch refuses with plan-revision-conflict.', { min: 0 })),
  },
  'mission.revisePlan': {
    expectedRevision: opt(int('Optional expected plan revision CAS for the human decision.', { min: 0 })),
    edits: opt(arr('Proposed hot-edit operations the human may approve (revise applies them atomically through the same transaction as mission.hotEdit, then re-runs review).', { items: 'object', maxItems: 32 })),
    opinion: opt(str('Optional proposed human opinion carried into the next reviewer round with previous findings.', { maxLength: 2000 })),
  },
  'agent.spawn': {
    missionId: str('Mission id to staff.', { required: true }),
    role: opt(str('worker or reviewer.', { enum: ['worker', 'reviewer'] })),
    name: opt(str('Unique roster name; defaults to <role>-<missionId>.')),
    instructions: opt(str('Extra tower instructions; with context "tower" the required bounded summary.')),
    worktreeRoot: opt(str('Optional absolute parent directory for the worktree.')),
    includeDirtyBase: opt(bool('Use the recorded snapshotCommit baseline when true (default true).')),
    context: opt(str('fresh (default), worker:<name>, or tower.')),
    environment: opt(str('With context worker:<name>: auto (default), reuse or recreate.', { enum: ['auto', 'reuse', 'recreate'] })),
    attemptId: opt(str('Optional caller-supplied idempotency token.')),
    spawnModel: opt(str('Per-spawn model selection: a profile-defined spawn.models alias, or "inherit" to follow the tower/parent current model. Omit for the role default. Only agent.spawn and agent.takeover accept it.')),
    reason: opt(str('Optional bounded audit reason recorded on the manual-owned plan attempt this spawn, warm resume or takeover registers.', { maxLength: 400 })),
    callRef: opt(str('Optional bounded call/session reference recorded in the plan ownership audit action this spawn registers or this takeover transfers (max 200). Omit on live takeover to record the operator session and on non-plan legacy missions it is ignored.', { maxLength: 200 })),
    full: opt(bool('Return full objects.')),
  },
  'agent.takeover': {
    missionId: str('Mission id to take over. On a plan node a live scheduler-owned attempt is transferred in place to manual ownership (same attempt id, worker keeps running) and an unstarted planned node gets a fresh manual-owned attempt with its unclaimed scheduler intents atomically superseded. On non-plan legacy missions this replaces a stale live roster entry that is no longer running.', { required: true }),
    role: opt(str('worker or reviewer; on a live plan attempt it must match the attempt role (default worker).', { enum: ['worker', 'reviewer'] })),
    name: opt(str('Roster name of the stale entry to replace on non-plan legacy missions; ignored for a live plan transfer.')),
    instructions: opt(str('Extra tower instructions for the replacement on non-plan legacy missions or a fresh manual attempt on an unstarted planned node.')),
    worktreeRoot: opt(str('Optional absolute parent directory for the worktree.')),
    includeDirtyBase: opt(bool('Use the recorded snapshotCommit baseline when true.')),
    spawnModel: opt(str('Per-spawn model selection for the replacement or fresh manual attempt: a profile-defined spawn.models alias, or "inherit". Omit for the role default. Only agent.spawn and agent.takeover accept it.')),
    reason: opt(str('Optional bounded audit reason recorded in the ownership transfer or acquire action this takeover performs on a plan node.', { maxLength: 400 })),
    callRef: opt(str('Optional bounded call/session reference recorded in the ownership transfer or acquire audit action; omit to record the operator session reference for a live transfer or the operational attempt reference for a fresh manual attempt.', { maxLength: 200 })),
    full: opt(bool('Return full objects.')),
  },
  'agent.roster': {
    tail: opt(int('Newest roster rows to return (1-50).', { min: 1, max: 50 })),
  },
  'agent.get': {
    agent: str('Roster agent name or agent id.', { required: true }),
    tail: opt(int('Newest bounded activity entries (1-50).', { min: 1, max: 50 })),
    compact: opt(bool('Identity-only summary plus bounded activity.')),
  },
  'agent.transcript': {
    agent: str('Roster agent name or agent id.', { required: true }),
    limit: opt(int('Bounded activity entries (1-50, default 20).', { min: 1, max: 50 })),
  },
  'agent.send': {
    to: str('Recipient roster name, "tower" or "all".', { required: true }),
    subject: str('One-line subject.', { required: true }),
    body: str('Full message body (markdown).', { required: true }),
    scope: opt(str('Optional scope tag, e.g. the mission id.')),
    preempt: opt(bool('Tower-only: preempt the recipient in-flight turn so the message takes effect; never stops the agent.')),
    wake: opt(bool('Start a turn for a stopped recipient by delivering the persisted message. On a plan node an eligible wake registers a fresh manual-owned attempt before delivery; steering a running owned attempt changes nothing.')),
    consentRef: opt(str('Optional audit reference recording who consented to this instruction.')),
    reason: opt(str('Optional bounded audit reason recorded on the fresh manual-owned plan attempt an eligible wake registers.', { maxLength: 400 })),
  },
  'agent.interrupt': {
    to: opt(str('Roster name to interrupt.')),
    agentId: opt(str('Agent/session id to interrupt (alternative to to).')),
    reason: opt(str('Why the agent is being interrupted. On a plan-attempt-bound row this bounded reason is recorded in the durable fence/action record before any Host cancellation.')),
  },
  'agent.confirmStop': {
    attemptId: str('Fenced plan attempt id whose stop should be confirmed from a fresh authoritative Host catalog observation bound to that attempt identity. Never confirm from timeout, callback return/error, roster/catalog absence, unreadable catalog, restart or the fence alone.', { required: true, maxLength: 260 }),
  },
  'agent.returnForRetry': {
    attemptId: str('Held manual plan attempt id: the current attempt whose terminal outcome is failed/interrupted/cancelled after started execution, or the current fenced manual attempt with confirmedStop evidence. Stale/superseded, active/live, unconfirmed-fenced, scheduler-owned and unknown ids are refused without mutation.', { required: true, maxLength: 260 }),
    reason: str('Required non-empty bounded operator reason recorded with the audited return choice.', { required: true, minLength: 1, maxLength: 400 }),
    callRef: opt(str('Optional bounded call/session reference recorded in the audited choice action (max 200); omit to record the operator session or a deterministic per-choice reference.', { maxLength: 200 })),
  },
  'agent.releaseWithoutRetry': {
    attemptId: str('Held manual plan attempt id whose failed/interrupted/cancelled or confirmed-stopped claim is deliberately released without retry. Active, unconfirmed-fenced, scheduler-owned, stale, unknown and terminal-node targets are refused without mutation.', { required: true, maxLength: 260 }),
    reason: str('Required non-empty bounded operator reason recorded with the audited no-retry release.', { required: true, minLength: 1, maxLength: 400 }),
    callRef: opt(str('Optional bounded call/session reference recorded in the audited no-retry release (max 200).', { maxLength: 200 })),
  },
  'agent.releaseOwnership': {
    attemptId: str('Held manual plan attempt id whose ownership claim label is released without changing the node lifecycle or gates. Active/live, unconfirmed-fenced, scheduler-owned, stale, unknown and terminal-node targets are refused without mutation.', { required: true, maxLength: 260 }),
    reason: str('Required non-empty bounded operator reason recorded with the audited ownership-only release.', { required: true, minLength: 1, maxLength: 400 }),
    callRef: opt(str('Optional bounded call/session reference recorded in the audited ownership-only release (max 200).', { maxLength: 200 })),
  },
  'agent.cancelUnlaunchedAttempt': {
    attemptId: str('Active current scheduler-owned plan attempt PROVEN never to have requested a Host launch: no linked operational attempt/roster reservation exists, or the linked operational attempt is still started with endedAt:null, no child id/cause/code and no roster reservation row (the real post-beginAttempt linked shape). Identity-recorded, reserved/activation-possible, ended/bound operational rows, manual-owned, fenced, terminal and stale/unknown targets are refused without mutation.', { required: true, maxLength: 260 }),
    reason: str('Required non-empty bounded operator reason recorded with the audited cancel-unlaunched recovery action.', { required: true, minLength: 1, maxLength: 400 }),
    callRef: opt(str('Optional bounded call/session reference recorded with the audited cancel-unlaunched recovery action (max 200).', { maxLength: 200 })),
  },
  'agent.resolveLegacy': {
    missionId: str('Plan node id of an unresolved legacy active-unowned record (raw active status with no durable attempt or ownership provenance) to resolve explicitly. Missing/unknown/non-plan/owned/paused/completed/terminal targets are refused without mutation.', { required: true, maxLength: 128 }),
    outcome: str('Explicit operator attestation: stopped applies the existing paused-for-future-work lifecycle (pauseCause "user"); abandoned applies the existing abandon lifecycle (terminal). Neither mints an attempt, owner, confirmed stop, plan revision, snapshot, evidence or Host launch.', { required: true, enum: ['stopped', 'abandoned'] }),
    reason: str('Required non-empty bounded operator reason recorded in the durable legacy-resolution attestation; blank or overlong values are refused before mutation.', { required: true, minLength: 1, maxLength: 400 }),
    callRef: opt(str('Optional bounded call/session reference recorded in the durable attestation (max 200).', { maxLength: 200 })),
  },
  'inbox.list': {
    limit: opt(int('Max messages to return (default 20), newest first.', { min: 1 })),
    includeRead: opt(bool('Include previously acknowledged messages for history lookup.')),
  },
  'inbox.ack': {
    limit: opt(int('Max messages to acknowledge and return (default 20).', { min: 1 })),
    includeRead: opt(bool('Include previously acknowledged messages in the returned page.')),
  },
  'review.submit': {
    missionId: str('Mission id being reviewed.', { required: true }),
    status: str('Verdict: clean, p1-Nitems or p2-Nitems.', { required: true, pattern: '^(clean|p[12]-[0-9]+items)$' }),
    merge: str('Merge recommendation: merge, fix-then-merge or hold.', { required: true, enum: ['merge', 'fix-then-merge', 'hold'] }),
    findings: arr('Structured findings; [] when clean.', { required: true }),
    checks: opt(arr('Checklist items verified.', { items: 'string' })),
    notes: opt(arr('Non-blocking observations (at most 10).', { items: 'string' })),
    decision: str('Reasoning behind the verdict.', { required: true }),
    breakGlassReason: opt(str('Tower-only exceptional self-review justification.')),
    request: opt(obj('Optional widen request recorded atomically with the verdict.')),
  },
  'finding.report': {
    type: str('Finding category: bug, improve, vuln or idea.', { required: true, enum: ['bug', 'improve', 'vuln', 'idea'] }),
    title: str('Short finding title.', { required: true }),
    severity: opt(str('Optional severity: low, medium, high or critical.', { enum: ['low', 'medium', 'high', 'critical'] })),
    summary: str('What was found, in a sentence or two.', { required: true }),
    location: opt(str('File or symbol the finding concerns.')),
    details: str('Full details: evidence, reproduction, impact.', { required: true }),
    suggestedFix: str('What you would do about it.', { required: true }),
    missionId: opt(str('Mission id to relate the finding to.')),
  },
  'finding.list': {
    id: opt(str('Read one finding by id.')),
    status: opt(str('Filter by status: open, triaged, fixed, wontfix or all.', { enum: ['open', 'triaged', 'fixed', 'wontfix', 'all'] })),
    type: opt(str('Filter by type: bug, improve, vuln or idea.', { enum: ['bug', 'improve', 'vuln', 'idea'] })),
    severity: opt(str('Filter by severity: low, medium, high or critical.', { enum: ['low', 'medium', 'high', 'critical'] })),
    missionId: opt(str('Filter by related mission.')),
    resolvedBy: opt(str('Only findings fixed by this mission.')),
    open: opt(bool('Only findings that are not fixed or wontfix.')),
    limit: opt(int('Max findings to list (default 50, max 200).', { min: 1, max: 200 })),
    compact: opt(bool('Short rows without metadata or prose.')),
    full: opt(bool('Full rows (the default); cannot combine with compact.')),
  },
  'finding.update': {
    id: str('Finding id, e.g. F1.', { required: true }),
    status: opt(str('Target status: open, triaged, fixed or wontfix.', { enum: ['open', 'triaged', 'fixed', 'wontfix'] })),
    note: opt(str('Optional note recorded with the update.')),
    fixCommit: opt(str('Commit that fixed it, 7-40 hex characters.', { pattern: '^[0-9a-fA-F]{7,40}$' })),
    resolvedBy: opt(str('Known mission id that resolved it.')),
  },
  'verify.run': {
    missionId: str('Mission id whose worktree to verify.', { required: true }),
    checks: arr('1-10 whitelisted checks run sequentially in the mission worktree.', { required: true, items: 'object', minItems: 1, maxItems: 10 }),
    timeoutMs: opt(int('Per-check timeout ms (default 120000, max 600000).', { min: 5000, max: 600000 })),
    async: opt(bool('Default true: return a detached job handle. async:false returns the synchronous result.')),
  },
  'verify.record': {
    missionId: str('Mission whose completion report declared the check.', { required: true }),
    name: str('Declared completion-check name.', { required: true }),
    ok: bool('Whether the outside run passed.', { required: true }),
    commit: opt(str('Full 40-character lowercase sha the check ran on; defaults to the branch tip.')),
    detail: opt(str('Optional evidence line (max 4000 characters).')),
  },
  'test.run': {
    missionId: str('Mission id whose declared discovery to run.', { required: true }),
    async: opt(bool('Default true: return a detached job handle. async:false returns the synchronous result.')),
  },
  'job.list': {
    status: opt(str('Filter by job status.')),
    kind: opt(str('Filter by job kind.')),
    missionId: opt(str('Filter by mission id.')),
    limit: opt(int('Page size (default 20, max 100).', { min: 1, max: 100 })),
    offset: opt(int('Page offset (default 0).', { min: 0 })),
  },
  'job.get': {
    jobId: str('Job id, e.g. job-1.', { required: true }),
  },
  'lock.status': {},
  'lock.clearStale': {
    confirm: opt(str('Required literal CLEAR_STALE_LOCK.')),
    force: opt(bool('Clear even when the recorded PID is alive.')),
  },
  'lock.clearWorkspace': {
    confirm: opt(str('Required literal CLEAR_WORKSPACE_LOCK.')),
    force: opt(bool('Move a well-formed workspace record whose PID cannot be proven dead.')),
  },
  'rule.set': {
    text: str('New enabled operating-rule text. Only text can be changed; enabled, permissions and other config are immutable here.', { required: true, maxLength: 12000 }),
  },
  // #266 / ADR 0020 (M327): Tower-owned forge PR landing is exposed only as
  // these tower_script resource methods; there is no dedicated forge tool.
  'landing.status': {
    missionId: str('Mission id whose landing mode, PR identity, head/checks and origin to read.', { required: true }),
  },
  'landing.open': {
    missionId: str('PR-mode mission id whose branch to push and single PR to find or create.', { required: true }),
    title: opt(str('Optional PR title (default tower: <id> — <mission title>).', { maxLength: 256 })),
    body: opt(str('Optional PR body (bounded, factual).', { maxLength: 60000 })),
  },
  'landing.sync': {
    missionId: str('PR-mode mission id whose recorded PR to refresh and reconcile.', { required: true }),
  },
  'landing.land': {
    missionId: str('PR-mode mission id to merge through the Tower gate and head-SHA-guarded forge merge.', { required: true }),
  },
  'batch.status': {
    batchId: opt(str('Batch id to summarize.')),
  },
  'batch.create': {
    missionIds: arr('Exact mission ids in this batch.', { items: 'string' }),
    exclusions: opt(arr('Paused legacy mission ids excluded from the batch.', { items: 'string' })),
    requiredChecks: opt(arr('Check names every build member must record.', { items: 'string' })),
    receiptPaths: opt(arr('Exact relative receipt files checked at close.', { items: 'string' })),
  },
  'batch.close': {
    batchId: str('Batch id to close.', { required: true }),
    checks: opt(arr('Close-time extra check evidence.')),
    treeTip: opt(str('Expected reviewed/tested commit for close evidence.')),
    receiptHashes: opt(obj('Relative receipt path -> sha256 observed by the caller.')),
  },
  'batch.abandon': {
    batchId: str('Batch id to abandon.', { required: true }),
    reason: opt(str('Reason recorded when abandoning a batch.')),
  },
  'lease.status': {},
  'lease.acquire': {
    name: str('Lease name, e.g. plugin-load or heavy-ci.', { required: true }),
    holder: opt(str('Holder label (defaults to the caller).')),
    token: opt(str('Release token; generated on acquire when omitted.')),
    ttlMs: opt(int('Lease lifetime in milliseconds (min 1000).', { min: 1000 })),
  },
  'lease.release': {
    name: str('Lease name.', { required: true }),
    token: str('Release token.', { required: true }),
    force: opt(bool('Explicitly release an expired lease (token still required).')),
  },
  'import.snapshot': {
    sourcePath: str('Absolute path to the legacy JSON state file.', { required: true }),
  },
  'import.map': {
    sourceHash: opt(str('Legacy snapshot sha256.')),
    oldId: opt(str('Legacy mission id.')),
    newMissionId: opt(str('Current mission id; optional audit pointer.')),
  },
  'import.status': {},
})

/**
 * @typedef {ReturnType<typeof descriptor>} FacadeMethod
 */
/** @param {string} name @param {Record<string, any>} fields */
function descriptor(name, fields) {
  const [namespace, verb] = name.split('.')
  return Object.freeze({ name, namespace, verb, ...fields })
}

/**
 * One frozen ACL row per tower_script method. `event.list` from M322's
 * groundwork is intentionally not a model-facing method in this release: the
 * finite event catalog is delivered automatically through notices, and no
 * event-list method is named by ADR 0026 lines 72-100.
 */
export const FACADE_ACL = Object.freeze({
  'repo.init': method({ access: 'admin', roles: TOWER, ownership: 'tower bootstrap at the session cwd', handler: 'repo.init', humanGate: true, summary: 'Initialize Tower state at the session cwd (human-authorized git init only when #275 applies).', fields: FACADE_INPUTS['repo.init'] }),
  'repo.adopt': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'repo.adopt', summary: 'Reconcile the roster with the durable subagent catalog.', fields: FACADE_INPUTS['repo.adopt'] }),
  'repo.status': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'repo.status', summary: 'Read the repository dashboard or one mission detail.', fields: FACADE_INPUTS['repo.status'] }),
  'repo.gate': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'repo.gate', summary: 'Read a page of missions with merge-gate digests.', fields: FACADE_INPUTS['repo.gate'] }),
  'repo.doctor': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'repo.doctor', summary: 'Read the read-only health contract, including the Host PTC runtime floor.', fields: FACADE_INPUTS['repo.doctor'] }),
  'repo.cleanup': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'repo.cleanup', summary: 'Read the read-only cleanup report (#406/#407/#408/#409/#410/#411/#412): effective cleanup settings, state-only residual inventory by mission status, the category-E unrecorded-worktree advisory, the pure worktree A/B (merged, or explicitly opted-in abandoned with the liveness gate), survey sandbox C, review checkout D and direct-root leftover shell F preview plan with per-item decisions/reasons and aggregates, and the bounded recent actual cleanup activity window with explicit truncation. Never deletes or writes.', fields: FACADE_INPUTS['repo.cleanup'] }),
  'repo.teardown': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'repo.teardown', summary: 'Remove eligible merged/abandoned worktrees and branches.', fields: FACADE_INPUTS['repo.teardown'] }),
  'mission.plan': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.plan', summary: 'Create a plan of missions in one state transaction.', fields: FACADE_INPUTS['mission.plan'] }),
  'mission.list': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'mission.list', summary: 'List missions, newest page first.', fields: FACADE_INPUTS['mission.list'] }),
  'mission.get': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'mission.get', summary: 'Read one mission detail with review projection.', fields: FACADE_INPUTS['mission.get'] }),
  'mission.update': method({ access: 'write', roles: OWN_MISSION_ROLES, ownership: 'tower or the mission owning worker/survey; landing edits are tower-only', handler: 'mission.update', summary: 'Update one mission: tasks, metadata and checkpoints; lifecycle or plan-bearing scope patches are refused on plan-bearing nodes and must use hotEdit, scheduler gates or ownership-aware execution.', fields: FACADE_INPUTS['mission.update'] }),
  'mission.updateMany': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.updateMany', summary: 'Atomically update several missions in one call; lifecycle or plan-bearing scope patches on plan-bearing nodes are refused per item.', fields: FACADE_INPUTS['mission.updateMany'] }),
  'mission.accept': method({ access: 'admin', roles: TOWER, ownership: 'tower only; synchronous human acceptance gate', handler: 'mission.accept', humanGate: true, summary: 'Record human acceptance of an artifact mission at its committed tip.', fields: FACADE_INPUTS['mission.accept'] }),
  'mission.complete': method({ access: 'action', roles: OWN_MISSION_ROLES, ownership: 'owning worker/survey (tower break-glass subject to state checks)', handler: 'mission.complete', asyncDefault: true, summary: 'Report mission completion; default async through the durable job layer. On a plan node only the current owning unfenced attempt may commit terminal completion (first write wins, planAttemptReceipt); identical repeats return duplicate:true with the recorded receipt and zero new writes/evidence/action, while conflicting/fenced/stale reports are refused and quarantined only.', fields: FACADE_INPUTS['mission.complete'] }),
  'mission.diff': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'mission.diff', summary: 'Read the bounded mission branch patch or file stats.', fields: FACADE_INPUTS['mission.diff'] }),
  'mission.preflight': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'mission.preflight', summary: 'Read the merge-gate digest and ordered blocker plan.', fields: FACADE_INPUTS['mission.preflight'] }),
  'mission.findings': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'mission.findings', summary: 'Read the review findings recorded on a mission.', fields: FACADE_INPUTS['mission.findings'] }),
  'mission.requestWiden': method({ access: 'write', roles: OWN_MISSION_ROLES, ownership: 'own mission', handler: 'mission.requestWiden', summary: 'Request wider mission scope for tower resolution.', fields: FACADE_INPUTS['mission.requestWiden'] }),
  'mission.resolveWiden': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.resolveWiden', summary: 'Approve or decline one pending widen request.', fields: FACADE_INPUTS['mission.resolveWiden'] }),
  'mission.foldNotes': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.foldNotes', summary: 'Fold open review notes into the task history.', fields: FACADE_INPUTS['mission.foldNotes'] }),
  'mission.merge': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.merge', asyncDefault: true, summary: 'Merge a reviewed mission branch; default async through the durable job layer.', fields: FACADE_INPUTS['mission.merge'] }),
  'mission.rebase': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.rebase', summary: 'Rebase or adopt a mission branch tip under the merge gate.', fields: FACADE_INPUTS['mission.rebase'] }),
  // M326 (#263/#267): plan revision / hot edit / scheduler control / plan review.
  'mission.planDag': method({ access: 'read', roles: ALL, ownership: 'all roles; pure bounded read (operator/Tower receives the complete role-separated ownership audit chain and may replay any retained attempt/revision; workers/reviewers see only their own attempt identity/frozen input digest/minimal state and never the operator audit, other actors reasons/refs, or withdrawn revision snapshots)', handler: 'mission.planDag', summary: 'Read the plan revision, bounded DAG, ready/blocked/running/queue, attempts, needs-human, plan-review state, bounded authoritative revision metadata, attempt records (active/fenced/terminal with bounded fence/confirmedStop/terminalReceipt/quarantine/recovery observation metadata; operator replay includes full fence/confirmedStop/quarantine/recovery plus paged ordered audit actions/freshness/required operator action, own-attempt replay redacts operator narratives and call refs), frozen snapshots/digests, stopGates (per-node confirmed-stop status, awaited fact, legal confirmStop/replacement action), recovery (per-node durable derivation: live-confirmed same attempt, owner-preserved unknown, blocked/attention, fenced/confirmed, pending-start, pending-no-attempt, terminal; observation outcome/reason/time and legal next action), bound gate evidence and operator ownershipAudit (auditOffset/auditLimit paged complete chain per node/attempt: frozen revision/digest, owner history, ordered acquire/transfer/fence/confirmed-stop/release/return/terminal actions with actor/role/time/ref/bounded reason, fences, confirmed-stop source/time/freshness, quarantine records, first terminal receipts and required operator action; non-operators get an explicit operator-only marker); pass revision or attemptId to replay one retained record.', fields: FACADE_INPUTS['mission.planDag'] }),
  'mission.schedulerStatus': method({ access: 'read', roles: ALL, ownership: 'all roles; pure bounded read (workers/reviewers get only their own attempt metadata and redacted scheduler hold facts; ownership audit entries are available only through operator mission.planDag)', handler: 'mission.schedulerStatus', summary: 'Read compact scheduler status without a graph page, including stopGates and recovery (per-node durable restart/liveness derivation: live-confirmed same attempt, owner-preserved unknown, blocked/attention, fenced/confirmed, pending-start, pending-no-attempt, terminal, with bounded observation outcome/reason/time and legal next action).', fields: FACADE_INPUTS['mission.schedulerStatus'] }),
  'mission.hotEdit': method({ access: 'admin', roles: TOWER, ownership: 'tower only; expectedRevision CAS and editability matrix', handler: 'mission.hotEdit', summary: 'Atomically edit the plan DAG (add/remove/rewire/retitle/retask/pause/resume/defer/annotate) under expectedRevision CAS; refusals leave the revision unchanged and every accepted edit appends one immutable authoritative revision record.', fields: FACADE_INPUTS['mission.hotEdit'] }),
  'mission.pauseScheduler': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.pauseScheduler', summary: 'Pause automatic scheduler advancement without killing live workers.', fields: FACADE_INPUTS['mission.pauseScheduler'] }),
  'mission.resumeScheduler': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'mission.resumeScheduler', summary: 'Resume automatic scheduler advancement (paused nodes still need a hot-edit resume).', fields: FACADE_INPUTS['mission.resumeScheduler'] }),
  'mission.requestPlanReview': method({ access: 'action', roles: TOWER, ownership: 'tower only; never overrides a human decision', handler: 'mission.requestPlanReview', summary: 'Explicitly arm or re-request plan auto-review for the current revision when enabled.', fields: FACADE_INPUTS['mission.requestPlanReview'] }),
  'mission.revisePlan': method({ access: 'action', roles: TOWER, humanGate: true, ownership: 'tower only; explicit human decision through userQuestions', handler: 'mission.revisePlan', summary: 'Put a needs-human plan to the human: pass, revise with proposed hot edits and re-review, or reject (audited).', fields: FACADE_INPUTS['mission.revisePlan'] }),
  'agent.spawn': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'agent.spawn', summary: 'Spawn a worker, reviewer or survey child; on a plan node this registers a distinct manual-owned durable attempt before Host launch. A node whose previous attempt is fenced refuses replacement until fresh confirmed-stop evidence exists; after confirmation a fresh spawn gets a new attempt id, current snapshot and new runtime identity. Completion arrives through automatic events.', fields: FACADE_INPUTS['agent.spawn'] }),
  'agent.takeover': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'agent.takeover', summary: 'Take over ownership. On a plan node: transfer a live scheduler-owned attempt in place to manual ownership (same attempt id, worker keeps running, full audit, scheduler stops advancing only that node), register a fresh manual-owned attempt on an unstarted planned node while atomically superseding its unclaimed scheduler intents, or replace a fenced attempt only after fresh confirmed-stop evidence (new attempt id, current snapshot, new runtime identity). A fenced unconfirmed attempt is refused with explicit guidance. On non-plan legacy missions: replace a stale live entry that is no longer running.', fields: FACADE_INPUTS['agent.takeover'] }),
  'agent.roster': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'agent.roster', summary: 'Read the roster with live activity and liveness facts.', fields: FACADE_INPUTS['agent.roster'] }),
  'agent.get': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'agent.get', summary: 'Read one roster agent with a bounded activity tail.', fields: FACADE_INPUTS['agent.get'] }),
  'agent.transcript': method({ access: 'read', roles: ALL, ownership: 'all roles; bounded Tower activity only, never model conversation logs', handler: 'agent.transcript', summary: 'Read one agent bounded recent Tower activity transcript.', fields: FACADE_INPUTS['agent.transcript'] }),
  'agent.send': method({ access: 'write', roles: SEND_ROLES, ownership: 'tower, worker or reviewer; preempt is tower-only', handler: 'agent.send', summary: 'Persist a durable message and steer/preempt or wake the recipient.', fields: FACADE_INPUTS['agent.send'] }),
  'agent.interrupt': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'agent.interrupt', summary: 'Interrupt one roster agent and record evidence. On a plan-attempt-bound row this is the fenced stop: under the state lock it commits state fenced plus the fence/action record (actor/role, time, call ref, bounded reason, previous->new) and cancellation intent BEFORE any Host cancellation call. Host error/timeout/callback/restart never restores mutation rights and never confirms stop; the attempt remains fenced terminating/unconfirmed until agent.confirmStop records fresh authoritative Host evidence bound to the attempt. Repeat returns the same planFence receipt with duplicate:true and no second call/write. Workers/reviewers are refused.', fields: FACADE_INPUTS['agent.interrupt'] }),
  'agent.confirmStop': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'agent.confirmStop', summary: 'Record confirmed stop for one fenced plan attempt only from a fresh authoritative Host subagent-catalog observation bound to the attempt agent/roster/parent-session identity and observation time, explicitly reporting the child inactive. Timeout, callback return/error, roster or catalog absence, unreadable catalog, restart or the fence alone are refused and record nothing; the attempt stays fenced terminating/draining with attention and replacement stays blocked. Confirmation appends immutable evidence (never terminalizes or completes the attempt) and makes a fresh replacement eligible with a new attempt id, current snapshot and new runtime identity; repeats are idempotent no-ops.', fields: FACADE_INPUTS['agent.confirmStop'] }),
  'agent.returnForRetry': method({ access: 'admin', roles: TOWER, ownership: 'tower only; plan-node held manual ownership only', handler: 'agent.returnForRetry', summary: 'Explicit operator failure choice for a held manual plan attempt (terminal failed/interrupted/cancelled after started execution, or fenced with confirmed-stop evidence): in one state-lock transaction append an audited return-for-retry action (actor/role/time/call ref/required bounded reason/previous owner and resulting state) and release manual ownership so normal scheduler dependency/gate/pause/capacity/retry policy decides future admission. Never launches, spawns or takes over from the call, never clears a node/campaign pause or normal gate, never reuses the failed attempt id or its evidence; any later scheduler attempt gets a fresh id/current revision/fresh frozen snapshot. An unconfirmed fence, active/live attempt, scheduler-owned/stale/unknown attempt, terminal/completed node, missing reason or non-tower caller is refused without state/history/activity mutation; same-action repeats return the existing receipt with duplicate:true, conflicting choices are stable refusals.', fields: FACADE_INPUTS['agent.returnForRetry'] }),
  'agent.releaseWithoutRetry': method({ access: 'admin', roles: TOWER, ownership: 'tower only; plan-node held manual ownership only', handler: 'agent.releaseWithoutRetry', summary: 'Explicit operator no-retry failure disposition for a held manual plan attempt (terminal failed/interrupted/cancelled after started execution, or fenced with confirmed-stop evidence): in one state-lock transaction append an audited release-without-retry action (actor/role/time/call ref/required bounded reason/previous owner and resulting state), release manual ownership to the scheduler and park an active/planned node as paused for later planning; existing paused/blocked states are preserved. Never triggers a retry, scheduler claim, launch, completion, review, merge or gate change, and a durable scheduler barrier keeps the claim non-retryable across ticks, resume and reopen. Active/live, unconfirmed-fenced, scheduler-owned/stale/unknown, terminal/completed node, missing reason and non-tower calls are refused without mutation; same-action repeats are idempotent duplicates and conflicting choices are stable refusals.', fields: FACADE_INPUTS['agent.releaseWithoutRetry'] }),
  'agent.releaseOwnership': method({ access: 'admin', roles: TOWER, ownership: 'tower only; plan-node held manual ownership only', handler: 'agent.releaseOwnership', summary: 'Generic plan-node ownership-claim release distinct from releaseWithoutRetry: for a held non-live manual claim (terminal failed/interrupted/cancelled after started execution, or fenced with confirmed-stop evidence) append an audited release-ownership action and release only the ownership claim label; mission lifecycle status, tasks, plan revision/content, pause/blocker gates, evidence and worktree stay untouched, so it neither parks/resumes nor completes/schedules work. A durable barrier prevents automatic scheduler retry/replacement of that attempt across ticks, resume, reopen and pause/resume gates. Active/live, unconfirmed-fenced, scheduler-owned/stale/unknown, terminal/completed node, missing reason and non-tower calls are refused without mutation; same-action repeats are idempotent duplicates and conflicting choices are stable refusals.', fields: FACADE_INPUTS['agent.releaseOwnership'] }),
  'agent.cancelUnlaunchedAttempt': method({ access: 'admin', roles: TOWER, ownership: 'tower only; active scheduler-owned plan attempt proven never launched', handler: 'agent.cancelUnlaunchedAttempt', summary: 'Explicit tower-operator-only recovery for #451: resolve an active current scheduler-owned plan attempt that is PROVEN never to have requested a Host launch (durable write order: no durable activation-request intent was recorded and either no linked operational attempt/roster reservation exists, or the linked operational attempt is still started with endedAt:null, no child id/cause/code, no activation-request intent marker and no roster reservation row — the real beginAttempt link shape with accepted dispatch and recorded operational/roster refs; the intent marker is persisted on the operational row before every Host startActivation call and survives roster rollback, so absence of a reservation alone is never proof), so a crash between the durable claim write and Host launch cannot wedge the node forever. In one state-lock transaction it records terminal cancelled with a first-wins terminal receipt, appends one audited cancel-unlaunched ownership action (actor/role/time/call ref/required bounded reason/proof, and for a settled linked row the persisted normalized operationalSettlement), clears the stale claimed pending marker and derived scheduler run/tracked row, and for the real beginAttempt window atomically settles the linked still-started operational row as ended/cancelled with code never-launched (receipt reports the same operationalSettlement on first and duplicate replays even after the ended row is pruned; no agent-died notification, automatic death event, Host stop or fabricated runtime identity), never calls the Host, launches, mints a replacement or transfers ownership. Refusal rollback that releases this spawn\'s reservation settles its linked open operational row as ended/cancelled in the same durable write only while no activation-request intent exists; after intent is recorded it releases only the reservation and leaves the marked row open and blocked/attention (an unknown-outcome note, never a death, cancellation or automatic retry). Repeated identical calls replay the receipt with duplicate:true and zero writes; identity-recorded, reserved, activation-request-recorded (even after rollback removed the reservation), ended/bound operational rows, manual-owned, fenced, terminal, stale, missing-reason and non-tower calls are refused without mutation. Follow-up: normal scheduler policy may decide a fresh attempt with a new id under existing gates (or the operator may pause/hot-edit); it is not a #450 manual release or a parallel retry path.', fields: FACADE_INPUTS['agent.cancelUnlaunchedAttempt'] }),
  'agent.resolveLegacy': method({ access: 'admin', roles: TOWER, ownership: 'tower only; unresolved legacy active-unowned plan node with no durable attempt', handler: 'agent.resolveLegacy', summary: 'Explicit tower-operator-only resolution for #452: resolve one unresolved legacy rc.4 active-unowned plan node (raw active status, no durable attempt/ownership provenance) with an explicit operator attestation outcome stopped or abandoned. Validates actor/role, missionId, outcome, bounded non-empty reason, bounded callRef and the unresolved-legacy predicate before mutation; missing/unknown/non-plan/non-legacy/owned targets refuse with no state, revision or activity change. In one state-lock transaction it applies the existing lifecycle only (stopped -> paused with pauseCause "user" for future planning; abandoned -> existing abandon lifecycle with reason note, running task returned to open and terminal status, never bypassing abandon guards or review/merge gates) and appends one durable first-wins attestation (actor, role, time, required reason, outcome, call ref, previous/resulting mission status) to the additive plan.legacyResolutions ledger plus a bounded actor-neutral activity row. Never creates a synthetic plan attempt, owner, revision, snapshot, evidence, confirmed stop or Host launch and never grants retry/start work by itself. Same-outcome repeats return the existing durable attestation with duplicate:true, changed:false and no second audit row or state churn (the first reason/callRef/time stay); the conflicting outcome is a stable refusal. Restart/reopen preserves the attestation; tower-only (workers/reviewers/surveys get not-authorized), no model tool/config key/flag.', fields: FACADE_INPUTS['agent.resolveLegacy'] }),
  'inbox.list': method({ access: 'read', roles: ALL, ownership: 'own inbox; pure read, never acknowledges', handler: 'inbox.list', summary: 'Read the caller inbox newest first without acknowledging anything.', fields: FACADE_INPUTS['inbox.list'] }),
  'inbox.ack': method({ access: 'action', roles: ALL, ownership: 'own inbox; explicit acknowledgement', handler: 'inbox.ack', summary: 'Explicitly acknowledge the returned unread inbox page in one write.', fields: FACADE_INPUTS['inbox.ack'] }),
  'review.submit': method({ access: 'write', roles: TOWER_REVIEWER, ownership: 'assigned reviewer; tower break-glass only', handler: 'review.submit', summary: 'Submit a structured review verdict, optionally with an atomic widen request. On a plan node the reviewer attempt is arbitrated first-wins: an accepted verdict records its planAttemptReceipt; an identical repeat returns duplicate:true with the same receipt/review and zero new audit/evidence; fenced or conflicting verdicts are refused and quarantined only, never changing reviews, evidence, node or merge eligibility.', fields: FACADE_INPUTS['review.submit'] }),
  'finding.report': method({ access: 'write', roles: ALL, ownership: 'known roster role or tower', handler: 'finding.report', summary: 'Report a finding to the bounded reported-findings ledger.', fields: FACADE_INPUTS['finding.report'] }),
  'finding.list': method({ access: 'read', roles: ALL, ownership: 'all roles', handler: 'finding.list', summary: 'Read or filter the reported-findings ledger.', fields: FACADE_INPUTS['finding.list'] }),
  'finding.update': method({ access: 'write', roles: ALL, ownership: 'known roster role or tower', handler: 'finding.update', summary: 'Update a finding status, note or fix link.', fields: FACADE_INPUTS['finding.update'] }),
  'verify.run': method({ access: 'action', roles: TOWER_WORKER_REVIEWER, ownership: 'tower or a mission participant (owning worker/assigned reviewer)', handler: 'verify.run', asyncDefault: true, summary: 'Run whitelisted verification in the mission worktree; default async.', fields: FACADE_INPUTS['verify.run'] }),
  'verify.record': method({ access: 'action', roles: TOWER_WORKER_REVIEWER, ownership: 'tower + owning worker + assigned reviewer only, with mission ownership/assignment checks', handler: 'verify.record', summary: 'Record an outside check run against a declared completion check and commit.', fields: FACADE_INPUTS['verify.record'] }),
  'test.run': method({ access: 'admin', roles: TOWER, ownership: 'tower only; available only while tower-tests is enabled', handler: 'test.run', component: 'tower-tests', asyncDefault: true, summary: 'Run declared test discovery and record the receipt; default async.', fields: FACADE_INPUTS['test.run'] }),
  'job.list': method({ access: 'read', roles: ALL, ownership: 'tower sees all jobs; other roles only jobs they submitted', handler: 'job.list', summary: 'Read a bounded page of durable job summaries.', fields: FACADE_INPUTS['job.list'] }),
  'job.get': method({ access: 'read', roles: ALL, ownership: 'tower or the job owner only', handler: 'job.get', summary: 'Read one bounded durable job record including result, error and attempts.', fields: FACADE_INPUTS['job.get'] }),
  'lock.status': method({ access: 'read', roles: TOWER, ownership: 'tower only', handler: 'lock.status', summary: 'Read stale-lock and workspace-lock diagnostics.', fields: FACADE_INPUTS['lock.status'] }),
  'lock.clearStale': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'lock.clearStale', summary: 'Move one confirmed stale state lock record to a backup.', fields: FACADE_INPUTS['lock.clearStale'] }),
  'lock.clearWorkspace': method({ access: 'admin', roles: TOWER, ownership: 'tower only', handler: 'lock.clearWorkspace', summary: 'Move one confirmed stale workspace lock record to a backup.', fields: FACADE_INPUTS['lock.clearWorkspace'] }),
  'rule.set': method({ access: 'admin', roles: TOWER, ownership: 'tower only, only when spawn.agentCanEditRule is enabled; text only; human approval by default', handler: 'rule.set', humanGate: true, summary: 'Edit the enabled operating-rule text through the Host settings API after human approval.', fields: FACADE_INPUTS['rule.set'] }),
  // #266 / ADR 0020: explicit PR reads/actions; all mutations are tower-only
  // sync commands (only the four adjudicated methods default async).
  'landing.status': method({ access: 'read', roles: ALL, ownership: 'all roles; pure state read, never calls the provider or reads a credential', handler: 'landing.status', summary: 'Read a mission landing mode, persisted PR identity/head/checks/stale facts and landing origin.', fields: FACADE_INPUTS['landing.status'] }),
  'landing.open': method({ access: 'action', roles: TOWER, ownership: 'tower only; idempotent push + find-or-create PR through the configured remote and Tower-owned forge', handler: 'landing.open', summary: 'Push a PR-mode mission branch and find or create exactly one PR, persisting its validated identity; emits pr-opened once.', fields: FACADE_INPUTS['landing.open'] }),
  'landing.sync': method({ access: 'action', roles: TOWER, ownership: 'tower only; refresh one recorded PR, reconcile external merges/closes and moved heads', handler: 'landing.sync', summary: 'Refresh a recorded PR from the provider: update checks/head, reconcile external or human merges, closed PRs and stale heads.', fields: FACADE_INPUTS['landing.sync'] }),
  'landing.land': method({ access: 'action', roles: TOWER, ownership: 'tower only; shared Tower gate + configured merge method + head-SHA-guarded provider merge', handler: 'landing.land', summary: 'Merge a PR-mode mission through the Tower review/acceptance gate and the forge with a head-SHA guard; never bypasses gates or auto-falls back.', fields: FACADE_INPUTS['landing.land'] }),
  'batch.status': method({ access: 'read', roles: TOWER, ownership: 'tower only; component tower-batch', handler: 'batch.status', component: 'tower-batch', summary: 'Summarize open and closed evidence batches.', fields: FACADE_INPUTS['batch.status'] }),
  'batch.create': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-batch', handler: 'batch.create', component: 'tower-batch', summary: 'Create a finite evidence batch.', fields: FACADE_INPUTS['batch.create'] }),
  'batch.close': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-batch', handler: 'batch.close', component: 'tower-batch', summary: 'Close a batch after checking its required receipts.', fields: FACADE_INPUTS['batch.close'] }),
  'batch.abandon': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-batch', handler: 'batch.abandon', component: 'tower-batch', summary: 'Abandon an open batch without removing missions.', fields: FACADE_INPUTS['batch.abandon'] }),
  'lease.status': method({ access: 'read', roles: TOWER, ownership: 'tower only; component tower-leases', handler: 'lease.status', component: 'tower-leases', summary: 'Read advisory repository leases with tokens redacted.', fields: FACADE_INPUTS['lease.status'] }),
  'lease.acquire': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-leases', handler: 'lease.acquire', component: 'tower-leases', summary: 'Acquire an advisory repository lease.', fields: FACADE_INPUTS['lease.acquire'] }),
  'lease.release': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-leases', handler: 'lease.release', component: 'tower-leases', summary: 'Release an advisory lease with its token.', fields: FACADE_INPUTS['lease.release'] }),
  'import.snapshot': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-import', handler: 'import.snapshot', component: 'tower-import', summary: 'Import a legacy state file read-only as an audit snapshot.', fields: FACADE_INPUTS['import.snapshot'] }),
  'import.map': method({ access: 'admin', roles: TOWER, ownership: 'tower only; component tower-import', handler: 'import.map', component: 'tower-import', summary: 'Record one legacy-to-current mission id audit mapping.', fields: FACADE_INPUTS['import.map'] }),
  'import.status': method({ access: 'read', roles: TOWER, ownership: 'tower only; component tower-import', handler: 'import.status', component: 'tower-import', summary: 'Read the read-only legacy import audit status.', fields: FACADE_INPUTS['import.status'] }),
})

// M322's descriptors for inbox/job methods must agree with the full matrix.
for (const [name, row] of Object.entries(FACADE_METHOD_ACL)) {
  // event.list is M322 groundwork only: ADR 0026 lines 72-100 do not expose an
  // event-reading method (the finite catalog arrives as automatic notices).
  if (name === 'event.list') continue
  if (!Object.hasOwn(FACADE_ACL, name)) throw new Error(`facade ACL lost M322 method ${name}`)
  for (const role of row.roles) {
    if (!/** @type {Record<string, any>} */ (FACADE_ACL)[name].roles.includes(role)) throw new Error(`facade ACL disagrees with M322 on ${name} for ${role}`)
  }
}

/** Every method name, registration order. */
export const FACADE_METHOD_NAMES = Object.freeze(Object.keys(FACADE_ACL))

/** Every namespace, including empty optional ones, in ADR 0026 order. */
export const FACADE_NAMESPACES = Object.freeze(['repo', 'mission', 'agent', 'inbox', 'review', 'finding', 'verify', 'test', 'job', 'lock', 'rule', 'landing', 'batch', 'lease', 'import'])

/** Methods removed from the facade; kept only as explicit refusal vocabulary. */
export const REMOVED_FACADE_METHODS = Object.freeze(['wait', 'poll', 'sleep', 'subscribe', 'watch'])

/**
 * Whether a method is advertised and callable for a role in this composition.
 * @param {string} method
 * @param {string | null | undefined} role
 * @param {(component: string) => boolean} [componentEnabled]
 * @returns {boolean}
 */
export function facadeMethodAllowed(method, role, componentEnabled = () => true) {
  const row = FACADE_ACL[/** @type {keyof typeof FACADE_ACL} */ (method)]
  if (!row || typeof role !== 'string' || !row.roles.includes(role)) return false
  return row.component === null || componentEnabled(row.component) === true
}

/**
 * @param {string | null | undefined} role
 * @param {(component: string) => boolean} [componentEnabled]
 * @returns {string[]}
 */
export function methodsForRole(role, componentEnabled = () => true) {
  return FACADE_METHOD_NAMES.filter((name) => facadeMethodAllowed(name, role, componentEnabled))
}

/**
 * Stable pre-handler dispatch refusal. Unknown/unavailable names never reach a
 * handler; role denial is `not-authorized`.
 * @param {string} method
 * @param {string | null | undefined} role
 * @param {(component: string) => boolean} [componentEnabled]
 * @returns {{ ok: true } | { ok: false, code: 'unknown-method'|'not-authorized', message: string }}
 */
export function checkFacadeAccess(method, role, componentEnabled = () => true) {
  const row = FACADE_ACL[/** @type {keyof typeof FACADE_ACL} */ (method)]
  if (!row) {
    return { ok: false, code: 'unknown-method', message: `unknown tower_script method "${String(method)}"; known methods: ${FACADE_METHOD_NAMES.join(', ')}` }
  }
  if (row.component !== null && componentEnabled(row.component) !== true) {
    return { ok: false, code: 'unknown-method', message: `tower_script method "${method}" is not available in this composition: its optional component ${row.component} is disabled` }
  }
  if (typeof role !== 'string' || !row.roles.includes(role)) {
    return { ok: false, code: 'not-authorized', message: `tower_script method "${method}" is not authorized for role ${String(role ?? 'unknown')}; allowed roles: ${row.roles.join(', ')}` }
  }
  return { ok: true }
}

/** Job-backed methods (ADR 0025/0026), derived from the one ACL matrix. */
export const FACADE_DEFAULT_ASYNC_METHODS = Object.freeze(FACADE_METHOD_NAMES.filter((name) => FACADE_ACL[/** @type {keyof typeof FACADE_ACL} */ (name)].asyncDefault))

/** Human-gated synchronous exceptions, derived from the one ACL matrix. */
export const FACADE_HUMAN_GATE_METHODS = Object.freeze(FACADE_METHOD_NAMES.filter((name) => FACADE_ACL[/** @type {keyof typeof FACADE_ACL} */ (name)].humanGate))
