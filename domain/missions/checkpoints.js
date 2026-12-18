// #264 Phase 1 / ADR 0019: bounded Tower-owned mission checkpoints.
//
// Pure policy only: entry construction, pruning and semantic validation. Git
// reads (branch/commit/ancestry) live in app/checkpoints.js and app/spawn-context.js.
//
// Limits (documented in docs/reference/tools.md and types/index.d.ts):
//   - at most CHECKPOINT_LIMIT (24) entries per mission; oldest pruned first;
//   - the serialized checkpoints array is at most CHECKPOINT_TOTAL_BYTES_LIMIT
//     (32768 UTF-8 bytes); oldest entries are pruned first;
//   - a note is at most CHECKPOINT_NOTE_MAX (500) characters;
//   - a task snapshot holds at most CHECKPOINT_TASK_LIMIT (40) compact entries
//     `{text, status}` with each text clipped to CHECKPOINT_TASK_TEXT_MAX (160).
// @ts-check
import { CHECKPOINT_SOURCES } from '../vocabulary.js'
import { TASK_STATUSES } from './tasks.js'

/** Maximum persisted checkpoints on one mission. */
export const CHECKPOINT_LIMIT = 24
/** Maximum serialized UTF-8 bytes of one mission's checkpoints array. */
export const CHECKPOINT_TOTAL_BYTES_LIMIT = 32 * 1024
/** Maximum characters in one checkpoint note. */
export const CHECKPOINT_NOTE_MAX = 500
/** Maximum compact task rows kept in one checkpoint snapshot. */
export const CHECKPOINT_TASK_LIMIT = 40
/** Maximum characters of one task text kept in a snapshot. */
export const CHECKPOINT_TASK_TEXT_MAX = 160
/** Full 40-hex lowercase commit sha. */
export const FULL_SHA_RE = /^[0-9a-f]{40}$/

/**
 * @param {string} value
 * @returns {number} UTF-8 byte length
 */
