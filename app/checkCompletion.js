// Worker completion preparation and commit use cases.
import path from 'node:path'
import { TowerToolError, cancelledBeforeWriteError } from '../domain/errors.js'
import {
  normalizeChecks,
  normalizeDeclaredFiles,
  completionFootprint,
  assertCompletionRequest,
  assertCompletionInbox,
  completionReport,
  applyCompletion,
} from '../domain/missions/completion.js'
import { completionFor, shapeFor } from '../domain/shapes/index.js'
import { reviveSelfReportedEntry, settleSelfReportedCompletion } from '../domain/collab/roster.js'
import { fullMission } from '../domain/summary.js'
import { validateState } from '../domain/state.js'
import { changedPaths, changePaths } from './gate.js'
import { sweepArchive } from './archive.js'
import { cleanupSandbox } from './sandbox.js'
import { trackedFingerprint } from './sharedCheckout.js'
import { resolveBaseTip } from './landing.js'
import { closeTurnInState } from './turns.js'
import { normalizeResolves } from '../domain/missions/findings.js'
import { redProofCitationProblem } from '../domain/evidence-red.js'
import { unverifiedCheckWarnings } from '../domain/gate.js'
import { onlyRecordedDependencyLinkUntracked } from './dependency-links.js'
import { settlePlanAttemptForCompletionInState } from '../domain/plan/attempts.js'
import { appendQuarantineAndPersist, completionRequestDigest, duplicateCompletionResult, evaluateWorkerCompletionInState, recordPlanAttemptQuarantine } from './plan-terminals.js'
import { hydrateClosedPlanForRead, restoreClosedPlanAuthorityForMissionWork } from './plan-cycle.js'

export { normalizeChecks }

/**
 * #342: normalize completion checks and keep a cited red-proof receipt id.
 * domain/missions/completion.js owns runId citation; this wrapper validates the
 * red-proof citation against mission.redProofs (and other missions' ledgers for
 * a precise foreign refusal) and carries the trimmed id into the report. A
 * stale-tip receipt is accepted here and warned about by preflight/completion.
 * @param {any} checks
 * @param {{ mission?: any, missions?: any[] }} [scope]
 * @returns {any[]}
 */
function normalizeCompletionChecks(checks, scope) {
  const normalized = normalizeChecks(checks, scope)
  if (!Array.isArray(checks)) return normalized
  return normalized.map((entry, index) => {
    const raw = checks[index]
    if (!raw || typeof raw !== 'object' || raw.redProofId === undefined) return entry
    if (typeof raw.redProofId !== 'string' || !raw.redProofId.trim()) {
      throw new TowerToolError('invalid-argument', `checks[${index}].redProofId must be a non-empty string`)
    }
    const redProofId = raw.redProofId.trim()
    const problem = redProofCitationProblem(redProofId, scope?.mission, scope?.missions ?? [])
    if (problem) throw new TowerToolError('invalid-argument', `checks[${index}].${problem}`)
    return { ...entry, redProofId }
  })
}

/**
 * Read the worktree's changes for the completion clean invariant. #395: prefer
 * the structured VCS port (`worktreeChanges`, NUL-delimited, never quoted) and
 * fall back to raw `git status --porcelain` for adapters or mocks that do not
 * expose it. Both forms name the same entries; dirty-path reporting stays the
 * current path (and rename source when one exists).
 * @param {any} tower @param {string} cwd
 * @returns {Promise<Array<{ status: string, path: string, origPath: string | null }>>}
 */
async function completionWorktreeChanges(tower, cwd) {
  const vcs = tower.deps?.vcs
  if (typeof vcs?.worktreeChanges === 'function') {
    try {
      const changes = await vcs.worktreeChanges(cwd)
      if (Array.isArray(changes)) return changes
    } catch {
      // Fall through to the raw status probe below.
    }
  }
  return (await tower.git(cwd, ['status', '--porcelain']))
    .split('\n')
    .filter(Boolean)
    .map((line) => ({ status: line.slice(0, 2), path: line.slice(3).trim(), origPath: null }))
}

