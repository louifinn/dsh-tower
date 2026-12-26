// Shared read-only cleanup facts (#407/#408/#409/#410).
//
// The read-only `cleanup` inspect view (#407) and the automatic cleanup runtime
// (#408) must feed the SAME pure plan (`domain/integration/cleanup-plan.js`) the
// same normalized filesystem/ownership/Git facts. These helpers therefore live
// in the app layer: they only read, never acquire a lock, never write state or
// activity, and never delete anything. The runtime calls them while it already
// holds the repository Git operation right; the inspect view calls them with
// read-only Git flags (`--no-optional-locks`) and no lock at all.
// @ts-check
import path from 'node:path'
import { DEFAULT_AUTO_CLEANUP } from '../domain/config/schema.js'
import { isFullSha } from '../domain/forge/model.js'
import { shapeFor } from '../domain/shapes/index.js'
import { CLEANUP_PLAN_REASONS, buildCleanupPlan } from '../domain/integration/cleanup-plan.js'
import { livenessKeepEvidence } from '../domain/integration/liveness.js'
import { LIVENESS_CATALOG, LIVENESS_VERDICT } from '../domain/vocabulary.js'
import { observeMissionLanding } from './landing.js'
import { observeLeftoverRoot } from './leftoverFacts.js'
import { pathKey, reservedCheckoutPaths } from './reviewCheckout.js'

/**
 * The five effective `worktrees.autoCleanup` booleans. Real Tower instances
 * always carry the resolved config (code defaults overlaid by profile then
 * repository); the code default is used only when a synthetic viewer config
 * omits a key, never to replace an explicit override with a different value.
 * @param {any} config effective resolved Tower config
 * @returns {{ enabled: boolean, includeAbandoned: boolean, includeSandboxes: boolean, includeReviewCheckouts: boolean, includeLeftovers: boolean }}
 */
export function cleanupSettings(config) {
  const section = config?.worktrees?.autoCleanup
  const pick = (/** @type {keyof typeof DEFAULT_AUTO_CLEANUP} */ key) =>
    typeof section?.[key] === 'boolean' ? section[key] : DEFAULT_AUTO_CLEANUP[key]
  return {
    enabled: pick('enabled'),
    includeAbandoned: pick('includeAbandoned'),
    includeSandboxes: pick('includeSandboxes'),
    includeReviewCheckouts: pick('includeReviewCheckouts'),
    includeLeftovers: pick('includeLeftovers'),
  }
}

/** @param {unknown} signal @returns {boolean} */
function aborted(signal) {
  return /** @type {any} */ (signal)?.aborted === true
}

/** @param {unknown} value @returns {boolean} */
function isPlainRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Stable reason for an unavailable cleanup Git observation. Raw error text and
 * absolute paths are deliberately never copied into a reported reason.
 * @param {any} error the thrown listWorktrees/classification failure
 * @param {{ aborted?: boolean } | null | undefined} [signal]
 * @returns {string} one stable unavailable reason
 */
export function cleanupAdvisoryFailureReason(error, signal = null) {
  const candidate = /** @type {any} */ (error)
  const message = String(candidate?.message ?? candidate ?? '')
  if (
    signal?.aborted === true ||
    candidate?.cancelled === true ||
    candidate?.name === 'AbortError' ||
    candidate?.code === 'ABORT_ERR'
  ) {
    return CLEANUP_PLAN_REASONS.cancelled
  }
  if (candidate?.timedOut === true || candidate?.code === 'ETIMEDOUT' || candidate?.name === 'TimeoutError') {
    return CLEANUP_PLAN_REASONS.gitTimeout
  }
  if (
    candidate?.code === 'ENOENT' ||
    /\bENOENT\b/i.test(message) ||
    /not recognized as an internal or external command/i.test(message) ||
    /command not found/i.test(message)
  ) {
    return CLEANUP_PLAN_REASONS.gitUnavailable
  }
  return CLEANUP_PLAN_REASONS.worktreeListFailed
}

/**
 * Canonical realpath of the effective worktree root. A missing/non-directory
 * root or a failed canonicalization is unknown evidence, never a lexical
 * fallback. Read-only: `store.stat` follows a root symlink, the ownership port
 * canonicalizes the real location.
 * @param {any} tower
 * @param {string} root
 * @returns {Promise<string | null>}
 */
