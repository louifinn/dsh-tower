// Tower domain: repo-scoped mission state machine, validation, and gates.
//
// #69: the app layer depends on the ports in ports/ and receives their
// implementations through the deps object assembled by the composition root.
// It imports no adapter and no infrastructure module.
//
// W5-A: this file is the Tower facade. Repository path guards live in
// `app/tower-paths.js`, the merge delegation helpers in `app/merge-support.js`,
// and the stale Git-lock quarantine in `app/git-locks.js`; the public class and
// its re-exports are unchanged.
import path from 'node:path'
import { assertPorts } from '../ports/index.js'
import { directoryScopeCandidate, expandScopeDirectories, scopePrefixDirectory, validateScopeEntries } from '../domain/scope.js'
import { validateCreate as validateBatchCreate, validateClose as validateBatchClose, summarize as summarizeBatch } from '../domain/batch.js'

import { rebaseWaived } from '../domain/gate.js'
import { DEFAULT_MERGE_TIMEOUT_MS, gitLockTimeoutMs } from '../domain/lockBudget.js'
export { ROSTER_INACTIVE_STATES } from '../domain/roster.js'

export { fileInScope, scopesOverlap, validateTitle, normalizeScope, directoryScopeCandidate, expandScopeDirectories, scopePrefixDirectory, validateScopeEntries } from '../domain/scope.js'
export { missionSummary } from '../domain/summary.js'

export { MISSION_STATUSES, SCHEMA_VERSION, MERGE_VERDICTS, FINDING_TYPES, FINDING_SEVERITIES, FINDING_STATUSES, FINDING_TRANSITIONS } from '../domain/mission.js'
import { TowerToolError } from '../domain/errors.js'
import { buildMissionEvent } from '../domain/events.js'
import { normalizeMissionBatch } from '../domain/missions/lifecycle.js'
import { isAdditiveScope, normalizeAdditiveScope } from '../domain/missions/widen.js'
import { plan } from './plan.js'
import { assertBaseCheckout, assertScopeEntries, plannedScopeEdit, readHeadView, requestWidenUpdate, resolveWidenUpdate, scopeDirectories, trackedPathList, updateMission, updateMissionBatch } from './mission.js'
import { withPlanActionGate } from './plan-action-gate.js'
import { beginForeground, endForeground, isBackgroundOwner } from './foreground-gate.js'
import { checkCompletion, complete } from './checkCompletion.js'
import { missionContext } from './missionContext.js'
import { writeBoard, boardFile } from './board.js'
import { archiveIndex, archivedMission } from './archive.js'
import { recordSpawnOutcome, recordInterrupt, reserveRoster, recordSpawn, rosterView } from './spawn.js'
import { recordTestRun, recordRedProof, recordLegacySnapshot, recordLegacyMap } from './recording.js'
import { removeStaleGitLocks } from './git-locks.js'
import { MERGE_MAX_BUFFER, commitParents, describeGitFailure, mergeTimeoutMs } from './merge-support.js'
import { assertOutside as assertOutsidePath, ensureExcluded as ensureExcludedPath } from './tower-paths.js'

export { removeStaleGitLocks } from './git-locks.js'

export const ROLES = ['worker', 'reviewer']
const MAX_REVIEW_ROUNDS = 5

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

import { boardMarkdown } from '../domain/report.js'
import { diff, enrichedMissionsFor, loadState, missionDetail, missionStatus, resolveBranchTip, status } from './read.js'
import { readRefCommit } from './refFacts.js'
import { evaluateGate } from './gate.js'
import { submitReview } from './review.js'
import { teardown } from './teardown.js'
import { rebase } from './rebase.js'
import { merge } from './merge.js'
import { init } from './init.js'
import { provision } from './provision.js'
import { provisionReviewCheckout } from './reviewCheckout.js'
import { addFinding, readFindings, findings } from './findings.js'
import { writeStateWithClosures } from './merge-write.js'
import { recordMessage, recordDelivery, inbox, ackInbox as ackInboxMessagesService } from './messages.js'
import { listJobs as listJobViews, getJob as getJobView, listEvents as listEventViews, recordHumanAnswer as recordHumanAnswerEvent } from './auto-events.js'
import { createBatch, closeBatch, abandonBatch, batchStatus } from './batch.js'
import { recordRosterObservations, reconcileObservedInactive, markRetired, markMissing, sweepRoster, unreadFor } from './roster.js'
export { validateState } from '../domain/state.js'