/**
 * Read the primitives the shape's completion invariants need. Which reads happen
 * is declared by the shape, so this layer never asks "is this a survey?"; a
 * detached sandbox declares `requiresSandbox` and its HEAD/commit count is read
 * from the recorded sandbox path instead of the shared checkout (#148 W2). An
 * artifact additionally declares `requiresArtifacts`, so the branch tip is
 * resolved from the branch ref and each declared deliverable is checked for
 * existence at that tip — an uncommitted artifact fails completion (#159 D2).
 * @param {any} tower
 * @param {import('../types/index.js').Mission} mission
 * @param {any} invariants
 * @param {boolean} [caseInsensitive]
 * @returns {Promise<{ commits: number, clean: boolean, dirtyPaths: string[], head: string, trackedChanged: string[], readCommit?: string, sandbox?: string | null, artifactTip?: string, artifactsMissingAtTip?: string[], caseInsensitive?: boolean }>}
 */
async function completionFacts(tower, mission, invariants, caseInsensitive = false) {
  const worktree = /** @type {any} */ (mission.worktree)
  const sandbox = invariants.requiresSandbox ? String(/** @type {any} */ (mission).sandbox ?? '') : ''
  /** @type {{ commits: number, clean: boolean, dirtyPaths: string[], head: string, trackedChanged: string[], readCommit?: string, sandbox?: string | null, artifactTip?: string, artifactsMissingAtTip?: string[], caseInsensitive?: boolean }} */
  const facts = { commits: 0, clean: true, dirtyPaths: [], head: '', trackedChanged: [], sandbox: sandbox || null }
  if (invariants.requiresSandbox) {
    if (!sandbox) {
      throw new TowerToolError('invalid-argument', `mission ${mission.id} has no detached sandbox recorded; re-provision it or abandon the survey`)
    }
    const entries = await tower.deps.vcs.listWorktrees(tower.root)
    if (!entries.some((entry) => entry.path && path.resolve(entry.path) === path.resolve(sandbox))) {
      throw new TowerToolError(
        'invalid-argument',
        `mission ${mission.id} detached sandbox ${sandbox} is not registered with git; the disposable checkout was removed — re-provision the survey`,
      )
    }
  }
  if (invariants.requiresWorktree) await tower.assertWorktree(worktree)
  const cwd = sandbox || worktree?.path
  if (invariants.requiresCommits) {
    const base = invariants.requiresSandbox ? /** @type {string} */ (mission.readCommit) : worktree.baseCommit
    facts.commits = await tower.deps.vcs.countCommits(cwd, base)
  }
  if (invariants.requiresClean) {
    facts.clean = await tower.deps.vcs.isClean(cwd)
    if (!facts.clean) {
      const changes = await completionWorktreeChanges(tower, cwd)
      // #395: the generic isClean stays strict. Completion alone excuses the
      // worktree's untracked entry when it is exactly Tower's recorded,
      // still-intact node_modules link; any other change stays dirty.
      if (await onlyRecordedDependencyLinkUntracked(tower, mission, cwd, changes)) {
        facts.clean = true
      } else {
        facts.dirtyPaths = changes.map((entry) => (entry.origPath ? `${entry.origPath} -> ${entry.path}` : entry.path))
      }
    }
  }
  facts.readCommit = /** @type {string | undefined} */ (mission.readCommit)
  if (invariants.requiresHeadMatch || invariants.requiresTrackedStatus) {
    // A shared survey reads the shared checkout: HEAD and the tracked fingerprint
    // must match the plan-time record exactly (a path that changed either way
    // counts). A detached sandbox reads its own disposable checkout: only HEAD
    // must still equal the recorded commit; writes there are expected.
    facts.head = await tower.revParse(invariants.requiresSandbox ? sandbox : tower.root, 'HEAD')
    if (invariants.requiresTrackedStatus) {
      const current = trackedFingerprint(await tower.git(tower.root, ['status', '--porcelain']))
      const planned = new Set(mission.readDirty ?? [])
      const currentSet = new Set(current)
      facts.trackedChanged = [
        ...new Set([
          ...current.filter((path) => !planned.has(path)),
          ...(mission.readDirty ?? []).filter((path) => !currentSet.has(path)),
        ]),
      ].sort()
    }
  }
  if (invariants.requiresArtifacts) {
    // The deliverables are judged at the branch ref, never at the live
    // checkout: a file that exists only in the worktree is uncommitted and
    // must fail completion. `cat-file -e` through tryGit keeps this a probe,
    // not a throw.
    const artifactTip = await tower.branchTip(mission)
    const artifacts = Array.isArray(/** @type {any} */ (mission).artifacts) ? /** @type {any} */ (mission).artifacts : []
    /** @type {string[]} */
    const artifactsMissingAtTip = []
    for (const artifact of artifacts) {
      const present = await tower.tryGit(worktree?.path ?? tower.root, ['cat-file', '-e', `${artifactTip}:${artifact}`])
      if (present === null) artifactsMissingAtTip.push(artifact)
    }
    facts.artifactTip = artifactTip
    facts.artifactsMissingAtTip = artifactsMissingAtTip
    facts.caseInsensitive = caseInsensitive
  }
  return facts
}

