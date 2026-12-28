// Pure Tower configuration schema and default resolution (#56 P2a).
//
// This module is pure: it declares the Schemastery schema, validates raw config
// objects, and materializes defaults. Profile and repository loading (fs and the
// process-local profile snapshot) live in host/config.js, which re-exports
// `Config` and `resolveTowerConfig` for compatibility.
//
// Layers, lowest precedence first:
//   1. code defaults (the schemastery `.default(...)` values)
//   2. profile config (the Cordis patch passes it to `apply()`)
//   3. repository config: <git-common-dir>/dsh-tower/config.json
//   4. per-tool arguments (e.g. worktreeRoot, timeoutMs)
//
// Defaults are exactly the 1.2.0 behavior; the shipped cordis patch keeps
// `allowAgentControl: true` via the legacy top-level key.
import Schema from '@deepseek-ai/schemastery'
import { TowerToolError } from '../errors.js'
import { DEFAULT_MAX_REPORT_BYTES } from '../missions/completion.js'
import { materializeVolatile, resolveReviewPolicy } from '../integration/review.js'
import { DEFAULT_DENY_TOOLS } from '../deny-owners.js'
import { RULE_TEXT_MAX_CHARS, legacySpawnModelNote, validateSpawnRoutingRaw } from '../routing/model-pool.js'
import { assertForgeValues } from './forge.js'
import { assertAutoCleanupValues, assertNoUnknownNestedSwitchKeys, autoCleanupSchema, configKeyEntries as collectConfigKeyEntries } from './auto-cleanup.js'

export { assertForgeValues }
export { AUTO_CLEANUP_KEYS, DEFAULT_AUTO_CLEANUP, assertAutoCleanupValues, isBooleanSwitchGroup } from './auto-cleanup.js'

// #161: `mode.denyTools` has no hand-written default here. The default is the
// union of every tool the foreign-orchestration owners register — see
// domain/deny-owners.js and the generated inventory it reads — so an upstream
// tool addition reaches this default through `npm run deny:generate` instead
// of a second copy drifting in this file. Re-exported for the callers that
// historically imported it from this module. #162 builds on this table for the
// command and loop layers instead of keeping a second tool list.
export { DEFAULT_DENY_TOOLS }

const LEGACY_KEYS = ['section', 'allowAgentControl']

// Bounded activity log (#M76). The defaults are shared with the store adapter,
// which must stay correct when it is called without a resolved config (older
// tests and embedders call appendJsonl directly).
export const DEFAULT_ACTIVITY_MAX_BYTES = 4 * 1024 * 1024
export const DEFAULT_ACTIVITY_RETENTION = 5
// #237: the bound the spawn pre-flight uses before the repository config is
// known (opening the repository happens inside that same deadline). The
// configured `spawn.preflightTimeoutMs` retunes the one deadline as soon as the
// repository config resolves; keeping the number here means the schema default
// and the tool fallback cannot drift apart.
// #239: raised from 30000 to 180000 after measuring the read this bound must
// survive. A spawn now observes only the parents of its own mission's live rows,
// so a fresh spawn reads nothing and the remaining catalog cost is one parent
// read (takeover/merge/rebase/send). On the reported Host one parent read
// validates against a 42.85 MB session log and takes tens of seconds; the
// measured two-parent spawn did not finish inside 30 s and completed at 180 s.
// 180000 is the smallest round bound that covered that measurement with margin.
export const DEFAULT_SPAWN_PREFLIGHT_TIMEOUT_MS = 180000

// #133/#135/#149/#M66: a removed key keeps failing as an unknown key — with an
// upgrade note naming what replaced it. `docs.board` and `archive.enabled`
// were component-shaped switches hiding in the config form, so their note
// names the component row. `tests.autoChecks` existed only to copy a discovery
// projection into the completion report; its replacement is the `testRuns`
// receipt (whose concrete record path belongs to domain/evidence.js), so the
// note names the receipt and the one reader instead of a row. `review.requireReview`
// was the one-release alias for `review.mode`; it is removed now, so its dated
// note names the surviving key and the mapping.
/** @type {Record<string, { component?: string, note?: string, date?: string }>} */
const REMOVED_KEYS = {
  'docs.board': { component: 'tower-board' },
  'archive.enabled': { component: 'tower-archive' },
  'tests.autoChecks': {
    note: 'tests.autoChecks was removed: test evidence is the testRuns receipt read by domain/evidence.js (see docs/adr/0006-mission-shapes.md)',
  },
  'review.requireReview': {
    date: '2026-11-11',
    note: 'the boolean alias for review.mode was retired; set review.mode to off, optional or required instead (true -> required, false -> optional). The old value is rejected rather than silently changing the review policy.',
  },
  // #359 / ADR 0027 (M324): the three 2.x single-route keys are gone with no
  // silent mapping. Each note names the replacement profile keys explicitly.
  'spawn.workerModel': { date: '2026-12-21', note: legacySpawnModelNote('workerModel') },
  'spawn.reviewerModel': { date: '2026-12-21', note: legacySpawnModelNote('reviewerModel') },
  'spawn.surveyModel': { date: '2026-12-21', note: legacySpawnModelNote('surveyModel') },
}

/**
 * Upgrade note for a removed key, appended to the unknown-key error.
 * @param {string} group
 * @param {string} key
 * @returns {string}
 */
function removedKeyNote(group, key) {
  const entry = REMOVED_KEYS[`${group}.${key}`]
  if (!entry) return ''
  if (entry.component) {
    return ` — ${group}.${key} was removed: the ${entry.component} component row in cordis.patch.yml is the switch (see docs/adr/0005-component-surface.md)`
  }
  if (entry.date) return ` — ${group}.${key} was removed on ${entry.date}: ${entry.note}`
  return ` — ${entry.note}`
}