async function inspectPlanInput(tower, input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.missions)) return { input, problems: [] }
  const allowMissing = input.allowMissingScope === true
  /** @type {string[] | null | undefined} */
  let trackedPaths
  let listed = false
  /** @type {Array<Record<string, any>>} */
  const problems = []
  const missions = []
  for (let index = 0; index < input.missions.length; index += 1) {
    const mission = input.missions[index]
    if (mission === null || typeof mission !== 'object' || Array.isArray(mission) || !Array.isArray(mission.scope)) {
      missions.push(mission)
      continue
    }
    const directories = await scopeDirectories(tower, mission.scope)
    if (!allowMissing && mission.allowMissingScope !== true) {
      if (!listed) {
        trackedPaths = await trackedPathList(tower)
        listed = true
      }
      if (trackedPaths !== null && trackedPaths !== undefined) {
        for (const problem of validateScopeEntries(mission.scope, { trackedPaths, directories })) {
          problems.push({ ...problem, index })
        }
      }
    }
    missions.push({ ...mission, scope: expandScopeDirectories(mission.scope, { directories }) })
  }
  return { input: { ...input, missions }, problems }
}

/**
 * #200: the escape hatch is auditable. Each mission that asked to skip the
 * presence check leaves one `scope.unverified` activity record naming the
 * entries accepted without proof, so a later reader can tell an intended
 * future path from a typo.
 * @param {Tower} tower
 * @param {any} input the caller's original plan input
 * @param {{ missions?: Array<{ id?: string }> }} result
 */
async function recordUnverifiedPlanScope(tower, input, result) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.missions)) return
  const allowMissing = input.allowMissingScope === true
  for (let index = 0; index < input.missions.length; index += 1) {
    const requested = input.missions[index]
    if (requested === null || typeof requested !== 'object' || !Array.isArray(requested.scope) || requested.scope.length === 0) continue
    if (!allowMissing && requested.allowMissingScope !== true) continue
    const created = Array.isArray(result?.missions) ? result.missions[index] : undefined
    await tower.appendActivity({
      at: Date.now(),
      type: 'scope.unverified',
      ...(created?.id ? { missionId: created.id } : {}),
      text: `accepted unverified scope: ${requested.scope.join(', ')}`,
    })
  }
}

/**
 * #251: prepare a direct tower_mission scope input (full array or additive
 * {add, remove}) with the same directory expansion and tracked-file presence
 * check. Additive removes need no probe: they must already be in the mission's
 * stored scope, which the domain verifies.
 * @param {any} tower
 * @param {unknown} id
 * @param {unknown} rawScope
 * @param {unknown} allowMissingScope
 */
export async function prepareScopePatch(tower, id, rawScope, allowMissingScope) {
  if (Array.isArray(rawScope)) {
    const directories = await scopeDirectories(tower, rawScope)
    const plannedEdit = await plannedScopeEdit(tower, id)
    if (allowMissingScope !== true) {
      const trackedPaths = await trackedPathList(tower)
      if (trackedPaths !== null) {
        assertScopeEntries(rawScope, trackedPaths, directories, plannedEdit ? 'plan' : 'widen')
      }
    }
    return {
      additive: false,
      patch: expandScopeDirectories(rawScope, { directories }),
      entries: rawScope,
      plannedEdit,
    }
  }
  if (!isAdditiveScope(rawScope)) return null
  const normalized = normalizeAdditiveScope(rawScope, { where: 'tower_mission scope' })
  const entries = normalized.add ?? []
  const plannedEdit = await plannedScopeEdit(tower, id)
  let expandedAdd = entries
  if (entries.length > 0) {
    const directories = await scopeDirectories(tower, entries)
    if (allowMissingScope !== true) {
      const trackedPaths = await trackedPathList(tower)
      if (trackedPaths !== null) {
        assertScopeEntries(entries, trackedPaths, directories, plannedEdit ? 'plan' : 'widen')
      }
    }
    expandedAdd = /** @type {string[]} */ (expandScopeDirectories(entries, { directories }))
  }
  return {
    additive: true,
    patch: { ...normalized, ...(normalized.add !== undefined ? { add: expandedAdd } : {}) },
    entries,
    plannedEdit,
  }
}

export class Tower {

