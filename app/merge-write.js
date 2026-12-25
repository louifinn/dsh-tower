// State and activity writes for merges whose Git side already ran (#51, #228)
// and the persistence gateway that closes declared findings in the same write (#343).
//
// Shared by `app/merge.js`, `app/merge-record.js` and `app/tower.js`: every state
// write reaches `writeStateWithClosures`, so a mission recorded as merged and
// the findings it declared resolved cannot land in separate revisions.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { applyPendingFindingClosures } from '../domain/missions/findings.js'
import { applyAutomaticStateEvents, queueCommittedAutomaticEvents } from './auto-events.js'

/**
 * Restate a `state-io-failed` as "what happened in Git, and what is only
 * missing". The adapter's own note describes the document, not the merge.
 * @param {any} error
 * @param {string} sentence what the caller can and cannot conclude
 */
export function rethrowStateIo(error, sentence) {
  const body = String(error.message)
    .replace(/^\[tower:[^\]]+\]\s*/, '')
    .replace(/ — next: [\s\S]*$/, '')
  return new TowerToolError(error.code, `${body} — ${sentence}`, {
    cause: error.cause ?? error,
    retryable: false,
    details: error.details,
  })
}

/**
 * Append one `finding` activity row per automatic merge closure (#343), after
 * the state document that closed them has been committed.
 * @param {any} tower
 * @param {Array<any>} reports closure reports with at least one closed finding
 * @param {string} sentence what is committed and what is only missing
 */
export async function appendFindingClosureActivity(tower, reports, sentence) {
  for (const report of reports) {
    for (const entry of report.closed ?? []) {
      await appendActivityAfterGit(
        tower,
        {
          at: report.at,
          type: 'finding',
          missionId: report.missionId,
          text: `${entry.id} fixed (merged ${report.missionId} ${String(report.mergedCommit).slice(0, 12)})`,
        },
        sentence,
      )
    }
  }
}

/**
 * Persist state through the token-checked store write, applying #343's merge
 * closure invariant first: any mission in this draft recorded as `merged`
 * with a `resolvedFindings` receipt still missing closes the findings its
 * completion report declared, in this same document write. Activity rows for
 * the closures are appended only after the write succeeded.
 *
 * The hook is idempotent: a mission that already carries its receipt
 * contributes nothing, so an ordinary state write touches no finding. A failed
 * write throws before any activity row is appended and leaves the on-disk
 * findings open.
 * @param {any} tower
 * @param {Record<string, any>} state
 * @param {{ token?: string } | undefined} [held]
 * @returns {Promise<Array<any>>} the closure reports applied by this write (possibly empty)
 */
export async function writeStateWithClosures(tower, state, held) {
  // #240: every state write goes through here, so the instance can drop the
  // parsed document it memoised without waiting for the file's signature to
  // move. A failed write also drops it: the next load re-reads the file.
  tower.stateCache = null
  tower.headViewCache = undefined
  // ADR 0025: automatic event rows + their durable notices commit in this same
  // state write, before the store call, so a crash cannot leave one without the
  // other. Their wakes run only after this write and lock release.
  applyAutomaticStateEvents(tower, state)
  const reports = applyPendingFindingClosures(state)
  tower.lastFindingClosures = reports.length > 0 ? reports : undefined
  const store = tower.deps.store
  if (typeof store.writeStateLocked === 'function') {
    await store.writeStateLocked(tower.paths, state, held?.token)
  } else if (held === undefined) {
    await store.writeJsonAtomic(tower.paths.state, state)
  } else {
    throw new TowerToolError(
      'state-locked',
      `store does not support token-checked state writes (${tower.paths.state})`,
      { retryable: false, nextAction: 'pass the lock context from withLock, or use a store that implements writeStateLocked' },
    )
  }
  // The write landed: queue the new event rows on this Tower instance so the
  // host wrapper drains them after the handler returns and the lock releases.
  queueCommittedAutomaticEvents(tower, state)
  // #263/#267 (M326): event-driven scheduler tick. The Host runtime only
  // schedules a detached coalesced tick here (still inside the lock); it never
  // re-enters the lock synchronously and is never invoked by pure read paths.
  try {
    tower.schedulerRuntime?.onStateCommitted?.(tower, state)
  } catch {
    // scheduling a tick is advisory; the durable state is already committed
  }
  // #408: every committed state write arms the repo-level auto-cleanup debounce
  // here, still inside the lock, without cleanup work or lock re-entry. Like the
  // scheduler hook above, a scheduling failure is advisory and never fails the
  // merge/state write that already landed.
  try {
    tower.cleanupRuntime?.onStateCommitted?.(tower, state)
  } catch {
    // scheduling automatic cleanup is advisory; the durable state is committed
  }
  const closed = reports.filter((report) => Array.isArray(report.closed) && report.closed.length > 0)
  if (closed.length > 0) {
    await appendFindingClosureActivity(
      tower,
      closed,
      'the merge record and its finding closures are committed; only the automatic finding-closure activity row(s) could not be appended',
    )
  }
  return reports
}

/**
 * Write the state record of a merge that already ran in Git.
 * @param {any} tower
 * @param {any} state
 * @param {any} held
 * @param {string} sentence what happened in Git and what is left to do
 */
export async function writeStateAfterGit(tower, state, held, sentence) {
  try {
    return await tower.writeState(state, held)
  } catch (error) {
    if (error?.code !== 'state-io-failed') throw error
    throw rethrowStateIo(error, sentence)
  }
}

/**
 * Append the activity line of a merge that already landed.
 * @param {any} tower
 * @param {any} entry
 * @param {string} sentence what landed and what is only missing
 */
export async function appendActivityAfterGit(tower, entry, sentence) {
  try {
    return await tower.appendActivity(entry)
  } catch (error) {
    if (error?.code !== 'state-io-failed') throw error
    throw rethrowStateIo(error, sentence)
  }
}

/**
 * #228: the merge commit is already in Git when this runs, so a refused state
 * write must never look like a landed merge. #343: the same write closes the
 * findings the merged mission declared resolved and returns their report.
 * @param {any} tower
 * @param {any} state
 * @param {any} held
 * @param {string} newTip
 * @returns {Promise<any | null>}
 */
export async function writeMergeRecord(tower, state, held, newTip) {
  const reports = await writeStateAfterGit(
    tower,
    state,
    held,
    `the merge commit ${newTip.slice(0, 12)} exists in Git but Tower could not record it, so this merge did not land in the mission state and must be re-run`,
  )
  const merged = Array.isArray(state?.missions)
    ? state.missions.find((mission) => mission?.status === 'merged' && mission?.mergedCommit === newTip)
    : null
  const report = Array.isArray(reports) && merged ? reports.find((entry) => entry.missionId === merged.id) : null
  return report ?? null
}

/**
 * The success-path note that says the base commit came from a fallback rather
 * than the recorded branch name (#249). Moved here from app/merge.js to keep
 * that file inside the 800-line budget while #343 wired the closure report.
 * @param {{ base: string, source: string, commit: string }} resolution
 * @returns {string}
 */
export function baseFallbackWarning(resolution) {
  return (
    `base "${resolution.base}" was resolved from ${resolution.source} (${resolution.commit.slice(0, 12)}) ` +
    `because the recorded ref no longer names a local branch; the merge is still valid. Recreate the branch ` +
    `with git branch ${resolution.base} ${resolution.commit}, then run tower_init({ base: "${resolution.base}", ` +
    `reanchor: true }) when no mission is in flight to record the anchor again`
  )
}