export const Config = Schema.object({
  section: Schema.string().description(
    'Legacy alias for mode.promptSection: replaces the whole Tower-mode system prompt text.',
  ),
  allowAgentControl: Schema.boolean().description(
    'Legacy alias for mode.allowAgentControl: allow tower_mode writes so the model may toggle the mode.',
  ),
  init: Schema.object({
    autoGitInit: Schema.boolean()
      .default(false)
      .description('Policy master switch for tower.repo.init at a non-Git session cwd: when true, the host asks the human through userQuestions before any git init plus one empty initial commit. A call-level auto_git_init:false only narrows it; true never overrides false.'),
    snapshotDirty: Schema.boolean()
      .default(false)
      .description('tower.repo.init may snapshot uncommitted tracked changes into a dangling commit used as the mission baseline.'),
    autoExclude: Schema.boolean()
      .default(true)
      .description('Add in-repo Tower artifacts (MISSIONS.md, in-repo worktree roots) to .git/info/exclude so they do not look like user dirt.'),
  })
    .default({})
    .description('Repository initialization policy.'),
  mode: Schema.object({
    promptSection: Schema.string().description('Replacement Tower-mode system prompt text. Empty keeps the built-in reminder.'),
    sectionAppend: Schema.string().description('Extra text appended to the Tower-mode system prompt section (team conventions).'),
    allowAgentControl: Schema.boolean().description('Allow tower_mode writes (enter/leave/takeover) so the model may change the mode with a reason.'),
    autoPauseGoal: Schema.boolean().default(true).description('Pause an active goal when entering Tower mode.'),
    requireResumeAuthorization: Schema.boolean()
      .default(false)
      .description('Require an authorization reference when resuming a mission paused with pauseCause=user.'),
    requireHumanAckOnFirstEntry: Schema.boolean()
      .default(false)
      .description('Require a human /tower ack before the model may enter Tower mode for the first time in a session.'),
    workspaceLock: Schema.boolean()
      .default(false)
      .description('Allow only one Tower session per repository (advisory <git-common-dir>/dsh-tower/tower.lock).'),
    workspaceLockScope: Schema.union(['all', 'mutations'])
      .default('all')
      .description('all = every repo-scoped tool acquires the workspace lock; mutations = only tools that write state/worktrees do.'),
    planModePolicy: Schema.union(['clear', 'refuse'])
      .default('clear')
      .description('On Tower entry: clear an active plan mode, or refuse to enter until the plan is exited.'),
    ralphPolicy: Schema.union(['stop', 'refuse'])
      .default('stop')
      .description(
        'On Tower entry with a live Ralph loop in this repository: stop it (round agents are refused while Tower mode is active) or refuse to enter until the loop has ended.',
      ),
    workspaceStaleMs: Schema.natural()
      .min(1000)
      .default(300000)
      .description('A workspace lock older than this is stale and can be taken over.'),
    heartbeatMs: Schema.natural().min(1000).default(10000).description('Workspace-lock heartbeat interval while Tower mode is on.'),
    denyTools: Schema.array(Schema.string())
      .default(DEFAULT_DENY_TOOLS)
      .description('Tools refused while Tower mode is active. The default is every tool the foreign orchestration owners register (see domain/deny-owners.js); an explicit list replaces it and a repository may only widen it.'),
    storePath: Schema.string().description('Directory for modes.json; defaults to $DSH_HOME/tower-mode.'),
    maxEntries: Schema.natural().min(1).max(2000).default(200).description('Maximum persisted mode entries.'),
    lockTimeoutMs: Schema.natural().min(10).max(60000).default(5000).description('How long a caller waits for a cross-process lock (the repo state lock and the Tower-mode modes.lock) before giving up.'),
  })
    .default({})
    .description('Tower-mode behavior and persistence.'),
  // #263 (ADR 0018, M326): autonomous mission-DAG scheduler. Default enabled:
  // a completed plan advances automatically; work stays inside spawn.maxLiveWorkers.
  scheduler: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .description('Autonomous mission-DAG scheduler master switch (default true, ADR 0018). When true a completed plan advances ready missions automatically through internal Tower services; when false no automatic tick advances anything and direct tower_script actions remain the normal explicit manual path.'),
    autoMerge: Schema.boolean()
      .default(false)
      .description('Opt-in automatic merge after every hard gate passes (default false): the scheduler never bypasses gates and by default surfaces a gate-clear completed mission as awaiting an explicit merge. When true it calls the same internal merge gate and records refusals, never retries them silently.'),
    fallbackIntervalMs: Schema.natural()
      .min(1000)
      .max(3600000)
      .default(30000)
      .description('Bounded internal fallback tick timer in milliseconds for the event-driven scheduler (default 30000); it is Host-internal, never a model-facing wait/poll/sleep surface.'),
  })
    .default({})
    .description('Autonomous mission-DAG scheduler (ADR 0018): default enabled, shares spawn.maxLiveWorkers budget, autoMerge default false.'),
  // #267 (ADR 0021, M326): adversarial plan auto-review. Default off: with it
  // off plan and spawn behaviour is unchanged.
  plan: Schema.object({
    autoReview: Schema.object({
      enabled: Schema.boolean()
        .default(false)
        .description('Enable adversarial plan auto-review before the first spawn of each plan revision (default false: no plan-review behaviour change when off).'),
      reviewerPreset: Schema.string()
        .default('tower-reviewer')
        .description('Read-only fresh child preset for the independent plan reviewer (default tower-reviewer). Host 0.3.0-rc.4 exposes no tool/read-only metadata for arbitrary presets, so only the built-in tower-reviewer composition with its active dsh-tower/reviewer read-only policy is accepted; others fail closed to needs-human.'),
      reviewerModel: Schema.string()
        .default('')
        .description('REQUIRED when plan.autoReview.enabled is true: explicit spawn.models alias whose resolved provider/model route differs from the live tower/planner route. Empty, "inherit", unknown aliases, or a route resolving to the planner route fail closed to needs-human. Never falls back to spawn.defaults.reviewer or the parent; the actual child route is verified after activation and recorded on the review.'),
      maxRounds: Schema.natural()
        .min(1)
        .max(10)
        .default(3)
        .description('Maximum plan-review rounds in one human-guided review loop including the initial round (default 3). On exhaustion the plan parks as needs-human and never silently executes.'),
      timeoutMs: Schema.natural()
        .min(1000)
        .max(600000)
        .default(120000)
        .description('Timeout in milliseconds for one plan-reviewer round; a timeout fails closed to needs-human, never an automatic pass.'),
      onReviewerError: Schema.union(['needs-human'])
        .default('needs-human')
        .description('Outcome when the plan reviewer errors, times out or returns a malformed verdict: only "needs-human" (fail closed, never auto-pass).'),
    })
      .default({})
      .description('Adversarial plan auto-review (ADR 0021): default off; enabled requires one reviewer round per plan revision before its first spawn.'),
  })
    .default({})
    .description('Plan-wide policy (currently only plan.autoReview).'),
  // #266 (M327, ADR 0020): Tower-owned forge + first-class PR landing. Off by
  // default (provider none, landing branch). Deliberately holds NO token or
  // credential field: credentials resolve per call through the Host seam.
  forge: Schema.object({
    provider: Schema.union(['none', 'github'])
      .default('none')
      .description('Tower-owned forge provider (default none = branch-only; github enables the built-in REST + gh CLI fallback adapter). No provider configured keeps branch-only behaviour and forge-by-default off.'),
    remote: Schema.string()
      .default('origin')
      .description('Git remote pushed by PR landing (default origin). Its configured URL must identify a credential-free GitHub repository.'),
  })
    .default({})
    .description('Tower-owned forge provider selection: provider and remote only. Credentials are never config values; the adapter reads them per call through the DSH credential seam or the gh CLI own auth.'),
  landing: Schema.object({
    default: Schema.union(['branch', 'pr'])
      .default('branch')
      .description('Repository default landing mode applied to newly planned missions that omit landing (default branch). PR mode requires forge.provider, forge.remote, a credential and Tower review gate; missing prerequisites refuse PR planning up front and never fall back to branch.'),
    mergeMethod: Schema.union(['merge', 'squash', 'rebase'])
      .default('merge')
      .description('Provider merge method used when PR landing merges through the forge with a head-SHA guard (default merge; squash/rebase record the provider landed commit and reconcile mergedCommit).'),
  })
    .default({})
    .description('Landing policy: default mode for newly planned missions and the PR merge method. branch stays the default everywhere; existing missions keep their stored landing mode.'),
  review: Schema.object({
    // #M39: deliberately *no* schema default here. Cordis resolves the schema
    // before `apply()` on some paths, and the resolver (`resolveTowerConfig`)
    // is the single place that applies the documented `optional` default, so
    // an unset mode stays distinguishable from an explicit one.
    // #M40: `.volatile()` is what makes a field editable from the DSH
    // Plugins-page settings form. The form projection keeps only fields under a
    // volatile ancestor, and Cordis then hands the runtime a live reference
    // that is updated in place on a settings write (see host/config.js).
    // #M66: `review.mode` is the only review policy key. The deprecated
    // `review.requireReview` boolean was removed (2026-11-11) and is rejected
    // as an unknown key with an upgrade note; the group itself stays
    // non-volatile so the tuning key remains ordinary config.
    mode: Schema.union(['off', 'optional', 'required'])
      .volatile()
      .description(
      'Review policy. off = review is intentionally unavailable (recording a review is refused, reviewer spawn is refused, and the merge gate ignores review; a profile-level off also omits the tower.review.submit binding); optional = review is available but never blocks a merge (default); required = a clean review bound to the branch tip is a merge blocker.',
    ),
    maxRoundsPerReviewer: Schema.natural().min(1).default(5).description('Review-round cap per reviewer per mission branch.'),
  })
    .default({})
    .description('Review policy: off, optional (default) or required.'),
  // #276 (3.0.0): the separate tower-ui row and dsh-tower-ui package are gone.
  // The top-level section is volatile so the Host projects its effective value
  // to the Web Client activation (and the Browser can update live without
  // remounting); it stays profile-only because one browser page serves every
  // repository and a repository config cannot own the global client surface.
  ui: Schema.object({
    enabled: Schema.boolean()
      .default(true)
      .description('Render the Tower Web Client surfaces: tool cards, composer dock, denied-tool rows, mode chip, overlay status strip, session-panel Tower section and its UI dictionary. Default true. False disables every rendered Tower UI surface while the review-policy settings form, config validation, host tools, missions, gates and state keep working. Profile-only: a repository config cannot set it.'),
  })
    .default({})
    .volatile()
    .description('Tower Web Client presentation switch (profile-only).'),
  merge: Schema.object({
    timeoutMs: Schema.natural().min(1000).default(900000).description('Default tower.mission.merge timeout, including pre-merge hooks.'),
    maxBufferBytes: Schema.natural().min(65536).default(67108864).description('Captured merge output buffer.'),
  })
    .default({})
    .description('Merge execution policy.'),
  git: Schema.object({
    timeoutMs: Schema.natural().min(1000).default(15000).description('Default timeout for Git commands other than merge; merge uses merge.timeoutMs.'),
  })
    .default({})
    .description('Git subprocess policy.'),
  worktrees: Schema.object({
    root: Schema.string().description('Default parent directory for mission worktrees; empty derives <main-checkout-parent>/.dsh-tower-worktrees/<hash>.'),
    // #406: nested optional-config boolean policy; leaves are counted individually.
    autoCleanup: autoCleanupSchema(),
  })
    .default({})
    .description('Worktree placement and automatic cleanup policy.'),
  spawn: Schema.object({
    workerPreset: Schema.string().default('tower-worker').description('Agent preset for build workers.'),
    reviewerPreset: Schema.string().default('tower-reviewer').description('Agent preset for reviewers.'),
    maxDepth: Schema.natural().min(1).default(1).description('Subagent depth requested when spawning tower agents.'),
    provider: Schema.string().description('Subagent provider id; empty picks spawn, then the first registered provider.'),
    // ADR 0027 (#359, M324): profile-owned model pool and routing. The old
    // spawn.workerModel/reviewerModel/surveyModel keys are removed above with
    // explicit migration notes in REMOVED_KEYS; shape validation for these
    // dynamic maps runs in domain/routing/model-pool.js before Config(raw).
    models: Schema.dict(Schema.any())
      .default({})
      .description('Profile-owned model pool: alias -> { provider, model, description?, reasoningEffort?, maxTokens?, fallback?: [alias...] }. provider/model are required non-empty ids; unknown route keys are rejected; "inherit" is reserved and cannot be an alias. fallback is a direct ordered list of pool aliases, deduplicated and bounded to at most 4 candidates including the primary (never recursive, never "inherit"). A repository config may not define models.'),
    defaults: Schema.object({
      worker: Schema.string().description('Default pool alias or "inherit" for build/artifact workers; omitted inherits the parent session.'),
      reviewer: Schema.string().description('Default pool alias or "inherit" for reviewers; omitted inherits the tower/current model.'),
      survey: Schema.string().description('Default pool alias or "inherit" for survey workers; omitted inherits the parent session.'),
    })
      .default({})
      .description('Profile-owned per-role default selections: each is a pool alias or "inherit"; omitted inherits the parent/tower model. A repository config may only select these three values.'),
    followMain: Schema.boolean()
      .default(false)
      .description('Profile-owned: when true, expose the reserved "inherit" choice (follow the tower/parent current model) in the tower_script runtime context; inherit is accepted in defaults and per-spawn spawnModel regardless. A repository config may not set it.'),
    maxLiveWorkers: Schema.natural()
      .min(1)
      .max(64)
      .default(4)
      .description('Maximum live worker entries allowed per repository at once.'),
    staleMs: Schema.natural()
      .min(0)
      .default(30000)
      .description(
        'Roster entries older than this age that an authoritative catalog has not shown for consecutive misses spanning twice this window are marked stale and block merge (0 disables; an empty/partial catalog never marks).',
      ),
    nodeModules: Schema.union(['none', 'link'])
      .default('none')
      .description(
        'Dependency visibility for a spawned worker. none = the worktree has no node_modules; link = tower.agent.spawn creates <worktree>/node_modules as a junction to the baseline checkout\'s installed node_modules and records it on the worktree, so commands in the worktree see the dependencies without a second install. The target must already exist; teardown removes only the recorded link (never the target or a directory), and doctor reports dangling or unrecorded links.',
      ),
    maxWaitMs: Schema.natural()
      .min(1000)
      .max(600000)
      .default(90000)
      .description('Retained for configuration compatibility only. Blocking agent spawn waits and the old polling wait tool were removed in 3.0.0 (ADR 0025): the value is still accepted and validated, but ignored.'),
    preflightTimeoutMs: Schema.natural()
      .min(1000)
      .max(600000)
      .default(DEFAULT_SPAWN_PREFLIGHT_TIMEOUT_MS)
      .description(
        'One deadline for the whole tower.agent.spawn pre-flight — queueing plus every read and write it performs up to the roster reservation — not a separate deadline per await (0 is not allowed; use 600000 for the loosest bound). When it expires the call fails with spawn-unavailable and details {phase, elapsedMs, rollback}: no worker is started, and every write the pre-flight had already made (reservation, worktree, sandbox) is released before the failure is returned, or named in details.rollback as kept when it could not be. The default (180000) is sized for the one catalog read the pre-flight can still make: since #239 a fresh spawn reads no catalog at all, while a takeover reads one parent session catalog, which the Host validates against that parent\'s whole session log — measured at tens of seconds on a 42.85 MB log, and a two-parent pre-flight here did not finish inside 30 s and completed at 180 s.',
      ),
    requireLease: Schema.string().description('Optional lease name tower.agent.spawn must hold before starting a worker.'),
    // M323 facade rule.set gate (ADR 0026/0027), completed by M324: the
    // profile-global operating rule is injected literally into tower_script
    // runtime context when enabled; only text is volatile/editable by rule.set.
    rule: Schema.object({
      enabled: Schema.boolean().default(false).description('Whether the profile-global Tower operating rule is enabled and injected into tower_script runtime context; rule.set can never change this flag.'),
      text: Schema.string().default('').max(RULE_TEXT_MAX_CHARS).volatile().description('Enabled Tower operating-rule text; read live on the next request, injected literally without interpolation, and editable only by the tower through rule.set when spawn.agentCanEditRule is true.'),
      requireApproval: Schema.boolean().default(true).description('Require human approval through userQuestions for rule.set (default true); a profile may turn this approval off.'),
    })
      .default({})
      .description('Profile-global operating rule {enabled,text,requireApproval}; the enabled text is injected into tower_script runtime context and only text can be edited by rule.set. A repository config may not set it.'),
    agentCanEditRule: Schema.boolean().default(false).description('Permission rule (default false): allow the tower role to call rule.set for text-only operating-rule edits. A repository config may not set it.'),
  })
    .default({})
    .description('Worker and reviewer presets plus model routing.'),
  send: Schema.object({
    maxPerMinute: Schema.natural()
      .min(0)
      .default(120)
      .description('Process-local advisory tower.agent.send rate limit per minute (0 disables): an in-memory counter per process and repository, not a cross-process quota.'),
    interruptDefault: Schema.boolean()
      .default(false)
      .description('Default value of the tower.agent.send interrupt/preempt behavior when the caller omits it.'),
  })
    .default({})
    .description('Message delivery policy.'),
  survey: Schema.object({
    sandbox: Schema.union(['none', 'detached'])
      .default('none')
      .description(
        'Where a survey reads. none = the shared checkout with a read-only preset (writes and shell commands are impossible); detached = a disposable detached git worktree created at the recorded commit, with a sandbox preset that may write and run commands inside it. A detached sandbox is removed when the survey completes or is abandoned; it has no branch, never participates in merge/stale-base, and cannot commit its evidence.',
      ),
  })
    .default({})
    .description('Survey placement. Tuning only: the tower-survey component row is the capability switch.'),
  tests: Schema.object({
    // #136: no `enabled` switch. The `tower-tests` component row *is* the
    // switch; a second boolean could only disagree with it, and a row-off
    // profile has no tower.test.run tool and no receipt to gate on.
    admission: Schema.union(['spawn', 'complete', 'off'])
      .default('off')
      .description('Run discovery before spawning a worker, when completing, or only on explicit tower.test.run (default off: repository code runs only on an explicit tower.test.run).'),
    timeoutMs: Schema.natural().min(1000).max(1800000).default(60000).description('Budget for one test discovery run, shared by every configured command: each command gets the smaller of this value and the time remaining, and later commands are recorded as not started once it is spent.'),
    maxBytes: Schema.natural().min(1024).max(16 * 1024 * 1024).default(16 * 1024 * 1024).description('Maximum captured stdout bytes per command.'),
    allowPackageDiscovery: Schema.boolean()
      .default(true)
      .description('Allow package.json tower.testDiscovery commands from the mission worktree (executes repository code; see security docs).'),
  })
    .default({})
    .description('Declared test discovery and admission.'),
  gates: Schema.object({
    requireChecks: Schema.boolean()
      .default(false)
      .description('Require at least one recorded check (tower.mission.complete.checks) or test-discovery receipt before a mission can merge.'),
    requireTests: Schema.boolean()
      .default(false)
      .description('Require a passing test-discovery receipt for the reviewed worktree tip before merge.'),
    allowReviewExemption: Schema.boolean()
      .default(false)
      .description('Allow reviewPolicy:none missions with a non-empty reviewExemptionReason to skip review blockers.'),
    requireFreshSurvey: Schema.boolean()
      .default(false)
      .description('Promote the advisory survey-stale dependency warning to a merge blocker: a build may only merge when every survey dependency read a commit that is an ancestor-or-equal of the build base. Default false (warning only).'),
    maxReportBytes: Schema.natural()
      .min(1024)
      .max(16 * 1024 * 1024)
      .default(DEFAULT_MAX_REPORT_BYTES)
      .description('Hard cap, in UTF-8 bytes, for tower.mission.complete.report; a larger report is rejected with an actionable nextAction, never truncated.'),
  })
    .default({})
    .description('Merge-gate strictness.'),
  docs: Schema.object({
    boardLocation: Schema.union(['common', 'repo'])
      .default('common')
      .description('common = <git-common-dir>/dsh-tower/MISSIONS.md; repo = <repoRoot>/MISSIONS.md. Whether the board is written at all is the tower-board component row (#133).'),
  })
    .default({})
    .description('Human-readable artifact location. Turning the board off is a component row, not a tuning key.'),
  archive: Schema.object({
    afterDays: Schema.natural()
      .min(0)
      .default(30)
      .description('Terminal missions untouched for at least this many days are archived on the next mutation (0 archives them immediately). Archival itself is the tower-archive component row (#135).'),
    maxMissions: Schema.natural()
      .min(0)
      .default(100)
      .description('Maximum terminal missions kept hot; once exceeded, the oldest eligible terminal missions are archived until the cap holds (0 archives every eligible terminal mission).'),
  })
    .default({})
    .description('Terminal-mission archival tuning. Whether archival runs at all is the tower-archive component row; archived missions are moved, never deleted.'),
  activity: Schema.object({
    maxBytes: Schema.natural()
      .min(0)
      .max(1024 * 1024 * 1024)
      .default(DEFAULT_ACTIVITY_MAX_BYTES)
      .description(
        'Maximum size, in UTF-8 bytes, of the live activity log before it is rotated (default 4 MiB, 0 disables rotation). Rotation is enforced by the store adapter; the live file is renamed to a numbered segment, never truncated.',
      ),
    retention: Schema.natural()
      .min(1)
      .max(100)
      .default(DEFAULT_ACTIVITY_RETENTION)
      .description(
        'Number of rotated activity segments to keep (default 5). Older segments are removed oldest first, so the newest history is always preserved.',
      ),
  })
    .default({})
    .description('Bounded append-only activity log (activity.jsonl) rotation. Segments are read by status/detail; rotation never drops a line that was already written.'),
  lockHolds: Schema.object({
    maxBytes: Schema.natural()
      .min(0)
      .max(1024 * 1024 * 1024)
      .default(DEFAULT_ACTIVITY_MAX_BYTES)
      .description(
        'Maximum size, in UTF-8 bytes, of the live lock-hold telemetry log before it is rotated at the next lock release (default 4 MiB, 0 disables rotation and keeps the single unbounded file). Segments use the same `<file>.<index>` naming as the activity log, so one helper reads both.',
      ),
    retention: Schema.natural()
      .min(1)
      .max(100)
      .default(DEFAULT_ACTIVITY_RETENTION)
      .description(
        'Number of rotated lock-hold segments to keep (default 5); at least 1 must be kept. Older segments are removed oldest first, so the newest telemetry always survives.',
      ),
  })
    .default({})
    .description('Bounded lock-hold telemetry log (lock-holds.jsonl) rotation. Doctor reads one bounded sample from the live tail and the newest segments, never the whole log.'),
  leases: Schema.object({
    ttlMs: Schema.natural().min(1000).max(86400000).default(900000).description('Default advisory lease lifetime; expiry never auto-releases.'),
  })
    .default({})
    .description('Advisory resource leases.'),
  dev: Schema.object({
    reloadDelayMs: Schema.natural().min(1).max(5000).default(50).description('Delay before a scheduled reload, so the tool result is delivered first.'),
    reloadRequiredIds: Schema.array(Schema.string())
      .default(['tower', 'tower-host', 'preset-tower-worker'])
      .description('Loader entry ids passed to reconcileProfile as required. Optional component rows are deliberately not required, so a row switched off is not a reload failure.'),
  })
    .default({})
    .description('Development and hot-reload behavior.'),
  diagnostics: Schema.object({
    timing: Schema.boolean()
      .default(false)
      .description(
        'Add { requestedAt, completedAt, durationMs } (epoch milliseconds) to every Tower tool result, and to the error a refused Tower call throws. Off by default; it changes no other output, state or activity.',
      ),
  })
    .default({})
    .description('Opt-in per-call diagnostics. Nothing in this section is persisted.'),
  perf: Schema.object({
    syncP99TargetMs: Schema.natural()
      .min(1)
      .max(600000)
      .default(1000)
      .description(
        'Advisory SLO target, in milliseconds, for the p99 of each synchronous call-SLO row (default 1000; the Phase-1 hot-tool target is a separate 300 ms goal). The #347 benchmark report records the measured p99 and the advisory doctor perf-latency row compares the recorded rows against this target; the CI gate does not assert it on shared runners.',
      ),
    asyncAcceptanceP99TargetMs: Schema.natural()
      .min(1)
      .max(600000)
      .default(200)
      .description(
        'Acceptance SLO target, in milliseconds, for the p99 of an asynchronous tool call (default 200). The #347 benchmark records only synchronous rows and measures no async admission latency, so the doctor row reports it as not applicable and no gate compares against this key; async admission is governed by ADR 0013.',
      ),
    ciCoarseCeilingMs: Schema.natural()
      .min(1)
      .max(600000)
      .default(30000)
      .description(
        'Absolute p99 ceiling, in milliseconds, enforced by the CI perf gate (npm run perf:gate): a measured p99 above it fails unless an explicit dated waiver covers that exact row and breach class (default 30000, about 108x the 276 ms worst p99 of the committed baseline v2 primary capture: 84 coherent tower_script rows measured at --reps 15 --warmup 2 on the GitHub-hosted ubuntu-latest CI runner class (ubuntu-26, linux-x64, Node 24; source 7e321da). Baseline v2 names one runner-class provenance per row and keeps other runner classes in separate coherent captures (for example a local Windows class); cross-class timing comparison is an explicit error and mixed-host rows cannot be committed. The earlier mixed-host 84-row baseline, the M323 c3ef7d5 78-row 389 ms recapture and #349 90-row dad096a 252 ms baseline are history only. This is a coarse catastrophic-regression bound, not the sync SLO target and not the 300 ms Phase-1 hot-tool goal; the gate does not enforce 300 ms and never scales the ceiling by runner load.',
      ),
    baselineRegressionTolerancePct: Schema.natural()
      .min(0)
      .max(1000)
      .default(200)
      .description(
        'Allowed relative regression, in percent, above the committed same-runner-class baseline before npm run perf:gate fails (default 200: a measurement more than triple the baseline exceeds the relative allowance; 0 fails on any p99 increase). Shared-runner jitter in a five-sample row can double a p99, so the default leaves noise headroom while still catching drift. For a positive tolerance the gate also applies a fixed 50 ms absolute noise floor for sub-noise baselines (allowed = baseline + max(baseline * pct / 100, 50 ms)), and it requires a sustained slowdown: the row regresses only when its measured p99 AND its measured median p50 each exceed that allowance computed from the matching baseline statistic. One scheduling hiccup therefore shows up as a reported tail spike instead of a failed gate, while a genuine slowdown that moves the median still breaches. A positive tolerance also explicitly scales the baseline allowance by the in-job timer reference sample when the runner is loaded (reported as [runner-load] with the measured and baseline reference); a code regression does not slow that reference. Tolerance 0 is strict and uses no floor and no load scaling; a zero baseline with any positive measurement is an unbounded regression. A breach needs an explicit dated waiver.',
      ),
  })
    .default({})
    .description('Latency thresholds for the benchmark report, the advisory doctor perf-latency row and the dual CI perf gate (#348). SLO targets and CI gate bounds are separate threshold sets.'),
}).description('DSH Tower configuration')