  /**
   * @param {{ root: string, commonDir: string, branch?: string | null }} repo
   * @param {import('../types/index.js').TowerConfig} [config]
   * @param {Record<string, any>} [deps] ports assembled by the composition root
   *   (the host entry); required.
   */
  constructor(repo, config, deps) {
    assertPorts(deps)
    this.root = repo.root
    this.commonDir = repo.commonDir
    this.branch = repo.branch
    this.deps = /** @type {Record<string, any>} */ (deps)
    this.paths = this.deps.store.pathsFor(repo.commonDir)
    // Effective config for this repository: code defaults < profile config <
    // repo config file. Per-call tool arguments are applied by the caller.
    this.config = /** @type {import('../types/index.js').TowerConfig} */ (
      config ?? { ...this.deps.config.runtimeConfig(), configPath: null, repoConfigPresent: false }
    )
    // #240: only tower_inspect reuses a parsed document; a two-phase write holds
    // one across awaits and a shared object must not change under it.
    this.stateMemo = false
  }

  /**
   * Persist the repository state file only through the token-checked write.
   * The real store rejects a missing or stale token, so a caller must be the
   * one holding the state lock (the `held` context passed to `withLock`). The
   * in-memory test double predates that protocol and passes no lock context,
   * so the unguarded fallback is limited to `held === undefined` (#167).
   * @param {Record<string, any>} state
   * @param {{ token?: string } | undefined} [held]
   */
  async writeState(state, held) {
    // #343: the write itself lives in app/merge-write.js so the merge-closure
    // invariant (a merged mission closes its declared findings in this same
    // document write) applies to every write path, including the landed-record
    // path that enters through app/merge-record.js.
    return writeStateWithClosures(this, state, held)
  }

  /**
   * Resolve the repository and config through the injected ports.
   * @param {string} repoRoot
   * @param {Record<string, any>} deps
   */
  static async open(repoRoot, deps) {
    assertPorts(deps)
    const repo = await deps.vcs.resolveRepo(repoRoot)
    const config = await deps.config.resolveRepoConfig(repo)
    return new Tower(repo, config, deps)
  }

  /**
   * Append one entry to the repo-scoped activity log. The store adapter owns
   * the append and the rotation; the app only supplies this repository's
   * bounded-log policy from the resolved config. Callers inside a state-lock
   * critical section are already serialised; the adapter also serialises
   * rotation within the process.
   * @param {Record<string, any>} entry
   */
  async appendActivity(entry) {
    return this.deps.store.appendJsonl(this.paths.activity, entry, this.config.activity ?? {})
  }

  /**
   * Run one mutation inside the repo-wide state lock. The wait budget defaults
   * to `mode.lockTimeoutMs`, the same cross-process lock tuning used by the
   * mode store, so a repository can raise it once for both locks; a caller that
   * passes `timeoutMs` explicitly wins. Before #M76 the app called
   * `deps.store.withLock` directly, so that key only governed `modes.lock`.
   * @template T
   * @param {(paths: Record<string, any>, held: { token: string }) => Promise<T>} fn
   * @param {{ timeoutMs?: number, [key: string]: any }} [options]
   * @returns {Promise<T>}
   */
  async withStateLock(fn, options = {}) {
    return this.deps.store.withLock(this.paths, fn, {
      ...options,
      timeoutMs: options.timeoutMs ?? this.config?.mode?.lockTimeoutMs ?? 5000,
    })
  }

  git(cwd, args, options = {}) {
    return this.deps.vcs.git(cwd, args, { timeoutMs: this.config.git?.timeoutMs, ...options })
  }

  /**
   * Options for one git-mutex section: the phase, the wait budget derived from
   * the merge timeout, and the injected clock so waiting is testable in virtual
   * time. The budget itself is the pure domain policy in ../domain/lockBudget.js
   * (#93); this method only adds the Tower config and the injected clock.
   * @param {{ phase?: string, mergeTimeoutMs?: number, timeoutMs?: number, now?: Function }} [options]
   * @returns {Record<string, any>}
   */
  gitMutexOptions(options = {}) {
    const { phase, mergeTimeoutMs, timeoutMs, ...rest } = options
    const clock = this.deps.clock
    const clockNow = clock && typeof clock.now === 'function' ? clock.now.bind(clock) : null
    return {
      ...rest,
      ...(phase ? { phase } : {}),
      timeoutMs: timeoutMs ?? gitLockTimeoutMs(this.config, mergeTimeoutMs),
      ...(clockNow ? { now: clockNow } : {}),
    }
  }

