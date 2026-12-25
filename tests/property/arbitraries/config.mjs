// Arbitraries for the raw (unresolved) Tower configuration object.
//
// Every generated object is accepted by `assertKnownKeys` and by the
// Schemastery `Config` schema, so callers can treat it as "the shape a
// repository config file may contain". Values are bounded by the schema's own
// min/max ranges; the groups are all optional, exactly like the real file.
//
// #136: the generator emits no `tests.enabled`. That key was removed — the
// `tower-tests` component row is the switch — so a generated config can no
// longer contain a cross-key contradiction, and the resolver has none to reject.
import fc from 'fast-check'

import { DEFAULT_DENY_TOOLS } from '../../../domain/config/schema.js'

// ADR 0027 (#359): the old spawn.workerModel/reviewerModel/surveyModel keys were
// removed; a valid profile now nests routes under spawn.models and selections
// under spawn.defaults. Keep the generated pool tiny but reference-correct.
// Models and defaults are generated independently, so alias selections must be
// valid even when the pool key is omitted: only the reserved "inherit" choice
// is referenced by default. The alias-reference negatives live in
// tests/model-routing.test.mjs.
const modelPoolArb = fc.constant({})
const modelDefaultsArb = fc.record(
  { worker: fc.constant('inherit'), reviewer: fc.constant('inherit'), survey: fc.constant('inherit') },
  { requiredKeys: [] },
)

const initArb = fc.record(
  {
    autoGitInit: fc.boolean(),
    snapshotDirty: fc.boolean(),
    autoExclude: fc.boolean(),
  },
  { requiredKeys: [] },
)

const modeArb = fc.record(
  {
    promptSection: fc.string({ maxLength: 120 }),
    sectionAppend: fc.string({ maxLength: 120 }),
    allowAgentControl: fc.boolean(),
    autoPauseGoal: fc.boolean(),
    requireResumeAuthorization: fc.boolean(),
    requireHumanAckOnFirstEntry: fc.boolean(),
    workspaceLock: fc.boolean(),
    workspaceLockScope: fc.constantFrom('all', 'mutations'),
    planModePolicy: fc.constantFrom('clear', 'refuse'),
    workspaceStaleMs: fc.integer({ min: 1000, max: 86_400_000 }),
    heartbeatMs: fc.integer({ min: 1000, max: 3_600_000 }),
    denyTools: fc.array(fc.constantFrom(...DEFAULT_DENY_TOOLS), { maxLength: 4 }),
    storePath: fc.string({ maxLength: 80 }),
    maxEntries: fc.integer({ min: 1, max: 2000 }),
    lockTimeoutMs: fc.integer({ min: 10, max: 60_000 }),
  },
  { requiredKeys: [] },
)

// #M39/#M66: `review.mode` is the only review policy key. The one-release
// boolean alias was physically removed in 2.8.0, so a generated *valid* config
// must never carry it; configs that do are rejected as unknown keys, and that
// rejection has its own negative property.
const reviewArb = fc.record(
  {
    mode: fc.constantFrom('off', 'optional', 'required'),
    maxRoundsPerReviewer: fc.integer({ min: 1, max: 20 }),
  },
  { requiredKeys: [] },
)

const mergeArb = fc.record(
  {
    timeoutMs: fc.integer({ min: 1000, max: 1_800_000 }),
    maxBufferBytes: fc.integer({ min: 65_536, max: 16 * 1024 * 1024 }),
  },
  { requiredKeys: [] },
)

const gitArb = fc.record({ timeoutMs: fc.integer({ min: 1000, max: 1_800_000 }) }, { requiredKeys: [] })

// #406: nested optional-config policy. The generator emits missing/partial
// objects with real boolean values, so the totality and fixed-point properties
// exercise per-key default inheritance without ever emitting an invalid type.
const autoCleanupArb = fc.record(
  {
    enabled: fc.boolean(),
    includeAbandoned: fc.boolean(),
    includeSandboxes: fc.boolean(),
    includeReviewCheckouts: fc.boolean(),
    includeLeftovers: fc.boolean(),
  },
  { requiredKeys: [] },
)
const worktreesArb = fc.record(
  { root: fc.string({ maxLength: 100 }), autoCleanup: autoCleanupArb },
  { requiredKeys: [] },
)