// #121: the `tools` group is gone. Every capability that used to be a
// `tools.expose*` boolean is now a component row in `cordis.patch.yml`, and a
// component row is the switch. The groups that remain are genuine tuning
// policy (#148 W2: `survey.sandbox` is tuning; the `tower-survey` row is the
// switch, and its placement only decides whether side effects are rejected or
// absorbed by a disposable checkout).
//
// #M64: the Schemastery tree is the single source for validation, the surface
// count and the generated reference. This allow-list is derived at call time,
// so adding or removing a schema key is enough for all three to agree; nothing
// may restate the key list (tests/config-schema.test.mjs mutates the tree to
// prove the derivation is load-bearing).
function configGroupKeys() {
  const dict = Config.dict ?? {}
  return Object.fromEntries(
    Object.keys(dict)
      .filter((key) => !LEGACY_KEYS.includes(key))
      .map((group) => [group, Object.keys(dict[group]?.dict ?? {})]),
  )
}

/** #406: one entry per counted config key, including boolean-switch group leaves. @param {any} [config] @returns {Array<{ key: string, schema: any, parent: any }>} */
export function configKeyEntries(config = Config) {
  return collectConfigKeyEntries(config)
}

/** The user-facing config surface (#84): counted leaf keys plus object section names. @param {any} [config] @returns {{ keys: string[], sections: string[], count: number }} */
export function configSurface(config = Config) {
  const keys = configKeyEntries(config).map((entry) => entry.key)
  const sections = Object.entries(config?.dict ?? {}).filter(([, schema]) => schema?.dict && typeof schema.dict === 'object').map(([key]) => key)
  return { keys, sections, count: keys.length }
}