export async function canonicalWorktreeRoot(tower, root) {
  const store = tower.deps?.store
  const canonicalPath = tower.deps?.ownership?.canonicalPath
  if (typeof canonicalPath !== 'function' || typeof store?.stat !== 'function') return null
  try {
    const info = await store.stat(root)
    if (!info || typeof info.isDirectory !== 'function' || !info.isDirectory()) return null
    const real = await canonicalPath(root)
    return typeof real === 'string' && real.length > 0 ? real : null
  } catch {
    return null
  }
}

/**
 * Existing reservation helper keys, normalized for both the configured lexical
 * root and its canonical real location so ownership collisions are recognized
 * across path aliases. Pure read of state.
 * @param {any} state
 * @param {string} root
 * @param {string | null} canonicalRoot
 * @returns {string[]}
 */
export function reservedCleanupKeys(state, root, canonicalRoot) {
  const keys = new Set()
  for (const candidateRoot of [root, canonicalRoot]) {
    if (typeof candidateRoot !== 'string' || candidateRoot.length === 0) continue
    try {
      const reserved = reservedCheckoutPaths(state, candidateRoot)
      if (reserved && typeof reserved.keys === 'function') {
        for (const key of reserved.keys()) keys.add(String(key))
      }
    } catch {
      // A reservation read failure never grants ownership; the candidate is
      // kept by the other safety facts instead.
    }
  }
  return [...keys]
}

/**
 * Derive the canonical location an absent recorded path would occupy by
 * canonicalizing its nearest existing ancestor. Only lstat-proven ENOENT
 * ancestors are skipped; any permission/unknown failure or an existing
 * ancestor that cannot be canonicalized returns null (unavailable), never a
 * lexical guess.
 * @param {string} recordedPath
 * @param {{ lstat: (target: string) => Promise<any>, canonicalPath: (target: string) => Promise<string> }} io
 * @returns {Promise<string | null>}
 */
async function expectedAbsentCanonicalPath(recordedPath, io) {
  const current = path.resolve(recordedPath)
  const tail = [path.basename(current)]
  let parent = path.dirname(current)
  for (;;) {
    try {
      const canonical = await io.canonicalPath(parent)
      if (typeof canonical === 'string' && canonical.length > 0 && path.isAbsolute(canonical)) {
        return path.join(canonical, ...tail)
      }
      return null
    } catch {
      // The parent may simply be absent; inspect it without following links.
    }
    try {
      await io.lstat(parent)
    } catch (error) {
      if (/** @type {any} */ (error)?.code === 'ENOENT') {
        const next = path.dirname(parent)
        if (next === parent) return null
        tail.unshift(path.basename(parent))
        parent = next
        continue
      }
      return null
    }
    // The parent exists but could not be canonicalized: unknown, not absent.
    return null
  }
}

/**
 * #410/F342-1 read-only canonical key for one fresh state claim path under the
 * state-write lock. An existing path canonicalizes through the ownership port;
 * a proven-ENOENT missing checkout canonicalizes its nearest existing ancestor
 * plus the skipped tail. Any other failure returns null (no ownership grant);
 * the pure helper's configured-root <-> canonical-root expansion remains the
 * baseline for supported aliases without this seam.
 * @param {any} tower @param {string} target
 * @returns {Promise<string | null>}
 */
export async function canonicalStateClaimKey(tower, target) {
  const store = tower?.deps?.store
  const canonicalPath = tower?.deps?.ownership?.canonicalPath
  if (typeof target !== 'string' || target.length === 0 || !path.isAbsolute(target)) return null
  if (typeof store?.lstat !== 'function' || typeof canonicalPath !== 'function') return null
  try {
    const real = await canonicalPath(target)
    if (typeof real === 'string' && real.length > 0 && path.isAbsolute(real)) return pathKey(real)
  } catch {
    // The checkout may have just been physically removed; derive the expected
    // canonical spelling from its nearest existing ancestor below.
  }
  try {
    const expected = await expectedAbsentCanonicalPath(target, {
      lstat: (value) => store.lstat(value),
      canonicalPath: (value) => canonicalPath(value),
    })
    return typeof expected === 'string' && expected.length > 0 && path.isAbsolute(expected) ? pathKey(expected) : null
  } catch {
    return null
  }
}

