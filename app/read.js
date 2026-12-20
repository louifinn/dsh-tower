// Read-only dashboard/detail use cases.
import { TowerToolError } from '../domain/errors.js'
import { isReviewerRole } from '../domain/roles.js'
import { assertActionSupported } from '../domain/shapes/index.js'
import { diffView, missionDetailView, parseNumstat, reviewSummary, statusView } from '../domain/read/views.js'
import { INSPECT_REVIEW_PROJECTIONS } from '../domain/contracts/tool-inputs/inspect.js'
import { latestReviewForMission, missionsToEnrich } from '../domain/read/enrichedMissions.js'
import { archiveView, archivedSummary } from './archive.js'
import { enrichedMissions as enrichMissions } from './enrichedMissions.js'
import { resolveBaseTip } from './landing.js'
import { resolveLegacySurveyRead } from './sharedCheckout.js'
import { branchRefName, readRefCommit } from './refFacts.js'
import { captureAutomaticSnapshot } from './auto-events.js'

function fail(message, code = 'invalid-argument') {
  throw new TowerToolError(code, message)
}

/**
 * #250: resolve the review projection of a mission detail. `full` is the
 * historical shape and stays the default for direct missionDetail callers; the
 * tower_inspect status view passes its own `verdicts` default explicitly.
 * @param {unknown} [value]
 * @returns {'none' | 'verdicts' | 'full'}
 */
export function reviewProjection(value = 'full') {
  if (INSPECT_REVIEW_PROJECTIONS.includes(/** @type {any} */ (value))) {
    return /** @type {'none' | 'verdicts' | 'full'} */ (value)
  }
  throw new TowerToolError('invalid-argument', `reviews must be one of ${INSPECT_REVIEW_PROJECTIONS.join(', ')}`)
}

/**
 * #250: project the review bodies of one mission detail. `full` returns the
 * exact previous array; `verdicts` keeps only the small verdict header of each
 * review row (the same bounded shape tower_wait's verdict receipt names) and
 * `none` keeps no review entries at all. Both bounded modes carry reviewCount,
 * the number of linked review rows loaded into the detail window (the newest
 * up to ten), not necessarily every round ever recorded; it lets a caller still
 * see how many reviews the reply covers. `full` is untouched (no reviewCount)
 * so the old reply is preserved byte-for-byte modulo key order.
 * @param {any} detail
 * @param {'none' | 'verdicts' | 'full'} mode
 * @returns {any}
 */
function projectReviewDetail(detail, mode) {
  if (!detail || typeof detail !== 'object' || mode === 'full') return detail
  const reviews = Array.isArray(detail.reviews) ? detail.reviews : []
  return {
    ...detail,
    reviews: mode === 'none' ? [] : reviews.map((review) => reviewSummary(review)),
    reviewCount: reviews.length,
  }
}

// #240: one state load per read-only tool call. Every view in a tower_inspect
// status call (the dashboard state, the ownership snapshot, the roster, the
// mission page) runs on the same Tower instance, so the instance reuses the
// parse it already has. The memo is grounded on the state file's stat signature,
// never on time: a writer (another Tower instance, the watchdog, the next
// tower_wait poll) changes mtime/size and the next load reads again. The
// instance's own writeState drops the memo eagerly, and a load that migrated the
// document in memory is never cached because the migrated result is not what the
// file says. Mutation paths do not share a document at all: a two-phase write
// keeps the revision it prepared against and would be defeated by a snapshot a
// concurrent step on the same instance had already changed in place, so only the
// host's read-only marker (`stateMemo`) enables the memo.
const SIGNATURE_SEPARATOR = ':'

/** @param {any} tower @param {string} file */
async function stateSignature(tower, file) {
  try {
    const stat = await tower.deps.store.stat(file)
    const size = stat && stat.size !== undefined ? String(stat.size) : ''
    return `${stat ? stat.mtimeMs : 'absent'}${SIGNATURE_SEPARATOR}${size}`
  } catch {
    // A store without a stat answer simply gets no cache: correctness first.
    return null
  }
}

/**
 * Read the state document, migrating an older schema in memory and (while the
 * caller holds the state lock) persisting that migration with one revision
 * bump and a `state.migrated` activity entry (#72).
 * `persist` bypasses the memo: a caller that asked to write the migration must
 * go through the loader, not a parse another caller already made. A mutation
 * path (no read-only marker) always goes through the loader too, so it keeps the
 * pre-#240 behaviour of a fresh document per load.
 * @param {any} tower
 * @param {{ persist?: boolean }} [options]
 */