/** @param {any} value */
export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * @param {any} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * @param {any} base
 * @param {any} override
 */
export function deepMerge(base, override) {
  if (override === undefined) return clone(base) ?? {}
  if (!isPlainObject(base) || !isPlainObject(override)) return clone(override)
  const out = clone(base)
  for (const [key, value] of Object.entries(override)) {
    out[key] = value === undefined ? out[key] : deepMerge(base[key], value)
  }
  return out
}

/** Move the legacy top-level aliases into their canonical group keys. */
export function normalizeLegacy(raw = {}) {
  const out = clone(raw) ?? {}
  if (out.section !== undefined) {
    const mode = { ...(out.mode ?? {}) }
    if (mode.promptSection === undefined) mode.promptSection = out.section
    out.mode = mode
    delete out.section
  }
  if (out.allowAgentControl !== undefined) {
    const mode = { ...(out.mode ?? {}) }
    if (mode.allowAgentControl === undefined) mode.allowAgentControl = out.allowAgentControl
    out.mode = mode
    delete out.allowAgentControl
  }
  return out
}

/**
 * @param {any} raw
 * @param {string} label
 */
export function assertKnownKeys(raw, label) {
  const groups = configGroupKeys()
  const known = [...LEGACY_KEYS, ...Object.keys(groups)]
  const unknown = Object.keys(raw).filter((key) => !known.includes(key))
  if (unknown.length > 0) {
    throw new TowerToolError(
      'config-unknown-key',
      `${label} has unknown key(s) ${unknown.join(', ')} — config is { ${known.map((key) => `${key}?`).join(', ')} }`,
    )
  }
  const schemas = Config.dict ?? {}
  for (const [group, allowed] of Object.entries(groups)) {
    const value = raw[group]
    if (value === undefined) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const bad = Object.keys(value).filter((key) => !allowed.includes(key))
    if (bad.length > 0) {
      const notes = bad.map((key) => removedKeyNote(group, key)).join('')
      throw new TowerToolError(
        'config-unknown-key',
        `${label} has unknown key(s) ${bad.map((key) => `${group}.${key}`).join(', ')}${notes}`,
      )
    }
  }
  // #406: nested boolean-switch groups reject unknown keys at every layer.
  assertNoUnknownNestedSwitchKeys(raw, label, schemas)
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Reject prototype-pollution style keys anywhere in a repository config.
 * @param {any} value
 * @param {string} label
 */
export function assertSafeKeys(value, label) {
  if (Array.isArray(value)) {
    for (const item of value) assertSafeKeys(item, label)
    return
  }
  if (!isPlainObject(value)) return
  for (const [key, child] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      throw new TowerToolError('config-invalid', `${label} contains the forbidden key "${key}"`)
    }
    assertSafeKeys(child, label)
  }
}

