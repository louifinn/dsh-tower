// Stable tool error codes.
//
// Everything a Tower tool throws reaches the model as
//   [tower:<code>] <original message>
// so callers (and tests) can branch on the code instead of matching prose.
// The catalog also carries the recovery metadata the model can act on:
//
//   - `retryable`   — the same input may succeed later without a change;
//   - `nextAction`  — the concrete recovery step, rendered once as a trailing
//                     ` — next: …` segment (plus ` (retryable)` when retryable);
//   - `trigger`     — the typical condition, documented in errors.md.
//
// Why the message suffix rather than a structured error payload: the DSH tool
// contract declares output schemas for successful values only, and a thrown
// error reaches the model as its rendered message. There is no separate
// structured error channel to return `{ code, retryable, nextAction }` through,
// so the suffix is the model-visible channel; the error object still carries
// `code`, `retryable`, `nextAction` and `details` for programmatic callers.
// Codes without a recovery step render byte-identically to the pre-#74 form.
//
// The catalog is documented in docs/reference/errors.md; scripts/check-docs.mjs
// and scripts/generate-error-reference.mjs keep the two in sync.
// @ts-check

/** Neutral error type shared by the git adapter and the domain classifier. */
export class GitError extends Error {
  /**
   * @param {string[]} args
   * @param {string} detail
   * @param {number | undefined} code the child-process errno, not a Tower code
   * @param {{ timedOut?: boolean, bufferOverflow?: boolean, cancelled?: boolean, stdout?: string }} [meta]
   */
  constructor(args, detail, code, meta = {}) {
    super(`git ${args.join(' ')} failed: ${detail}`)
    this.name = 'GitError'
    this.code = code
    this.timedOut = meta.timedOut === true
    this.bufferOverflow = meta.bufferOverflow === true
    // #245: the caller aborted the child; it stopped where it was, and a caller
    // that only sees `git-failed` would retry work that was deliberately ended.
    this.cancelled = meta.cancelled === true
    this.stdout = meta.stdout ?? ''
  }
}

/**
 * @typedef {object} ErrorCodeEntry
 * @property {string} description
 * @property {string} trigger
 * @property {boolean} retryable
 * @property {string | null} nextAction
 */

/**
 * One stable entry per failure family. `description` and `trigger` are the
 * documented meaning; `retryable`/`nextAction` are the recovery contract the
 * tool boundary renders.
 * @type {Record<string, ErrorCodeEntry>}
 */