export async function loadState(tower, options = {}) {
  const file = tower.paths.state
  const memo = tower.stateMemo === true
  const cacheable = memo && options.persist !== true
  // #349: a cache hit is decided from the stat signature alone. The previous
  // order paid `exists` (an access syscall) plus the signature stat on every
  // view load; on the injected-slow-disk fixture each wrapped StorePort call
  // is an explicit delay. A missing/unreadable file makes the signature miss,
  // after which the existing exists/loader error path runs unchanged.
  const before = cacheable ? await stateSignature(tower, file) : null
  const cached = memo ? tower.stateCache : null
  if (!memo) tower.stateCache = null
  if (before !== null && cached && cached.file === file && cached.signature === before) {
    tower.stateLoad = { ...cached.version, migration: cached.migration }
    tower.loadedSnapshot = captureAutomaticSnapshot(cached.state)
    return cached.state
  }
  // Any miss drops the previous snapshot before reading: an error path can
  // never leave an older document cached for the next call. The loader's own
  // ENOENT is the missing-state signal; no separate `exists` round trip is
  // paid on every load (a wrapped StorePort call on the injected-slow-disk
  // fixture). A missing document keeps the exact not-initialized error.
  tower.stateCache = null
  let loaded
  try {
    loaded = await tower.deps.state.loadStateFile({
      store: tower.deps.store,
      paths: tower.paths,
      now: tower.deps.clock?.now ? tower.deps.clock.now() : Date.now(),
      persist: options.persist,
      // #349: only a declared read-only, non-persisting load may reuse the
      // validated cross-call snapshot in adapters/stateFile.js. Mutation loads
      // and persist:true always go through a fresh parse + validation.
      readOnly: cacheable,
      // The adapter owns rotation, but this repository's policy comes from the
      // resolved config. Passed as data: the app layer imports no adapter.
      activity: tower.config.activity,
      // A legacy survey planned but never provisioned recorded no base; the
      // loader resolves it once, from this checkout, before the pure migration.
      resolveLegacySurvey: (rawState) => resolveLegacySurveyRead(tower, rawState),
    })
  } catch (error) {
    if (error?.code === 'ENOENT') fail(`tower is not initialized for ${tower.root} — run tower_init first`, 'not-initialized')
    throw error
  }
  tower.stateLoad = { ...loaded.version, migration: loaded.migration }
  // ADR 0025: remember the persisted pre-mutation baseline so the single write
  // gateway can emit automatic events for key mission transitions, new review
  // verdicts and uncovered agent inactive/died transitions in the same write.
  tower.loadedSnapshot = captureAutomaticSnapshot(loaded.state)
  // Re-stat after the read: if the file moved under us the signature is not
  // stable and nothing is memoised. Two stats still cost far less than a parse.
  const after = cacheable && loaded.migration === null ? await stateSignature(tower, file) : null
  tower.stateCache = before !== null && after === before
    ? {
        file,
        signature: before,
        state: loaded.state,
        version: loaded.version,
        migration: loaded.migration,
      }
    : null
  return loaded.state
}

// #240: the dashboard asks for one branch tip per reviewed mission. One
// `for-each-ref` process answers every tip (it tolerates missing refs by simply
// omitting them), and `branchTip` consults the prefetched map only while the
// enrichment that built it runs, so no other read path can observe a
// snapshotted tip.
const BRANCH_TIP_FORMAT = '%(objectname) %(refname)'

/** @param {any} tower @param {string} branch @param {{ signal?: any, timeoutMs?: number }} [options] */
export async function resolveBranchTip(tower, branch, options = {}) {
  const prefetched = tower.branchTipPrefetch
  const known = prefetched instanceof Map ? prefetched.get(branch) : undefined
  if (typeof known === 'string' && known.length > 0) return known
  // #349: `Tower.revParse` reads direct branch refs from the shared git dir
  // without a process and falls back to Git. Keeping the call through the
  // public method preserves interception hooks and detached/unusual layouts.
  return tower.revParse(tower.root, `refs/heads/${branch}`, options)
}

/**
 * @param {any} tower
 * @param {any} state
 * @param {string[] | null | undefined} onlyIds
 */