/**
 * #348: schemastery treats `null` as an absent value and substitutes the
 * schema default, so a `perf` knob explicitly set to null would silently become
 * its default. The perf knobs are thresholds an operator tunes and a gate
 * compares against, so the raw section is checked strictly before parsing:
 * every present value must be a finite integer inside the schema's own
 * `min..max` bounds (the schema stays the single source of those bounds).
 * @param {any} raw
 * @param {string} [label]
 */
export function assertPerfValues(raw, label = 'Tower config') {
  if (!isPlainObject(raw) || raw.perf === undefined) return
  const perf = raw.perf
  if (!isPlainObject(perf)) {
    throw new TowerToolError('config-invalid', `${label} perf must be an object (got ${JSON.stringify(perf)})`)
  }
  const dict = Config.dict?.perf?.dict
  if (!dict || typeof dict !== 'object') {
    throw new TowerToolError('config-invalid', `${label} perf schema metadata is unavailable`)
  }
  for (const [key, value] of Object.entries(perf)) {
    if (value === undefined) continue
    const child = dict[key]
    if (!child) continue
    const { min = -Infinity, max = Infinity, step } = child.meta
    const isNumeric = typeof value === 'number' && Number.isFinite(value) && (step !== 1 || Number.isInteger(value))
    if (!isNumeric || value < min || value > max) {
      const got = typeof value === 'number' ? String(value) : JSON.stringify(value)
      throw new TowerToolError(
        'config-invalid',
        `${label} perf.${key} must be an integer in ${min}..${max} (got ${got})`,
      )
    }
  }
}