/**
 * Read-only filesystem/directory truth for one recorded worktree path.
 * `lstat` failure with ENOENT is a proven absent directory (category B
 * candidate); EACCES/other failures and unavailable capabilities are explicit
 * `unavailable`, never missing. A symlink/junction at the recorded path is a
 * redirect, handled by the pure ownership rule. An existing directory is
 * canonicalized through the ownership port. No path is created, followed for
 * removal or modified.
 * @param {any} tower
 * @param {string} recordedPath
 */
export async function readWorktreeLocation(tower, recordedPath) {
  const store = tower.deps?.store
  const canonicalPath = tower.deps?.ownership?.canonicalPath
  if (typeof store?.lstat !== 'function' || typeof canonicalPath !== 'function') return { state: 'unavailable' }
  /** @type {any} */
  let info
  try {
    info = await store.lstat(recordedPath)
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      const expectedCanonicalPath = await expectedAbsentCanonicalPath(recordedPath, {
        lstat: (target) => store.lstat(target),
        canonicalPath: (target) => canonicalPath(target),
      })
      return { state: 'missing', expectedCanonicalPath }
    }
    return { state: 'unavailable' }
  }
  if (!info) return { state: 'unavailable' }
  if (typeof info.isSymbolicLink === 'function' && info.isSymbolicLink()) return { state: 'symlink' }
  if (typeof info.isDirectory !== 'function' || !info.isDirectory()) return { state: 'other' }
  try {
    const canonical = await canonicalPath(recordedPath)
    return typeof canonical === 'string' && canonical.length > 0
      ? { state: 'directory', canonicalPath: canonical }
      : { state: 'unavailable' }
  } catch {
    return { state: 'unavailable' }
  }
}

/**
 * Normalize the single fresh `git worktree list` observation for the pure
 * rule. Each registration path is canonicalized where it still exists so a
 * symlinked/aliased root compares by real location; a stale missing path falls
 * back to its normalized recorded path. A malformed catalog is unavailable
 * evidence (`worktree-list-failed`), never an empty confirmed registry.
 * @param {any} entries
 * @param {any} tower
 */
export async function readRegisteredFacts(entries, tower) {
  if (!Array.isArray(entries)) return { available: false, reason: CLEANUP_PLAN_REASONS.worktreeListFailed, entries: [] }
  const canonicalPath = tower.deps?.ownership?.canonicalPath
  const normalized = []
  for (const entry of entries) {
    if (!isPlainRecord(entry) || typeof entry.path !== 'string' || entry.path.length === 0) {
      return { available: false, reason: CLEANUP_PLAN_REASONS.worktreeListFailed, entries: [] }
    }
    let canonical = null
    if (typeof canonicalPath === 'function' && path.isAbsolute(entry.path)) {
      try {
        const real = await canonicalPath(entry.path)
        if (typeof real === 'string' && path.isAbsolute(real)) canonical = real
      } catch {
        canonical = null
      }
    }
    normalized.push({
      path: entry.path,
      canonicalPath: canonical,
      branch: typeof entry.branch === 'string' && entry.branch.length > 0 ? entry.branch : null,
      head: typeof entry.head === 'string' && entry.head.length > 0 ? entry.head : null,
    })
  }
  return { available: true, reason: null, entries: normalized }
}

/**
 * Stable read-failure reason for a cleanliness/HEAD probe. Never copies raw
 * error text or absolute paths into output.
 * @param {any} error
 * @param {any} signal
 * @param {string} fallback
 * @returns {string}
 */
function cleanupProbeFailureReason(error, signal, fallback) {
  if (aborted(signal) || error?.cancelled === true || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
    return CLEANUP_PLAN_REASONS.cancelled
  }
  if (error?.timedOut === true || error?.code === 'ETIMEDOUT' || error?.name === 'TimeoutError') {
    return CLEANUP_PLAN_REASONS.gitTimeout
  }
  const message = String(error?.message ?? '')
  if (
    error?.code === 'ENOENT' ||
    /\bENOENT\b/i.test(message) ||
    /not recognized as an internal or external command/i.test(message) ||
    /command not found/i.test(message)
  ) {
    return CLEANUP_PLAN_REASONS.gitUnavailable
  }
  return fallback
}