async function prefetchBranchTips(tower, state, onlyIds) {
  const branches = []
  for (const mission of missionsToEnrich(state.missions, onlyIds)) {
    const branch = mission?.worktree?.branch
    if (typeof branch !== 'string' || branch.length === 0) continue
    if (!latestReviewForMission(state, mission)) continue
    branches.push(branch)
  }
  const unique = [...new Set(branches)]
  if (unique.length === 0) return new Map()
  // #349: read ordinary loose/packed branch refs straight from disk; only a
  // branch the filesystem cannot prove pays the batched `for-each-ref` probe.
  // Folded note N372.4: this prefetch intentionally calls `readRefCommit`
  // directly instead of looping through `tower.revParse`. Tower.revParse's own
  // direct path is this same reader, while its fallback would spawn one
  // `git rev-parse` per unresolved branch and lose the single batched
  // `for-each-ref` process below; tests that intercept `revParse` still see
  // every public call (`resolveBranchTip`, reviewerBinding, landing base).
  const tips = new Map()
  for (const branch of unique) {
    const ref = branchRefName(branch)
    if (ref === null) continue
    const commit = await readRefCommit(tower, ref)
    if (commit !== null) tips.set(branch, commit)
  }
  const unresolved = unique.filter((branch) => !tips.has(branch))
  if (unresolved.length === 0) return tips
  const refs = unresolved.map((branch) => `refs/heads/${branch}`)
  let output
  try {
    output = await tower.git(tower.root, ['for-each-ref', `--format=${BRANCH_TIP_FORMAT}`, ...refs])
  } catch {
    // A failed batch falls back to one rev-parse per mission — the pre-#240
    // path — so the same errors and results reach the caller. Refs already
    // proven from disk stay valid answers.
    return tips
  }
  const byRef = new Map(unresolved.map((branch) => [`refs/heads/${branch}`, branch]))
  for (const line of String(output ?? '').split('\n')) {
    const [objectname, refname] = line.trim().split(/\s+/)
    const branch = byRef.get(refname)
    if (branch && objectname) tips.set(branch, objectname)
  }
  return tips
}

/**
 * Enrich the requested missions, prefetching the branch tips they need in one
 * Git process instead of one per mission (#240). The prefetch is only a cache:
 * a missing ref still falls through to `branchTip`'s own rev-parse, so every
 * error and `tipMoved` result is unchanged.
 * @param {any} tower
 * @param {any} state
 * @param {string[] | null | undefined} onlyIds
 */
export async function enrichedMissionsFor(tower, state, onlyIds) {
  const tips = await prefetchBranchTips(tower, state, onlyIds)
  const previous = tower.branchTipPrefetch
  tower.branchTipPrefetch = tips
  try {
    return await enrichMissions(tower, state, onlyIds)
  } finally {
    tower.branchTipPrefetch = previous
  }
}

/**
 * #149 W3: a reviewer diffs the commit recorded on its roster row — the same
 * commit its verdict is stamped with — never the worker's live worktree HEAD.
 * The checkout is only trusted while its HEAD still equals that commit.
 * @returns {Promise<{ commit: string, cwd: string } | null>}
 */
async function reviewerBinding(tower, state, mission, actor, options = {}) {
  if (!actor || !isReviewerRole(actor.role) || !actor.agentId) return null
  const row = (state.roster ?? []).find((entry) => entry.agentId === actor.agentId)
  if (!row || typeof row.reviewCommit !== 'string' || row.reviewCommit.length === 0) {
    fail(
      `reviewer ${row?.name ?? actor.name} has no recorded review commit; spawn reviewers through tower_spawn so a verdict is bound to a commit`,
    )
  }
  if (typeof row.reviewCheckout === 'string' && row.reviewCheckout.length > 0) {
    const head = await tower.revParse(row.reviewCheckout, 'HEAD', options).catch(() => null)
    if (head !== row.reviewCommit) {
      const where = head ? head.slice(0, 12) : 'a missing checkout'
      fail(
        `reviewer ${row.name}'s checkout is at ${where} instead of the recorded review commit ${row.reviewCommit.slice(0, 12)}; spawn a fresh reviewer`,
      )
    }
    return { commit: row.reviewCommit, cwd: row.reviewCheckout }
  }
  return { commit: row.reviewCommit, cwd: mission.worktree.path }
}

/**
 * Full detail for one mission. A mission that was archived is reconstructed
 * from its year file, including the reviews, findings and activity that left
 * state.json with it. An unreadable archive is a diagnostic, never a throw:
 * `tower_status` must keep rendering the hot state.
 */