  tryGit(cwd, args, options = {}) {
    return this.deps.vcs.tryGit(cwd, args, { timeoutMs: this.config.git?.timeoutMs, ...options })
  }

  async revParse(cwd, ref, options = {}) {
    // #349: direct branch/remote refs of this repository are read from the
    // shared git dir without a process, inside this public method so callers
    // and tests that intercept `tower.revParse` keep seeing every call.
    if (
      typeof ref === 'string' &&
      (ref.startsWith('refs/heads/') || ref.startsWith('refs/remotes/')) &&
      path.resolve(cwd) === path.resolve(this.root)
    ) {
      const direct = await readRefCommit(this, ref)
      if (direct !== null) return direct
    }
    return (await this.git(cwd, ['rev-parse', ref], options)).trim()
  }

  /**
   * The commit a mission branch points at, resolved from the branch ref. Never
   * reads a live worktree checkout: a checkout is a view, the ref is the fact
   * (#149 W3 review evidence and every tip comparison use this). #240: a
   * dashboard call prefetches every tip it needs in one Git process; the map is
   * only live while that enrichment runs.
   * @param {{ id?: string, worktree?: { branch?: string } | null }} mission
   */
  async branchTip(mission, options = {}) {
    const branch = typeof mission?.worktree?.branch === 'string' ? mission.worktree.branch : ''
    if (branch.length === 0) {
      fail(`mission ${mission?.id ?? ''} has no branch to resolve`.replace('  ', ' '), 'invalid-argument')
    }
    return resolveBranchTip(this, branch, options)
  }

  async isClean(cwd, options = {}) {
    return (await this.git(cwd, ['status', '--porcelain'], options)).trim().length === 0
  }

  async isAncestor(cwd, ancestor, descendant) {
    return (await this.tryGit(cwd, ['merge-base', '--is-ancestor', ancestor, descendant].filter(Boolean))) !== null
  }

  /**
   * Read the state document. #240: within one tool call every view runs on this
   * instance, so the first load's parse is reused; see `loadState` in
   * `./read.js` for the stat signature that keeps the memo honest and for the
   * `persist` opt-out.
   * @param {{ persist?: boolean }} [options]
   */
  async load(options = {}) {
    return loadState(this, options)
  }

  /** #51 two-phase init: see the prepare/act/commit helpers in `./tower/init.js`. */
  async init(input = {}) {
    return init(this, input)
  }

  /**
   * Persist-then-emit (#75): the caller has already written `state.json` and the
   * activity log, so each domain transition descriptor is finalised with the
   * persisted revision and emitted through the event port. The event channel is
   * best effort — a listener (or an embedder without one) never fails the tool.
   * @param {Array<{ type: string, missionId: string, commit?: string }>} descriptors
   * @param {{ revision: number, at: number }} context
   */
  emitEvents(descriptors, context) {
    const events = this.deps.events
    if (!events || typeof events.emit !== 'function') return
    for (const descriptor of descriptors ?? []) {
      try {
        const event = buildMissionEvent(/** @type {any} */ (descriptor), context)
        events.emit(event.name, event.payload)
      } catch {
        // events describe a fact that is already durable; never fail the tool
      }
    }
  }

  /**
   * #215: live HEAD; see readHeadView in app/mission.js. #240: a status call
   * projects the same HEAD label into two fields, so one read answers both; the
   * cache lives with this instance (one per tool call) and writeState drops it.
   * The mutation guard `assertBaseCheckout` keeps calling readHeadView directly
   * and therefore never observes a cached checkout.
   */
  async currentHeadView() {
    if (this.headViewCache === undefined) {
      // #349: ask the VCS port's live currentBranch. The shipped adapter reads
      // HEAD from the git dir on every call (no process) and falls back to Git
      // for detached/unusual layouts, so an in-session checkout is observed
      // immediately while an attached checkout needs no second git process.
      const vcs = this.deps?.vcs
      this.headViewCache = (async () => {
        let branch = null
        if (vcs && typeof vcs.currentBranch === 'function') {
          try {
            branch = await vcs.currentBranch(this.root)
          } catch {
            branch = null
          }
        }
        const name = typeof branch === 'string' ? branch.trim() : ''
        if (name.length > 0) return { head: name, headDetached: false }
        return readHeadView(this)
      })()
    }
    return this.headViewCache
  }

