// Scope probing helpers split out of app/mission.js (#264) so the mission
// lifecycle module keeps room under the 800-line architecture ceiling. These
// helpers only inspect the existing planning checkout; they never write state.
import path from 'node:path'
import { directoryScopeCandidate, scopePrefixDirectory } from '../domain/scope.js'

/**
 * F18: the bare scope entries of one plan or widening input that name a
 * directory in the planning checkout. `plan`/`mission` expand those entries
 * into `dir/**` before planning; a bare path that is not a directory stays
 * literal (an existing file, or a file a mission will create). The probe is
 * best effort: a missing path or any store failure leaves the entry literal
 * instead of failing the plan. `stat` is declared on StorePort to return
 * `{ mtimeMs, isDirectory() }` (#F70), so this reads a capability the port
 * promises; a store that still returns a foreign shape fails open here.
 * @param {any} tower
 * @param {unknown} scope
 * @returns {Promise<Set<string>>}
 */
export async function plannedDirectorySet(tower, scope) {
  const directories = new Set()
  if (!Array.isArray(scope)) return directories
  const probed = new Set()
  for (const raw of scope) {
    const candidate = directoryScopeCandidate(raw)
    if (candidate === null || candidate.trailing || candidate.value === '.') continue
    if (probed.has(candidate.value)) continue
    probed.add(candidate.value)
    try {
      const info = await tower.deps.store.stat(path.join(tower.root, candidate.value))
      if (info.isDirectory()) directories.add(candidate.value)
    } catch {
      // Missing or unreadable paths are not directories: keep the entry literal.
    }
  }
  return directories
}

/**
 * #200: the tracked files of this checkout, in `git ls-files -z` order, or
 * `null` when the listing cannot be trusted (not a repository, a git failure,
 * or an empty index). Presence validation runs only on a trustworthy list: an
 * unreadable checkout keeps planning, exactly as an unprobeable directory keeps
 * an entry literal (F70).
 * @param {any} tower
 * @returns {Promise<string[] | null>}
 */
export async function trackedPathList(tower) {
  let output
  try {
    output = await tower.deps.vcs.git(tower.root, ['ls-files', '-z'])
  } catch {
    return null
  }
  if (typeof output !== 'string') return null
  const paths = output.split('\0').filter((entry) => entry.length > 0)
  return paths.length > 0 ? paths : null
}

/**
 * #200: the directories that prove an entry is in known territory: the F18
 * planned directories, plus each entry's anchor directory when it exists on
 * disk. The second set is what catches a glob that matches only ignored or
 * untracked files (`dist/*.js` with a checked-out but ignored `dist/`), without
 * treating a tree the mission is about to create as known (`src/**` in a
 * README-only checkout).
 * @param {any} tower
 * @param {unknown} scope
 * @returns {Promise<Set<string>>}
 */
export async function scopeDirectories(tower, scope) {
  const directories = await plannedDirectorySet(tower, scope)
  if (!Array.isArray(scope)) return directories
  for (const raw of scope) {
    const directory = scopePrefixDirectory(raw)
    if (directory.length === 0 || directories.has(directory)) continue
    try {
      const info = await tower.deps.store.stat(path.join(tower.root, directory))
      if (info.isDirectory()) directories.add(directory)
    } catch {
      // A missing anchor directory is a tree the mission will create; no probe.
    }
  }
  return directories
}

/**
 * #205: whether this update edits a planned mission's fence. The scope check
 * runs before the locked update, so a missing state or mission is not this
 * helper's failure to report: it just falls back to the widening label.
 * @param {any} tower
 * @param {unknown} id
 * @returns {Promise<boolean>}
 */
export async function plannedScopeEdit(tower, id) {
  if (typeof id !== 'string') return false
  try {
    const state = await tower.load()
    const mission = state.missions.find((entry) => entry.id === id)
    return mission?.status === 'planned'
  } catch {
    return false
  }
}
