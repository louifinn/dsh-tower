// Landed-mission observation (#248): one read-only answer to "is this branch's
// work already in the base?", shared by the three callers that need it —
// `tower_init` reanchor, `tower_merge` and `tower_teardown`.
//
// Two shapes count as landed:
//   merged   the branch tip is an ancestor of the base tip (a --no-ff merge, a
//            fast-forward or a rebase all end here).
//   equivalent  every commit in base..branch has a patch-equivalent commit in
//            the base (`git cherry` marks each one `-`). That is the
//            cherry-pick landing: the content shipped, the tip never merged.
//
// Nothing is written here and no state is touched: a caller that wants to act on
// the answer does so through its own locked write.
//
// #249 — the recorded base is a name plus a durable anchor. `state.base` is the
// human-facing branch name; `state.baseCommit`/`state.baseTag` keep the tip the
// init/reanchor actually saw so a merge keeps working after release cleanup
// deletes the release branch. `resolveBaseTip` is the one place that turns those
// three facts into a commit, in this order:
//
//   1. `refs/heads/<base>` — while the branch exists it is authoritative. The
//      base moves as merges land, and the gate/merge path compares the resolved
//      tip with the commit it is about to merge into (`gateTipDrift`). Pinning
//      the recorded anchor first would therefore report every legitimate merge
//      as stale.
//   2. `state.baseCommit` — the anchor recorded at init/reanchor. This is the
//      deleted-branch case: the name no longer resolves, the commit still does.
//   3. `state.baseTag` — an annotated tag with the same name as the base, kept
//      as a second durable name for the same commit (only annotated tags are
//      recorded; a lightweight tag is just a second name for a commit and the
//      baseCommit already answers that).
//   4. `refs/remotes/origin/<base>` — a fresh clone may have the branch only on
//      origin.
//
// A read never writes. Missing anchor fields are backfilled only by
// `tower_init({ reanchor: true })`, never by a merge/preflight/provision read.
// @ts-check
import { TowerToolError } from '../domain/errors.js'
import { readRefCommit } from './refFacts.js'

/**
 * @typedef {object} BaseResolution
 * @property {string} commit
 * @property {'base' | 'baseCommit' | 'baseTag' | 'origin'} source which fallback answered
 * @property {string} ref the ref that resolved
 * @property {string} base the recorded human name
 */

/**
 * @typedef {object} BaseAnchor
 * @property {string | null} baseCommit
 * @property {string | null} baseTag
 */

/**
 * Quiet commit probe: `git rev-parse --verify --quiet <ref>^{commit}` is the
 * existence test every fallback step shares. A missing ref is a `null` answer,
 * not an error; only the final failure is an error.
 * @param {any} tower
 * @param {string} ref
 * @returns {Promise<string | null>}
 */
async function resolveCommit(tower, ref, options = {}) {
  // #349: ordinary direct branch/remote refs are read from the shared git dir
  // without a process; every other shape keeps the Git probe below.
  // Folded note N372.4: resolveCommit stays on this direct reader because it
  // is the quiet `--verify --quiet^{commit}` existence probe of the landing
  // fallback chain (and of the migration loader's minimal read-only tower);
  // routing it through `tower.revParse` would turn a missing ref into an
  // unexpected throw/spawn instead of the same quiet null answer.
  const direct = await readRefCommit(tower, ref)
  if (direct !== null) return direct
  if (typeof tower.tryGit !== 'function') {
    // The state migration loader accepts a minimal read-only store that only
    // exposes `revParse` (tests/shape-migration.test.mjs); probe the same ref
    // there and treat a thrown missing ref as the same quiet null answer.
    try {
      const commit = String(await tower.revParse(tower.root, ref, options)).trim()
      return commit.length > 0 ? commit : null
    } catch {
      return null
    }
  }
  const out = await tower.tryGit(tower.root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], options)
  const commit = typeof out === 'string' ? out.trim() : ''
  return commit.length > 0 ? commit : null
}

/**
 * Quiet object probe (no `^{commit}` peel), used only to tell an annotated tag
 * object from a lightweight tag that points straight at a commit.
 * @param {any} tower
 * @param {string} ref
 * @returns {Promise<string | null>}
 */