/**
 * Read cleanliness of one live worktree without optional Git locks: the
 * `--no-optional-locks` form of `git status --porcelain` cannot refresh/write
 * the index while answering. Cleanliness is a fact for every registered
 * candidate; a failure keeps the item with an explicit unavailable reason.
 * @param {any} vcs
 * @param {string} target canonical real worktree directory
 * @param {any} options bounded read options (signal/timeout)
 */
async function readWorktreeCleanliness(vcs, target, options) {
  try {
    const output = await vcs.git(target, ['--no-optional-locks', 'status', '--porcelain'], options)
    if (typeof output !== 'string') {
      return { state: 'unavailable', reason: CLEANUP_PLAN_REASONS.cleanlinessUnavailable }
    }
    return { state: output.trim().length === 0 ? 'clean' : 'dirty' }
  } catch (error) {
    return {
      state: 'unavailable',
      reason: cleanupProbeFailureReason(error, options?.signal, CLEANUP_PLAN_REASONS.cleanlinessUnavailable),
    }
  }
}

/**
 * Read actual worktree HEAD as a full 40-hex commit. Any failure or malformed
 * value is null; the pure rule keeps the item as `merge-evidence-missing`.
 * @param {any} vcs
 * @param {string} target
 * @param {any} options
 * @returns {Promise<string | null>}
 */
async function readWorktreeHead(vcs, target, options) {
  try {
    const output = await vcs.git(target, ['rev-parse', 'HEAD'], options)
    const sha = String(output ?? '').trim()
    return isFullSha(sha) ? sha : null
  } catch {
    return null
  }
}

/**
 * Read the recorded merge commit's parents and whether the recorded baseline
 * lies on the first parent's lineage. Used only for local branch merges; a PR
 * claim never falls back here. Missing/unreadable values stay null (and the
 * pure rule keeps `merge-evidence-missing`).
 * @param {any} vcs
 * @param {string} root main repository checkout
 * @param {any} mission merged local mission
 * @param {any} options
 */
async function readLocalMergeEvidence(vcs, root, mission, options) {
  /** @type {{ mergeParents: string[] | null, baselineAncestor: boolean | null }} */
  const absent = { mergeParents: null, baselineAncestor: null }
  const worktree = mission?.worktree
  if (!isFullSha(mission?.mergedCommit) || !isPlainRecord(worktree) || !isFullSha(worktree.baseCommit)) return absent
  let output = null
  try {
    output = await vcs.tryGit(root, ['rev-list', '--parents', '-n', '1', mission.mergedCommit], options)
  } catch {
    output = null
  }
  if (typeof output !== 'string') return absent
  const tokens = output.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0 || tokens[0] !== mission.mergedCommit) return absent
  const mergeParents = tokens.slice(1)
  if (mergeParents.length !== 2) return { mergeParents, baselineAncestor: null }
  if (mergeParents[0] === worktree.baseCommit) return { mergeParents, baselineAncestor: true }
  let baselineAncestor = false
  try {
    baselineAncestor = (await vcs.tryGit(root, ['merge-base', '--is-ancestor', worktree.baseCommit, mergeParents[0]], options)) !== null
  } catch {
    baselineAncestor = false
  }
  return { mergeParents, baselineAncestor }
}

/**
 * Read-only probe object with the same surface `observeMissionLanding` uses,
 * backed only by the VcsPort reads so no Tower write-capable wrapper is
 * reached. The existing read-only landing observation supplies the advisory
 * evidence for non-merged live records.
 * @param {any} tower
 * @param {any} vcs
 * @param {any} options
 */
function landingProbeFor(tower, vcs, options) {
  const root = tower.root
  /** @param {string} cwd @param {string} ref */
  const revParse = async (cwd, ref) => String(await vcs.revParse(cwd, ref)).trim()
  return {
    root,
    revParse,
    /** @param {any} mission */
    branchTip: async (mission) => {
      const branch = typeof mission?.worktree?.branch === 'string' ? mission.worktree.branch : ''
      if (branch.length === 0) throw new Error('mission has no branch to resolve')
      return revParse(root, `refs/heads/${branch}`)
    },
    /** @param {string} cwd @param {string} ancestor @param {string} descendant */
    isAncestor: async (cwd, ancestor, descendant) => Boolean(await vcs.isAncestor(cwd, ancestor, descendant)),
    /** @param {string} cwd @param {string[]} args */
    tryGit: async (cwd, args) => vcs.tryGit(cwd, args, options),
  }
}

