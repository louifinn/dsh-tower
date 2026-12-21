// Shared PR-landing app helpers (#266, ADR 0020): up-front prerequisites,
// remote identity, bounded read retry, classified blockers, intent writes.
//
// No provider SDK or network client lives here: every provider call goes
// through tower.deps.forge (the Tower-owned adapter or an injected fake). Git
// reads use tower.tryGit; state writes are short lock transactions.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { validateState } from '../domain/state.js'
import { shapeFor } from '../domain/shapes/index.js'
import { reviewModeOf } from '../domain/integration/review.js'
import { appendAutomaticEventInState } from '../domain/automatic-events.js'
import {
  ForgeError,
  forgeBlocker,
  forgeConfigOf,
  isValidForgeRepo,
  missionLandingMode,
  parseForgeRemoteUrl,
  toForgeError,
} from '../domain/forge/model.js'
import { buildForgeIntent } from '../domain/forge/state.js'

const REQUIRED_PORT_METHODS = Object.freeze(['capabilities', 'findByHead', 'readiness', 'createChangeRequest', 'merge'])
const READ_ATTEMPTS = 3
const READ_DELAY_MS = 20

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * A prerequisite refusal uses the stable `forge-unavailable` blocker code with
 * an actionable remedy. It is never a silent fallback to branch mode.
 * @param {string} detail
 * @param {string} remedy
 */
export function prerequisiteBlocker(detail, remedy) {
  return { code: 'forge-unavailable', detail: `${detail}; remedy: ${remedy}`, remedy }
}

/**
 * Probe PR-mode prerequisites that need no network mutation: configured
 * provider/remote, a mounted adapter port, local auth capability probe, and the
 * Tower review gate availability (review.mode off / reviewPolicy none cannot
 * satisfy PR mode for build missions). Artifacts keep their human acceptance
 * gate. Returns `{ ok:true, cfg, provider, capabilities }` or `{ ok:false, blocker }`.
 * @param {any} tower
 * @param {any} missionLike
 * @returns {Promise<any>}
 */
export async function prPreflight(tower, missionLike) {
  let cfg
  try {
    cfg = forgeConfigOf(tower.config)
  } catch (error) {
    return { ok: false, blocker: prerequisiteBlocker(String(error?.message ?? error), 'fix forge/landing config; tokens belong in the DSH credential seam, never config') }
  }
  if (missionLike?.landing !== 'pr') {
    return { ok: false, blocker: prerequisiteBlocker('mission is not in PR landing mode', 'plan or update the mission with landing:"pr" while it is not in progress') }
  }
  if (cfg.provider === 'none') {
    return { ok: false, blocker: prerequisiteBlocker('PR landing requires forge.provider, but it is "none" (branch-only)', 'configure forge.provider:"github", forge.remote and a credential through the DSH credential seam (or gh auth login), or explicitly choose landing:"branch"') }
  }
  const shape = shapeFor(missionLike.kind)
  if (!shape.fields.worktree) {
    return { ok: false, blocker: prerequisiteBlocker(`a ${shape.kind} mission reads a commit and has no branch or PR to land`, 'keep surveys on the default read-only path') }
  }
  if (!shape.fields.acceptance) {
    if (missionLike.reviewPolicy === 'none') {
      return { ok: false, blocker: prerequisiteBlocker('PR landing requires the Tower review gate; reviewPolicy "none" is not allowed in PR mode', 'plan the mission with reviewPolicy:"required-clean", or explicitly choose landing:"branch"') }
    }
    if (reviewModeOf(tower.config) === 'off') {
      return { ok: false, blocker: prerequisiteBlocker('PR landing requires the Tower review gate, but review.mode is off', 'set review.mode to optional or required (PR mode enforces a clean review bound to the PR head), or explicitly choose landing:"branch"') }
    }
  }
  const provider = tower?.deps?.forge
  if (!provider || typeof provider !== 'object' || REQUIRED_PORT_METHODS.some((name) => typeof provider[name] !== 'function')) {
    return { ok: false, blocker: prerequisiteBlocker(`no forge adapter is mounted for provider "${cfg.provider}"`, 'run through the Tower Host plugin (it composes the GitHub adapter from ctx.get("credentials")), or inject a fake forge port in tests') }
  }
  let capabilities
  try {
    capabilities = await provider.capabilities()
  } catch (error) {
    return { ok: false, blocker: forgeBlocker(error) }
  }
  if (!capabilities || typeof capabilities !== 'object' || capabilities.ok !== true) {
    return { ok: false, blocker: capabilities && typeof capabilities === 'object' && capabilities.class ? forgeBlocker(capabilities) : prerequisiteBlocker('the forge adapter capability probe failed', 'inspect the adapter/credential configuration and retry') }
  }
  return { ok: true, cfg, provider, capabilities }
}

