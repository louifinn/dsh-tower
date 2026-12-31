// Complete plan-cycle archive continuity use cases (#453).
//
// The scheduler tick closes a campaign in the same state-lock transaction as
// its normal workflow projection. Archive files are committed before the hot
// plan is compacted. Reconciliation authority writes that carry tick-local
// timestamps are committed to state.json FIRST (while authority is still hot
// and the cycle is open), and the archive document is built from that exact
// committed snapshot: a crash after the archive commit is therefore recovered
// by adopting the identical archive and compacting, never by re-hashing a
// later tick's observation timestamps. An already committed archive for the
// same cycle id is immutable: a genuinely divergent hot authority (for example
// a legal late quarantine appended after the crash) is preserved in the next
// cycle archive instead of overwriting or wedging history. Reads of a closed
// cycle rehydrate archived authority in memory; a legal authority mutation
// reloads and reopens it under the state lock BEFORE appending any record.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import {
  buildPlanCycleArchiveDocument,
  buildPlanCycleAuthority,
  closePlanCycle,
  planCycleArchiveError,
  planCycleArchiveId,
  planCycleAuthorityDigest,
  reopenPlanCycle,
  restorePlanCycleAuthority,
} from '../domain/plan/cycle.js'
import { isPlainObject } from '../domain/plan/state.js'

/** @param {any} tower @param {string} name @returns {Function | null} */
function archiveFunction(tower, name) {
  const archive = tower?.deps?.archive
  return archive && typeof archive[name] === 'function' ? archive[name].bind(archive) : null
}

/** @param {any} tower @returns {boolean} */
function planArchiveEnabled(tower) {
  const components = tower?.deps?.components
  if (!components || typeof components.enabled !== 'function') return true
  return components.enabled('tower-archive') === true
}

/**
 * Whether a committed state document carries only the compact pointer for an
 * archived plan cycle. Such a state is closed authority: reads hydrate it in
 * memory, mutations reload + reopen it under the state lock, and automatic
 * scheduling is finished until a legal extension reopens the cycle.
 * @param {any} state
 * @returns {boolean}
 */
export function planCycleClosed(state) {
  return isPlainObject(state?.plan) && state.plan.cycle?.status === 'closed'
}

/**
 * Canonical digest of one plan record's complete authoritative payload.
 * @param {any} plan
 * @returns {string}
 */
export function planAuthorityDigestOf(plan) {
  return planCycleAuthorityDigest(buildPlanCycleAuthority(plan))
}

/** @param {any} plan @returns {number} */
function cycleSeqFor(plan) {
  return isPlainObject(plan?.cycle) && plan.cycle.status === 'open' && Number.isInteger(plan.cycle.seq) && plan.cycle.seq >= 1
    ? plan.cycle.seq
    : 1
}

/**
 * Tolerant read of an already committed cycle archive. Returns null when the
 * adapter cannot read, the file is absent, or the document is invalid; callers
 * never treat an unreadable archive as empty history (writePlanCycle's own
 * first-commit-wins validation still refuses to overwrite it).
 * @param {any} tower
 * @param {string} archiveId
 * @returns {Promise<{ document: Record<string, any>, file?: string } | null>}
 */
async function readExistingCycleArchive(tower, archiveId) {
  const read = archiveFunction(tower, 'readPlanCycle')
  if (!read) return null
  let result
  try {
    result = await read(tower.deps.store, tower.paths, archiveId)
  } catch {
    return null
  }
  if (!result || result.ok !== true || !isPlainObject(result.document)) return null
  const problem = planCycleArchiveError(result.document, result.file ? ` at ${result.file}` : '')
  if (problem || result.document.archiveId !== archiveId) return null
  return { document: result.document, file: result.file }
}

/**
 * Crash-recovery check for a close whose archive committed before the compact
 * state write landed. The first closing phase persists the reconciled hot
 * authority (still open, workflow completed) BEFORE the archive write, so an
 * archive whose planRevision + authorityDigest equal the committed hot snapshot
 * is provably the closing document for exactly this state: retry adopts it and
 * compacts instead of re-running volatile observation reconciliation.
 * @param {any} tower
 * @param {Record<string, any>} state committed hot state
 * @returns {Promise<{ document: Record<string, any>, file?: string } | null>}
 */