export const ERROR_CODES = {
  'invalid-argument': {
    description: 'A tool argument is missing, malformed, or not allowed.',
    trigger: '`missionId`/`id` omitted; unknown status; empty report; bad scope glob; `timeoutMs < 1000`; `status: "all"` on an update; an undeclared top-level input key, including the removed `repoRoot` (#230/#277).',
    retryable: false,
    nextAction: null,
  },
  'repo-invalid': {
    description: 'The session working directory is not the canonical Tower repository root, or a spawned child does not resolve to its parent repository common dir.',
    trigger: 'a repo-scoped tool called from a subdirectory, linked worktree, non-Git directory, broken repository, foreign repository/state, mismatched workspace lock, or child checkout outside the parent common dir',
    retryable: false,
    nextAction: 'start the session whose cwd is the Tower repository root (or run tower.repo.init({}) inside tower_script in that exact cwd); a spawned child must stay inside the parent repository common dir',
  },
  'not-initialized': {
    description: 'Tower is not initialized for this repository; run tower.repo.init({}) inside tower_script.',
    trigger: 'a read tool before `tower.repo.init({})`',
    retryable: false,
    nextAction: 'run tower.repo.init({}) inside tower_script for this repository',
  },
  'mission-not-found': {
    description: 'No mission with that id exists.',
    trigger: 'a stale or mistyped `M9`',
    retryable: false,
    nextAction: 'list missions with tower.mission.list({}) inside tower_script',
  },
  'finding-not-found': {
    description: 'No finding with that id exists.',
    trigger: '`tower.finding.list({ id: "F99" })`',
    retryable: false,
    nextAction: 'list findings with tower.finding.list({}) inside tower_script',
  },
  'invalid-transition': {
    description: 'The requested state transition is not allowed.',
    trigger: 'a blocked→merged attempt; a finding transition not in the graph; a reviewer mutating findings; completing a mission with open tasks, blockers, no commits, or unread inbox messages.',
    retryable: false,
    nextAction: null,
  },
  'stale-base': {
    description: 'The repository state changed while the operation was being prepared; retry.',
    trigger: 'two-phase mutation revalidation',
    retryable: true,
    nextAction: 'retry the tool; if it keeps failing, run tower.mission.preflight({ missionId }) and tower.repo.status({}) inside tower_script',
  },
  'base-mismatch': {
    description: 'The checked-out branch differs from the recorded state.base, so planning and spawning would split the repository.',
    trigger: '`tower.mission.plan` or `tower.agent.spawn` while HEAD is on another branch (or detached) instead of `state.base`',
    retryable: false,
    nextAction: 'check out the recorded base branch; if this checkout is the intended base, run tower.repo.init({ base: "<branch>", reanchor: true }) inside tower_script when no mission is in flight',
  },
  'state-locked': {
    description: 'Another Tower writer holds the state lock.',
    trigger: 'concurrent mutation after the lock timeout',
    retryable: true,
    nextAction: 'wait for the other Tower writer to finish, then retry',
  },
  'state-corrupt': {
    description: 'The Tower state file is unreadable or invalid.',
    trigger: 'hand-edited `state.json`; invalid JSON; no usable `schemaVersion`',
    retryable: false,
    nextAction: 'restore state.json from a backup, or re-initialize after filing the corruption',
  },
  'state-version-unsupported': {
    description: 'The Tower state file uses a schema version this build cannot read or downgrade.',
    trigger: 'opening a repository written by a newer plugin; an unknown older version; this build refuses to downgrade',
    retryable: false,
    nextAction: 'upgrade dsh-tower to a release that supports this state schemaVersion',
  },
  'state-migration-failed': {
    description: 'A Tower state migration failed; the original state file was not modified.',
    trigger: 'a bug in a migration step; see the pre-migration `state.json.v<N>.bak`',
    retryable: false,
    nextAction: 'restore the pre-migration backup state.json.v<N>.bak and report the migration bug',
  },
  'config-invalid': {
    description: 'Tower configuration is invalid.',
    trigger: 'malformed repo `config.json`, a value that violates the schema',
    retryable: false,
    nextAction: 'fix the repository config file, then retry',
  },
  'config-unknown-key': {
    description: 'Tower configuration has an unknown top-level key.',
    trigger: 'a typo such as `allowAgentToggle`',
    retryable: false,
    nextAction: 'remove the unknown key from the repository config file, then retry',
  },
  'git-failed': {
    description: 'A git command failed.',
    trigger: 'a rejected merge command, invalid ref',
    retryable: false,
    nextAction: null,
  },
  'git-timeout': {
    description: 'A git command timed out or exceeded its output buffer.',
    trigger: 'slow pre-merge hook, huge diff',
    retryable: true,
    nextAction: 'retry; if it persists, raise git.timeoutMs or merge.timeoutMs',
  },
  'worktree-dirty': {
    description: 'The mission worktree has uncommitted changes and cannot complete.',
    trigger: 'staged, modified, or untracked files left behind before `tower.mission.complete`',
    retryable: false,
    nextAction: 'commit or remove the worktree changes, then retry tower.mission.complete inside tower_script',
  },
  'spawn-unavailable': {
    description: 'The subagents service is unavailable.',
    trigger: 'a Host without `subagents`',
    retryable: false,
    nextAction: 'enable the DSH subagents service, then retry',
  },
  'provider-missing': {
    description: 'No subagent provider is registered.',
    trigger: 'an empty provider list',
    retryable: false,
    nextAction: 'register a subagent provider in the DSH profile, then retry',
  },
  'provider-cooldown': {
    description: 'The provider is throttled; spawn is in a short cooldown.',
    trigger: 'repeated retryable provider failures; wait for `blockedUntil`',
    retryable: true,
    nextAction: 'wait for the cooldown to expire, then retry',
  },
  'model-alias-unknown': {
    description: 'A model pool alias selection or direct fallback reference names an alias that is not defined under spawn.models in the Tower profile.',
    trigger: 'spawn.defaults (profile or repository), spawn.models.<alias>.fallback, or per-spawn spawnModel on agent.spawn/agent.takeover names an undefined alias',
    retryable: false,
    nextAction: 'define the alias under spawn.models in the Tower profile, or select a defined alias or "inherit"; a repository config may only select a profile-defined alias',
  },
  'model-route-not-allowed': {
    description: 'A model pool route lies outside the Host subagent model selection allowed routes while that setting is enabled with a non-empty allowed list.',
    trigger: 'a spawn.models alias (or the default/override that selects it) has a provider/model pair the live Host subagentModelSelection.allowedRoutes() does not allow; Tower never substitutes the Host defaultModel',
    retryable: false,
    nextAction: 'add the provider/model route to the Host subagent model selection allowed models, or change the Tower profile spawn.models route/default to an allowed one; per-spawn, pass an allowed alias or "inherit" as spawnModel',
  },
  'model-route-unavailable': {
    description: 'The selected model alias could not be resolved or started by the Host at spawn time and no direct fallback candidate started.',
    trigger: 'startActivation rejects a new child before it is registered with a model/provider/route/pre-start error, or a pre-start Host allowed-route check denies the only candidate',
    retryable: true,
    nextAction: 'retry when the provider is available, or define a bounded direct fallback list under spawn.models.<alias>.fallback naming other configured aliases (at most 4 candidates including the primary)',
  },
  'model-fallback-exhausted': {
    description: 'Every candidate in the primary alias and its bounded direct fallback list failed before a child started; the final error lists every attempt and failure code.',
    trigger: 'two or more spawn-time model resolution/route/pre-start attempts failed for one spawn; argument, ACL, domain and post-start failures never advance the fallback list, and a started child is never switched',
    retryable: false,
    nextAction: 'inspect the recorded attempts on the roster/mission modelAssignment and in activity, retry when a provider is available, or adjust spawn.models.<alias>.fallback to direct aliases that can serve this route (max 4 candidates including the primary)',
  },
  'model-selection-invalid': {
    description: 'The mounted Host subagent model selection setting is enabled but invalid or unreadable, so Tower fails closed and refuses explicit model routes instead of treating the restriction as unrestricted.',
    trigger: 'the live Host `subagentModelSelection.allowedRoutes()` throws `INVALID_MODEL_SELECTION_SETTINGS` for an enabled empty/malformed/duplicate `allowedModels` setting (installed DSH 0.3.0-rc.4), or a present service exposes a malformed/empty/duplicate route list; checked at config load, repository open, spawn and doctor',
    retryable: false,
    nextAction: 'fix the Host subagentModelSelection setting: provide a non-empty list of valid unique provider/model entries in allowedModels so allowedRoutes() returns them, or disable enabled model selection; Tower accepts no explicit model route while the selection configuration is invalid',
  },
  'preset-missing': {
    // #F79: the registry is the fallback copy for callers that throw this code
    // without their own remedy. It cannot know which preset row is missing, so
    // it stays label-agnostic: the host resolves the visible row title and passes
    // it as the `nextAction` (host/presets.js).
    description: 'The agent preset this Tower profile needs is not registered.',
    trigger: 'the required preset is not registered after a configuration change or an upgrade, or DSH was not restarted after installing it',
    retryable: false,
    nextAction: 'switch the required preset back on in the plugin page, then restart DSH',
  },
  'reviewer-prerequisite': {
    description: 'The reviewer spawn prerequisite is not met.',
    trigger: 'reviewer spawned before the mission is `completed`, or before a worktree exists',
    retryable: false,
    nextAction: 'complete the mission first, then spawn the reviewer',
  },
  'review-disabled': {
    // #F77: review turned off is an operator-visible posture, not a key to edit.
    // The remedy names the plugin-page control and the alternative behaviour.
    description: 'Review before merging is turned off in this project\'s plugin configuration, so no reviewer, verdict, or review blocker exists.',
    trigger: 'a reviewer is started, or a review is recorded, while review before merging is turned off',
    retryable: false,
    nextAction: 'turn review before merging back on in the plugin page, or start an agent without requiring review',
  },
  'not-authorized': {
    description: 'The calling agent role may not perform this action.',
    trigger: 'a worker calling a tower-only tool or changing mission status/scope; a reviewer mutating findings',
    retryable: false,
    nextAction: 'call the tool as the tower, or as the worker/reviewer it is assigned to',
  },
  'unknown-method': {
    description: 'The named resource.verb method is not part of the tower_script ACL matrix or belongs to an optional component that is disabled in this composition.',
    trigger: 'a script calls tower.mission.planDag or another reserved/unknown method, or a batch.*, lease.*, import.* or test.run method while its component row is off',
    retryable: false,
    nextAction: 'call only methods listed by the generated tower_script reference for this role; enable the owning component row before calling its methods',
  },
  'host-unsupported': {
    description: 'The DSH Host does not expose a usable ctx.ptcRuntime service, so the 3.0.0 tower_script facade cannot start.',
    trigger: 'dsh-tower 3.0 starts or doctor runs on a Host older than DSH 0.3.0-rc.2 or a composition without the PTC runtime service',
    retryable: true,
    nextAction: 'upgrade DSH to 0.3.0-rc.2 or newer with ctx.ptcRuntime composed, reload the plugin, and run doctor again; there is no legacy tool fallback',
  },
  'workspace-busy': {
    description: 'Another Tower session owns this repository workspace lock.',
    trigger: '`mode.workspaceLock:true` and a second session calls a repo-scoped tool',
    retryable: true,
    nextAction: 'run /tower off in the other session or wait for its lock to become stale',
  },
  'mode-store-corrupt': {
    description: 'The persisted Tower mode store is unreadable or corrupt, so the owner\'s mode cannot be determined.',
    trigger: 'a takeover or mode read while `modes.json` is truncated, invalid JSON, or not a `{version,modes}` document',
    retryable: false,
    nextAction: 'repair or move aside the mode store file, then re-enter Tower mode in the owning session and retry',
  },
  'mode-persist-failed': {
    description: 'A Tower mode change could not be saved to the mode store; for `/tower off` the change is rolled back so the session keeps the mode the disk records.',
    trigger: '`/tower on|off`, `tower_mode` writes, or workspace-lock persistence cannot write the mode store (corrupt bytes, unwritable path, or a held mode-store lock)',
    retryable: true,
    nextAction: 'fix the mode store path/permissions or remove the stale mode-store lock, then retry the mode change',
  },
  'owner-live': {
    description: 'The current Tower owner is still active, so ownership cannot be transferred.',
    trigger: 'takeover while the previous owner still has Tower mode on and a live workspace lock',
    retryable: true,
    nextAction: 'run /tower off in the owning session, wait for its workspace lock to go stale, then retry the takeover',
  },
  'owner-busy': {
    description: 'Another live Tower participant or a foreign workspace lock blocks ownership transfer.',
    trigger: 'takeover while live roster agents exist or another session holds the workspace lock',
    retryable: true,
    nextAction: 'stop live workers, release the foreign workspace lock, then retry the takeover',
  },
  'approval-unavailable': {
    description: 'The human approval channel is unavailable or policy-refuses approval for an ownership transfer, an artifact acceptance, a git-init authorization or a tower rule.set operating-rule edit.',
    trigger: '`tower_mode({ active: "takeover" })`, `tower.mission.accept({ missionId })`, `tower.repo.init({})` on a non-Git cwd with `init.autoGitInit:true`, or `rule.set({ text })` with `spawn.rule.requireApproval:true` when the profile lacks the userQuestions service, approval is policy-blocked, or the answerer is unavailable',
    retryable: false,
    nextAction: 'use a profile with the user-questions approval channel and an approving policy (or the human /tower takeover <reason> command, an existing Git repository, or a profile-operator rule edit); ownership transfer, artifact acceptance, git init and rule.set are never auto-approved, and a refused rule.set changes no config or audit',
  },
  'approval-declined': {
    description: 'The human declined or cancelled an approval, or did not answer the git-init authorization; nothing was changed (for rule.set the rule text, config and audit are untouched; for git init no .git, Tower state or marker was created).',
    trigger: '`rule.set({ text })` with requireApproval when the human selects Keep current rule, closes the dialog or gives no answer; artifact acceptance or `tower.repo.init({})` git-init authorization declined, cancelled, timed out or unanswered; a repeated same-turn git-init call fails fast without asking again',
    retryable: true,
    nextAction: 'retry the request in a later turn if the human changes their mind; for rule.set the previous operating-rule text remains in force, and for git init start the session in an existing Git repository root',
  },
  'acceptance-human-only': {
    description: 'An artifact mission merges on a human acceptance of the committed tip; an agent cannot accept.',
    trigger: 'a worker calls tower.mission.accept for an artifact mission',
    retryable: false,
    nextAction: 'only the tower may ask the human through the approval channel; the recorded acceptance always says by:"human"',
  },
  'worker-limit': {
    description: 'The repository reached spawn.maxLiveWorkers live workers.',
    trigger: 'spawning a fifth worker with the default limit',
    retryable: false,
    nextAction: 'wait for a live worker to finish or raise spawn.maxLiveWorkers',
  },
  'rate-limited': {
    description: 'The tower.agent.send per-minute rate limit was reached.',
    trigger: '`send.maxPerMinute` exceeded',
    retryable: true,
    nextAction: 'wait for the next per-minute window or raise send.maxPerMinute',
  },
  'agent-not-resumable': {
    description: 'A wake:true target cannot be resumed, so its persisted message cannot start a turn.',
    trigger: '`tower.agent.send({ wake: true })` to a stopped agent with no continuation state',
    retryable: false,
    nextAction: 'choose a running agent or a resumable direct child (tower.agent.roster({}) inside tower_script); the message stays in the target\'s inbox until that agent runs again',
  },
  'takeover-refused': {
    description: 'The mission already has a live worker that was not stopped first.',
    trigger: '`tower.agent.takeover({ ... })` before `tower.agent.interrupt({ ... })`',
    retryable: false,
    nextAction: 'run tower.agent.interrupt({ ... }) inside tower_script for the live worker, then retry tower.agent.takeover({ ... })',
  },
  'reload-unavailable': {
    description: 'The DSH HMR service is not available in this profile.',
    trigger: '`tower_reload` / `/tower reload` on a profile without HMR',
    retryable: false,
    nextAction: 'restart DSH instead of reloading',
  },
  'reload-failed': {
    description: 'The HMR reload failed; check the DSH log and restart if needed.',
    trigger: '`reconcileProfile` threw',
    retryable: false,
    nextAction: 'check the DSH log and restart DSH',
  },
  'tests-failed': {
    description: 'Declared test discovery failed or did not meet its admission requirements.',
    trigger: 'nonzero command, malformed output, minCount/required shortfall',
    retryable: false,
    nextAction: 'fix the failing tests, then retry tower.mission.complete inside tower_script',
  },
  'tests-timeout': {
    description: 'Test discovery exceeded its time or output budget.',
    trigger: '`tests.timeoutMs`, or stdout over `tests.maxBytes`',
    retryable: false,
    nextAction: 'raise tests.timeoutMs or tests.maxBytes (or speed up the suite), then retry',
  },
  'lease-busy': {
    description: 'Another holder owns the requested advisory lease.',
    trigger: '`tower.lease.acquire` inside tower_script while `heavy-ci` is held',
    retryable: false,
    nextAction: 'release the lease or wait for it to expire, then retry',
  },
  'lease-token': {
    description: 'The lease release token does not match the current holder.',
    trigger: 'releasing with another session\'s token',
    retryable: false,
    nextAction: 'use the token returned when the lease was acquired',
  },
  'batch-invalid': {
    description: 'The batch request or its close evidence is invalid.',
    trigger: 'unknown member, duplicate id, unsafe receipt path, missing receipt hash',
    retryable: false,
    nextAction: 'fix the batch request or the receipt hashes, then retry',
  },
  'legacy-invalid': {
    description: 'The legacy snapshot or mapping is invalid.',
    trigger: 'unknown schema, source inside the Tower state dir, mapping rewrite',
    retryable: false,
    nextAction: 'check the legacy snapshot path, schema and mapping, then retry',
  },
  // #228: the durable-write seam. A raw Node errno (ENOSPC, EMFILE, ENFILE,
  // EIO) used to reach the model as a bare `tool-internal`, so a full disk on
  // `tower_merge` reported "ENOSPC: no space left on device, write" with no
  // path, no phase and no remedy. Every write seam now translates those four
  // codes into this one catalogued error whose `details` is
  // `{ code, path, phase }`; the document that was already on disk is never
  // modified by the failed write.
  'state-io-failed': {
    description:
      'A Tower state, activity, lock, commit-mutex or mode document could not be read or written because the host filesystem refused the operation; the previous document is left in place.',
    trigger:
      'ENOSPC/EMFILE/ENFILE/EIO while writing state.json, the activity log, a lock record, the state commit mutex, the merge record or the mode store',
    retryable: false,
    nextAction:
      'free space on the volume named in the message (or close the open file handles), confirm the directory is writable, remove any lock record named in the message, then retry the same tool call',
  },
  // #245: one cancellation contract for every tool. The Host may abort a call
  // that outlives its turn; the call must stop at a phase boundary and report
  // which phase it reached, never a generic failure and never a half-written
  // result. `details` is `{ cancelled: true, tool, phase, elapsedMs, ... }`.
  cancelled: {
    description:
      'The call was cancelled by the Host before it finished; it stopped at the named phase and details reports the phase, the tool and anything it had already written.',
    trigger:
      'the Host aborted the call signal while the tool waited in a blocking phase (catalog read, spawn queue, state or git lock, discovery, verify, wait) or while a git child ran (the merge or its pre-merge hook)',
    retryable: true,
    nextAction:
      'retry the same call from a live turn; if details.rollback or details.agent is present, inspect what the cancelled call left behind first',
  },
  // #259 (ADR 0013): single-flight for durable jobs. At most one merge job per
  // repository and one repository-code job per mission may be active; a
  // conflicting async or synchronous call is refused and names the holder.
  'job-active': {
    description:
      'Another durable background job already holds the single-flight slot for this repository or mission, so this call was refused instead of queued.',
    trigger:
      'tower.mission.merge({ missionId, async: true }) while a different merge job is running for this repository; a synchronous tower.mission.merge while any merge job is active; a conflicting verify/test/complete job for the same mission',
    retryable: true,
    nextAction:
      'wait for the active job to settle and read its durable inbox notice with tower.inbox.list({}) inside tower_script, or repeat the same async call to deduplicate onto the running job, then retry',
  },
  // #263/#267 (ADR 0018/0021): plan revision CAS, atomic hot-edit refusal,
  // plan auto-review gate and paused scheduler.
  'plan-revision-conflict': {
    description: 'The plan revision changed before this hot edit committed, so the compare-and-set expectedRevision did not match and nothing was written.',
    trigger: 'mission.hotEdit or a human revise with an expectedRevision older than the current plan.revision (concurrent edit or an earlier write bumped it)',
    retryable: true,
    nextAction: 're-read the current plan revision with mission.planDag inside tower_script, then retry the hot edit with the fresh expectedRevision',
  },
  'plan-edit-refused': {
    description: 'One atomic plan hot-edit transaction was refused without changing the plan revision or any mission; the message and details name the conflicting neighbours, dependants, cycle or editability rule.',
    trigger: 'hotEdit add/remove/rewire/retitle/retask/pause/resume/defer touching an in-progress, completed or terminal mission illegally; a cyclic or scope-overlapping result; an unknown dependency; removing a node with dependants; exceeding plan bounds',
    retryable: false,
    nextAction: 'fix the named conflict or editability rule and retry the whole hot edit with the same expectedRevision',
  },
  'plan-review-blocked': {
    description: 'The current plan revision has no valid plan auto-review pass, so spawning or merging under it is refused (fail closed).',
    trigger: 'plan.autoReview is enabled and the revision is pending, running, needs-human, exhausted, rejected or stale relative to its pass',
    retryable: false,
    nextAction: 'read mission.planDag for the review state; wait for the reviewer round, or use mission.revisePlan to pass/revise/reject a needs-human plan explicitly',
  },
  'scheduler-paused': {
    description: 'The repository scheduler workflow is paused, so the requested automatic advancement is held until it is explicitly resumed.',
    trigger: 'mission.resumeScheduler is needed after mission.pauseScheduler (or the workflow was paused for a human decision)',
    retryable: true,
    nextAction: 'finish the pending human decision, then call mission.resumeScheduler inside tower_script to continue automatic advancement',
  },
  'forge-unavailable': {
    description: 'PR landing was requested but the forge provider, remote, credential, review gate or recorded PR identity is missing or inconsistent.',
    trigger: 'planning a mission with landing "pr" (or editing landing to "pr") while forge.provider is none, the remote is not a GitHub repository, no credential/gh auth is available, review.mode is off, or landing is edited once the mission is in progress',
    retryable: false,
    nextAction: 'configure forge.provider/forge.remote and a credential through the DSH credential seam (or gh auth login), keep Tower review enabled, or explicitly plan with landing "branch"; Tower never falls back automatically',
  },
  'tool-internal': {
    description: 'An unexpected failure; read the message and the activity log.',
    trigger: 'a bug; read the message and the activity log',
    retryable: false,
    nextAction: null,
  },
}