export async function checkCompletion(tower, input, options = {}) {
  // #453: arbitration reads the authoritative attempt ledger. A closed cycle
  // rehydrates its complete archived authority in memory for this read; no
  // state is written when the result is a duplicate or the admission proceeds.
  const state = await hydrateClosedPlanForRead(tower, await tower.load())
  const mission = state.missions.find((entry) => entry.id === input.missionId)
  if (!mission) {
    throw new TowerToolError('invalid-argument', `unknown mission "${input.missionId}"`)
  }
  // #448: fenced/terminal plan attempts arbitrate completion before any
  // repository-controlled check or state write. Duplicate accepted reports
  // return the recorded receipt; late or conflicting reports are refused and
  // quarantined on the old attempt only.
  const planGuard = evaluateWorkerCompletionInState(state, mission, { ...input, missionId: mission.id })
  if (planGuard.action === 'duplicate') {
    return { state, mission, worker: planGuard.worker, duplicate: true, receipt: planGuard.receipt }
  }
  if (planGuard.action === 'reject') {
    if (planGuard.quarantine) {
      try { await recordPlanAttemptQuarantine(tower, planGuard.quarantine) } catch { /* refusal stands even if quarantine cannot be appended */ }
    }
    throw planGuard.error
  }
  const worker = assertCompletionRequest({
    mission,
    roster: state.roster,
    input,
    maxReportBytes: tower.config.gates?.maxReportBytes,
    allowStaleSelfReport: options.allowStaleSelfReport === true,
  })
  // #343: validate the declared findings before any repository-controlled work
  // or state write. Unknown ids are refused by name; already-closed ones are
  // tolerated and reported, and nothing is closed until the mission merges.
  const resolves = normalizeResolves(input.resolves, state.findings ?? [], mission.id)
  // #342: validate a cited red-proof id before any repository-controlled work.
  normalizeCompletionChecks(input.checks, { mission, missions: state.missions })
  const shape = shapeFor(mission.kind)
  const invariants = completionFor(shape, mission, tower.config)
  if (invariants.requiresWorktree && !mission.worktree) {
    throw new TowerToolError('invalid-argument', `mission ${mission.id} has no worktree`)
  }
  if (invariants.requiresSandbox && !/** @type {any} */ (mission).sandbox) {
    throw new TowerToolError('invalid-argument', `mission ${mission.id} has no detached sandbox; re-provision it or abandon the survey`)
  }
  const facts = await completionFacts(tower, mission, invariants, state.caseInsensitive === true)
  const { commits } = invariants.check({ mission, ...facts })
  const unread = tower.unreadFor(state, worker.name)
  assertCompletionInbox({ mission, worker, unread })
  const footprint = await completionFootprintFor(tower, mission, input, state)
  // #295: the turn's best-effort tip is the branch ref the completion is being
  // prepared against. A mission without a branch (survey/artifact) or an
  // unreadable ref records no tip; admission itself never depends on it.
  let tip = null
  try {
    tip = (await tower.branchTip(mission)) ?? null
  } catch {
    tip = null
  }
  return { state, mission, worker, commits, footprint, tip, resolves }
}