export async function findCommittedCloseArchive(tower, state) {
  const plan = state?.plan
  if (!isPlainObject(plan) || plan.cycle?.status === 'closed') return null
  if (state?.scheduler?.workflow?.status !== 'completed') return null
  if (!planArchiveEnabled(tower)) return null
  const archiveId = planCycleArchiveId(cycleSeqFor(plan))
  const existing = await readExistingCycleArchive(tower, archiveId)
  if (!existing) return null
  if (existing.document.planRevision !== plan.revision) return null
  let digest
  try {
    digest = planAuthorityDigestOf(plan)
  } catch {
    return null
  }
  if (existing.document.authorityDigest !== digest) return null
  return existing
}

/**
 * Archive the complete authoritative plan cycle when the existing campaign
 * lifecycle has completed. Mutates `draft.plan` only after the archive file is
 * durably committed. On any failure the complete hot authority is left in
 * place (and, when a reconciliation phase was already persisted, `phaseCommitted`
 * tells the caller that the draft is already durable); nothing is trimmed or
 * partially closed.
 * @param {any} tower
 * @param {Record<string, any>} draft
 * @param {{ now: number, committedState?: Record<string, any>, held?: any }} input
 * @returns {Promise<{ archived: boolean, replay?: boolean, promoted?: boolean, phaseCommitted?: boolean, file?: string, archiveId?: string, error?: string, disabled?: boolean, legacy?: boolean, alreadyClosed?: boolean }>}
 */
