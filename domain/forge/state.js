// Pure persisted Forge/PR state contract and lifecycle transforms (ADR 0020, #266).
//
// Mission.pr holds one validated change-request identity and its last observed
// provider facts; root forgeIntent is the single write-ahead intent for an
// in-flight push/open/merge. Everything here is pure state math: app/ owns
// locks, I/O, provider calls and activity.
// @ts-check
import { mergedEvent } from '../events.js'
import { shapeFor } from '../shapes/index.js'
import { latestReview, reviewsForBranch } from '../integration/review.js'
import {
  FORGE_MERGE_METHODS,
  FORGE_PROVIDERS,
  LANDING_MODES,
  LANDING_ORIGINS,
  PR_STATES,
  isFullSha,
  isValidBranchRef,
  isValidForgeRepo,
  isValidPullRequestUrl,
  isValidRemoteName,
  missionLandingMode,
} from './model.js'

const PR_KEYS = new Set([
  'provider', 'repo', 'number', 'url', 'headSha', 'baseRef', 'headRef', 'state', 'draft',
  'mergeable', 'mergeableState', 'mergeReady', 'protectedReason', 'checks', 'mergeMethods',
  'mergedCommit', 'mergedAt', 'mergedBy', 'stale', 'observedAt', 'createdAt', 'updatedAt', 'closedAt',
])
const INTENT_KEYS = new Set([
  'id', 'op', 'missionId', 'provider', 'repo', 'remote', 'headRef', 'baseRef', 'localTip',
  'expectedHeadSha', 'method', 'prNumber', 'startedAt',
])

/** @param {unknown} value @returns {value is Record<string, any>} */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate one persisted PR record. Returns a diagnostic string or null.
 * @param {unknown} pr
 * @param {string} where
 * @returns {string | null}
 */
export function pullRequestRecordProblem(pr, where = '') {
  if (!isObject(pr)) return `mission pr record is not an object${where}`
  for (const key of Object.keys(pr)) if (!PR_KEYS.has(key)) return `mission pr record has unknown field ${key}${where}`
  if (!FORGE_PROVIDERS.includes(pr.provider) || pr.provider === 'none') return `mission pr provider ${String(pr.provider)} is not supported${where}`
  if (!isValidForgeRepo(pr.repo)) return `mission pr repo is invalid${where}`
  if (!Number.isInteger(pr.number) || pr.number <= 0) return `mission pr number is not a positive integer${where}`
  if (!isValidPullRequestUrl(pr.url, { provider: pr.provider, repo: pr.repo, number: pr.number })) return `mission pr url is invalid or does not identify ${pr.repo}#${pr.number}${where}`
  if (!isFullSha(pr.headSha)) return `mission pr headSha is not a 40-hex commit${where}`
  if (!isValidBranchRef(pr.baseRef)) return `mission pr baseRef is not a valid branch name${where}`
  if (pr.headRef !== undefined && !isValidBranchRef(pr.headRef)) return `mission pr headRef is not a valid branch name${where}`
  if (pr.state !== undefined && !PR_STATES.includes(pr.state)) return `mission pr state is invalid${where}`
  if (pr.draft !== undefined && typeof pr.draft !== 'boolean') return `mission pr draft is not a boolean${where}`
  if (pr.mergeable !== undefined && pr.mergeable !== null && typeof pr.mergeable !== 'boolean') return `mission pr mergeable is invalid${where}`
  if (pr.mergeableState !== undefined && pr.mergeableState !== null && typeof pr.mergeableState !== 'string') return `mission pr mergeableState is invalid${where}`
  if (pr.mergeReady !== undefined && typeof pr.mergeReady !== 'boolean') return `mission pr mergeReady is not a boolean${where}`
  if (pr.protectedReason !== undefined && pr.protectedReason !== null && typeof pr.protectedReason !== 'string') return `mission pr protectedReason is invalid${where}`
  if (pr.checks !== undefined) {
    const c = pr.checks
    if (!isObject(c)) return `mission pr checks is not an object${where}`
    for (const key of ['total', 'passing', 'failing', 'pending']) {
      if (!Number.isInteger(c[key]) || c[key] < 0) return `mission pr checks.${key} is invalid${where}`
    }
    if (!['none', 'passing', 'failing', 'pending', 'unknown'].includes(c.state)) return `mission pr checks.state is invalid${where}`
  }
  if (pr.mergeMethods !== undefined && (!Array.isArray(pr.mergeMethods) || pr.mergeMethods.some((m) => !FORGE_MERGE_METHODS.includes(m)))) {
    return `mission pr mergeMethods is invalid${where}`
  }
  if (pr.mergedCommit !== undefined && pr.mergedCommit !== null && !isFullSha(pr.mergedCommit)) return `mission pr mergedCommit is not a 40-hex commit${where}`
  if (pr.mergedAt !== undefined && pr.mergedAt !== null && (typeof pr.mergedAt !== 'number' || !Number.isFinite(pr.mergedAt))) return `mission pr mergedAt is invalid${where}`
  if (pr.mergedBy !== undefined && pr.mergedBy !== null && typeof pr.mergedBy !== 'string') return `mission pr mergedBy is invalid${where}`
  for (const key of ['observedAt', 'createdAt', 'updatedAt', 'closedAt']) {
    if (pr[key] !== undefined && (typeof pr[key] !== 'number' || !Number.isFinite(pr[key]))) return `mission pr ${key} is invalid${where}`
  }
  if (pr.stale !== undefined && pr.stale !== null) {
    const s = pr.stale
    if (!isObject(s) || !isFullSha(s.acceptedSha) || !isFullSha(s.landedSha) || typeof s.at !== 'number' || !Number.isFinite(s.at)) {
      return `mission pr stale record is invalid${where}`
    }
  }
  if (pr.state === 'merged' && !isFullSha(pr.mergedCommit)) return `mission pr is merged without a landed commit${where}`
  return null
}