/**
 * Run the caller's read-only liveness capability for every mission in play
 * (finished survey sandboxes plus abandoned A/B/D candidates). A missing
 * capability, throw or explicit unavailable result is normalized to
 * `available:false`, never a confirmed absence.
 * @param {((tower: any, request: { missions: string[], signal?: any }) => Promise<any>) | null} observeLiveness
 * @param {any} tower
 * @param {string[]} missions
 * @param {any} signal
 */
async function readMissionLivenessObservation(observeLiveness, tower, missions, signal) {
  if (missions.length === 0 || typeof observeLiveness !== 'function') return { available: false, observation: null }
  try {
    const observed = await observeLiveness(tower, { missions, signal: signal ?? undefined })
    if (!isPlainRecord(observed) || observed.available === false) return { available: false, observation: null }
    return {
      available: true,
      observation: {
        activity: isPlainRecord(observed.activity) ? observed.activity : {},
        parentStatus: isPlainRecord(observed.parentStatus) ? observed.parentStatus : {},
        parentAuthoritative: isPlainRecord(observed.parentAuthoritative) ? observed.parentAuthoritative : {},
      },
    }
  } catch {
    return { available: false, observation: null }
  }
}

/**
 * #409: apply the existing liveness rules to one mission and normalize the
 * verdict to the pure C fact. `gone` authorizes the next safety checks; `live`
 * and `quiet` (including a still-usable/disposable attempt) keep as a live
 * owner; `unknown` or an unavailable catalog keep as liveness-unavailable.
 * @param {any} state
 * @param {string} missionId
 * @param {{ available: boolean, observation: any }} observed
 * @param {{ now?: () => number, quietAfterMs?: number }} [options]
 * @returns {{ state: 'gone' | 'live' | 'unavailable', verdict?: string, reason?: string }}
 */
export function normalizeSandboxLiveness(state, missionId, observed, options = {}) {
  const quietAfterMs = Number(options?.quietAfterMs) || 0
  const now = typeof options?.now === 'function' ? Number(options.now()) : Date.now()
  const observation = observed?.available === true && isPlainRecord(observed.observation)
    ? observed.observation
    : { activity: {}, parentStatus: {}, parentAuthoritative: {} }
  try {
    const live = livenessKeepEvidence(state, missionId, observation, { now, quietAfterMs })
    if (!live) return { state: 'gone' }
    if (observed?.available !== true) return { state: 'unavailable', verdict: 'unknown', reason: 'liveness-catalog-unavailable' }
    const verdict = live.liveness?.verdict
    if (verdict === LIVENESS_VERDICT.gone) return { state: 'gone', verdict, reason: live.liveness?.reason }
    // A live or quiet reading is authorized by an authoritative catalog
    // reading; an unreadable/legacy catalog never degrades into "live" or
    // "gone" even when the row itself was written recently or has an attempt.
    if (
      (verdict === LIVENESS_VERDICT.live || verdict === LIVENESS_VERDICT.quiet) &&
      live.liveness?.catalog === LIVENESS_CATALOG.present
    ) {
      return { state: 'live', verdict, reason: live.liveness?.reason }
    }
    return { state: 'unavailable', verdict: verdict ?? 'unknown', reason: live.liveness?.reason }
  } catch {
    return { state: 'unavailable', verdict: 'unknown', reason: 'liveness-unavailable' }
  }
}

/**
 * #412: liveness normalization for abandoned A/B/D rows. It reuses the same
 * existing `deriveLiveness` rules through `livenessKeepEvidence` but keeps the
 * verdict vocabulary explicit: an authoritative catalog reporting `live`,
 * `quiet` or `unknown` keeps as `live` (live-owner); a missing/unreadable/
 * non-authoritative catalog keeps as `unavailable` (liveness-unavailable);
 * only a proven `gone` authorizes. With no non-terminal roster row the rules
 * return null and the normalized state is `gone` (no obstacle).
 * @param {any} state
 * @param {string} missionId
 * @param {{ available: boolean, observation: any }} observed
 * @param {{ now?: () => number, quietAfterMs?: number }} [options]
 * @returns {{ state: 'gone' | 'live' | 'unavailable', verdict?: string, reason?: string }}
 */