export async function archiveClosedPlanCycle(tower, draft, input) {
  const plan = draft?.plan
  if (!isPlainObject(plan)) return { archived: false }
  if (draft?.scheduler?.workflow?.status !== 'completed') return { archived: false }
  if (isPlainObject(plan.cycle) && plan.cycle.status === 'closed') return { archived: false, alreadyClosed: true }
  // Legacy states may carry no revision/attempt/evidence ledgers at all: the
  // archive records that explicit absence (`planRevision` only) and never
  // fabricates empty history in its place.
  if (!planArchiveEnabled(tower)) return { archived: false, disabled: true }
  const write = archiveFunction(tower, 'writePlanCycle')
  if (!write) return { archived: false, error: 'archive adapter does not implement the plan-cycle archive writer' }
  const now = Number.isFinite(input?.now) ? Number(input.now) : Date.now()
  const seq = cycleSeqFor(plan)
  const startedAt = draft?.scheduler?.workflow?.startedAt
  const openedAt = isPlainObject(plan.cycle) && typeof plan.cycle.openedAt === 'number'
    ? plan.cycle.openedAt
    : typeof startedAt === 'number' && Number.isFinite(startedAt)
      ? startedAt
      : now
  let document
  let draftDigest
  try {
    document = buildPlanCycleArchiveDocument(plan, { now, cycleSeq: seq })
    draftDigest = planCycleAuthorityDigest(document.authority)
  } catch (error) {
    return { archived: false, error: `plan cycle archive build failed: ${String(error?.message ?? error)}` }
  }
  const committedState = isPlainObject(input?.committedState?.plan) ? input.committedState : null
  let persistedDigest = null
  if (committedState) {
    try {
      persistedDigest = planAuthorityDigestOf(committedState.plan)
    } catch {
      persistedDigest = null
    }
  }
  let phaseCommitted = false
  /**
   * Persist the reconciled draft while authority is still hot and the cycle is
   * still open. The archive document is then derived from committed state, so
   * a retry after a crash can never rebuild a different digest from volatile
   * reconciliation timestamps.
   */
  const commitReconciledDraft = async () => {
    if (phaseCommitted) return
    if (draftDigest === persistedDigest) return
    draft.revision = (Number.isInteger(draft.revision) ? draft.revision : 0) + 1
    draft.updatedAt = now
    validateState(draft, tower.paths.state)
    await tower.writeState(draft, input?.held)
    phaseCommitted = true
  }
  /**
   * Write one new archive document and close the draft plan pointer with it.
   * @param {Record<string, any>} candidate
   * @param {string | undefined} reopenedFrom
   */
  const commitNewArchive = async (candidate, reopenedFrom) => {
    try {
      await commitReconciledDraft()
    } catch (error) {
      throw error
    }
    const candidateDigest = planCycleAuthorityDigest(candidate.authority)
    let written
    try {
      written = await write(tower.deps.store, tower.paths, { document: candidate, now })
    } catch (error) {
      return { archived: false, phaseCommitted, error: `plan cycle archive write failed: ${String(error?.message ?? error)}` }
    }
    if (!written || written.ok !== true || !isPlainObject(written.document)) {
      return { archived: false, phaseCommitted, error: typeof written?.error === 'string' ? written.error : 'plan cycle archive write failed' }
    }
    // Adapters return the already-committed document when an identical retry
    // replays after a crash; validate it again before compacting state.
    const committed = written.document
    const problem = planCycleArchiveError(committed, written.file ? ` at ${written.file}` : '')
    if (problem) return { archived: false, phaseCommitted, error: problem }
    if (committed.archiveId !== candidate.archiveId || committed.authorityDigest !== candidateDigest) {
      return { archived: false, phaseCommitted, error: `plan cycle archive ${candidate.archiveId} does not match the current authoritative payload` }
    }
    closePlanCycle(plan, {
      document: committed,
      openedAt,
      ...(typeof reopenedFrom === 'string' ? { reopenedFrom } : {}),
    })
    return { archived: true, replay: written.replay === true, phaseCommitted, file: written.file, archiveId: committed.archiveId }
  }

  const existing = await readExistingCycleArchive(tower, document.archiveId)
  if (existing) {
    // The same closing snapshot already landed: replay/adopt it byte-for-byte.
    if (existing.document.planRevision === plan.revision && existing.document.authorityDigest === draftDigest) {
      closePlanCycle(plan, { document: existing.document, openedAt })
      return { archived: true, replay: true, phaseCommitted: false, file: existing.file, archiveId: existing.document.archiveId }
    }
    // First-commit-wins: the existing archive for this cycle id is immutable
    // and belongs to an earlier closing snapshot. The current complete hot
    // authority (which may contain a legal post-crash mutation and/or fresh
    // observations) is archived as the next cycle id, linked via reopenedFrom;
    // the earlier archive is never overwritten and no record is lost.
    let candidateSeq = Math.max(seq, existing.document.cycleSeq) + 1
    let priorArchiveId = existing.document.archiveId
    for (;;) {
      const candidate = buildPlanCycleArchiveDocument(plan, { now, cycleSeq: candidateSeq })
      const found = await readExistingCycleArchive(tower, candidate.archiveId)
      if (found) {
        if (found.document.planRevision === candidate.planRevision && found.document.authorityDigest === candidate.authorityDigest) {
          closePlanCycle(plan, { document: found.document, openedAt, reopenedFrom: priorArchiveId })
          return { archived: true, replay: true, promoted: candidateSeq !== seq, phaseCommitted, file: found.file, archiveId: found.document.archiveId }
        }
        priorArchiveId = found.document.archiveId
        candidateSeq += 1
        continue
      }
      const committed = await commitNewArchive(candidate, priorArchiveId)
      return committed.archived === true ? { ...committed, promoted: candidateSeq !== seq } : committed
    }
  }
  return commitNewArchive(document, typeof plan.cycle?.reopenedFrom === 'string' ? plan.cycle.reopenedFrom : undefined)
}

/**
 * Load and verify one archived plan-cycle document for a closed hot plan.
 * Throws a fail-closed state-corrupt error when the archive is absent/unreadable
 * or does not match the compact cycle pointer.
 * @param {any} tower
 * @param {Record<string, any>} plan
 * @returns {Promise<{ document: Record<string, any>, file?: string }>}
 */