/**
 * Validate the root write-ahead intent. Returns a diagnostic or null.
 * @param {unknown} intent
 * @param {string} where
 */
export function forgeIntentProblem(intent, where = '') {
  if (!isObject(intent)) return `tower state forgeIntent is not an object${where}`
  for (const key of Object.keys(intent)) if (!INTENT_KEYS.has(key)) return `tower state forgeIntent has unknown field ${key}${where}`
  if (typeof intent.id !== 'string' || !/^forge-[1-9]\d*$/.test(intent.id)) return `tower state forgeIntent id is invalid${where}`
  if (intent.op !== 'open' && intent.op !== 'merge') return `tower state forgeIntent op is invalid${where}`
  if (typeof intent.missionId !== 'string' || intent.missionId.length === 0) return `tower state forgeIntent missionId is invalid${where}`
  if (!FORGE_PROVIDERS.includes(intent.provider) || intent.provider === 'none') return `tower state forgeIntent provider is invalid${where}`
  if (!isValidForgeRepo(intent.repo)) return `tower state forgeIntent repo is invalid${where}`
  if (!isValidRemoteName(intent.remote)) return `tower state forgeIntent remote is invalid${where}`
  if (!isValidBranchRef(intent.headRef) || !isValidBranchRef(intent.baseRef)) return `tower state forgeIntent branch ref is invalid${where}`
  if (!isFullSha(intent.localTip)) return `tower state forgeIntent localTip is not a 40-hex commit${where}`
  if (typeof intent.startedAt !== 'number' || !Number.isFinite(intent.startedAt)) return `tower state forgeIntent startedAt is invalid${where}`
  if (intent.op === 'merge') {
    if (!Number.isInteger(intent.prNumber) || intent.prNumber <= 0) return `tower state forgeIntent prNumber is required for merge${where}`
    if (!isFullSha(intent.expectedHeadSha)) return `tower state forgeIntent expectedHeadSha is required for merge${where}`
    if (!FORGE_MERGE_METHODS.includes(intent.method)) return `tower state forgeIntent method is invalid${where}`
  } else {
    if (intent.prNumber !== undefined && intent.prNumber !== null && (!Number.isInteger(intent.prNumber) || intent.prNumber <= 0)) return `tower state forgeIntent prNumber is invalid${where}`
    if (intent.expectedHeadSha !== undefined && intent.expectedHeadSha !== null && !isFullSha(intent.expectedHeadSha)) return `tower state forgeIntent expectedHeadSha is invalid${where}`
    if (intent.method !== undefined && intent.method !== null && !FORGE_MERGE_METHODS.includes(intent.method)) return `tower state forgeIntent method is invalid${where}`
  }
  return null
}

