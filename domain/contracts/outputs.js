// Tool schema primitives and output schemas.

const S = {
  str: { type: 'string' },
  int: { type: 'integer' },
  bool: { type: 'boolean' },
  /** @param {any} items */
  arr: (items) => ({ type: 'array', items }),
  /**
   * @param {Record<string, any>} [properties]
   * @param {string[]} [required]
   */
  obj: (properties = {}, required = []) => ({ type: 'object', properties, required, additionalProperties: true }),
  any: {},
}

const resolutionStepSchema = S.obj(
  { step: S.int, action: S.str, missionId: S.str, missionIds: S.arr(S.str) },
  ['step', 'action'],
)
const dependencyCycleSchema = S.obj({ code: S.str, missionIds: S.arr(S.str), detail: S.str }, ['code', 'missionIds', 'detail'])
const blockerSchema = S.obj(
  {
    code: S.str,
    detail: S.str,
    cleanup: S.str,
    timeout: S.bool,
    // #222: the machine-readable form of the same fact. `detail` truncates for
    // human eyes; this carries every entry. Declared so the output contract
    // names it instead of tolerating it as an unknown property.
    details: S.obj({ outsideScope: S.arr(S.str) }),
    resolution: S.arr(resolutionStepSchema),
  },
  ['code', 'detail'],
)
const worktreeSchema = S.obj({ path: S.str, branch: S.str, baseCommit: S.str })
// A placement is a union, not an object: a build owns a branch worktree
// (`{path, branch, baseCommit}`), while a survey reads the shared checkout or a
// detached sandbox and reports `worktree: null` (tools/spawn.js). DSH's output
// validator supports exact-one `oneOf` but rejects type arrays, so nullability
// is a branch; the object branch still type-checks every documented member.
const nullableWorktreeSchema = { oneOf: [worktreeSchema, { type: 'null' }] }
const missionSummarySchema = S.obj({
  id: S.str,
  title: S.str,
  kind: S.str,
  status: S.str,
  scope: S.arr(S.str),
  deps: S.arr(S.str),
  owner: S.any,
  worktree: S.any,
  blockers: S.arr(S.str),
  tasks: S.any,
  scopeGeneration: S.int,
  deferred: S.bool,
  mergedCommit: S.any,
  mergedAt: S.any,
  updatedAt: S.any,
  // #285: tower_inspect status adds last-hour cancellations per mission; other
  // mission summaries omit it and stay valid because the property is optional.
  cancellationsLastHour: S.int,
})
const findingSummarySchema = S.obj({
  id: S.str,
  seq: S.int,
  type: S.str,
  title: S.str,
  severity: S.any,
  status: S.str,
  missionId: S.any,
  branch: S.any,
  reportedBy: S.any,
  // #343: provenance (by actor + role) and the fix-link audit fields.
  by: S.any,
  reportedByRole: S.any,
  at: S.any,
  updatedAt: S.any,
  closedAt: S.any,
  fixedAt: S.any,
  fixCommit: S.any,
  resolvedBy: S.any,
})

const planWarningSchema = S.obj({
  code: S.str,
  message: S.str,
  missionId: S.any,
  missionIds: S.arr(S.str),
  depId: S.any,
})

// Per-tool output schemas. `additionalProperties: true` keeps future fields
// additive; `required` lists the fields a successful value carries on every
// path. spawn's `worktree` is required although its value is nullable: the
// tool always writes the key (an object for a build, null for a survey that
// owns no checkout), so a report that omits it has dropped the placement and
// must stay visible to the output validator. Only the object branch's members
// are individually optional, tolerating legacy worktree records
// (domain/state/semantics.js assertWorktreeRecord).
/**
 * #260: accepted-job handle schema for one repository-code tool. The handle
 * has no `ok` flag and refuses extra properties; `deduplicated` appears only
 * when a matching running job was returned.
 * @param {'verify' | 'test' | 'complete'} kind
 */