/**
 * Derive the completion footprint from the branch diff (#222).
 *
 * The diff is the authority: a worker that declares nothing still leaves
 * evidence, and one that commits outside its fence is named rather than
 * silently accepted. Reading the diff is best-effort — a completion is never
 * refused because git could not answer, it just records no footprint — and the
 * widen provenance is recovered from the mission record plus the activity log,
 * because neither `lifecycle.js` nor the event table carries a structured widen
 * receipt.
 *
 * @param {any} tower
 * @param {any} mission
 * @param {any} input
 * @param {any} state
 * @returns {Promise<any>}
 */
async function completionFootprintFor(tower, mission, input, state) {
  const declared = normalizeDeclaredFiles(input.files)
  const diff = await footprintDiff(tower, mission, state)
  if (diff === null) return null
  const widenAt = await widenRecordedAt(tower, mission)
  // R211: the checkout's comparison mode is a state fact, and the footprint must
  // split scope exactly like the merge gate (app/gate.js:136) does.
  const footprint = completionFootprint({
    mission,
    declared,
    changed: diff.changed,
    widenAt,
    caseInsensitive: state.caseInsensitive === true,
  })
  // #249: when release cleanup deleted the base branch, the diff was taken
  // against the durable anchor; record which step answered with the footprint.
  return diff.baseSource ? { ...footprint, baseSource: diff.baseSource } : footprint
}

/**
 * The branch diff for a mission, anchored on the commit the branch forked from.
 *
 * A build or an artifact diffs `merge-base(base, branch-tip)..branch-tip` — the
 * exact anchor the merge gate uses (`app/gate.js:129-131`). The worktree's
 * `baseCommit` is written once at provisioning (`app/provision.js:191,237`) and
 * a successful `tower_rebase` records only `mission.rebase`
 * (`app/rebase.js:284`), never advancing it; diffing from that stale anchor
 * after a rebase reports every path the BASE changed since provisioning, i.e.
 * other missions' files, as this mission's footprint and prints them to the
 * reviewer as a false out-of-scope accusation (R212). A merge base is stable
 * across a rebase replay, so the record and the gate name one set of files.
 *
 * A detached survey sandbox has no branch, so it has no base to find a merge
 * base against; it keeps the range from the commit it read to its own HEAD.
 *
 * @param {any} tower
 * @param {any} mission
 * @param {any} state
 * @returns {Promise<{ changed: string[], baseSource?: object } | null>}
 */
async function footprintDiff(tower, mission, state) {
  try {
    const worktree = /** @type {any} */ (mission.worktree)
    const sandbox = /** @type {any} */ (mission).sandbox
    if (!worktree && !sandbox) return null
    if (!worktree) {
      const sandboxTip = await tower.revParse(sandbox, 'HEAD')
      const sandboxBase = /** @type {string} */ (mission.readCommit)
      // R211: an unresolvable tip or base is an unreadable diff, not an empty
      // one. Returning [] here would record a footprint claiming nothing
      // changed, while docs/reference/tools.md promises it is omitted then.
      if (!sandboxTip || !sandboxBase) return null
      return { changed: await changedPaths(tower, sandbox, `${sandboxBase}..${sandboxTip}`) }
    }
    const tip = await tower.branchTip(mission)
    const baseRef = typeof state?.base === 'string' ? state.base : ''
    // No recorded base ref means the branch has no anchor to read: treat it like
    // any other unreadable base rather than diffing from zero or from the stale
    // provisioning commit.
    if (!tip || !baseRef) return null
    // #249: a release branch may be deleted after this mission forked. Resolve
    // through the recorded anchor; the diff itself is still merge-base against
    // that commit, exactly as when the branch existed.
    const resolution = await resolveBaseTip(tower, state)
    const mergeBase = (await tower.git(worktree.path, ['merge-base', resolution.commit, tip])).trim()
    if (!mergeBase) return null
    return {
      changed: await changedPaths(tower, worktree.path, `${mergeBase}..${tip}`),
      ...(resolution.source !== 'base' ? { baseSource: resolution } : {}),
    }
  } catch {
    // Undeliverable diffs are recorded as "no footprint", never as a refusal:
    // a completion that passes its shape invariants must still succeed.
    return null
  }
}