/** @param {any} blocker */
export function refusePrUpfront(blocker) {
  throw new TowerToolError('forge-unavailable', String(blocker?.detail ?? 'PR landing is unavailable'), {
    details: {
      ...(blocker?.class ? { class: blocker.class } : {}),
      ...(blocker?.code ? { code: blocker.code } : {}),
      ...(blocker?.remedy ? { remedy: blocker.remedy } : {}),
      ...(blocker?.details ?? {}),
    },
  })
}

/**
 * Resolve the configured remote's raw URL to a GitHub owner/repo identity.
 * The raw URL is parsed and discarded: it may contain credentials, so it is
 * never echoed in errors, state or activity.
 * @param {any} tower
 * @param {{ remote: string, provider: string }} cfg
 * @returns {Promise<any>}
 */
export async function resolveRemoteRepository(tower, cfg) {
  const key = `remote.${cfg.remote}.url`
  let raw = null
  try {
    raw = await tower.tryGit(tower.root, ['config', '--get', key])
  } catch {
    raw = null
  }
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return { ok: false, blocker: prerequisiteBlocker(`git remote "${cfg.remote}" is not configured`, `add a GitHub remote named ${cfg.remote} (git remote add ${cfg.remote} https://github.com/<owner>/<repo>.git) or set forge.remote`) }
  }
  const parsed = parseForgeRemoteUrl(raw.trim())
  if (!parsed) {
    return { ok: false, blocker: prerequisiteBlocker(`git remote "${cfg.remote}" is not a credential-free GitHub repository URL supported by the ${cfg.provider} adapter`, `point ${cfg.remote} at https://github.com/<owner>/<repo>.git (or git@github.com:<owner>/<repo>.git); remote URLs carrying userinfo are refused`) }
  }
  if (parsed.provider !== cfg.provider) {
    return { ok: false, blocker: prerequisiteBlocker(`git remote "${cfg.remote}" belongs to provider ${parsed.provider}, not configured provider ${cfg.provider}`, 'set forge.provider to the matching provider or point the remote at GitHub') }
  }
  if (!isValidForgeRepo(parsed.slug)) {
    return { ok: false, blocker: prerequisiteBlocker('the remote repository identity is invalid', 'set the remote to https://github.com/<owner>/<repo>.git') }
  }
  return { ok: true, repo: parsed.slug, owner: parsed.owner }
}

/**
 * Retry an idempotent READ (findByHead/readiness) only on transient
 * unreachable classes. Mutations (create/merge/push) never pass through this
 * helper: a transient failure there leaves the recorded intent for explicit
 * reconciliation before any resubmission.
 * @template T
 * @param {() => Promise<T>} operation
 * @param {{ attempts?: number, baseDelayMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function forgeReadRetry(operation, options = {}) {
  const requested = options.attempts
  const attempts = typeof requested === 'number' && Number.isInteger(requested) && requested > 0 ? requested : READ_ATTEMPTS
  const base = Number.isFinite(options.baseDelayMs) ? Math.max(0, Number(options.baseDelayMs)) : READ_DELAY_MS
  let last
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      const failure = toForgeError(error)
      last = failure
      if (!(failure.retryable === true && failure.failureClass === 'unreachable') || attempt === attempts - 1) throw failure
      if (base > 0) await delay(base * 2 ** attempt)
    }
  }
  throw last
}

/** @param {string} missionId @param {unknown} error @param {{ details?: Record<string, any> }} [extra] */
export function forgeFailureResult(missionId, error, extra = {}) {
  return { ok: false, missionId, blockers: [forgeBlocker(error, extra)] }
}