export const ERROR_CODE_VALUES = Object.freeze(Object.keys(ERROR_CODES))

/** @param {unknown} value */
export function isErrorCode(value) {
  return typeof value === 'string' && Object.hasOwn(ERROR_CODES, value)
}

/** @param {string} code */
export function errorEntry(code) {
  return isErrorCode(code) ? ERROR_CODES[code] : null
}

/** @param {string} code */
export function errorDescription(code) {
  return errorEntry(code)?.description ?? ''
}

/** @param {string} code */
export function errorRetryable(code) {
  return errorEntry(code)?.retryable === true
}

/** @param {string} code */
export function errorNextAction(code) {
  return errorEntry(code)?.nextAction ?? null
}

/**
 * The model-visible message. Exactly one trailing ` — next: …` segment is
 * appended when there is a recovery step; a retryable code marks the same
 * segment with ` (retryable)`. A message that already carries the action is
 * never suffixed twice.
 * @param {string} code
 * @param {string} message
 * @param {{ nextAction?: string | null, retryable?: boolean }} [options]
 * @returns {string}
 */
export function renderErrorMessage(code, message, options = {}) {
  const text = String(message)
  const base = `[tower:${code}] ${text}`
  const nextAction = options.nextAction ?? errorNextAction(code)
  if (nextAction === null || nextAction === undefined) return base
  if (text.includes(nextAction) || text.includes('— next:')) return base
  const retryable = options.retryable ?? errorRetryable(code)
  return `${base} — next: ${nextAction}${retryable ? ' (retryable)' : ''}`
}