  /** #215: refuse a checkout that is not `state.base`; see app/mission.js. */
  async assertBaseCheckout(action = 'this operation') {
    return assertBaseCheckout(this, action)
  }

  async plan(input = {}, actor = null) {
    return withPlanActionGate(this, async () => {
      await this.assertBaseCheckout('tower_plan')
      const dryRun = input?.dry_run === true
      const inspected = await inspectPlanInput(this, input)
      const planned = await plan(this, inspected.input, { dryRun, scopeProblems: inspected.problems, actor })
      // A preview creates nothing, so it has no unverified scope to record.
      if (!dryRun) await recordUnverifiedPlanScope(this, input, planned)
      return planned
    })
  }

  async mission(input = {}) {
    return withPlanActionGate(this, async () => {
    /** @type {Record<string, any>} */
    const rawInput = /** @type {any} */ (input)
    if (rawInput && typeof rawInput === 'object') {
      if (rawInput.request !== undefined && rawInput.resolveWiden !== undefined) {
        fail('tower_mission accepts request or resolveWiden, not both')
      }
      if (rawInput.request !== undefined) return requestWidenUpdate(this, rawInput)
      if (rawInput.resolveWiden !== undefined) return resolveWidenUpdate(this, rawInput)
    }
    // #216: the bulk form is normalized and validated before any write. Scope
    // entries on a bulk item get the same directory expansion and tracked-file
    // check as the single form, item by item.
    const batch = normalizeMissionBatch(input)
    if (batch) {
      for (const item of batch.items) {
        const prepared = await prepareScopePatch(this, item.id, item.fields.scope, item.fields.allowMissingScope)
        if (!prepared) continue
        item.unverified = item.fields.allowMissingScope === true && prepared.entries.length > 0
          ? { plannedEdit: prepared.plannedEdit, scope: [...prepared.entries] }
          : null
        item.fields = { ...item.fields, scope: prepared.patch }
      }
      const result = await updateMissionBatch(this, {
        atomic: batch.atomic,
        items: batch.items,
        actor: input.actor,
      })
      const succeeded = new Set(result.results.filter((entry) => entry.ok).map((entry) => entry.id))
      for (const item of batch.items) {
        if (!item.unverified || !succeeded.has(item.id)) continue
        await this.appendActivity({
          at: Date.now(),
          type: 'scope.unverified',
          missionId: item.id,
          text: `${item.unverified.plannedEdit ? 'edited' : 'widened'} to unverified scope: ${item.unverified.scope.join(', ')}`,
        })
      }
      return result
    }
    // F18: widening input gets the same directory expansion as planning, so a
    // directory-shaped entry cannot silently widen a fence to nothing.
    // #200: a widened entry must also match a tracked file, so a typo cannot
    // fence a mission to a path that does not exist. A direct caller may skip
    // that check with `allowMissingScope: true`; the recorded entries then
    // carry one `scope.unverified` activity record.
    // #205: a planned mission edits its fence rather than widening it, so a
    // rejection names the planning operation the same entries would face in
    // `tower_plan`; both operations accept `allowMissingScope`.
    const update = /** @type {any} */ (input)
    const prepared = update && typeof update === 'object'
      ? await prepareScopePatch(this, update.id, update.scope, update.allowMissingScope)
      : null
    if (prepared) {
      const result = await updateMission(this, { ...update, scope: prepared.patch })
      if (update.allowMissingScope === true && prepared.entries.length > 0) {
        await this.appendActivity({
          at: Date.now(),
          type: 'scope.unverified',
          missionId: result.mission.id,
          text: (prepared.plannedEdit ? 'edited' : 'widened') + ' to unverified scope: ' + prepared.entries.join(', '),
        })
      }
      return result
    }
    return updateMission(this, update)
    })
  }

  assertOutside(target) {
    return assertOutsidePath(this, target)
  }