function acceptedJobSchema(kind) {
  return {
    ...S.obj(
      {
        accepted: { type: 'boolean', const: true },
        job: {
          ...S.obj(
            {
              id: S.str,
              kind: { type: 'string', const: kind },
              status: { type: 'string', enum: ['running', 'completed', 'failed', 'cancelled', 'unknown'] },
              missionId: S.str,
              requestedAt: S.int,
            },
            ['id', 'kind', 'status', 'missionId', 'requestedAt'],
          ),
          additionalProperties: false,
        },
        deduplicated: S.bool,
        nextAction: S.str,
      },
      ['accepted', 'job', 'nextAction'],
    ),
    additionalProperties: false,
  }
}

// #275: the human-authorization summary carried by tower_init's result (and so
// the existing tower/init event) only when the call initialized/recorded it.
const initAuthorizationSchema = S.obj(
  {
    at: S.int,
    method: S.str,
    channel: S.str,
    cwd: S.str,
    gitInit: S.bool,
    answer: S.str,
    sessionId: S.str,
    actorId: S.str,
    headCommit: S.str,
  },
  ['at', 'method', 'channel', 'cwd', 'gitInit', 'answer', 'sessionId', 'actorId', 'headCommit'],
)

// #448: bounded plan-attempt fence/terminal receipt returned by completion,
// review and interrupt calls. Quarantine details stay on the durable attempt;
// receipts carry identifiers, outcome, actor/role, time and bounded evidence
// references only — never raw prompts, reports, output or transcripts.
const planAttemptReceiptSchema = S.obj({
  receiptId: S.str, kind: S.str, attemptId: S.str, missionId: S.str, state: S.str, previousState: S.str, outcome: S.str,
  at: S.int, actor: S.str, role: S.str, ref: S.str, reason: S.str, previousOwner: S.str, owner: S.str, ownerAtTerminal: S.str,
  planRevision: S.int, inputDigest: S.str, evidenceRefs: S.arr(S.str), requestDigest: S.str,
  cancellation: S.obj({ requested: S.bool, at: S.int, ref: S.str }),
})