export class TowerToolError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{ cause?: unknown, retryable?: boolean, nextAction?: string | null, details?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    const entry = errorEntry(code)
    const retryable = options.retryable ?? entry?.retryable === true
    const nextAction = options.nextAction ?? entry?.nextAction ?? null
    super(renderErrorMessage(code, message, { nextAction, retryable }), options.cause ? { cause: options.cause } : undefined)
    this.name = 'TowerToolError'
    this.code = code
    this.retryable = retryable
    this.nextAction = nextAction
    this.details = options.details ?? null
  }
}

/**
 * #245: the value a cancelled lock wait rejects with. A catalogued cancellation
 * carried by the signal is rethrown untouched so its tool and phase survive;
 * anything else (a plain AbortController) becomes a standard AbortError.
 * @param {any} signal
 */
export function lockAbortReason(signal) {
  const reason = signal?.reason
  if (reason instanceof TowerToolError) return reason
  const error = new Error(reason instanceof Error ? reason.message : 'lock wait was cancelled')
  error.name = 'AbortError'
  error.cause = reason
  return error
}

/**
 * #245: the two shapes a cancelled wait can throw. The kernel rethrows the
 * signal's reason, so a caller-driven cancel arrives as an AbortError, while a
 * tool that aborts with the catalogued error arrives as `cancelled`.
 * @param {any} error
 */