  async assertWorktree(worktree, options = {}) {
    if (!worktree || typeof worktree.path !== 'string') fail('mission has no worktree')
    const owned = await this.deps.ownership.assertOwnership({
      storedPath: worktree.path,
      storedRealPath: worktree.realPath,
      branch: worktree.branch,
      commonDir: this.commonDir,
      missionId: worktree.missionId,
    })
    worktree.realPath = owned.realPath
    // #349: a read-only caller that checks several worktrees on one Tower
    // (doctor) may hand in the worktree registry it already read; all other
    // callers keep the authoritative per-call listWorktrees probe.
    const { registeredWorktrees, ...gitOptions } = options ?? {}
    const registered = Array.isArray(registeredWorktrees)
      ? registeredWorktrees
      : await this.deps.vcs.listWorktrees(this.root, gitOptions)
    if (!registered.some((entry) => path.resolve(entry.path) === path.resolve(owned.path))) {
      fail(`worktree ${owned.path} is not registered with git`)
    }
    return worktree
  }

  /** Record that a spawned agent failed or went idle, so roster state is truthful. */
  async recordSpawnOutcome(input) {
    return recordSpawnOutcome(this, input)
  }

  /** Record that a live agent was interrupted by the tower. */
  async recordInterrupt(input) {
    return recordInterrupt(this, input)
  }

  /** #51 two-phase provision: see the prepare/act/commit helpers in `./tower/provision.js`. */
  async provision(input = {}) {
    return provision(this, input)
  }

  /**
   * Provision the disposable detached review checkout for a reviewer (#149 W3).
   * The commit it returns is the reviewer's evidence for every later read and
   * the verdict stamp.
   */
  async provisionReviewCheckout(input = {}) {
    return provisionReviewCheckout(this, input)
  }

  async missionContext(missionId) {
    return missionContext(this, missionId)
  }

  /** Reserve a roster name before activation so a failed spawn is recoverable. */
  async reserveRoster(input) {
    return reserveRoster(this, input)
  }

  async recordSpawn(input) {
    return recordSpawn(this, input)
  }

  async rosterView() {
    return rosterView(this)
  }

  async recordTestRun(input = {}) { return recordTestRun(this, input) }

  /** #342: record a verified red-proof receipt bound to mission, base and tip. */
  async recordRedProof(input = {}) { return recordRedProof(this, input) }

  async recordLegacySnapshot(snapshot) {
    return recordLegacySnapshot(this, snapshot)
  }

  async recordLegacyMap(map) {
    return recordLegacyMap(this, map)
  }

  async createBatch(input = {}, actor = 'tower') {
    return createBatch(this, input, actor)
  }

  async closeBatch(batchId, options = {}, actor = 'tower') {
    return closeBatch(this, batchId, options, actor)
  }

  async abandonBatch(batchId, actor = 'tower', reason = null) {
    return abandonBatch(this, batchId, actor, reason)
  }

  async batchStatus(batchId) {
    return batchStatus(this, batchId)
  }

  async recordRosterObservations(input = {}) {
    return recordRosterObservations(this, input)
  }

  async reconcileObservedInactive(activity = {}) {
    return reconcileObservedInactive(this, activity)
  }

  async markRetired(agentIds) {
    return markRetired(this, agentIds)
  }

  async markMissing(agentIds) {
    return markMissing(this, agentIds)
  }

  async sweepRoster(input = {}) {
    return sweepRoster(this, input)
  }

  async recordMessage(input) {
    return recordMessage(this, input)
  }

  async recordDelivery(messageId, results) {
    return recordDelivery(this, messageId, results)
  }

  /** Inbox read: pure by default; `ack:true` explicitly acknowledges the returned unread page (ADR 0025). */
  /** @param {any} [input] */
  async inbox(input = {}) {
    return inbox(this, /** @type {any} */ (input))
  }

  /** Explicit inbox acknowledgement service (ADR 0025 `inbox.ack`). @param {any} [input] */
  async ackInbox(input = {}) {
    return ackInboxMessagesService(this, /** @type {any} */ (input))
  }

  /** Bounded job.list service for the future facade (M323 exposes it). @param {any} actor @param {any} [query] */
  async listJobs(actor, query = {}) {
    return listJobViews(this, actor, query)
  }

  /** Complete bounded job.get record for the tower or the job owner. @param {any} actor @param {any} jobId */
  async getJob(actor, jobId) {
    return getJobView(this, actor, jobId)
  }

  /** Bounded automatic-event list for the tower or the addressed actor. @param {any} actor @param {any} [query] */
  async listEvents(actor, query = {}) {
    return listEventViews(this, actor, query)
  }

