// Read-only dashboard/detail use cases.
import { TowerToolError } from '../domain/errors.js'
import { isReviewerRole } from '../domain/roles.js'
import { assertActionSupported } from '../domain/shapes/index.js'
import { diffView, missionDetailView, reviewSummary, statusView } from '../domain/read/views.js'
import { INSPECT_REVIEW_PROJECTIONS } from '../domain/contracts/tool-inputs/inspect.js'
import { latestReviewForMission, missionsToEnrich } from '../domain/read/enrichedMissions.js'
import { archiveView, archivedSummary } from './archive.js'
import { enrichedMissions as enrichMissions } from './enrichedMissions.js'
import { resolveBaseTip } from './landing.js'
import { resolveLegacySurveyRead } from './sharedCheckout.js'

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
  if (!(await tower.deps.store.exists(file))) {
    fail(`tower is not initialized for ${tower.root} — run tower_init first`, 'not-initialized')
  }
  const memo = tower.stateMemo === true
  const cacheable = memo && options.persist !== true
  const before = cacheable ? await stateSignature(tower, file) : null
  const cached = memo ? tower.stateCache : null
  if (!memo) tower.stateCache = null
  if (before !== null && cached && cached.file === file && cached.signature === before) {
    tower.stateLoad = { ...cached.version, migration: cached.migration }
    return cached.state
  }
  const loaded = await tower.deps.state.loadStateFile({
    store: tower.deps.store,
    paths: tower.paths,
    now: tower.deps.clock?.now ? tower.deps.clock.now() : Date.now(),
    persist: options.persist,
    // The adapter owns rotation, but this repository's policy comes from the
    // resolved config. Passed as data: the app layer imports no adapter.
    activity: tower.config.activity,
    // A legacy survey planned but never provisioned recorded no base; the
    // loader resolves it once, from this checkout, before the pure migration.
    resolveLegacySurvey: (rawState) => resolveLegacySurveyRead(tower, rawState),
  })
  tower.stateLoad = { ...loaded.version, migration: loaded.migration }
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

/** @param {any} tower @param {string} branch */
export function resolveBranchTip(tower, branch) {
  const prefetched = tower.branchTipPrefetch
  const known = prefetched instanceof Map ? prefetched.get(branch) : undefined
  if (typeof known === 'string' && known.length > 0) return known
  return tower.revParse(tower.root, `refs/heads/${branch}`)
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
  const refs = unique.map((branch) => `refs/heads/${branch}`)
  let output
  try {
    output = await tower.git(tower.root, ['for-each-ref', `--format=${BRANCH_TIP_FORMAT}`, ...refs])
  } catch {
    // A failed batch falls back to one rev-parse per mission — the pre-#240
    // path — so the same errors and results reach the caller.
    return new Map()
  }
  const byRef = new Map(unique.map((branch) => [`refs/heads/${branch}`, branch]))
  const tips = new Map()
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
async function reviewerBinding(tower, state, mission, actor) {
  if (!actor || !isReviewerRole(actor.role) || !actor.agentId) return null
  const row = (state.roster ?? []).find((entry) => entry.agentId === actor.agentId)
  if (!row || typeof row.reviewCommit !== 'string' || row.reviewCommit.length === 0) {
    fail(
      `reviewer ${row?.name ?? actor.name} has no recorded review commit; spawn reviewers through tower_spawn so a verdict is bound to a commit`,
    )
  }
  if (typeof row.reviewCheckout === 'string' && row.reviewCheckout.length > 0) {
    const head = await tower.revParse(row.reviewCheckout, 'HEAD').catch(() => null)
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

export async function diff(tower, input = {}) {
  const state = await tower.load()
  const mission = state.missions.find((entry) => entry.id === input.missionId)
  if (!mission) fail(`unknown mission "${input.missionId}"`, 'mission-not-found')
  assertActionSupported(mission, 'diff')
  if (!mission.worktree) fail(`mission ${mission.id} has no worktree to diff`)
  await tower.assertWorktree(mission.worktree)
  const binding = await reviewerBinding(tower, state, mission, input.actor)
  const cwd = binding?.cwd ?? mission.worktree.path
  // #249: the recorded base may outlive its branch name; the resolver is the one
  // read that knows the fallback chain. A fallback answer is reported below so a
  // reviewer can tell a live base from a recovered anchor.
  const baseResolution = await resolveBaseTip(tower, state)
  const baseTip = baseResolution.commit
  const branchTip = binding?.commit ?? (await tower.branchTip(mission))
  const mergeBase = (await tower.git(cwd, ['merge-base', baseTip, branchTip])).trim()
  // #240: the name-status list, the commit list and the patch are independent
  // reads of the same range, so overlap them instead of paying three round
  // trips one after the other. Each call keeps its own configured timeout and
  // the payload is parsed exactly as before.
  const [nameStatus, commitLines, fullPatch] = await Promise.all([
    tower.git(cwd, ['diff', '--name-status', `${mergeBase}..${branchTip}`]),
    tower.git(cwd, ['log', '--oneline', `${mergeBase}..${branchTip}`]),
    tower.git(cwd, ['diff', `${mergeBase}..${branchTip}`]),
  ])
  const files = nameStatus.split('\n').filter(Boolean)
  const commits = commitLines.split('\n').filter(Boolean)
  return {
    ...diffView({
      mission,
      baseTip,
      branchTip,
      reviewedCommit: binding?.commit ?? null,
      mergeBase,
      files,
      commits,
      fullPatch,
      maxBytes: input.maxBytes,
    }),
    // #249: name the fallback step that answered when the branch itself did
    // not resolve; absent when refs/heads/<base> answered, so the ordinary
    // shape is unchanged.
    ...(baseResolution.source !== 'base' ? { baseSource: baseResolution } : {}),
  }
}