export function isCancellationError(error) {
  return error?.name === 'AbortError' || (error instanceof TowerToolError && error.code === 'cancelled')
}

/**
 * #245: a cancelled lock wait is one catalogued `cancelled`, never
 * `state-locked` (the lock was never held) and never a bare AbortError.
 * @param {any} error
 * @param {{ tool: string, phase: string, startedAt: number }} facts
 */
export function cancelledWaitError(error, { tool, phase, startedAt }) {
  if (error instanceof TowerToolError) return error
  return new TowerToolError(
    'cancelled',
    `${tool} was cancelled while waiting for the ${phase}; it took no lock and wrote nothing`,
    { cause: error, details: { cancelled: true, tool, phase, elapsedMs: Math.max(0, Date.now() - startedAt) } },
  )
}

/**
 * #305/F154 item 3: a cancellation that lands after the lock was acquired is
 * still one catalogued `cancelled`, but its receipt must not claim the lock was
 * never held: the lock is released without running the critical section.
 * @param {any} signal
 * @param {{ tool: string, phase: string, startedAt: number }} facts
 */
export function cancelledAfterLockError(signal, { tool, phase, startedAt }) {
  return new TowerToolError(
    'cancelled',
    `${tool} was cancelled after acquiring the lock for ${phase}; the lock was released without running the critical section and nothing was written`,
    {
      cause: signal?.reason,
      details: { cancelled: true, tool, phase, elapsedMs: Math.max(0, Date.now() - startedAt) },
    },
  )
}