async function readVerifiedCycleArchive(tower, plan) {
  const cycle = plan?.cycle
  const read = archiveFunction(tower, 'readPlanCycle')
  if (!read) throw new TowerToolError('state-corrupt', `closed plan cycle ${String(cycle?.archiveId ?? '')} requires an archive reader, but the archive adapter does not provide one`)
  let result
  try {
    result = await read(tower.deps.store, tower.paths, cycle.archiveId)
  } catch (error) {
    throw new TowerToolError('state-corrupt', `closed plan cycle ${String(cycle.archiveId)} archive could not be read: ${String(error?.message ?? error)}`, { cause: error })
  }
  if (!result || result.ok !== true) {
    const detail = typeof result?.error === 'string' ? result.error : result?.missing === true ? `archive document ${cycle.archiveId} is missing` : 'archive document is unreadable'
    throw new TowerToolError('state-corrupt', `closed plan cycle ${String(cycle.archiveId)} cannot be resolved: ${detail}`, { details: { archiveId: cycle.archiveId } })
  }
  const document = result.document
  const problem = planCycleArchiveError(document, result.file ? ` at ${result.file}` : '')
  if (problem) throw new TowerToolError('state-corrupt', `closed plan cycle ${String(cycle.archiveId)} archive is invalid: ${problem}`)
  if (document.archiveId !== cycle.archiveId || document.authorityDigest !== cycle.archiveDigest || document.planRevision !== plan.revision) {
    throw new TowerToolError('state-corrupt', `closed plan cycle ${String(cycle.archiveId)} archive does not match the compact cycle pointer or plan revision ${plan.revision}`)
  }
  return { document, file: result.file }
}

/**
 * Read-side rehydration: returns a new state object whose plan carries the
 * complete archived authority for a closed cycle, or the original state when
 * the cycle is open/legacy. Never mutates the input (which may be a shared
 * read-only state snapshot) and never writes to disk.
 * @param {any} tower
 * @param {any} state
 * @returns {Promise<any>}
 */
export async function hydrateClosedPlanForRead(tower, state) {
  const plan = state?.plan
  if (!isPlainObject(plan) || plan.cycle?.status !== 'closed') return state
  const { document } = await readVerifiedCycleArchive(tower, plan)
  return { ...state, plan: restorePlanCycleAuthority(plan, document) }
}

/**
 * Mutation-side restore: rehydrate a closed plan under the state lock and open
 * the next cycle sequence BEFORE any new authority is appended. A missing or
 * corrupt archive refuses the mutation with no state change. Open/legacy states
 * are untouched. Callers that decide not to write leave the committed closed
 * state exactly as it was (the mutation is only in the loaded draft).
 * @param {any} tower
 * @param {Record<string, any>} state loaded under the state lock
 * @param {{ now: number }} input
 * @returns {Promise<{ restored: boolean, archiveId?: string, cycleSeq?: number }>}
 */
export async function restoreClosedPlanAuthority(tower, state, input) {
  const plan = state?.plan
  if (!isPlainObject(plan) || plan.cycle?.status !== 'closed') return { restored: false }
  const { document } = await readVerifiedCycleArchive(tower, plan)
  const restored = restorePlanCycleAuthority(plan, document)
  const reopened = reopenPlanCycle(restored, { now: input.now })
  state.plan = reopened
  return { restored: true, archiveId: plan.cycle.archiveId, cycleSeq: reopened.cycle.seq }
}

/**
 * Restore + reopen closed archived authority for a mutation transaction whose
 * targets are plan-bearing nodes. Non-plan legacy work on a closed campaign
 * never reopens the plan cycle and never fabricates empty ledgers.
 * @param {any} tower
 * @param {Record<string, any>} state loaded under the state lock
 * @param {{ now: number }} input
 * @param {string | string[]} missionIds
 * @returns {Promise<{ restored: boolean, archiveId?: string, cycleSeq?: number }>}
 */
export async function restoreClosedPlanAuthorityForNodes(tower, state, input, missionIds) {
  if (state?.plan?.cycle?.status !== 'closed') return { restored: false }
  const ids = Array.isArray(missionIds) ? missionIds : [missionIds]
  const nodes = Array.isArray(state?.plan?.graph?.nodes) ? state.plan.graph.nodes : []
  const touchesPlan = ids.some((id) => typeof id === 'string' && id.length > 0 && nodes.some((node) => node && node.id === id))
  if (!touchesPlan) return { restored: false }
  return restoreClosedPlanAuthority(tower, state, input)
}