/**
 * Append one explicit automatic event into the caller's state draft before the
 * write. Returns the created/existing row or null when the route is absent.
 * @param {Record<string, any>} state
 * @param {Record<string, any> | null} draft
 * @param {number} now
 */
export function appendForgeAutomaticEvent(state, draft, now) {
  if (!draft) return null
  try {
    return appendAutomaticEventInState(state, draft, now).event
  } catch {
    return null
  }
}

/** Best-effort activity append after a committed state write. @param {any} tower @param {Record<string, any>} entry */
export async function appendForgeActivity(tower, entry) {
  try {
    await tower.appendActivity(entry)
  } catch {
    // Activity is diagnostic; the durable state row remains authoritative.
  }
}

/**
 * Record the single write-ahead intent under a short state lock. No provider
 * or Git side effect happens before this returns. CAS on expectedRevision.
 * @param {any} tower
 * @param {{ expectedRevision: number, op: 'open'|'merge', missionId: string, provider: string, repo: string, remote: string, headRef: string, baseRef: string, localTip: string, expectedHeadSha?: string | null, method?: string | null, prNumber?: number | null }} input
 */
export async function recordForgeIntent(tower, input) {
  const now = Date.now()
  return tower.withStateLock(async (_paths, held) => {
    const state = await tower.load()
    if (state.revision !== input.expectedRevision) return { retry: true }
    const mission = state.missions.find((entry) => entry.id === input.missionId)
    if (!mission) return { blocker: { code: 'mission-missing', detail: `unknown mission "${input.missionId}"` } }
    if (state.forgeIntent) {
      return { blocker: { code: 'forge-intent-pending', detail: `forge intent ${state.forgeIntent.id} (${state.forgeIntent.op} for ${state.forgeIntent.missionId}) is already recorded; reconcile it before starting another forge mutation`, remedy: 'run landing.sync or retry the pending operation; nothing was started twice' } }
    }
    const seq = (Number.isInteger(state.forgeSeq) ? state.forgeSeq : 0) + 1
    const intent = buildForgeIntent({ ...input, seq, now })
    state.forgeSeq = seq
    state.forgeIntent = intent
    state.revision += 1
    state.updatedAt = now
    validateState(state, tower.paths.state)
    await tower.writeState(state, held)
    return { intent, revision: state.revision }
  })
}

/**
 * Small helper to build a synthetic error for a malformed provider response.
 * @param {string} message
 */
export function malformed(message) {
  return new ForgeError('unreachable', message, { retryable: false })
}

/** @param {any} mission */
export function isPrMission(mission) {
  return missionLandingMode(mission) === 'pr'
}

/**
 * Validate a persisted PR identity against the current landing configuration.
 * Never silently retargets a different repository/base/branch.
 * @param {any} state @param {any} mission @param {any} cfg @param {{repo: string}} remote
 * @returns {string | null}
 */
export function identityConfigProblem(state, mission, cfg, remote) {
  const pr = mission.pr
  if (!pr) return null
  if (pr.provider !== cfg.provider) return `recorded PR #${pr.number} belongs to provider ${pr.provider}, but forge.provider is ${cfg.provider}`
  if (pr.repo !== remote.repo) return `recorded PR #${pr.number} belongs to ${pr.repo}, but remote ${cfg.remote} resolves to ${remote.repo}`
  if (pr.baseRef !== state.base) return `recorded PR #${pr.number} targets base ${pr.baseRef}, but the recorded base is ${state.base}`
  const branch = mission.worktree?.branch
  if (pr.headRef && pr.headRef !== branch) return `recorded PR #${pr.number} tracks head ${pr.headRef}, but mission ${mission.id} uses branch ${branch}`
  return null
}