/**
 * Validate all Forge-owned additive state fields on a loaded document.
 * Legacy documents without them are valid; any present value must keep the
 * documented shape (ADR 0020 schema/semantics, state v5 additive).
 * @param {Record<string, any>} state
 * @param {string} [where]
 * @returns {string | null}
 */
export function forgeStateError(state, where = '') {
  if (!isObject(state)) return `tower state is not an object${where}`
  if (state.forgeSeq !== undefined && (!Number.isInteger(state.forgeSeq) || state.forgeSeq < 0)) {
    return `tower state forgeSeq is not a non-negative integer${where}`
  }
  if (state.forgeIntent !== undefined && state.forgeIntent !== null) {
    const problem = forgeIntentProblem(state.forgeIntent, where)
    if (problem) return problem
    const seq = Number(state.forgeIntent.id.slice('forge-'.length))
    if (state.forgeSeq === undefined || state.forgeSeq < seq) return `tower state forgeSeq is below the pending intent ${state.forgeIntent.id}${where}`
  }
  for (const mission of Array.isArray(state.missions) ? state.missions : []) {
    if (!isObject(mission)) continue
    const id = String(mission.id ?? 'unknown')
    if (mission.landing !== undefined && !LANDING_MODES.includes(mission.landing)) return `mission ${id} has invalid landing mode ${String(mission.landing)}${where}`
    if (mission.landing !== undefined && !shapeFor(mission.kind).fields.worktree) return `mission ${id} is a ${String(mission.kind)} and may not select a landing mode${where}`
    if (mission.pr !== undefined && mission.pr !== null) {
      if (mission.landing !== 'pr') return `mission ${id} carries a PR record but is not in landing mode pr${where}`
      const problem = pullRequestRecordProblem(mission.pr, ` on ${id}${where}`)
      if (problem) return problem
    }
    if (mission.landingOrigin !== undefined && mission.landingOrigin !== null) {
      if (!LANDING_ORIGINS.includes(mission.landingOrigin)) return `mission ${id} has invalid landingOrigin ${String(mission.landingOrigin)}${where}`
      if (mission.status !== 'merged' || mission.pr?.state !== 'merged') return `mission ${id} records landingOrigin ${mission.landingOrigin} but is not merged through a PR${where}`
      if (mission.mergedCommit !== mission.pr.mergedCommit) return `mission ${id} mergedCommit disagrees with its PR landed commit${where}`
    }
  }
  return null
}

/**
 * Capture the accepted/clean review head for one mission. Artifacts bind their
 * human acceptance tip; builds bind the latest branch review row.
 * @param {any} state
 * @param {any} mission
 */
export function acceptedHeadOf(state, mission) {
  const shape = shapeFor(mission.kind)
  if (shape.fields.acceptance) {
    const tip = mission?.acceptance?.tip
    return typeof tip === 'string' ? tip : null
  }
  const latest = latestReview(reviewsForBranch(state?.reviews ?? [], mission?.worktree?.branch))
  if (!latest || typeof latest.reviewedCommit !== 'string') return null
  return latest.reviewedCommit
}