/**
 * Restore + reopen closed archived authority for a mutation transaction that
 * targets plan-bearing mission nodes and/or operational rows explicitly linked
 * to a durable plan attempt. Only actual durable plan links count: membership
 * in the retained plan graph, or a non-empty planAttemptId stamped by plan
 * ownership. Generic operational request tokens and the manual-spawn
 * `planBound` flag are NOT links and never reopen a closed cycle for non-plan
 * work.
 * @param {any} tower
 * @param {Record<string, any>} state
 * @param {{ now: number }} input
 * @param {{ missionId?: string | null, planAttemptId?: string | null }} [targets]
 * @returns {Promise<{ restored: boolean, archiveId?: string, cycleSeq?: number }>}
 */
export async function restoreClosedPlanAuthorityForTargets(tower, state, input, targets = {}) {
  if (state?.plan?.cycle?.status !== 'closed') return { restored: false }
  const nodes = Array.isArray(state.plan?.graph?.nodes) ? state.plan.graph.nodes : []
  const planNode = typeof targets.missionId === 'string' && targets.missionId.length > 0 && nodes.some((node) => node && node.id === targets.missionId)
  const linked = typeof targets.planAttemptId === 'string' && targets.planAttemptId.length > 0
  if (!planNode && !linked) return { restored: false }
  return restoreClosedPlanAuthority(tower, state, input)
}

/**
 * Restore + reopen closed archived authority for a mission-level transaction
 * (completion, review, merge) only when the target is actually plan-linked:
 * the mission is a retained plan node, the operation's durable binding carries
 * a real archived plan attempt, or the archive retains an attempt for this
 * mission. The archive check is read-only and tolerant so unrelated non-plan
 * legacy work never depends on archive health and never reopens the cycle.
 * @param {any} tower
 * @param {Record<string, any>} state raw locked state
 * @param {{ now: number }} input
 * @param {{ missionId?: string | null, planAttemptIds?: Array<string | null | undefined> }} [targets]
 * @returns {Promise<{ restored: boolean, archiveId?: string, cycleSeq?: number }>}
 */
export async function restoreClosedPlanAuthorityForMissionWork(tower, state, input, targets = {}) {
  if (state?.plan?.cycle?.status !== 'closed') return { restored: false }
  const missionId = typeof targets.missionId === 'string' && targets.missionId.length > 0 ? targets.missionId : ''
  if (!missionId) return { restored: false }
  const nodes = Array.isArray(state.plan?.graph?.nodes) ? state.plan.graph.nodes : []
  if (nodes.some((node) => node && node.id === missionId)) return restoreClosedPlanAuthority(tower, state, input)
  const existing = await readExistingCycleArchive(tower, state.plan.cycle.archiveId)
  const attempts = Array.isArray(existing?.document?.authority?.attemptLog) ? existing.document.authority.attemptLog : []
  if (attempts.length === 0) return { restored: false }
  const attemptIds = (Array.isArray(targets.planAttemptIds) ? targets.planAttemptIds : [])
    .filter((id) => typeof id === 'string' && id.length > 0)
  const linked = attempts.some((attempt) => attempt && (
    attempt.missionId === missionId ||
    (typeof attempt.attemptId === 'string' && attemptIds.includes(attempt.attemptId))
  ))
  if (!linked) return { restored: false }
  return restoreClosedPlanAuthority(tower, state, input)
}

/**
 * Restore + reopen closed archived authority when a closed cycle still has an
 * open operational attempt that is plan-node-bound or linked by a durable
 * planAttemptId (its ending may settle the durable plan attempt in the same
 * transaction). A generic operational requestId is not a plan link.
 * @param {any} tower
 * @param {Record<string, any>} state
 * @param {{ now: number }} input
 */
export async function restoreClosedPlanAuthorityForOpenAttempts(tower, state, input) {
  if (state?.plan?.cycle?.status !== 'closed') return { restored: false }
  const nodes = Array.isArray(state.plan?.graph?.nodes) ? state.plan.graph.nodes : []
  const openBound = (Array.isArray(state.attempts) ? state.attempts : []).some((row) => row && row.state === 'started' && (
    (typeof row.planAttemptId === 'string' && row.planAttemptId.length > 0) ||
    nodes.some((node) => node && node.id === row.missionId)
  ))
  if (!openBound) return { restored: false }
  return restoreClosedPlanAuthority(tower, state, input)
}