async function resolveObject(tower, ref) {
  const out = await tower.tryGit(tower.root, ['rev-parse', '--verify', '--quiet', ref])
  const object = typeof out === 'string' ? out.trim() : ''
  return object.length > 0 ? object : null
}

/**
 * The only steps that can recreate `refs/heads/<base>` after every resolver
 * step failed, in the order an operator should try them. Each line is a command
 * that actually runs in this state: `tower_init` is printed last because it
 * refuses an explicit base that is not already a local branch, and the origin
 * fetch uses an explicit refspec because `git fetch origin <branch>` does not
 * create `refs/remotes/origin/<branch>` on its own. Pure and exported so
 * app/init.js prints the same route when a reanchor cannot record an anchor.
 * @param {{ base: string, baseCommit?: string | null, baseTag?: string | null }} input
 * @returns {string}
 */
export function recreateBaseSteps({ base, baseCommit = null, baseTag = null }) {
  const name = String(base)
  const steps = []
  if (typeof baseCommit === 'string' && baseCommit.length > 0) {
    steps.push(`  - from a clone that still has the recorded commit ${baseCommit}: git branch ${name} ${baseCommit}`)
  }
  if (typeof baseTag === 'string' && baseTag.length > 0) {
    steps.push(`  - from a clone that still has the recorded tag ${baseTag}: git branch ${name} refs/tags/${baseTag}`)
  }
  steps.push(
    `  - from origin: git fetch origin +${name}:refs/remotes/origin/${name} && git branch ${name} refs/remotes/origin/${name}`,
  )
  steps.push(`  - then re-record the base: tower_init({ base: "${name}", reanchor: true })`)
  return steps.join('\n')
}

/**
 * Resolve the recorded base to a commit. Read-only; never writes the anchor.
 * @param {any} tower
 * @param {any} state
 * @returns {Promise<BaseResolution>}
 */
export async function resolveBaseTip(tower, state, options = {}) {
  const base = typeof state?.base === 'string' ? state.base.trim() : ''
  if (base.length === 0) {
    throw new TowerToolError(
      'git-failed',
      'tower state records no base; re-run tower_init({ base: "<branch>", reanchor: true }) to record the base',
    )
  }
  const branch = await resolveCommit(tower, `refs/heads/${base}`, options)
  if (branch) return { commit: branch, source: 'base', ref: `refs/heads/${base}`, base }

  const anchor = typeof state?.baseCommit === 'string' ? state.baseCommit.trim() : ''
  if (anchor) {
    const commit = await resolveCommit(tower, anchor, options)
    if (commit) return { commit, source: 'baseCommit', ref: anchor, base }
  }

  const tag = typeof state?.baseTag === 'string' ? state.baseTag.trim() : ''
  if (tag) {
    const commit = await resolveCommit(tower, `refs/tags/${tag}`, options)
    if (commit) return { commit, source: 'baseTag', ref: `refs/tags/${tag}`, base }
  }

  const origin = await resolveCommit(tower, `refs/remotes/origin/${base}`, options)
  if (origin) return { commit: origin, source: 'origin', ref: `refs/remotes/origin/${base}`, base }

  // One error for the whole chain, naming every input the operator can check
  // and only the commands that can actually recreate the branch here (never a
  // bare git "ambiguous argument" text, which names neither the anchor nor what
  // to do, and never `tower_init({ base })` as a first step — app/init.js
  // requires refs/heads/<base> to exist before it will reanchor).
  throw new TowerToolError(
    'git-failed',
    `base "${base}" cannot be resolved: none of refs/heads/${base}, recorded baseCommit ${anchor || '(none)'}, ` +
      `recorded baseTag ${tag || '(none)'}, or refs/remotes/origin/${base} resolves; recreate the local branch, ` +
      `then re-record the base:\n` +
      recreateBaseSteps({ base, baseCommit: anchor || null, baseTag: tag || null }),
  )
}

/**
 * The durable anchor written by `tower_init` (create or reanchor): the commit
 * the configured base name points at, plus an annotated tag of the same name
 * when one exists. Read-only; the caller persists the result.
 * @param {any} tower
 * @param {string} base
 * @returns {Promise<BaseAnchor>}
 */