export function utf8Bytes(value) {
  return new TextEncoder().encode(String(value)).length
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isFullSha(value) {
  return typeof value === 'string' && FULL_SHA_RE.test(value)
}

/**
 * Stable per-mission checkpoint id. Sequence numbers are allocated from
 * `mission.checkpointSeq` and never reused or renumbered by pruning.
 * @param {string} missionId
 * @param {number} seq
 * @returns {string}
 */
export function checkpointId(missionId, seq) {
  return `ckpt-${missionId}-${seq}`
}

/**
 * @param {string} missionId
 * @param {string} id
 * @returns {number | null} the sequence encoded in a valid id for this mission
 */
export function checkpointSeqFromId(missionId, id) {
  if (typeof id !== 'string' || typeof missionId !== 'string' || missionId.length === 0) return null
  const prefix = `ckpt-${missionId}-`
  if (!id.startsWith(prefix)) return null
  const suffix = id.slice(prefix.length)
  if (!/^[1-9]\d*$/.test(suffix)) return null
  const seq = Number(suffix)
  return Number.isSafeInteger(seq) ? seq : null
}

/**
 * Compact task snapshot: every task up to the cap, with text clipped and only
 * `{text, status}` kept. An empty or oversized-tail task list is bounded, never
 * fabricated.
 * @param {unknown} tasks
 * @returns {Array<{ text: string, status: string }>}
 */
export function taskSnapshot(tasks) {
  if (!Array.isArray(tasks)) return []
  const snapshot = []
  for (const task of tasks.slice(0, CHECKPOINT_TASK_LIMIT)) {
    if (!task || typeof task !== 'object') continue
    const text = typeof task.text === 'string' ? task.text : String(task.text ?? '')
    const status = typeof task.status === 'string' ? task.status : 'open'
    snapshot.push({ text: text.slice(0, CHECKPOINT_TASK_TEXT_MAX), status })
  }
  return snapshot
}

/**
 * Build one checkpoint entry (does not assign `seq`/`id`/`at`).
 * @param {{
 *   missionId: string,
 *   seq: number,
 *   tip: string,
 *   at: number,
 *   tasks: unknown,
 *   note?: unknown,
 *   source?: unknown,
 *   attemptId?: string | null,
 *   rosterName?: string | null,
 * }} input
 * @returns {any}
 */
export function buildCheckpoint(input) {
  const source = typeof input.source === 'string' && CHECKPOINT_SOURCES.includes(input.source) ? input.source : 'explicit'
  const note = typeof input.note === 'string' ? input.note.slice(0, CHECKPOINT_NOTE_MAX) : ''
  return {
    id: checkpointId(input.missionId, input.seq),
    seq: input.seq,
    at: input.at,
    tip: input.tip,
    tasks: taskSnapshot(input.tasks),
    note,
    source,
    ...(typeof input.attemptId === 'string' && input.attemptId.length > 0 ? { attemptId: input.attemptId } : {}),
    ...(typeof input.rosterName === 'string' && input.rosterName.length > 0 ? { rosterName: input.rosterName } : {}),
  }
}

/**
 * Append one entry to `mission.checkpoints`, allocating the next sequence
 * number, pruning oldest entries until both the count and UTF-8 byte bounds
 * hold. Mutates mission.checkpoints/checkpointSeq. The newest entry always
 * survives (an entry is constructed within the byte budget by the caps above).
 * @param {any} mission
 * @param {{ tip: string, at?: number, tasks?: unknown, note?: unknown, source?: unknown, attemptId?: string | null, rosterName?: string | null }} input
 * @returns {any} the appended entry
 */
export function appendCheckpointEntry(mission, input) {
  if (!Array.isArray(mission.checkpoints)) mission.checkpoints = []
  const previous = Number.isInteger(mission.checkpointSeq) && mission.checkpointSeq >= 0 ? mission.checkpointSeq : 0
  const seq = previous + 1
  const entry = buildCheckpoint({
    missionId: mission.id,
    seq,
    tip: input.tip,
    at: Number.isFinite(input.at) ? Number(input.at) : Date.now(),
    tasks: input.tasks ?? mission.tasks,
    note: input.note,
    source: input.source,
    attemptId: input.attemptId,
    rosterName: input.rosterName,
  })
  mission.checkpointSeq = seq
  mission.checkpoints.push(entry)
  while (mission.checkpoints.length > CHECKPOINT_LIMIT) mission.checkpoints.shift()
  while (
    mission.checkpoints.length > 1 &&
    utf8Bytes(JSON.stringify(mission.checkpoints)) > CHECKPOINT_TOTAL_BYTES_LIMIT
  ) {
    mission.checkpoints.shift()
  }
  return entry
}

/**
 * Validate one checkpoint snapshot list. Returns a diagnostic string for
 * state-corrupt errors, or null when valid. `attemptIds` is optional and only
 * used to check provenance ids are non-empty strings when present.
 * @param {Record<string, any>} mission
 * @param {string} where
 * @returns {string | null}
 */
export function checkpointListProblem(mission, where = '') {
  const hasSeq = mission.checkpointSeq !== undefined
  if (hasSeq) {
    if (!Number.isInteger(mission.checkpointSeq) || mission.checkpointSeq < 0) {
      return `mission ${mission.id} has invalid checkpointSeq${where}`
    }
  }
  const checkpoints = mission.checkpoints
  if (checkpoints === undefined) return null
  if (!Array.isArray(checkpoints)) return `mission ${mission.id} has invalid checkpoints${where}`
  if (checkpoints.length > CHECKPOINT_LIMIT) {
    return `mission ${mission.id} carries more than ${CHECKPOINT_LIMIT} checkpoints${where}`
  }
  if (checkpoints.length > 0 && !hasSeq) {
    return `mission ${mission.id} carries checkpoints without checkpointSeq${where}`
  }
  const ids = new Set()
  const seqs = new Set()
  for (const entry of checkpoints) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      return `mission ${mission.id} has an invalid checkpoint record${where}`
    }
    if (typeof entry.id !== 'string' || entry.id.length === 0) {
      return `mission ${mission.id} checkpoint has invalid id${where}`
    }
    if (ids.has(entry.id)) return `mission ${mission.id} repeats checkpoint id ${entry.id}${where}`
    ids.add(entry.id)
    if (!Number.isInteger(entry.seq) || entry.seq < 1) {
      return `mission ${mission.id} checkpoint ${entry.id} has invalid seq${where}`
    }
    if (seqs.has(entry.seq)) return `mission ${mission.id} repeats checkpoint seq ${entry.seq}${where}`
    seqs.add(entry.seq)
    if (checkpointSeqFromId(mission.id, entry.id) !== entry.seq) {
      return `mission ${mission.id} checkpoint ${entry.id} id does not match seq ${entry.seq}${where}`
    }
    if (entry.seq > mission.checkpointSeq) {
      return `mission ${mission.id} checkpoint ${entry.id} seq exceeds checkpointSeq${where}`
    }
    if (typeof entry.at !== 'number' || !Number.isFinite(entry.at) || entry.at < 0) {
      return `mission ${mission.id} checkpoint ${entry.id} has invalid at${where}`
    }
    if (!isFullSha(entry.tip)) {
      return `mission ${mission.id} checkpoint ${entry.id} tip is not a full 40-hex commit${where}`
    }
    if (!Array.isArray(entry.tasks) || entry.tasks.length > CHECKPOINT_TASK_LIMIT) {
      return `mission ${mission.id} checkpoint ${entry.id} has invalid tasks snapshot${where}`
    }
    for (const task of entry.tasks) {
      if (
        !task ||
        typeof task !== 'object' ||
        Array.isArray(task) ||
        typeof task.text !== 'string' ||
        task.text.length === 0 ||
        task.text.length > CHECKPOINT_TASK_TEXT_MAX ||
        !TASK_STATUSES.includes(task.status)
      ) {
        return `mission ${mission.id} checkpoint ${entry.id} has an invalid task snapshot entry${where}`
      }
    }
    if (entry.note !== undefined && (typeof entry.note !== 'string' || entry.note.length > CHECKPOINT_NOTE_MAX)) {
      return `mission ${mission.id} checkpoint ${entry.id} has an invalid note${where}`
    }
    if (entry.source !== undefined && !CHECKPOINT_SOURCES.includes(entry.source)) {
      return `mission ${mission.id} checkpoint ${entry.id} has unknown source ${String(entry.source)}${where}`
    }
    for (const field of ['attemptId', 'rosterName']) {
      if (entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string') {
        return `mission ${mission.id} checkpoint ${entry.id} has invalid ${field}${where}`
      }
    }
  }
  if (checkpoints.length > 0 && utf8Bytes(JSON.stringify(checkpoints)) > CHECKPOINT_TOTAL_BYTES_LIMIT) {
    return `mission ${mission.id} checkpoints exceed ${CHECKPOINT_TOTAL_BYTES_LIMIT} bytes${where}`
  }
  return null
}

/**
 * The recorded tip of one attempt: the newest verified committed tip observed
 * for it (`lastTip`), falling back to the commit it started from (`startTip`).
 * Older attempt rows written before #264 have neither and return null.
 * @param {any} attempt
 * @returns {string | null}
 */
export function recordedAttemptTip(attempt) {
  if (!attempt || typeof attempt !== 'object') return null
  if (isFullSha(attempt.lastTip)) return attempt.lastTip
  if (isFullSha(attempt.startTip)) return attempt.startTip
  return null
}