/**
 * #276: `ui.enabled` is a strict boolean. Schemastery treats `null` as absent
 * and would silently substitute the default, so the raw section is checked
 * before parsing (like #348's perf bounds); non-objects and wrong types fail
 * with `config-invalid` instead of coercing.
 * @param {any} raw
 * @param {string} [label]
 */
export function assertUiValues(raw, label = 'Tower config') {
  if (!isPlainObject(raw) || raw.ui === undefined) return
  const ui = raw.ui
  if (!isPlainObject(ui)) {
    throw new TowerToolError('config-invalid', `${label} ui must be an object (got ${JSON.stringify(ui)})`)
  }
  if (ui.enabled !== undefined && typeof ui.enabled !== 'boolean') {
    const got = typeof ui.enabled === 'number' || typeof ui.enabled === 'boolean' ? String(ui.enabled) : JSON.stringify(ui.enabled)
    throw new TowerToolError('config-invalid', `${label} ui.enabled must be a boolean (got ${got})`)
  }
}

/** @param {any} [rawConfig] */
export function resolveTowerConfig(rawConfig) {
  // #M40: the profile config Cordis hands `apply()` carries `review.mode` as a
  // live volatile reference. Materialize before validation so the value checked
  // here is the current one; the reference itself stays live in host/config.js.
  const raw = materializeVolatile(rawConfig ?? {})
  if (raw !== null && typeof raw !== 'object') throw new TowerToolError('config-invalid', 'Tower config must be an object')
  assertKnownKeys(raw, 'Tower config')
  assertPerfValues(raw, 'Tower config')
  assertUiValues(raw, 'Tower config')
  assertForgeValues(raw, 'Tower config')
  // #406: strict nested boolean policy values, before Schemastery can absorb
  // null/strings/numbers into defaults or coerce them.
  assertAutoCleanupValues(raw, 'Tower config')
  // ADR 0027: strict profile validation of spawn.models/defaults/followMain/rule
  // (unknown route keys, required provider/model, reserved inherit, fallback
  // membership/dedupe/max 4, default alias references and rule shape).
  validateSpawnRoutingRaw(raw.spawn, 'Tower config')
  let parsed
  try {
    parsed = Config(raw)
  } catch (error) {
    throw new TowerToolError('config-invalid', `Tower config is invalid: ${String(error?.message ?? error)}`)
  }
  const mode = clone(parsed.mode ?? {})
  // #136: `tests.enabled` is gone, so this resolver can no longer disagree with
  // the mounted rows. The component-level invariant (`gates.requireTests:true`
  // with the `tower-tests` row off) is enforced where the rows are known:
  // host/presets.js at plan/mode entry, and the merge gate reports its cause.
  // Canonical keys win; the legacy top-level aliases only fill gaps.
  const rawMode = raw.mode ?? {}
  if (rawMode.promptSection === undefined && raw.section !== undefined) mode.promptSection = raw.section
  if (rawMode.allowAgentControl === undefined && raw.allowAgentControl !== undefined) {
    mode.allowAgentControl = raw.allowAgentControl
  }
  // Apply the canonical default only after alias resolution: a validated
  // Cordis config may omit this key, and an explicit legacy top-level
  // `allowAgentControl:true` must not be shadowed by a schema default.
  if (mode.allowAgentControl === undefined) mode.allowAgentControl = true
  // F17/#130: materialize the resolved prompt section as well. `section` always
  // mirrors `mode.promptSection`, so leaving the canonical field absent for a
  // config with neither key would make a *second* pass copy the just-added
  // `section:''` back into `mode` (`promptSection:''`): one pass would not be a
  // fixed point. Filling it here makes `resolve(resolve(raw))` equal
  // `resolve(raw)` for every valid config without changing any resolved value.
  if (mode.promptSection === undefined) mode.promptSection = ''
  if (!Array.isArray(mode.denyTools) || mode.denyTools.length === 0) mode.denyTools = [...DEFAULT_DENY_TOOLS]
  // #M39/#M66: resolve the review policy here so every consumer reads one
  // shape. `review.mode` is the only policy key; the deprecated
  // `review.requireReview` alias was removed, so the resolved object no longer
  // mirrors it and `resolve(resolve(raw))` stays a fixed point through `mode`.
  const reviewPolicy = resolveReviewPolicy(raw.review)
  const review = clone(parsed.review ?? {})
  review.mode = reviewPolicy.mode
  // M323: spawn.rule.text is a volatile live reference in the raw Cordis
  // config; the resolved snapshot exposes its current plain string value while
  // host/config.js keeps the raw reference live for in-place settings updates.
  const spawnResolved = clone(parsed.spawn ?? {})
  if (!isPlainObject(spawnResolved.models)) spawnResolved.models = {}
  if (!isPlainObject(spawnResolved.defaults)) spawnResolved.defaults = {}
  if (typeof spawnResolved.followMain !== 'boolean') spawnResolved.followMain = false
  if (spawnResolved.rule && typeof spawnResolved.rule === 'object') {
    spawnResolved.rule = materializeVolatile(parsed.spawn?.rule ?? {})
  }
  const ui = materializeVolatile(parsed.ui ?? {})
  if (ui.enabled === undefined) ui.enabled = true
  return {
    section: mode.promptSection,
    init: clone(parsed.init ?? {}),
    mode,
    scheduler: clone(parsed.scheduler ?? {}),
    plan: clone(parsed.plan ?? {}),
    forge: clone(parsed.forge ?? {}),
    landing: clone(parsed.landing ?? {}),
    review,
    ui: clone(ui),
    merge: clone(parsed.merge ?? {}),
    git: clone(parsed.git ?? {}),
    worktrees: clone(parsed.worktrees ?? {}),
    spawn: spawnResolved,
    send: clone(parsed.send ?? {}),
    survey: clone(parsed.survey ?? {}),
    tests: clone(parsed.tests ?? {}),
    gates: clone(parsed.gates ?? {}),
    docs: clone(parsed.docs ?? {}),
    archive: clone(parsed.archive ?? {}),
    activity: clone(parsed.activity ?? {}),
    lockHolds: clone(parsed.lockHolds ?? {}),
    leases: clone(parsed.leases ?? {}),
    dev: clone(parsed.dev ?? {}),
    diagnostics: clone(parsed.diagnostics ?? {}),
    perf: clone(parsed.perf ?? {}),
  }
}