export async function missionDetail(tower, missionId, options = {}) {
  const reviews = reviewProjection(options.reviews)
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === missionId)
  const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 200)
  if (mission) return projectReviewDetail(missionDetailView({ state, mission, activity }), reviews)

  const archived = await tower.archivedMission(missionId)
  if (archived.ok && archived.entry) {
    const entry = archived.entry
    const hotFindings = (state.findings ?? []).filter((finding) => finding.missionId === missionId)
    const byId = new Map()
    for (const finding of [...(entry.findings ?? []), ...hotFindings]) {
      if (finding && typeof finding.id === 'string') byId.set(finding.id, finding)
    }
    return projectReviewDetail(
      {
        ...missionDetailView({
          state: /** @type {any} */ ({ reviews: entry.reviews ?? [], findings: [...byId.values()] }),
          mission: /** @type {any} */ (entry.mission),
          activity,
        }),
        archived: true,
        archivedAt: entry.archivedAt,
        archivedYear: entry.archivedYear,
        branch: entry.branch ?? null,
      },
      reviews,
    )
  }
  if (archived.unreadable) {
    return projectReviewDetail(
      {
        archived: true,
        archivedAt: null,
        branch: null,
        mission: null,
        reviews: [],
        findings: [],
        activity: [],
        error: archived.error ?? `tower archive is unreadable; mission ${missionId} cannot be loaded`,
      },
      reviews,
    )
  }
  return fail(`unknown mission "${missionId}"`, 'mission-not-found')
}

/**
 * #250/R342: the single-mission status path behind tower_inspect's missionId
 * branch. It returns the same status envelope as status({ missionIds: [id] })
 * — counts, activity tail, git lock, HEAD view, the top-level numeric
 * `archivedMissions`/`archive` view from the compact archive index, and the
 * enriched row for the requested mission — while enriching only that one
 * mission and never calling the whole-index status() path or building,
 * modifying or writing the archive index. The compact archive index is read
 * once for every missionId call: a hot (active) mission is deduped exactly like
 * status()'s activeIds filter, so its `missions` array holds only the requested
 * enriched row and no archived summary rows; a non-hot/archived mission gets
 * its `archivedSummary(entry)` row when the index is readable. An unreadable
 * archive yields `archivedMissions: null` and `archive.unreadable: true` with
 * the same diagnostic as status().
 */
export async function missionStatus(tower, missionId) {
  const state = await tower.load()
  const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 12)
  const gitLock = tower.deps.store.gitLockView(await tower.deps.store.readGitLock(tower.paths))
  // The compact archive/index.json summary is one small read, exactly what
  // status() already does for the historical envelope; it is never rebuilt or
  // modified here. Unrelated mission rows are not enriched.
  const index = await tower.archiveIndex()
  const missions = await tower.enrichedMissions(state, [missionId])
  const { head, headDetached } = await tower.currentHeadView()
  const hot = state.missions.some((mission) => mission.id === missionId)
  if (!hot && index.ok) {
    const entry = index.missions.find((candidate) => candidate.id === missionId)
    if (entry) missions.push(archivedSummary(entry))
  }
  return statusView({
    state,
    statePath: tower.paths.state,
    activity,
    unreadTower: tower.unreadFor(state, 'tower').length,
    config: tower.config,
    missions,
    archivedMissions: index.ok ? index.missions.length : null,
    archive: archiveView(index),
    gitLock,
    head,
    headDetached,
  })
}
export async function status(tower, input = {}) {
  const state = await tower.load()
  const activity = await tower.deps.store.readActivityTail(tower.paths.activity, 12)
  // The repo-scoped git mutex can be held for a whole merge; expose the
  // holder so "the tower is stuck" has a visible cause (#93).
  const gitLock = tower.deps.store.gitLockView(await tower.deps.store.readGitLock(tower.paths))
  const index = await tower.archiveIndex()
  const activeIds = new Set(state.missions.map((mission) => mission.id))
  const wanted = Array.isArray(input.missionIds) ? new Set(input.missionIds) : null
  // An explicit missionId lookup includes its archived summary; the dashboard
  // includes them only on demand. Archived summaries never carry report bodies.
  const includeArchived = input.includeArchived === true || wanted !== null
  const missions = await tower.enrichedMissions(state, input.missionIds)
  const { head, headDetached } = await tower.currentHeadView()
  if (includeArchived && index.ok) {
    for (const entry of index.missions) {
      if (activeIds.has(entry.id)) continue
      if (wanted !== null && !wanted.has(entry.id)) continue
      missions.push(archivedSummary(entry))
    }
  }
  return statusView({
    state,
    statePath: tower.paths.state,
    activity,
    unreadTower: tower.unreadFor(state, 'tower').length,
    config: tower.config,
    missions,
    archivedMissions: index.ok ? index.missions.length : null,
    archive: archiveView(index),
    gitLock,
    head,
    headDetached,
  })
}