/** @type {Record<string, any>} */
const SCHEMAS = {
  init: S.obj(
    {
      created: S.bool,
      repoRoot: S.str,
      commonDir: S.str,
      statePath: S.str,
      base: S.str,
      revision: S.int,
      missions: S.int,
      caseInsensitive: S.any,
      authorization: initAuthorizationSchema,
    },
    ['created', 'repoRoot', 'commonDir', 'statePath', 'base', 'revision', 'missions'],
  ),
  plan: S.obj(
    { revision: S.int, missions: S.arr(missionSummarySchema), warnings: S.arr(planWarningSchema) },
    ['revision', 'missions'],
  ),
  mission: S.obj(
    {
      revision: S.int,
      mission: S.obj(),
      // #290: the default reply names what the call touched; `full:true` keeps
      // returning the mission object itself.
      changed: S.arr(S.str),
      accepted: S.bool,
      cancelled: S.bool,
      atomic: S.bool,
      missions: S.arr(S.obj()),
      results: S.arr(S.obj()),
      sandboxCleanup: S.obj(),
      // #251: request records one pending widen; resolveWiden reports its outcome.
      ok: S.bool,
      request: S.obj(),
      requestId: S.str,
      status: S.str,
      alreadyResolved: S.bool,
      dryRun: S.bool,
      outcome: S.any,
      widen: S.obj(),
      scope: S.arr(S.str),
      conflicts: S.arr(S.obj()),
      deferred: S.arr(S.str),
      restored: S.arr(S.str),
      statusKept: S.bool,
    },
    ['revision'],
  ),
  status: S.obj(
    {
      ok: S.bool,
      repoRoot: S.str,
      commonDir: S.str,
      statePath: S.str,
      base: S.str,
      head: S.any,
      headDetached: S.bool,
      baseWarning: S.any,
      revision: S.int,
      counts: S.obj(),
      stateError: S.str,
      stateSchema: S.obj({
        currentVersion: S.any,
        supportedVersion: S.int,
        migrations: S.arr(S.obj({ from: S.int, to: S.int })),
        status: S.str,
        message: S.str,
      }),
      openTasks: S.int,
      roster: S.int,
      messages: S.int,
      unreadTower: S.int,
      findings: S.int,
      findingsByStatus: S.obj(),
      reviews: S.int,
      config: S.obj({ path: S.any, repoConfigPresent: S.bool, spawn: S.obj() }),
      activityLog: S.obj({ maxBytes: S.any, retention: S.any }),
      recentFindings: S.arr(S.obj()),
      // #285: every status mission row carries cancellationsLastHour (0 when none).
      missions: S.arr(S.obj({ ...missionSummarySchema.properties, cancellationsLastHour: S.int })),
      activity: S.arr(S.obj()),
      gitLock: S.obj({ held: S.bool, pid: S.any, phase: S.any, heldMs: S.any }),
      mode: S.any,
      spawn: S.any,
      review: S.any,
      towerAgentId: S.any,
      ownerMissing: S.bool,
      ownership: S.any,
      // #251: pending widen requests across missions (count + oldest age).
      pendingWidenRequests: S.obj({ count: S.int, oldestAgeMs: S.int }, ['count', 'oldestAgeMs']),
    },
    ['repoRoot', 'commonDir', 'statePath', 'base', 'revision', 'counts', 'missions', 'activity'],
  ),
  spawn: S.obj(
    {
      name: S.str,
      agentId: S.str,
      role: S.str,
      missionId: S.str,
      preset: S.str,
      provider: S.str,
      maxDepth: S.int,
      agentOptions: S.any,
      worktree: nullableWorktreeSchema,
      nodeModulesLink: S.any,
      sandbox: S.any,
      review: S.any,
      provisioning: S.str,
      takeover: S.bool,
      // #290: the default placement summary names the activation child; the
      // rest of the report stays behind `full:true`.
      activation: S.obj({ childId: S.any, messageId: S.any }),
      created: S.bool,
      briefingChars: S.int,
      rosterEntry: S.obj(),
      // #264 Phase 1: context/environment provenance on spawn outcomes.
      attemptId: S.any,
      // #446/#447: durable plan attempt registered or transferred by this call.
      planAttemptId: S.any,
      planOwner: S.str,
      planRevision: S.int,
      inputDigest: S.str,
      planOwnershipAction: S.str,
      transferred: S.bool,
      previousOwner: S.str,
      ownershipAction: S.any,
      environment: S.str,
      context: S.str,
      // #264 Phase 2: bounded Tower-authored summary source and character length.
      summarySource: S.str,
      summaryChars: S.int,
      checkpointId: S.any,
      requestId: S.any,
      resumeOf: S.any,
      priorCause: S.any,
      priorResumable: S.any,
      previousOutcome: S.any,
      resumed: S.bool,
      recreated: S.bool,
      replacedRosterName: S.any,
      messageId: S.any,
      stopReason: S.any,
      output: S.any,
      diagnostic: S.any,
    },
    ['name', 'agentId', 'role', 'missionId', 'preset', 'provider', 'worktree'],
  ),
  roster: S.obj(
    { revision: S.int, roster: S.arr(S.obj()), parentStatus: S.obj(), missions: S.arr(S.obj()) },
    ['revision', 'roster', 'parentStatus', 'missions'],
  ),
  diff: S.obj(
    {
      missionId: S.str,
      branch: S.str,
      baseTip: S.str,
      branchTip: S.str,
      mergeBase: S.str,
      files: S.arr(S.str),
      commits: S.arr(S.str),
      truncated: S.bool,
      patch: S.str,
    },
    ['missionId', 'branch', 'baseTip', 'branchTip', 'mergeBase', 'files', 'commits', 'truncated', 'patch'],
  ),
  adopt: S.obj(
    {
      retired: S.arr(S.str),
      skippedUnknownParents: S.arr(S.str),
      roster: S.arr(S.obj()),
      parentStatus: S.obj(),
      missions: S.arr(S.obj()),
    },
    ['retired', 'skippedUnknownParents', 'roster', 'parentStatus'],
  ),
  send: S.obj({ message: S.obj(), deliveries: S.arr(S.obj()) }, ['message', 'deliveries']),
  inbox: S.obj(
    {
      reader: S.str,
      messages: S.arr(S.obj()),
      pageSize: S.int,
      unreadRemaining: S.int,
      // #253: queue shape without reading bodies. `deadLetter` names messages
      // whose target row is terminal, so they are visible instead of silently
      // pending forever.
      counts: S.obj({ pending: S.int, deadLetter: S.int, total: S.int, ackable: S.int, acknowledged: S.int }, ['pending', 'deadLetter', 'total']),
      // ADR 0025: present only on the explicit `ack:true` path; reading is pure
      // and has no waitedMs/timedOut wait facts.
      acked: S.arr(S.str),
      alreadyAcknowledged: S.arr(S.str),
      broadcast: S.arr(S.str),
    },
    ['reader', 'messages', 'pageSize', 'unreadRemaining'],
  ),
  complete: S.obj(
    {
      mission: S.obj(),
      commits: S.int,
      unread: S.int,
      // #342: advisory evidence warnings after completion (same codes as preflight:
      // checks-unverified, red-proof-unverified, red-proof-inadmissible).
      warnings: S.arr(S.obj()),
      // #343: present only when tower_complete was given `resolves`.
      resolves: S.obj({
        declared: S.arr(S.str),
        pending: S.arr(S.str),
        alreadyClosed: S.arr(S.obj({ id: S.str, status: S.str })),
      }),
      // #448: present when the completion settled or matched a durable plan
      // attempt. `duplicate:true` means an identical repeat returned the
      // existing recorded receipt with no new write/audit/evidence/action.
      planAttemptReceipt: planAttemptReceiptSchema,
      receipt: planAttemptReceiptSchema,
      duplicate: S.bool,
    },
    ['mission', 'commits', 'unread'],
  ),
  finding: S.obj(
    {
      id: S.str,
      seq: S.int,
      type: S.str,
      title: S.str,
      severity: S.any,
      summary: S.str,
      location: S.any,
      details: S.str,
      suggested_fix: S.str,
      missionId: S.any,
      branch: S.any,
      reportedBy: S.any,
      // #343: provenance (by actor + role) and the fix-link audit fields.
      by: S.any,
      reportedByRole: S.any,
      at: S.any,
      status: S.str,
      updatedAt: S.any,
      closedAt: S.any,
      fixedAt: S.any,
      fixCommit: S.any,
      resolvedBy: S.any,
      notes: S.arr(S.obj()),
    },
    ['id', 'type', 'title', 'summary', 'details', 'suggested_fix', 'status'],
  ),
  findings: S.obj(
    {
      // #368: compact list rows are a whitelisted subset of the summary row
      // (identity/locator/status plus the fix link), so the same row schema
      // still validates them; `compact:true` marks only a compact list reply.
      findings: S.arr(findingSummarySchema),
      finding: S.obj(),
      counts: S.obj(),
      total: S.int,
      filtered: S.int,
      action: S.str,
      compact: S.bool,
    },
    ['counts', 'total'],
  ),
  review: S.obj(
    // #448: duplicate:true returns the already-recorded verdict receipt/review
    // for an identical repeat; conflicting or fenced late verdicts are refused
    // and quarantined on the old attempt only.
    { review: S.obj(), branchTip: S.str, missionStatus: S.str, round: S.int, appended: S.bool, reviewerRounds: S.int, request: S.obj(), planAttemptReceipt: planAttemptReceiptSchema, receipt: planAttemptReceiptSchema, duplicate: S.bool },
    ['review', 'branchTip', 'missionStatus', 'round', 'reviewerRounds'],
  ),
  preflight: S.obj(
    {
      ok: S.bool,
      blockers: S.arr(blockerSchema),
      order: S.arr(resolutionStepSchema),
      cycle: { oneOf: [dependencyCycleSchema, { type: 'null' }] },
      missionId: S.str,
      branchTip: S.any,
      baseTip: S.any,
      changedFiles: S.any,
      review: S.any,
      warnings: S.arr(S.obj()),
    },
    ['ok', 'blockers', 'missionId'],
  ),
  merge: S.obj(
    {
      ok: S.bool,
      missionId: S.str,
      mergedCommit: S.any,
      baseTip: S.any,
      branchTip: S.any,
      parents: S.any,
      blockers: S.arr(blockerSchema),
      warnings: S.any,
      alreadyMerged: S.bool,
      recoveredFromFailure: S.bool,
      reconciled: S.bool,
      alreadyLanded: S.bool,
      recorded: S.bool,
      basis: S.any,
      reason: S.any,
      commits: S.any,
      review: S.any,
      // #343: findings the merged mission declared resolved, closed in the same
      // state write as the merged record; already-closed ids are reported here.
      resolvedFindings: S.obj({
        missionId: S.str,
        mergedCommit: S.str,
        at: S.int,
        declared: S.arr(S.str),
        closed: S.arr(S.obj({ id: S.str, status: S.str, resolvedBy: S.str, fixCommit: S.str, fixedAt: S.int })),
        alreadyClosed: S.arr(S.obj({ id: S.str, status: S.str })),
        unknown: S.arr(S.str),
      }),
      // #290: full:true only — the mission summary and the recorded merge.
      mission: S.obj(),
      merged: S.obj(),
    },
    ['ok'],
  ),
  // #259 (ADR 0013): the accepted branch of a tower_merge async call. It has no
  // `ok` flag; the running job's outcome arrives as a durable inbox notice.
  mergeAccepted: {
    ...S.obj(
      {
        accepted: { type: 'boolean', const: true },
        job: {
          ...S.obj(
            {
              id: S.str,
              kind: { type: 'string', enum: ['merge', 'verify', 'test', 'complete'] },
              status: { type: 'string', enum: ['running', 'completed', 'failed', 'cancelled', 'unknown'] },
              missionId: S.str,
              requestedAt: S.int,
            },
            ['id', 'kind', 'status', 'missionId', 'requestedAt'],
          ),
          additionalProperties: false,
        },
        deduplicated: S.bool,
        nextAction: S.str,
      },
      ['accepted', 'job', 'nextAction'],
    ),
    additionalProperties: false,
  },
  // #260 (ADR 0013): the accepted branches of tower_verify, tower_test and
  // tower_complete async calls. Each names its own kind and, like mergeAccepted,
  // has no `ok` flag: the work is running and its outcome comes later as one
  // tower-jobs inbox notice. Built before the timing/inbox loops so every
  // accepted branch declares the same optional envelopes as its sync sibling.
  verifyAccepted: acceptedJobSchema('verify'),
  testAccepted: acceptedJobSchema('test'),
  completeAccepted: acceptedJobSchema('complete'),
  rebase: S.obj(
    {
      ok: S.bool,
      oldTip: S.any,
      newTip: S.any,
      baseTip: S.any,
      alreadyMerged: S.bool,
      alreadyUpToDate: S.bool,
      skipped: S.bool,
      reviewWaived: S.bool,
      note: S.str,
      blockers: S.arr(blockerSchema),
    },
    ['ok'],
  ),
  teardown: S.obj(
    {
      ok: S.bool,
      dryRun: S.bool,
      removed: S.arr(S.str),
      // #290: the default reply is counts plus one decision line per mission;
      // `full:true` returns the decision objects verbatim.
      counts: S.obj(),
      decisions: S.arr(S.obj()),
      reviewCheckoutsRemoved: S.any,
      sandboxesRemoved: S.any,
      unmatchedExclude: S.any,
      archived: S.arr(S.str),
      archiveError: S.str,
      archivePreview: S.obj(),
      warnings: S.arr(S.str),
      orphanWorktrees: S.obj(),
    },
    ['ok', 'dryRun', 'removed', 'decisions'],
  ),
  interrupt: S.obj(
    {
      ok: S.bool,
      interrupted: S.bool,
      previousActivity: S.str,
      entry: S.obj(),
      reason: S.str,
      // #448: plan-attempt-bound rows fence durably before Host cancellation.
      // `planFence`/`planAttemptReceipt` is the durable fence receipt; a repeat
      // stop returns duplicate:true with the same receipt and no second call.
      // `fenced:true` never claims confirmed stop; the node stays terminating.
      requested: S.bool,
      pending: S.bool,
      retired: S.bool,
      fenced: S.bool,
      duplicate: S.bool,
      planFence: planAttemptReceiptSchema,
      planAttemptReceipt: planAttemptReceiptSchema,
      details: S.obj(),
      nextAction: S.str,
      note: S.str,
    },
    ['ok', 'interrupted'],
  ),
  reload: S.obj(
    {
      ok: S.bool,
      scheduled: S.bool,
      delayMs: S.int,
      requiredIds: S.arr(S.str),
      error: S.str,
      restartHint: S.str,
    },
    ['ok', 'scheduled'],
  ),
  doctor: S.obj(
    {
      ok: S.bool,
      checks: S.arr(S.obj()),
      stateLock: S.any,
      gitLock: S.any,
      stateSchema: S.obj({
        currentVersion: S.any,
        supportedVersion: S.int,
        migrations: S.arr(S.obj({ from: S.int, to: S.int })),
        status: S.str,
      }),
      reports: S.any,
      surface: S.any,
      activityLog: S.any,
      review: S.any,
      subsystems: S.arr(S.obj()),
      archive: S.obj({
        missions: S.any,
        archivedMissions: S.int,
        stateBytes: S.any,
        archiveBytes: S.int,
        dir: S.str,
        years: S.arr(S.int),
        files: S.int,
        unreadable: S.arr(S.str),
        policy: S.obj(),
      }),
      environmentContract: S.obj(),
    },
    ['ok', 'checks'],
  ),
  recover: S.obj(
    { ok: S.bool, action: S.str, stateLock: S.any, cleared: S.bool, backup: S.any, forced: S.bool, error: S.str },
    ['ok', 'action'],
  ),
  test: S.obj(
    {
      ok: S.bool,
      configured: S.bool,
      treeTip: S.any,
      tests: S.arr(S.obj()),
      commands: S.arr(S.obj()),
      error: S.str,
      // #279: an inconclusive run executed no test; `reason` names the rule.
      inconclusive: S.bool,
      reason: S.str,
      receipt: S.obj(),
    },
    ['ok', 'configured'],
  ),
  // #202: every whitelisted check reports its own recorded run. `status` is one
  // of passed/failed/timeout/error/unavailable; #279 adds `inconclusive` for a
  // test-class check that exited 0 without executing a test. `runId` is the
  // testRuns entry a tower_complete/tower_review check may cite.
  verify: S.obj(
    {
      ok: S.bool,
      missionId: S.str,
      // #252: the actor that recorded these receipts and the tip they bind to.
      by: S.str,
      role: S.str,
      tip: S.str,
      treeTip: S.any,
      checks: S.arr(
        S.obj(
          {
            check: S.str,
            kind: S.str,
            command: S.str,
            status: { type: 'string', enum: ['passed', 'failed', 'not-red', 'inconclusive', 'timeout', 'error', 'unavailable'] },
            exitCode: { oneOf: [S.int, { type: 'null' }] },
            durationMs: S.int,
            summary: S.str,
            truncated: S.bool,
            inconclusive: S.bool,
            reason: S.str,
            runId: S.str,
            by: S.str,
            role: S.str,
            tip: S.str,
            // #342: present for kind "red": the verified receipt id and both runs.
            redProofId: S.str,
            redProof: S.obj({
              outcome: S.str,
              recorded: S.bool,
              test: S.str,
              baseCommit: S.any,
              tipCommit: S.any,
              baseResult: S.any,
              tipResult: S.any,
              reason: S.str,
              receipt: S.obj(),
            }),
          },
          ['check', 'kind', 'command', 'status', 'durationMs', 'summary', 'truncated', 'runId'],
        ),
      ),
    },
    ['ok', 'missionId', 'checks'],
  ),
  batch: S.obj(
    { ok: S.bool, action: S.str, batch: S.obj(), batches: S.arr(S.obj()), blockers: S.arr(blockerSchema), summary: S.obj() },
    ['ok', 'action'],
  ),
  resource: S.obj(
    { ok: S.bool, action: S.str, lease: S.obj(), leases: S.arr(S.obj()), released: S.bool },
    ['ok', 'action'],
  ),
  importLegacy: S.obj({ ok: S.bool, summary: S.obj(), snapshot: S.obj() }, ['ok', 'summary']),
  legacyMap: S.obj({ ok: S.bool, map: S.obj(), maps: S.arr(S.obj()) }, ['ok']),
  // #163 Phase 3: one open schema for the tower_inspect views (#406 adds
  // cleanup); `view` identifies which shape the
  // value carries and the view-specific fields stay additive.
  inspect: S.obj({ view: S.str }, ['view']),
  // ADR 0025 (#357): the bounded blocking `wait` output contract was removed
  // together with tower_wait. Automatic events replace wait faces.
}