/** Latest review row for the mission branch, or null. @param {any} state @param {any} mission */
export function latestBranchReview(state, mission) {
  return latestReview(reviewsForBranch(state?.reviews ?? [], mission?.worktree?.branch))
}

/** @param {any} mission @param {string} nextLanding @param {any} state */
export function landingEditRefusal(mission, nextLanding, state) {
  if (!LANDING_MODES.includes(nextLanding)) return { code: 'invalid-argument', message: 'landing must be "branch" or "pr"' }
  const shape = shapeFor(mission.kind)
  if (!shape.fields.worktree) return { code: 'invalid-argument', message: `mission ${mission.id} is a ${shape.kind} and cannot select a landing mode` }
  if (mission.status === 'merged' || mission.status === 'abandoned') {
    return { code: 'invalid-transition', message: `mission ${mission.id} is ${mission.status}; its landing mode is immutable history` }
  }
  if (mission.pr || state?.forgeIntent?.missionId === mission.id) {
    return { code: 'invalid-transition', message: `mission ${mission.id} already has a recorded PR identity or forge intent; landing mode is locked` }
  }
  if (!['planned', 'paused', 'blocked'].includes(mission.status)) {
    return { code: 'invalid-transition', message: `landing can be edited only while mission ${mission.id} is not in progress (planned, paused or blocked); it is ${mission.status}` }
  }
  if (missionLandingMode(mission) === nextLanding) {
    return { code: 'invalid-argument', message: `mission ${mission.id} already uses landing mode ${nextLanding}` }
  }
  return null
}

/**
 * Mint one write-ahead intent object.
 * @param {{ seq: number, op: 'open'|'merge', missionId: string, provider: string, repo: string, remote: string, headRef: string, baseRef: string, localTip: string, expectedHeadSha?: string|null, method?: string|null, prNumber?: number|null, now: number }} input
 */
export function buildForgeIntent(input) {
  const intent = {
    id: `forge-${input.seq}`,
    op: input.op,
    missionId: input.missionId,
    provider: input.provider,
    repo: input.repo,
    remote: input.remote,
    headRef: input.headRef,
    baseRef: input.baseRef,
    localTip: input.localTip,
    startedAt: input.now,
  }
  if (input.expectedHeadSha) intent.expectedHeadSha = input.expectedHeadSha
  if (input.method) intent.method = input.method
  if (input.prNumber) intent.prNumber = input.prNumber
  return intent
}

/** @param {any} current @param {any} expected */
export function intentMatchesForge(current, expected) {
  return Boolean(current && expected && current.id === expected.id && current.missionId === expected.missionId && current.op === expected.op)
}

/**
 * Build or refresh the persisted PR record from a validated observation.
 * @param {any} previous
 * @param {Record<string, any>} observed normalized observation
 * @param {number} now
 */
export function buildPrRecord(previous, observed, now) {
  /** @type {Record<string, any>} */
  const record = {
    provider: observed.provider,
    repo: observed.repo,
    number: observed.number,
    url: observed.url,
    headSha: observed.headSha,
    baseRef: observed.baseRef,
    ...(observed.headRef ? { headRef: observed.headRef } : previous?.headRef ? { headRef: previous.headRef } : {}),
    state: observed.state,
    draft: observed.draft === true,
    mergeable: observed.mergeable ?? null,
    mergeableState: observed.mergeableState ?? null,
    mergeReady: observed.mergeReady === true,
    ...(observed.protectedReason ? { protectedReason: observed.protectedReason } : {}),
    checks: observed.checks,
    ...(observed.mergeMethods ? { mergeMethods: observed.mergeMethods } : previous?.mergeMethods ? { mergeMethods: previous.mergeMethods } : {}),
    observedAt: now,
    createdAt: previous?.createdAt ?? now,
    updatedAt: now,
  }
  if (observed.state === 'merged') {
    record.mergedCommit = observed.mergedCommit
    record.mergedAt = observed.mergedAt ?? now
    record.mergedBy = observed.mergedBy ?? null
  }
  if (observed.state === 'closed') record.closedAt = now
  return record
}

