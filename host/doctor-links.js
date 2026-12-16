// Doctor report for worktree dependency links (#218/F100).
//
// A worktree may carry a recorded `node_modules` link. Report a link whose target
// vanished (dangling), a recorded link that is gone or is no longer a link, a
// link at that path Tower never recorded, and (#345) a recorded link that still
// exists but no longer resolves to the recorded target (retargeted) or whose
// target identity cannot be verified. Teardown keeps rather than follows all of
// these, so the operator should see why a checkout stayed.
import path from 'node:path'
import { fsp } from '../adapters/store-fs.js'
import { linkTargetIdentity } from '../app/spawn.js'

/** @param {any} options a resolver function, `{canonicalPath}`, or a tower */
function canonicalResolver(options) {
  if (typeof options === 'function') return options
  const candidate =
    options?.canonicalPath ??
    options?.resolveLinkTarget ??
    options?.resolve ??
    options?.tower?.deps?.ownership?.canonicalPath ??
    options?.deps?.ownership?.canonicalPath
  return typeof candidate === 'function' ? candidate : null
}

/**
 * @param {string} missionId
 * @param {any} worktree
 * @param {((value: string) => Promise<string>) | { canonicalPath?: (value: string) => Promise<string>, tower?: any }} [options]
 * @returns {Promise<{ missionId: string, path: string, target?: string, actual?: string, reason: string } | null>}
 */
export async function worktreeLinkIssue(missionId, worktree, options) {
  const record = worktree?.nodeModulesLink
  const linkPath =
    typeof record?.path === 'string'
      ? record.path
      : typeof worktree?.path === 'string'
        ? path.join(worktree.path, 'node_modules')
        : null
  if (linkPath === null) return null
  if (record) {
    if (typeof record.target === 'string') {
      const target = await fsp.stat(record.target).catch(() => null)
      if (!target || (typeof target.isDirectory === 'function' && !target.isDirectory())) {
        return { missionId, path: linkPath, target: record.target, reason: 'dangling' }
      }
    }
    const linkStat = await fsp.lstat(linkPath).catch(() => null)
    if (!linkStat) return { missionId, path: linkPath, target: record.target, reason: 'missing' }
    if (typeof linkStat.isSymbolicLink === 'function' && !linkStat.isSymbolicLink()) {
      return { missionId, path: linkPath, target: record.target, reason: 'replaced' }
    }
    // #345: the path matching the record proves nothing about which target the
    // existing junction resolves to. Only a canonical match is a clean pass;
    // a missing resolver or a failed resolution fails closed as a warning.
    if (typeof record.target !== 'string') {
      return { missionId, path: linkPath, reason: 'unverifiable' }
    }
    const identity = await linkTargetIdentity(canonicalResolver(options), linkPath, record.target)
    if (identity.status === 'match') return null
    if (identity.status === 'mismatch') {
      return { missionId, path: linkPath, target: record.target, actual: identity.actual, reason: 'retargeted' }
    }
    return { missionId, path: linkPath, target: record.target, reason: 'unverifiable' }
  }
  const linkStat = await fsp.lstat(linkPath).catch(() => null)
  if (linkStat && typeof linkStat.isSymbolicLink === 'function' && linkStat.isSymbolicLink()) {
    return { missionId, path: linkPath, reason: 'unrecorded' }
  }
  return null
}

/**
 * @param {Array<{ missionId?: string, path: string, target?: string, actual?: string, reason: string }>} linkIssues
 * @returns {{ id: string, status: string, detail: string, action?: string }}
 */
export function worktreeLinksCheck(linkIssues) {
  if (linkIssues.length === 0) {
    return { id: 'worktree-links', status: 'pass', detail: 'no dangling or unrecorded worktree links' }
  }
  const first = linkIssues[0]
  // #284: the warning must name the mission and the stale link path, not only
  // the path (which already carries the mission id on disk) or the target.
  const where = (first.missionId ? `mission ${first.missionId} at ` : '') + first.path
  const targetNote = first.target ? `; target ${first.target}` : ''
  const actualNote = first.actual ? `; actual target ${first.actual}` : ''
  return {
    id: 'worktree-links',
    status: 'warn',
    detail: `${linkIssues.length} worktree node_modules link(s) need attention: ${where} (${first.reason}${targetNote}${actualNote})`,
    action:
      'run the worktree teardown step to unlink a recorded link whose target still matches without touching its target; remove an unrecorded, retargeted, replaced or unverifiable link by hand (delete the link, never its target)',
  }
}