export async function recordBaseAnchor(tower, base) {
  const name = typeof base === 'string' ? base.trim() : ''
  if (name.length === 0) return { baseCommit: null, baseTag: null }
  const branch = await resolveCommit(tower, `refs/heads/${name}`)
  const tagObject = await resolveObject(tower, `refs/tags/${name}`)
  const tagType =
    tagObject === null ? null : String((await tower.tryGit(tower.root, ['cat-file', '-t', tagObject])) ?? '').trim()
  const annotatedTag = tagType === 'tag' ? name : null
  if (branch) return { baseCommit: branch, baseTag: annotatedTag }
  if (annotatedTag) return { baseCommit: await resolveCommit(tower, `refs/tags/${name}`), baseTag: annotatedTag }
  // A legacy/edge configuration may name a rev that is neither branch nor tag;
  // record what it peels to, but never invent a tag name.
  return { baseCommit: await resolveCommit(tower, name), baseTag: null }
}

/**
 * @typedef {object} Landing
 * @property {boolean} landed
 * @property {'merged' | 'equivalent' | null} [basis]
 * @property {string | null} [baseTip]
 * @property {string | null} [branchTip]
 */

/** @type {Landing} */
const NOT_LANDED = { landed: false }

/**
 * @param {any} tower
 * @param {string} base           the base ref the question is asked against
 * @param {any} mission
 * @returns {Promise<Landing>}
 */
export async function observeMissionLanding(tower, base, mission) {
  const branch = mission?.worktree?.branch
  if (!branch || typeof branch !== 'string') return NOT_LANDED
  let baseTip
  let branchTip
  try {
    baseTip = await tower.revParse(tower.root, base)
    branchTip = await tower.branchTip(mission)
  } catch {
    // An unresolvable base or branch is not evidence of landing. The caller
    // reports its ordinary base/branch error instead of guessing.
    return NOT_LANDED
  }
  if (!baseTip || !branchTip) return NOT_LANDED
  // A branch that never received a commit of its own sits exactly on the base
  // tip, which is trivially an ancestor. That is "nothing to land", not
  // "landed": treating it as landed would let an active mission be retired.
  // It also keeps `git cherry base branch` from answering for an empty range.
  if (branchTip === baseTip) return NOT_LANDED

  if (await tower.isAncestor(tower.root, branchTip, baseTip)) {
    return { landed: true, basis: 'merged', baseTip, branchTip }
  }

  // `git rev-list base..branch` counts the commits the base does not have;
  // `git cherry base branch` lists the same set and prefixes `-` to each commit
  // whose patch is already upstream. Equal counts with every line marked `-`
  // means the content landed even though the tip did not merge.
  const listed = await tower.tryGit(tower.root, ['rev-list', base === 'HEAD' ? 'HEAD' : `${base}..${branchTip}`])
  if (listed === null) return NOT_LANDED
  const commits = listed.split('\n').map((line) => line.trim()).filter(Boolean)
  if (commits.length === 0) return NOT_LANDED

  const cherry = await tower.tryGit(tower.root, ['cherry', base, branch])
  if (cherry === null) return NOT_LANDED
  const rows = cherry.split('\n').map((line) => line.trim()).filter(Boolean)
  if (rows.length !== commits.length) return NOT_LANDED
  if (!rows.every((row) => row.startsWith('-'))) return NOT_LANDED
  return { landed: true, basis: 'equivalent', baseTip, branchTip }
}

/**
 * Ids of the missions whose branch content is already in `base`. Used where a
 * decision is made for a whole state (reanchor, teardown): one read per mission
 * that could possibly matter, and only for missions that still carry a worktree.
 * @param {any} tower
 * @param {any} state
 * @param {string} base
 * @param {(mission: any) => boolean} [wanted]
 * @returns {Promise<Set<string>>}
 */
export async function landedMissionIds(tower, state, base, wanted) {
  const landed = new Set()
  for (const mission of state.missions ?? []) {
    if (!mission?.worktree?.branch) continue
    if (wanted && !wanted(mission)) continue
    const observed = await observeMissionLanding(tower, base, mission)
    if (observed.landed && typeof mission.id === 'string') landed.add(mission.id)
  }
  return landed
}