export function normalizeAbandonedLiveness(state, missionId, observed, options = {}) {
  const quietAfterMs = Number(options?.quietAfterMs) || 0
  const now = typeof options?.now === 'function' ? Number(options.now()) : Date.now()
  const observation = observed?.available === true && isPlainRecord(observed.observation)
    ? observed.observation
    : { activity: {}, parentStatus: {}, parentAuthoritative: {} }
  try {
    const keep = livenessKeepEvidence(state, missionId, observation, { now, quietAfterMs })
    if (!keep) return { state: 'gone' }
    if (observed?.available !== true) return { state: 'unavailable', verdict: 'unknown', reason: 'liveness-catalog-unavailable' }
    const verdict = keep.liveness?.verdict
    if (verdict === LIVENESS_VERDICT.gone) return { state: 'gone', verdict, reason: keep.liveness?.reason }
    const catalog = keep.liveness?.catalog
    if (
      (catalog === LIVENESS_CATALOG.present || catalog === LIVENESS_CATALOG.absent) &&
      (verdict === LIVENESS_VERDICT.live || verdict === LIVENESS_VERDICT.quiet || verdict === LIVENESS_VERDICT.unknown)
    ) {
      return { state: 'live', verdict, reason: keep.liveness?.reason }
    }
    return { state: 'unavailable', verdict: verdict ?? 'unknown', reason: keep.liveness?.reason }
  } catch {
    return { state: 'unavailable', verdict: 'unknown', reason: 'liveness-unavailable' }
  }
}

/**
 * Gather fresh read-only facts for the pure #407/#412 plan and delegate every
 * decision to `buildCleanupPlan`. No lock, timer, state/activity/Git/filesystem
 * write, or teardown helper is called. Partial probe failures only affect their
 * own candidate; they never blank inventory or other decisions.
 *
 * The evidence is returned alongside the plan: `canonicalRoot`, `root`,
 * `reservedKeys`, `registered`, the per-mission worktree `observations`, the
 * `sandboxes` and the per-roster-entry review-checkout `reviewCheckouts`, so an
 * authorized executor can later verify record ownership without re-deriving any
 * planning heuristic from scratch. Inspect callers keep using
 * `collectCleanupPlan`, which returns only the pure plan.
 * @param {{ tower: any, state: any, settings: any, root: string, signal: any, options: any, vcs: any, registeredInput: any, observeLiveness?: any, now?: () => number }} facts
 */