const spawnArb = fc.record(
  {
    workerPreset: fc.constantFrom('tower-worker', 'default', 'minimal'),
    reviewerPreset: fc.constantFrom('tower-reviewer', 'default', 'minimal'),
    maxDepth: fc.integer({ min: 1, max: 5 }),
    provider: fc.string({ maxLength: 40 }),
    models: modelPoolArb,
    defaults: modelDefaultsArb,
    followMain: fc.boolean(),
    rule: fc.record({ enabled: fc.boolean(), text: fc.string({ maxLength: 40 }), requireApproval: fc.boolean() }, { requiredKeys: [] }),
    agentCanEditRule: fc.boolean(),
    maxLiveWorkers: fc.integer({ min: 1, max: 64 }),
    staleMs: fc.integer({ min: 0, max: 600_000 }),
    maxWaitMs: fc.integer({ min: 1000, max: 600_000 }),
    requireLease: fc.string({ maxLength: 40 }),
  },
  { requiredKeys: [] },
)

const sendArb = fc.record(
  {
    maxPerMinute: fc.integer({ min: 0, max: 6000 }),
    interruptDefault: fc.boolean(),
  },
  { requiredKeys: [] },
)

const testsArb = fc.record(
  {
    admission: fc.constantFrom('spawn', 'complete', 'off'),
    timeoutMs: fc.integer({ min: 1000, max: 1_800_000 }),
    maxBytes: fc.integer({ min: 1024, max: 16 * 1024 * 1024 }),
    allowPackageDiscovery: fc.boolean(),
  },
  { requiredKeys: [] },
)

const gatesArb = fc.record(
  {
    requireChecks: fc.boolean(),
    requireTests: fc.boolean(),
    allowReviewExemption: fc.boolean(),
    maxReportBytes: fc.integer({ min: 1024, max: 16 * 1024 * 1024 }),
  },
  { requiredKeys: [] },
)

const docsArb = fc.record(
  {
    // #133: whether the board is written is the tower-board component row, not
    // a docs tuning key; only the location remains here.
    boardLocation: fc.constantFrom('common', 'repo'),
  },
  { requiredKeys: [] },
)

const archiveArb = fc.record(
  {
    // #135: whether archival runs is the tower-archive component row; only the
    // age/cap tuning remains here.
    afterDays: fc.integer({ min: 0, max: 3650 }),
    maxMissions: fc.integer({ min: 0, max: 10_000 }),
  },
  { requiredKeys: [] },
)

const leasesArb = fc.record(
  { ttlMs: fc.integer({ min: 1000, max: 86_400_000 }) },
  { requiredKeys: [] },
)

const devArb = fc.record(
  {
    reloadDelayMs: fc.integer({ min: 1, max: 5000 }),
    reloadRequiredIds: fc.array(fc.stringMatching(/^[a-z][a-z0-9-]{0,20}$/), { maxLength: 4 }),
  },
  { requiredKeys: [] },
)

/**
 * A raw config object. `section` and `allowAgentControl` are the two legacy
 * top-level aliases the resolver still accepts.
 */
export const configArb = fc.record(
  {
    section: fc.string({ maxLength: 120 }),
    allowAgentControl: fc.boolean(),
    init: initArb,
    mode: modeArb,
    review: reviewArb,
    merge: mergeArb,
    git: gitArb,
    worktrees: worktreesArb,
    spawn: spawnArb,
    send: sendArb,
    tests: testsArb,
    gates: gatesArb,
    docs: docsArb,
    archive: archiveArb,
    leases: leasesArb,
    dev: devArb,
  },
  { requiredKeys: [] },
)

/**
 * A config object carrying only the legacy top-level aliases, which exercise
 * the alias-resolution half of `resolveTowerConfig`.
 */
export const legacyAliasConfigArb = fc.record(
  {
    section: fc.string({ maxLength: 120 }),
    allowAgentControl: fc.boolean(),
  },
  { requiredKeys: [] },
)