  /**
   * Record one human answer event addressed only to its questioner. Requires
   * `input.answerId` as the stable idempotency key for one answered occurrence.
   * Commits event + notice atomically and queues the event for the Host's
   * single best-effort wake drain; it does not itself call the agents seam.
   * @param {any} [input]
   * @param {{ now?: number }} [options]
   */
  async recordHumanAnswer(input = {}, options = {}) {
    return recordHumanAnswerEvent(this, /** @type {any} */ (input), options)
  }

  async checkCompletion(input, options = {}) {
    return checkCompletion(this, input, options)
  }

  async complete(input, options = {}) {
    return complete(this, input, options)
  }

  async addFinding(input) {
    return addFinding(this, input)
  }

  async readFindings(input = {}) {
    return readFindings(this, input)
  }

  async findings(input = {}) {
    return findings(this, input)
  }

  async submitReview(input) {
    return submitReview(this, input)
  }

  /** Full detail for one mission; #250 options.reviews projects review bodies (default full). */
  async missionDetail(missionId, options = {}) { return missionDetail(this, missionId, options) }
  /** #250: single-mission status envelope; no whole-index assembly. */
  async missionStatus(missionId) { return missionStatus(this, missionId) }

  /**
   * Human-readable mission board (markdown) for the current state.
   * @param {import('../types/index.js').TowerState} state
   * @param {{ count?: number, unreadable?: boolean, message?: string } | null} [archive]
   */
  boardMarkdown(state, archive = null) {
    return boardMarkdown(state, archive)
  }

  /** Read `archive/index.json`; `ok:false` carries a diagnostic instead of throwing. */
  archiveIndex() {
    return archiveIndex(this)
  }

  /** Load one archived mission (full record) with its linked reviews and findings. */
  archivedMission(missionId) {
    return archivedMission(this, missionId)
  }

  async ensureExcluded(target) {
    return ensureExcludedPath(this, target)
  }

  async writeBoard() {
    return writeBoard(this)
  }

  unreadFor(state, name) {
    return unreadFor(this, state, name)
  }

  boardFile() {
    return boardFile(this)
  }

  async enrichedMissions(state, onlyIds) {
    return enrichedMissionsFor(this, state, onlyIds)
  }

  rebaseWaived(mission, review) {
    return rebaseWaived(mission, review)
  }

  async evaluateGate(input) {
    return evaluateGate(this, input)
  }

  async diff(input = {}) {
    return diff(this, input)
  }

  /**
   * #418: hold the repo's cleanup foreground section for a direct Tower
   * operation. The Host wrappers already do this for every tool/facade/job
   * call; direct embedder calls to merge/teardown get the same guarantee when
   * a cleanup runtime adapter is attached to this Tower. Advisory only.
   * @template T
   * @param {() => Promise<T>} operation
   * @param {any} [background] ownership token of the active background section
   * @returns {Promise<T>}
   */
  async withCleanupForeground(operation, background) {
    const cleanup = /** @type {any} */ (this).cleanupRuntime
    // #470: work already inside its own background section (scheduler
    // auto-merge) is excluded from independent foreground calls and other
    // automatic writers by that active section; it must never wait on itself.
    if (isBackgroundOwner(this, background)) return operation()
    // #470: a direct merge/teardown call is foreground work for the scheduler
    // and watchdog writers too, not only Tower cleanup.
    let foreground = false
    try {
      await beginForeground(this)
      foreground = true
    } catch {
      foreground = false
    }
    let held = false
    if (cleanup && typeof cleanup.beginForeground === 'function') {
      try {
        await cleanup.beginForeground(this)
        held = true
      } catch {
        held = false
      }
    }
    try {
      return await operation()
    } finally {
      if (held && typeof cleanup.endForeground === 'function') {
        try {
          cleanup.endForeground(this)
        } catch {
          // leaving foreground mode is advisory; the operation already settled
        }
      }
      if (foreground) {
        try {
          endForeground(this)
        } catch {
          // leaving foreground mode is advisory; the operation already settled
        }
      }
    }
  }

  async merge(input, options) {
    return this.withCleanupForeground(() => merge(this, input, { describeGitFailure, mergeTimeoutMs, commitParents, removeStaleGitLocks, MERGE_MAX_BUFFER }), options?.background)
  }

  async rebase(input) {
    return rebase(this, input)
  }

  async teardown(input) {
    return this.withCleanupForeground(() => teardown(this, input))
  }

  async status(input = {}) {
    return status(this, input)
  }

}