// #163 Phase 4: dispatchers carry one of several documented shapes, so no
// field is required by every path; the union keeps each shape visible.
// `adopt.missions` is adopt-only: DSH's output validator type-checks every
// declared property even when it is absent, so the shared init/adopt view
// leaves that array open while SCHEMAS.adopt keeps its documented shape.
SCHEMAS.initAdopt = S.obj({ ...SCHEMAS.init.properties, ...SCHEMAS.adopt.properties, missions: S.any }, [])
SCHEMAS.findingOps = S.obj({ ...SCHEMAS.finding.properties, ...SCHEMAS.findings.properties }, [])
SCHEMAS.importOps = S.obj({ ...SCHEMAS.importLegacy.properties, ...SCHEMAS.legacyMap.properties }, [])

// #271: the opt-in per-call timing envelope, declared once here and referenced
// by every tool contract (and by tower_mode's inline schema in index.js)
// instead of leaning on `additionalProperties`. It is optional everywhere:
// `diagnostics.timing` defaults to false, and when it is on the tool's own
// fields are untouched — only this one key is added. A tool result that already
// has a `timing` key of its own is a contract bug, not a field to replace.
const timingEnvelopeSchema = S.obj(
  {
    requestedAt: S.int,
    completedAt: S.int,
    durationMs: S.int,
  },
  ['requestedAt', 'completedAt', 'durationMs'],
)
for (const schema of Object.values(SCHEMAS)) {
  schema.properties.timing = timingEnvelopeSchema
}