/**
 * Finalize a merged mission from provider facts. `origin` is pr-tower for a
 * merge Tower submitted (or its reconciled intent) and pr-external for a
 * human/external landing observed on refresh. Clears stale markers and never
 * touches an already merged mission twice.
 * @param {{ mission: any, observed: Record<string, any>, origin: 'pr-tower'|'pr-external', now: number, note: string }} input
 */
export function applyPrMerged({ mission, observed, origin, now, note }) {
  const commit = observed.mergedCommit
  const pr = buildPrRecord(mission.pr, { ...observed, state: 'merged' }, now)
  mission.pr = pr
  if (mission.status !== 'merged') {
    mission.status = 'merged'
    mission.mergedAt = observed.mergedAt ?? now
    mission.mergedCommit = commit
    mission.blockers = []
    mission.landingOrigin = origin
    mission.notes = Array.isArray(mission.notes) ? mission.notes : []
    if (!mission.notes.includes(note)) mission.notes.push(note)
    mission.updatedAt = now
  } else {
    if (!mission.landingOrigin) mission.landingOrigin = origin
    if (!mission.mergedCommit) mission.mergedCommit = commit
  }
  return { state: mission, events: [mergedEvent(mission, commit)] }
}

/**
 * Record a closed-unmerged PR without fabricating a landing. The mission is
 * never marked merged; the intent is cleared by the caller.
 * @param {{ mission: any, observed: Record<string, any>, now: number }} input
 */
export function applyPrClosed({ mission, observed, now }) {
  mission.pr = buildPrRecord(mission.pr, { ...observed, state: 'closed' }, now)
  delete mission.pr.stale
  mission.updatedAt = now
  return { state: mission }
}

/**
 * Apply a refreshed open observation; returns whether a stale-head record was
 * created or changed.
 * @param {{ mission: any, observed: Record<string, any>, now: number, acceptedSha?: string | null }} input
 */
export function applyPrOpen({ mission, observed, now, acceptedSha = null }) {
  const pr = buildPrRecord(mission.pr, { ...observed, state: 'open' }, now)
  const accepted = acceptedSha && isFullSha(acceptedSha) ? acceptedSha : null
  let staleChanged = false
  if (accepted && accepted !== observed.headSha) {
    const previous = mission.pr?.stale
    if (!previous || previous.acceptedSha !== accepted || previous.landedSha !== observed.headSha) staleChanged = true
    pr.stale = { acceptedSha: accepted, landedSha: observed.headSha, at: now }
  }
  mission.pr = pr
  mission.updatedAt = now
  return { state: mission, staleChanged, stale: pr.stale ?? null }
}

/**
 * Record a provider-head mismatch observed during a merge attempt without
 * adopting the moved head as reviewed. Returns the updated stale record.
 * @param {{ mission: any, observed: Record<string, any>, acceptedSha: string, landedSha: string, now: number }} input
 */
export function markPrStale({ mission, observed, acceptedSha, landedSha, now }) {
  const pr = buildPrRecord(mission.pr, { ...observed, state: 'open', headSha: landedSha }, now)
  const previous = mission.pr?.stale
  pr.stale = { acceptedSha, landedSha, at: now }
  mission.pr = pr
  mission.updatedAt = now
  return { changed: !previous || previous.acceptedSha !== acceptedSha || previous.landedSha !== landedSha, stale: pr.stale }
}

/** Clear a mission's stale marker when the provider head is accepted again. @param {any} mission */
export function clearPrStale(mission) {
  if (mission?.pr && mission.pr.stale) delete mission.pr.stale
}