/**
 * #349: the bounded read budget for one diff view. Normal patches on the
 * fixture matrix finish far inside it; a stalled or pathological repository
 * (a Git process that never answers, an output over the git adapter's buffer
 * cap, or a configured git timeout) returns an explicit degraded view instead
 * of hanging or throwing an opaque process error. The timer aborts the real
 * Git children through the signal every probe receives; a probe that ignores
 * the signal is still bounded by the raced deadline promise.
 */
export const DIFF_BUDGET_MS = 10_000
const DIFF_BUDGET_EXPIRED = Symbol('diff budget expired')

/**
 * @param {any} input tool arguments plus optional `budgetMs` / `budget` test seams
 * @param {AbortSignal | undefined} externalSignal
 */
function diffBudget(input, externalSignal) {
  const requested = Number(input?.budgetMs ?? input?.budget?.budgetMs)
  const budgetMs = Number.isFinite(requested) && requested > 0 ? Math.trunc(requested) : DIFF_BUDGET_MS
  const startedAt = Date.now()
  const controller = new AbortController()
  let expired = false
  /** @type {() => void} */
  let fire = () => {}
  const expiredPromise = new Promise((resolve) => {
    fire = () => resolve(DIFF_BUDGET_EXPIRED)
  })
  const expire = () => {
    if (expired) return
    expired = true
    controller.abort(new Error('tower_inspect diff budget exceeded'))
    fire()
  }
  const timer = setTimeout(expire, budgetMs)
  timer?.unref?.()
  const onExternalAbort = () => {
    if (!expired) {
      expired = true
      controller.abort(externalSignal?.reason)
      fire()
    }
  }
  if (externalSignal && typeof externalSignal.addEventListener === 'function') {
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  return {
    budgetMs,
    startedAt,
    signal: controller.signal,
    get expired() {
      return expired || Date.now() - startedAt >= budgetMs
    },
    elapsed: () => Math.max(0, Date.now() - startedAt),
    remaining: () => Math.max(1, budgetMs - (Date.now() - startedAt)),
    /** Options passed to a Git probe: the abort signal plus the remaining budget. */
    options() {
      return { signal: controller.signal, timeoutMs: Math.max(1, Math.min(60_000, this.remaining())) }
    },
    /** Race one asynchronous probe against the deadline and check it after it settles. */
    async run(work) {
      if (expired || Date.now() - startedAt >= budgetMs) {
        expire()
        throw DIFF_BUDGET_EXPIRED
      }
      const pending = Promise.resolve().then(work)
      pending.catch(() => {})
      const value = await Promise.race([pending, expiredPromise])
      if (value === DIFF_BUDGET_EXPIRED || expired || Date.now() - startedAt >= budgetMs) {
        expire()
        throw DIFF_BUDGET_EXPIRED
      }
      return value
    },
    dispose() {
      clearTimeout(timer)
      if (externalSignal && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', onExternalAbort)
      }
    },
  }
}

/**
 * @param {any} input
 * @param {any} budget
 * @param {any} progress partially resolved fields
 * @param {string} reason
 */
function degradedDiff(input, budget, progress, reason) {
  const mission = progress.mission ?? null
  return {
    missionId: mission?.id ?? String(input.missionId ?? ''),
    branch: typeof mission?.worktree?.branch === 'string' ? mission.worktree.branch : '',
    baseTip: typeof progress.baseTip === 'string' ? progress.baseTip : '',
    branchTip: typeof progress.branchTip === 'string' ? progress.branchTip : '',
    reviewedCommit: progress.reviewedCommit ?? null,
    mergeBase: typeof progress.mergeBase === 'string' ? progress.mergeBase : '',
    files: Array.isArray(progress.files) ? progress.files : [],
    commits: Array.isArray(progress.commits) ? progress.commits : [],
    truncated: true,
    patch: typeof progress.fullPatch === 'string' ? progress.fullPatch : '',
    degraded: true,
    budgetExceeded: true,
    degradedReason: reason,
    budgetMs: budget.budgetMs,
    elapsedMs: budget.elapsed(),
    hint: 'the diff budget or git output cap was reached; retry with a smaller range or inspect the branch outside Tower — this is a partial read, not a complete patch',
    ...(progress.baseSource ? { baseSource: progress.baseSource } : {}),
  }
}

export async function diff(tower, input = {}) {
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === input.missionId)
  if (!mission) fail(`unknown mission "${input.missionId}"`, 'mission-not-found')
  assertActionSupported(mission, 'diff')
  if (!mission.worktree) fail(`mission ${mission.id} has no worktree to diff`)
  const budget = diffBudget(input, input.signal)
  /** @type {Record<string, any>} */
  const progress = { mission }
  try {
    await budget.run(() => tower.assertWorktree(mission.worktree, budget.options()))
    const binding = await budget.run(() => reviewerBinding(tower, state, mission, input.actor, budget.options()))
    const cwd = binding?.cwd ?? mission.worktree.path
    progress.reviewedCommit = binding?.commit ?? null
    // #249: the recorded base may outlive its branch name; the resolver is the one
    // read that knows the fallback chain. A fallback answer is reported below so a
    // reviewer can tell a live base from a recovered anchor.
    const baseResolution = await budget.run(() => resolveBaseTip(tower, state, budget.options()))
    const baseTip = baseResolution.commit
    progress.baseTip = baseTip
    progress.baseSource = baseResolution.source !== 'base' ? baseResolution : null
    const branchTip = binding?.commit ?? (await budget.run(() => tower.branchTip(mission, budget.options())))
    progress.branchTip = branchTip
    const mergeBase = (await budget.run(() => tower.git(cwd, ['merge-base', baseTip, branchTip], budget.options()))).trim()
    progress.mergeBase = mergeBase
    // #240: the name-status list, the commit list and the patch are independent
    // reads of the same range, so overlap them instead of paying three round
    // trips one after the other. Each call keeps its own configured timeout and
    // the payload is parsed exactly as before. #349: each receives the shared
    // abort signal so a budget expiry kills all three children promptly.
    // Rework F293-3: `stat:true` adds the per-file numstat read to this same
    // bounded batch (same range ids, same shared abort signal and deadline) so
    // the view no longer runs a second unbudgeted probe after tower.diff
    // returned. A stalled or overflowed numstat takes the ordinary degraded
    // path below with explicit markers instead of throwing an opaque GitError
    // or probing an empty `..` range.
    const range = `${mergeBase}..${branchTip}`
    const wantStat = input.stat === true
    const probes = [
      tower.git(cwd, ['diff', '--name-status', range], budget.options()),
      tower.git(cwd, ['log', '--oneline', range], budget.options()),
      tower.git(cwd, ['diff', range], budget.options()),
    ]
    if (wantStat) probes.push(tower.git(cwd, ['diff', '--numstat', range], budget.options()))
    const [nameStatus, commitLines, fullPatch, numstat] = await budget.run(() => Promise.all(probes))
    progress.fullPatch = fullPatch
    progress.files = nameStatus.split('\n').filter(Boolean)
    progress.commits = commitLines.split('\n').filter(Boolean)
    return {
      ...diffView({
        mission,
        baseTip,
        branchTip,
        reviewedCommit: binding?.commit ?? null,
        mergeBase,
        files: progress.files,
        commits: progress.commits,
        fullPatch,
        maxBytes: input.maxBytes,
      }),
      // #249: name the fallback step that answered when the branch itself did
      // not resolve; absent when refs/heads/<base> answered, so the ordinary
      // shape is unchanged.
      ...(baseResolution.source !== 'base' ? { baseSource: baseResolution } : {}),
      // Rework F293-3: only a successful bounded probe attaches the parsed
      // counts; degraded results carry their explicit markers and no stat.
      ...(wantStat ? { stat: parseNumstat(String(numstat ?? '')) } : {}),
    }
  } catch (error) {
    const budgetHit = error === DIFF_BUDGET_EXPIRED || budget.expired || budget.signal.aborted
    const timedOut = error?.timedOut === true
    const overflow = error?.bufferOverflow === true
    if (budgetHit || timedOut || overflow) {
      const reason = overflow
        ? `git output exceeded the adapter buffer cap while reading ${mission.id}'s diff`
        : budgetHit
          ? `the ${budget.budgetMs}ms diff budget expired after ${budget.elapsed()}ms`
          : `a git probe for ${mission.id}'s diff timed out after ${budget.elapsed()}ms`
      return degradedDiff(input, budget, progress, reason)
    }
    throw error
  } finally {
    budget.dispose()
  }
}