// #280: the child inbox note (ADR 0015). A child's successful result may carry
// this one optional field while the caller has unread mail; it is read-only,
// bounded to three subjects of at most 60 characters, and `tower_inbox` — the
// tool that consumes mail — is the one result it is never declared on.
const inboxNoteSchema = S.obj(
  {
    unread: S.int,
    latest: S.arr(
      S.obj(
        {
          from: S.str,
          subject: S.str,
          at: S.int,
          broadcast: S.bool,
        },
        ['from', 'subject', 'at', 'broadcast'],
      ),
    ),
  },
  ['unread', 'latest'],
)
for (const [name, schema] of Object.entries(SCHEMAS)) {
  if (name !== 'inbox') schema.properties.inbox = inboxNoteSchema
}

// #259: tower_merge's declared output is the exact-one union of today's
// synchronous schema and the accepted-job handle. The sync branch's bytes do
// not move; the accepted branch has no `ok` member. Built after the timing and
// inbox loops so both branches already declare the shared optional envelopes.
// #262/F299-1: the installed Host strict validator rejects a schema that
// declares both `type` and `oneOf` ("schema cannot declare both type and
// oneOf"). The union therefore carries only `oneOf`; each branch keeps its own
// `type:"object"` and the existing nullable/cycle oneOf-only pattern.
const mergeOutputSchema = {
  oneOf: [SCHEMAS.merge, SCHEMAS.mergeAccepted],
}

// #260: the same exact-one union for tower_verify, tower_test and
// tower_complete: today's synchronous schema (bytes unchanged) or the accepted
// job handle. The sync branch still requires `ok`; the accepted branch has none.
const verifyOutputSchema = { oneOf: [SCHEMAS.verify, SCHEMAS.verifyAccepted] }
const testOutputSchema = { oneOf: [SCHEMAS.test, SCHEMAS.testAccepted] }
const completeOutputSchema = { oneOf: [SCHEMAS.complete, SCHEMAS.completeAccepted] }

/**
 * @param {any} _args
 * @param {any} value
 */
function renderValue(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

/** @param {any} schema */
function output(schema) {
  return { schema, render: renderValue }
}

export { S, SCHEMAS, output, timingEnvelopeSchema, inboxNoteSchema, mergeOutputSchema, verifyOutputSchema, testOutputSchema, completeOutputSchema }