/**
 * When a mission's fence was widened, from the activity log (#222 task 4).
 *
 * `scopeGeneration` is the durable widen marker the lifecycle owns; the
 * timestamp is the `scope widened` activity record that the same call appends.
 * Returns null when the fence was never widened, so a reader can tell a planned
 * fence from a widened one.
 * @param {any} tower
 * @param {any} mission
 * @returns {Promise<number | null>}
 */
async function widenRecordedAt(tower, mission) {
  const generation = Number.isInteger(mission.scopeGeneration) ? mission.scopeGeneration : 1
  if (generation <= 1) return null
  try {
    const entries = await tower.deps.store.readActivityTail(tower.paths.activity, 500)
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (entry?.type !== 'mission' || entry.missionId !== mission.id) continue
      if (typeof entry.text === 'string' && /scope (widened|edited)/.test(entry.text)) {
        return Number.isInteger(entry.at) ? entry.at : null
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * How many times one completion may re-prepare after a concurrent state write.
 *
 * F73: the roster watchdog writes `state.json` on its own interval (and only
 * roster observation/staleness fields, never the mission's git facts). If its
 * sweep wins the state lock between the two-phase check and this commit, the
 * revision guard would turn a live worker's own completion into `stale-base`
 * — the very failure the mission fixes. Re-running the whole check and commit
 * is safe: each attempt revalidates everything, and the sweep can only fire
 * once per watchdog interval, so three attempts cover a sweep that lands
 * inside the (millisecond) check-to-lock window.
 */
const COMPLETION_LOCK_ATTEMPTS = 3

/**
 * Commit one prepared completion under the state lock.
 *
 * F73 invariant: a self-reporting worker's revival and its roster settle are
 * part of THIS transaction. A watchdog sweep therefore observes either the
 * pre-completion row or the closed (`inactive`) one — never an `active` row
 * that the sweep's own snapshot never observed and that would be marked stale
 * again, leaving a completed mission blocked by `worker-stale`.
 * @param {any} tower
 * @param {any} input
 * @param {{ state: any, mission: any, worker: any, commits: number, footprint?: any, tip?: string | null }} prepared
 * @param {{ signal?: any, allowStaleSelfReport?: boolean }} [options]
 */
async function commitCompletion(tower, input, prepared, options = {}) {
  const signal = options?.signal
  const startedAt = Date.now()
  /**
   * #260/F298-1: cancellation boundaries before the completion transaction
   * mutates or writes anything. Once writeState has landed there is no further
   * cancellation check: the mission is durably completed and the caller must
   * report that real result, never a cancelled job for a landed completion.
   * @param {string} message
   */
  const throwIfCancelled = (message) => {
    if (signal?.aborted === true) {
      throw cancelledBeforeWriteError(signal, { tool: 'tower_complete', phase: 'complete', startedAt, message })
    }
  }
  const work = async (_paths, held) => {
    throwIfCancelled('tower_complete was cancelled before the completion mutation inside the state lock began; no completion was written')
    const state = await tower.load()
    throwIfCancelled('tower_complete was cancelled after loading state and before the completion mutation began; no completion was written')
    if (state.revision !== prepared.state.revision) {
      throw new TowerToolError('stale-base', 'tower state changed while completion was being prepared; retry')
    }
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    if (!mission) throw new TowerToolError('mission-not-found', `unknown mission "${input.missionId}"`)
    // #453: a closed cycle's authoritative attempts live in its archive.
    // Reload and reopen them under this lock ONLY when this mission is actually
    // plan-linked (retained plan node, archived attempt, or durable roster
    // planAttemptId); late/conflicting reports are then quarantined on the
    // archived attempt and accepted duplicates return their recorded receipt.
    // Non-plan legacy completion keeps the compact closed cycle for its write.
    const reportingWorker = (state.roster ?? []).find((entry) => entry && String(entry.agentId) === String(input.agentId))
    await restoreClosedPlanAuthorityForMissionWork(tower, state, { now: Date.now() }, {
      missionId: mission.id,
      planAttemptIds: [reportingWorker?.planAttemptId],
    })
    // #448: re-arbitrate under the state lock. A fence that won after
    // preparation refuses completion with quarantine history only; an accepted
    // duplicate returns its existing receipt with zero writes/audit/evidence.
    const completionGuard = evaluateWorkerCompletionInState(state, mission, { ...input, missionId: mission.id })
    if (completionGuard.action === 'duplicate') return duplicateCompletionResult(state, mission, completionGuard.receipt, completionGuard.worker)
    if (completionGuard.action === 'reject') {
      if (completionGuard.quarantine) await appendQuarantineAndPersist(tower, state, held, { ...completionGuard.quarantine, at: Date.now() })
      throw completionGuard.error
    }
    const commits = prepared.commits
    const checks = normalizeCompletionChecks(input.checks, { mission, missions: state.missions })
    // Re-resolve under the lock: a finding may have been closed since admission.
    const resolves = normalizeResolves(input.resolves, state.findings ?? [], mission.id)
    const now = Date.now()
    // The revision guard above proves the roster is exactly what the admission
    // check saw; revive a mis-marked stale row and close it in the same write.
    // Only a row the watchdog had staled is closed here: a normal completion
    // keeps its live row until the catalog reports the child inactive, which is
    // the long-standing release path. Closing the revived row is what makes the
    // sweep and this completion mutually exclusive.
    const roster = state.roster ?? []
    const revived = reviveSelfReportedEntry(roster, { missionId: input.missionId, agentId: input.agentId, now })
    const settled = revived.revived
      ? settleSelfReportedCompletion(roster, { missionId: input.missionId, agentId: input.agentId, now })
      : { marked: false }
    // The revision guard proves the row is the one admission saw; keep the
    // prepared reference as a fallback so a report can never lose its author.
    const worker = roster.find((entry) => String(entry.agentId) === String(input.agentId)) ?? prepared.worker
    const storedReport = completionReport({
      report: input.report,
      worker,
      checks,
      now,
      maxReportBytes: tower.config.gates?.maxReportBytes,
      // #222: the footprint derived at admission time. A caller that prepared
      // without one (a two-phase stub, an older in-process caller) simply stores
      // no footprint — the historical report shape stays valid.
      footprint: prepared.footprint ?? null,
      resolves: resolves.declared,
    })
    const applied = applyCompletion({ mission, report: storedReport, now, result: input.result })
    // #445/#448: accepted completion settles the linked durable worker attempt
    // in the same state transaction, retaining its id/frozen revision. Only the
    // current owning unfenced attempt can reach here; a manual-owned completion
    // atomically releases manual ownership back to the scheduler in this write.
    settlePlanAttemptForCompletionInState(state, mission, {
      ...(completionGuard.bound ? { attemptId: completionGuard.bound.attemptId } : {}),
      agentId: worker?.agentId ?? input.agentId ?? '',
      at: now,
      detail: `worker attempt completed mission ${mission.id} (${String(mission.kind ?? 'build')})`,
      terminalActor: worker?.name ?? String(input.agentId ?? 'worker'),
      terminalRole: 'worker',
      requestDigest: completionRequestDigest({ ...input, missionId: mission.id }),
      evidenceRefs: [`completion:${mission.id}`, `commits:${commits}`, ...(typeof prepared.tip === 'string' && prepared.tip.length > 0 ? [`tip:${prepared.tip}`] : [])],
      ref: 'tower_complete',
    })
    // #295: the completion closes the turn it was produced in, inside this same
    // state write, so the commit, the report and the turn that produced them
    // cannot disagree. A worker without a live roster row (an operator hand-set
    // completion) simply has no turn to close.
    closeTurnInState(state, {
      agentId: worker?.agentId ?? input.agentId ?? null,
      missionId: mission.id,
      rosterName: worker?.name ?? null,
      outcome: 'completed',
      tip: prepared.tip ?? null,
      at: now,
    })
    await sweepArchive(tower, state, { now })
    // Abort observed while preparing (for example during the archive sweep)
    // still precedes the completion write: cancel without publishing a
    // completion. After the next call returns, the write has landed.
    throwIfCancelled('tower_complete was cancelled before the completion state write began; no completion was written')
    state.revision += 1
    state.updatedAt = now

    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    // #260/F298-1: the completion transaction is durable from here on. A turn
    // abort arriving during or after this write cannot undo it; finish the
    // activity bookkeeping, return the real completion result and let the job
    // settle completed (never cancelled for a landed completion).
    if (revived.revived) {
      await tower.appendActivity({
        at: now,
        type: 'roster',
        missionId: mission.id,
        text: `revived ${revived.name} from stale: it called tower_complete itself, so the child is alive (F73)`,
      })
    }
    await tower.appendActivity({
      at: now,
      type: 'complete',
      missionId: mission.id,
      text: `${worker.name} reported completion (${commits} commit(s))`,
    })
    if (settled.marked) {
      await tower.appendActivity({
        at: now,
        type: 'roster',
        missionId: mission.id,
        text: `marked ${settled.name} inactive after self-reported completion (F73)`,
      })
    }
    tower.emitEvents(applied.events, { revision: state.revision, at: now })
    // #342: completion reports the same advisory warning codes preflight gives,
    // resolved against the tip the branch will be read at.
    const warnings = unverifiedCheckWarnings(mission, prepared.tip ?? null)
    // First accepted completion keeps the historical response shape; the
    // durable attempt carries the receipt (returned on idempotent duplicates
    // and in refusal details). Existing output-byte contracts stay intact.
    return { mission: fullMission(mission), commits, unread: 0, warnings, ...(resolves.declared.length > 0 ? { resolves } : {}) }
  }
  // #260/F298-1: an explicit signal (the background job runtime's linked turn
  // signal, or the synchronous caller's turn signal) makes both the lock wait
  // and the pre-write guards above cancellable. Without a signal the call shape
  // is byte-for-byte the historical one (ambient cancellation still applies).
  return signal
    ? tower.withStateLock(work, { signal, tool: 'tower_complete', phase: 'complete' })
    : tower.withStateLock(work)
}

export async function complete(tower, input, options = {}) {
  // Two-phase pilot (#51): expensive git/state checks run before the lock;
  // the lock only revalidates the state revision and commits the transition.
  let result
  for (let attempt = 1; ; attempt += 1) {
    const prepared = await tower.checkCompletion(input, options)
    // #448: an identical repeat of an accepted completion returns the existing
    // receipt with no second write, audit row, evidence, review or action.
    if (prepared.duplicate === true) return duplicateCompletionResult(prepared.state, prepared.mission, prepared.receipt, prepared.worker)
    try {
      result = await commitCompletion(tower, input, prepared, options)
      break
    } catch (error) {
      // #F73: a watchdog sweep only writes roster staleness, so a revision
      // change is not a reason to refuse a live worker's completion. Retry the
      // whole two-phase check, which revalidates every fact on the new state.
      if (/** @type {any} */ (error)?.code !== 'stale-base' || attempt >= COMPLETION_LOCK_ATTEMPTS) throw error
    }
  }
  // The completion transition is durable at this point. Removing the disposable
  // sandbox is advisory: a failed cleanup is reported, never rolled back into
  // the mission state or allowed to fail the completion.
  let sandboxCleanup = null
  if (result.duplicate !== true && result.mission.sandbox) {
    const sandbox = result.mission.sandbox
    try {
      sandboxCleanup = await cleanupSandbox(tower, input.missionId)
    } catch (error) {
      sandboxCleanup = {
        ok: false,
        removed: false,
        attempts: 0,
        path: sandbox,
        error: String(error?.message ?? error).slice(0, 400),
      }
    }
    if (sandboxCleanup?.ok) {
      delete result.mission.sandbox
      delete result.mission.sandboxCleanupError
    }
  }
  return { ...result, ...(sandboxCleanup ? { sandboxCleanup } : {}) }
}