/**
 * #260/F298-2: a cancellation observed at an explicit boundary before a durable
 * write begins. Unlike the lock-wait helpers this carries the exact boundary
 * message, because the caller may already have committed earlier evidence that
 * must not be described as rolled back. The catalogued code is always
 * `cancelled` and the details keep the shared cancellation facts.
 * @param {any} signal
 * @param {{ tool: string, phase: string, startedAt?: number, message: string }} facts
 */
export function cancelledBeforeWriteError(signal, { tool, phase, startedAt, message }) {
  const start = typeof startedAt === 'number' && Number.isFinite(startedAt) ? startedAt : Date.now()
  return new TowerToolError('cancelled', message, {
    cause: signal?.reason,
    details: { cancelled: true, tool, phase, elapsedMs: Math.max(0, Date.now() - start) },
  })
}

/** @param {any} error */
function originalMessage(error) {
  return String(error?.message ?? error)
}

/**
 * Wrap any thrown value into a TowerToolError with a stable code.
 * @param {any} error
 */
export function classifyError(error) {
  if (error instanceof TowerToolError) return error
  // #245: a cancellation that escaped a phase as a raw AbortError (or an
  // aborted git child) must stay the catalogued `cancelled`, never become
  // `tool-internal`. The phase-specific callers add the tool and phase; this is
  // the fallback that keeps the code and the retryability right.
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR' || error?.cancelled === true) {
    return new TowerToolError('cancelled', originalMessage(error), {
      cause: error,
      details: error?.details ?? { cancelled: true },
    })
  }
  if (error && typeof error.code === 'string' && ERROR_CODES[error.code]) {
    return new TowerToolError(error.code, originalMessage(error), {
      cause: error,
      // Let the catalog supply a default when the thrown object does not
      // explicitly override the recovery metadata.
      retryable: typeof error.retryable === 'boolean' ? error.retryable : undefined,
      nextAction: error.nextAction ?? undefined,
      details: error.details ?? null,
    })
  }
  if (error instanceof GitError || error?.name === 'GitError') {
    const message = originalMessage(error)
    const code = error?.timedOut === true || error?.bufferOverflow === true ? 'git-timeout' : 'git-failed'
    return new TowerToolError(code, message, { cause: error })
  }
  return new TowerToolError('tool-internal', originalMessage(error), { cause: error })
}