export async function gatherCleanupPlan(facts) {
  const { tower, state, settings, root, signal, options, vcs, registeredInput } = facts
  const observeLiveness = typeof facts.observeLiveness === 'function' ? facts.observeLiveness : null
  const now = typeof facts.now === 'function' ? facts.now : () => Date.now()
  const cancelledPlan = () => ({
    plan: buildCleanupPlan({
      state,
      settings,
      root,
      canonicalRoot: null,
      reservedKeys: [],
      observations: { cancelled: true },
    }),
    canonicalRoot: null,
    root,
    reservedKeys: [],
    registered: { available: false, reason: CLEANUP_PLAN_REASONS.cancelled, entries: [] },
    observations: {},
    sandboxes: {},
    reviewCheckouts: {},
    leftovers: { available: false, reason: CLEANUP_PLAN_REASONS.cancelled, entries: [], registeredTargets: [] },
    cancelled: true,
  })
  if (aborted(signal)) return cancelledPlan()
  if (isPlainRecord(registeredInput) && registeredInput.available === false && registeredInput.reason === CLEANUP_PLAN_REASONS.cancelled) {
    return cancelledPlan()
  }
  const canonicalRoot = await canonicalWorktreeRoot(tower, root)
  if (aborted(signal)) return cancelledPlan()
  const registered = isPlainRecord(registeredInput) && registeredInput.available === true
    ? await readRegisteredFacts(registeredInput.entries, tower)
    : registeredInput
  if (aborted(signal)) return cancelledPlan()
  const reservedKeys = reservedCleanupKeys(state, root, canonicalRoot)
  const canGit = (/** @type {string} */ name) => Boolean(vcs && typeof vcs[name] === 'function')
  const landingProbe = canGit('revParse') && canGit('isAncestor') && canGit('tryGit')
    ? landingProbeFor(tower, vcs, options)
    : null
  const isSurvey = (mission) => {
    if (!isPlainRecord(mission)) return false
    try {
      return shapeFor(mission.kind).fields.sandbox === true
    } catch {
      return false
    }
  }
  const missions = Array.isArray(state?.missions) ? state.missions : []
  /** @type {Record<string, any>} */
  const observedMissions = {}
  for (const mission of missions) {
    if (aborted(signal)) return cancelledPlan()
    if (!isPlainRecord(mission) || !mission.worktree || mission.worktreeRemovedAt) continue
    const worktree = mission.worktree
    if (!isPlainRecord(worktree) || typeof worktree.path !== 'string' || worktree.path.length === 0 || !path.isAbsolute(worktree.path)) {
      continue
    }
    const missionId = typeof mission.id === 'string' ? mission.id : ''
    // #412: only non-survey abandoned build/artifact records enter the A/B
    // abandoned rules; a survey shape stays on the C-only path.
    const abandonedMission = mission.status === 'abandoned' && !isSurvey(mission)
    /** @type {Record<string, any>} */
    const observed = {}
    observed.location = await readWorktreeLocation(tower, worktree.path)
    if (aborted(signal)) return cancelledPlan()
    if (mission.status !== 'merged') {
      // Advisory only: existing read-only landing observation, never a state
      // change and never an executable decision.
      if (typeof worktree.branch === 'string' && worktree.branch.length > 0 && landingProbe) {
        try {
          const landing = await observeMissionLanding(landingProbe, /** @type {any} */ (state).base, mission)
          observed.landed = landing?.landed === true
        } catch {
          observed.landed = false
        }
        if (aborted(signal)) return cancelledPlan()
      }
      if (!abandonedMission) {
        observedMissions[missionId] = observed
        continue
      }
    }
    if (observed.location.state === 'directory' && typeof observed.location.canonicalPath === 'string') {
      const target = observed.location.canonicalPath
      if (canGit('git')) {
        observed.clean = await readWorktreeCleanliness(vcs, target, options)
        if (aborted(signal)) return cancelledPlan()
        if (mission.status === 'merged') {
          observed.head = await readWorktreeHead(vcs, target, options)
          if (aborted(signal)) return cancelledPlan()
        }
      } else {
        observed.clean = { state: 'unavailable', reason: CLEANUP_PLAN_REASONS.gitUnavailable }
        if (mission.status === 'merged') observed.head = null
      }
      // #412 abandoned A needs cleanliness but deliberately never probes HEAD
      // or merge-parent evidence: no merged-tip proof is required there.
      if (mission.status === 'merged') {
        const prClaimed = mission.landing === 'pr' ||
          (mission.pr !== undefined && mission.pr !== null) ||
          (mission.landingOrigin !== undefined && mission.landingOrigin !== null)
        if (!prClaimed && canGit('tryGit')) {
          Object.assign(observed, await readLocalMergeEvidence(vcs, tower.root, mission, options))
          if (aborted(signal)) return cancelledPlan()
        }
      }
    }
    observedMissions[missionId] = observed
  }
  if (aborted(signal)) return cancelledPlan()
  // #409 category C: terminal survey missions still recording an absolute
  // sandbox. Liveness is observed once for the missions in play; a location
  // probe per candidate then feeds the shared pure builder.
  const sandboxMissions = missions.filter(
    (mission) =>
      isSurvey(mission) &&
      !mission.sandboxRemovedAt &&
      typeof mission.sandbox === 'string' &&
      mission.sandbox.length > 0 &&
      path.isAbsolute(mission.sandbox) &&
      (mission.status === 'completed' || mission.status === 'abandoned'),
  )
  const sandboxIds = sandboxMissions.map((mission) => (typeof mission.id === 'string' ? mission.id : ''))
  // #412 abandoned A/B/D share the one read-only liveness capability with C.
  const abandonedWorktreeIds = missions
    .filter((mission) =>
      isPlainRecord(mission) && !isSurvey(mission) && mission.status === 'abandoned' &&
      mission.worktree && !mission.worktreeRemovedAt && typeof mission.id === 'string' && mission.id.length > 0)
    .map((mission) => mission.id)
  const roster = Array.isArray(state?.roster) ? state.roster : []
  const abandonedReviewIds = []
  for (const entry of roster) {
    if (!isPlainRecord(entry) || typeof entry.missionId !== 'string' || entry.missionId.length === 0) continue
    if (entry.reviewCheckout === undefined || entry.reviewCheckout === null || entry.reviewCheckout === '') continue
    if (entry.state === 'active' || entry.state === 'reserved') continue
    const owner = missions.find((mission) => isPlainRecord(mission) && mission.id === entry.missionId)
    if (owner && owner.status === 'abandoned' && !abandonedReviewIds.includes(entry.missionId)) abandonedReviewIds.push(entry.missionId)
  }
  const livenessMissionIds = [...new Set([...sandboxIds, ...abandonedWorktreeIds, ...abandonedReviewIds])]
  const livenessObservation = await readMissionLivenessObservation(observeLiveness, tower, livenessMissionIds, signal)
  if (aborted(signal)) return cancelledPlan()
  const quietAfterMs = Number(tower.config?.spawn?.staleMs) || 0
  for (const missionId of abandonedWorktreeIds) {
    if (observedMissions[missionId]) {
      observedMissions[missionId].liveness = normalizeAbandonedLiveness(state, missionId, livenessObservation, { now, quietAfterMs })
    }
  }
  const abandonedLiveness = (missionId) => normalizeAbandonedLiveness(state, missionId, livenessObservation, { now, quietAfterMs })
  /** @type {Record<string, any>} */
  const observedSandboxes = {}
  for (const mission of sandboxMissions) {
    if (aborted(signal)) return cancelledPlan()
    const missionId = typeof mission.id === 'string' ? mission.id : ''
    /** @type {Record<string, any>} */
    const observed = {}
    observed.location = await readWorktreeLocation(tower, /** @type {string} */ (mission.sandbox))
    if (aborted(signal)) return cancelledPlan()
    observed.liveness = normalizeSandboxLiveness(state, missionId, livenessObservation, { now, quietAfterMs })
    observedSandboxes[missionId] = observed
  }
  if (aborted(signal)) return cancelledPlan()
  // #410 category D: each roster entry still recording a review checkout gets
  // a fresh read-only location observation. Dirty/detached/HEAD facts are never
  // gathered because D never requires them. Key follows the plan's resolver:
  // the unique roster name, or the roster index for a malformed/missing name.
  const observedReviewCheckouts = /** @type {Record<string, any>} */ ({})
  for (let index = 0; index < roster.length; index += 1) {
    if (aborted(signal)) return cancelledPlan()
    const entry = roster[index]
    if (!isPlainRecord(entry)) continue
    if (entry.reviewCheckout === undefined || entry.reviewCheckout === null || entry.reviewCheckout === '') continue
    const key = typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : String(index)
    /** @type {Record<string, any>} */
    const observed = {}
    if (typeof entry.reviewCheckout === 'string' && entry.reviewCheckout.length > 0 && path.isAbsolute(entry.reviewCheckout)) {
      observed.location = await readWorktreeLocation(tower, entry.reviewCheckout)
      if (aborted(signal)) return cancelledPlan()
    }
    if (abandonedReviewIds.includes(entry.missionId)) observed.liveness = abandonedLiveness(entry.missionId)
    observedReviewCheckouts[key] = observed
  }
  if (aborted(signal)) return cancelledPlan()
  // #411 category F: read-only scan of direct child directories of the
  // effective root. Only lstat-real directories become candidates; links are
  // never followed for removal and no filesystem entry is changed here.
  const observedLeftovers = await observeLeftoverRoot({ tower, state, root, canonicalRoot, signal })
  if (aborted(signal) || observedLeftovers.reason === CLEANUP_PLAN_REASONS.cancelled) return cancelledPlan()
  const plan = buildCleanupPlan({
    state,
    settings,
    root,
    canonicalRoot,
    reservedKeys,
    observations: { registered, missions: observedMissions, sandboxes: observedSandboxes, reviewCheckouts: observedReviewCheckouts, leftovers: observedLeftovers },
  })
  return {
    plan,
    canonicalRoot,
    root,
    reservedKeys,
    registered,
    observations: observedMissions,
    sandboxes: observedSandboxes,
    reviewCheckouts: observedReviewCheckouts,
    leftovers: observedLeftovers,
    cancelled: false,
  }
}

/**
 * Gather fresh read-only facts and return only the pure #407/#409/#410 plan.
 * @param {{ tower: any, state: any, settings: any, root: string, signal: any, options: any, vcs: any, registeredInput: any, observeLiveness?: any, now?: () => number }} facts
 */
export async function collectCleanupPlan(facts) {
  return (await gatherCleanupPlan(facts)).plan
}
