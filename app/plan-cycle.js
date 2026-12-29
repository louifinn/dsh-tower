// Complete plan-cycle archive continuity use cases (#453).
//
// The scheduler tick closes a campaign in the same state-lock transaction as
// its normal workflow projection. Archive files are committed before the hot
// plan is compacted, so a crash leaves either the complete pre-close state or
// the complete post-close state, and retry adopts an identical archive document
// without duplicate entries. Reads of a closed cycle rehydrate archived
// authority in memory; a legal plan extension reloads it into the locked draft
// before appending any new revision/attempt/evidence record.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import {
  buildPlanCycleArchiveDocument,
  closePlanCycle,
  planCycleArchiveError,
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
 * Archive the complete authoritative plan cycle when the existing campaign
 * lifecycle has just completed (or a previous close left a complete hot cycle
 * awaiting archival). Mutates `draft.plan` only after the archive file is
 * durably committed. On any failure the complete hot authority is left in
 * place; nothing is trimmed or partially closed.
 * @param {any} tower
 * @param {Record<string, any>} draft
 * @param {{ now: number }} input
 * @returns {Promise<{ archived: boolean, replay?: boolean, file?: string, archiveId?: string, error?: string, disabled?: boolean, legacy?: boolean, alreadyClosed?: boolean }>}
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
  const seq = isPlainObject(plan.cycle) && plan.cycle.status === 'open' && Number.isInteger(plan.cycle.seq) && plan.cycle.seq >= 1
    ? plan.cycle.seq
    : 1
  const startedAt = draft?.scheduler?.workflow?.startedAt
  const openedAt = isPlainObject(plan.cycle) && typeof plan.cycle.openedAt === 'number'
    ? plan.cycle.openedAt
    : typeof startedAt === 'number' && Number.isFinite(startedAt)
      ? startedAt
      : input.now
  let document
  try {
    document = buildPlanCycleArchiveDocument(plan, { now: input.now, cycleSeq: seq })
  } catch (error) {
    return { archived: false, error: `plan cycle archive build failed: ${String(error?.message ?? error)}` }
  }
  let written
  try {
    written = await write(tower.deps.store, tower.paths, { document, now: input.now })
  } catch (error) {
    return { archived: false, error: `plan cycle archive write failed: ${String(error?.message ?? error)}` }
  }
  if (!written || written.ok !== true || !isPlainObject(written.document)) {
    return { archived: false, error: typeof written?.error === 'string' ? written.error : 'plan cycle archive write failed' }
  }
  // Adapters return the already-committed document when an identical retry
  // replays after a crash; validate it again before compacting state.
  const committed = written.document
  const problem = planCycleArchiveError(committed, written.file ? ` at ${written.file}` : '')
  if (problem) return { archived: false, error: problem }
  if (committed.archiveId !== document.archiveId || committed.authorityDigest !== document.authorityDigest) {
    return { archived: false, error: `plan cycle archive ${document.archiveId} does not match the current authoritative payload` }
  }
  closePlanCycle(plan, { document: committed, openedAt })
  return { archived: true, replay: written.replay === true, file: written.file, archiveId: committed.archiveId }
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
 * @param {Record<string, any>} state
 * @returns {Promise<Record<string, any>>}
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
 * are untouched.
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
